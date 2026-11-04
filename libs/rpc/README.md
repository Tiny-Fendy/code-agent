# @code-agent/rpc

Type-safe RPC between an Electron main process and renderer processes: unary calls,
server streaming, structured errors, a mock transport, and a dev-only Inspector panel.
Zero business concepts — the mechanism only knows services, methods, and streams.

- **Unary**: `client.service.method(args)` → `Promise<T>`
- **Server streaming**: one call → 0..n events → exactly one terminal state
  (`completed` / `failed` / `aborted`)
- **No preload boilerplate per method**: one fixed IPC channel, methods are addressed by payload
- **Pure core**: the Router never imports Electron, so it is unit-testable in plain Node
- **ESM + CJS** builds with a single set of type declarations

## Subpath exports

| Subpath | Contents | Runs in |
| --- | --- | --- |
| `@code-agent/rpc/protocol` | Channel constants, envelopes, frames, `StreamEnd`, `RpcErrorInfo`, `RpcError`, stream interfaces | anywhere (no Electron) |
| `@code-agent/rpc/main` | `RpcRouter`, `createRpcStream`, `bindIpc`, dev-only `registerInspectorSchemePrivileges` / `openInspectorPanel` / `getMainTracer` | Electron main |
| `@code-agent/rpc/preload` | `exposeRpcTransport()` — exposes the dumb transport pipe to the renderer | Electron preload |
| `@code-agent/rpc/renderer` | `createRpcClient`, `RpcStreamImpl`, `RpcClient` / `StreamMethodsOf` types | renderer (or a browser with a mock transport) |
| `@code-agent/rpc/mock` | `createMockTransport`, `MockStreamScript`, `mockGate` | anywhere (no Electron) |
| `@code-agent/rpc/inspector` | `RpcTracer`, `truncate`, `sanitizeTraceEvent`, `createTraceId`, `StreamTraceMap`, channel constants, trace types | anywhere (no Electron) |

## Install

```bash
npm install @code-agent/rpc
# peer dependency (optional, only needed for main/preload subpaths)
npm install electron
```

`electron` is an optional peer dependency (`>= 32`); pure subpaths (`protocol`, `renderer`,
`mock`, `inspector`) never touch it.

## Quick start

### 1. Contract (shared types)

```ts
// contracts.ts
import type { RpcStream } from '@code-agent/rpc/protocol';

export type CounterEvent =
  | { type: 'tick'; data: { value: number } };

export interface MainServices {
  echo: { hello(name: string): Promise<string> };
  counter: { countdown(from: number): RpcStream<CounterEvent, void> };
}
```

### 2. Main process

```ts
import { app, BrowserWindow } from 'electron';
import {
  RpcRouter,
  bindIpc,
  createRpcStream,
  registerInspectorSchemePrivileges,
  openInspectorPanel,
} from '@code-agent/rpc/main';
import type { MainServices } from './contracts';

// Must run before app.whenReady() (dev only, no-op in production builds)
registerInspectorSchemePrivileges();

const router = new RpcRouter<MainServices>();

router.registerService('echo', {
  hello: async (name) => `hello ${name}`,
});

router.registerService('counter', {
  countdown(from) {
    // Push mode: the service drives emit/end whenever it wants.
    const stream = createRpcStream<CounterEvent, void>();
    let value = from;
    const timer = setInterval(() => {
      if (value <= 0) {
        clearInterval(timer);
        stream.end();
        return;
      }
      stream.emit({ type: 'tick', data: { value: value-- } });
    }, 500);
    stream.onAbort(() => clearInterval(timer));
    return stream;
  },
});

bindIpc(router); // ipcMain.handle(RPC.INVOKE, …)

app.whenReady().then(() => {
  const win = new BrowserWindow({
    webPreferences: {
      preload: new URL('./preload.cjs', import.meta.url).pathname,
      contextIsolation: true,
    },
  });
  win.loadURL('http://localhost:5173');

  // Optional: open the dev Inspector panel (idempotent, dev only)
  openInspectorPanel();
});
```

Pull mode is available when you already have an `AsyncGenerator`:

```ts
router.registerService('counter', {
  async *countdown(from: number) {
    for (let value = from; value > 0; value--) {
      yield { type: 'tick', data: { value } } satisfies CounterEvent;
      await new Promise((r) => setTimeout(r, 500));
    }
    return; // → end { status: 'completed', result: undefined }
  },
});
```

### 3. Preload

```ts
import { exposeRpcTransport } from '@code-agent/rpc/preload';

exposeRpcTransport(); // exposes window.transport, nothing else
```

### 4. Renderer

```ts
import { createRpcClient } from '@code-agent/rpc/renderer';
import type { Transport } from '@code-agent/rpc/protocol';
import type { MainServices } from './contracts';

const transport = (window as unknown as { transport: Transport }).transport;

const client = createRpcClient<MainServices>(transport, {
  counter: { countdown: true }, // stream method registry (checked against the contract)
});

await client.echo.hello('world');

const stream = client.counter.countdown(5);
stream.on('tick', ({ value }) => console.log(value));
stream.onEnd((end) => {
  if (end.status === 'completed') console.log('done');
  else if (end.status === 'failed') console.error(end.error.code, end.error.message);
  else console.log('aborted');
});

stream.abort(); // cancellation is a terminal state, not an exception
```

Contract methods returning `RpcStream<E, R>` are automatically mapped to
`RpcStreamHandle<E, R>` (adds `abort()` and `signal`) by `RpcClient<Services>`.

## Errors

Errors are envelope data, never IPC rejections:

```ts
type RpcResponse<T> =
  | { ok: true; data: T }
  | { ok: false; error: RpcErrorInfo }; // { code, message, data? }
```

The renderer client throws `RpcError` (a throwable wrapper of `RpcErrorInfo`) when
`ok: false`. Reserved mechanism codes live under `RPC_ERROR`: `RPC_SERVICE_NOT_FOUND`,
`RPC_METHOD_NOT_FOUND`, `RPC_HANDLER_ERROR`. Business codes are free-form strings and
should be prefixed by the service (e.g. `counter.LIMIT_REACHED`).

## Streaming lifecycle

```
call → open → 0..n `next` frames → exactly one end: completed | failed | aborted
```

- `stream.abort()` (renderer) or `stream.onAbort(cb)` (service) share one cancellation path
- End/error/abort race is resolved first-wins inside the mechanism; you never emit twice
- Pull mode (`createRpcStream(generator)`) pumps automatically; a thrown generator ends
  the stream with `failed` instead of hanging

## Mock transport

Run the same client code in a plain browser (no Electron, no preload):

```ts
import { createMockTransport } from '@code-agent/rpc/mock';
import { createRpcClient } from '@code-agent/rpc/renderer';

const transport = createMockTransport({
  invoke: (service, method, args) =>
    service === 'echo' && method === 'hello' ? `hello ${args[0]}` : undefined,
  stream: (service, method) =>
    service === 'counter' && method === 'countdown'
      ? {
          intervalMs: 100,
          events: [
            { type: 'tick', data: { value: 3 } },
            { type: 'tick', data: { value: 2 } },
          ],
          end: { status: 'completed', result: undefined },
        }
      : undefined,
});

const client = createRpcClient<MainServices>(transport, { counter: { countdown: true } });
```

`args` are structured-clone safe by contract: no functions, no class instances.

## Inspector (dev only)

A separate `BrowserWindow` shows every call as a timeline (side, service/method, status,
duration, payload, stream frames). Events come from three protocol entry points
(preload invoke, the single stream tap, main dispatch/emitter) — no changes in business code.

- `registerInspectorSchemePrivileges()` — before `app.whenReady()`
- `openInspectorPanel()` — from a menu/shortcut/command; idempotent (focuses if already open)
- Everything is guarded by `process.env.NODE_ENV === 'production'` **literal**, so bundlers
  can fold the whole inspector branch away. Keep that literal in your build config
  (e.g. `define: { 'process.env.NODE_ENV': '"production"' }`).

Limitation: the panel preload is located relative to the installed package
(`<pkg>/dist/**/inspector/panel/preload.cjs`). If you fully bundle this package into your
own output (instead of externalizing it), the Inspector panel cannot find its preload.

The panel does not auto-open DevTools; attach manually if you want to debug the panel itself.

## Build formats

| Condition | Entry |
| --- | --- |
| `import` (ESM) | `dist/**` |
| `require` (CJS) | `dist/cjs/**` (marked `"type": "commonjs"`) |
| `types` | single `dist/**/*.d.ts` set |

## Compatibility

- Node.js `>= 18`
- Electron `>= 32` for `main` / `preload` subpaths (optional peer)
- Renderer code is dependency-free; works in any Chromium context

## Pre-publish checklist

This package is currently published under an internal scope and marked `private`.
Before publishing publicly:

1. Choose a neutral package name and update `package.json` + both READMEs
2. Remove `"private": true`
3. `npm run build` (ESM + CJS) and verify `dist/cjs/package.json`
4. `npm pack --dry-run` — the tarball must contain only `dist`, README ×2, LICENSE, CHANGELOG
5. Confirm the production build strips Inspector (`grep rpc:__inspector dist/**/*.js` in your app)

## License

MIT
