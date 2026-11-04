# Changelog

All notable changes to `@code-agent/rpc` are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versioning follows [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-11-04

First release of the extracted RPC package (`libs/rpc`). Covers the protocol,
unary calls, server streaming v2, the mock transport, and the dev Inspector.

### Added

- **Protocol** (`@code-agent/rpc/protocol`): single fixed invoke channel, request/response
  envelopes with optional `traceId`, frame protocol, `StreamEnd` three-state terminal
  (`completed` / `failed` / `aborted`), unified `RpcErrorInfo` / `RpcError`, reserved
  `RPC_ERROR` codes.
- **Main** (`@code-agent/rpc/main`): `RpcRouter` (pure core, no Electron import),
  `registerService` / `registerAll` with contract-key fail-fast, `createRpcStream`
  (push-mode sink and pull-mode `AsyncGenerator`), `bindIpc` thin adapter.
- **Preload** (`@code-agent/rpc/preload`): `exposeRpcTransport()` — a dumb two-function
  pipe (`invoke` / `onStream`) behind `contextBridge`; new service methods require no
  preload changes.
- **Renderer** (`@code-agent/rpc/renderer`): `createRpcClient` double-Proxy client,
  `StreamMethodsOf` contract check, `RpcStreamImpl` with synchronous subscription,
  frame buffering before `streamId` binding, `abort()` / `signal` / `withAbortSignal`.
- **Mock** (`@code-agent/rpc/mock`): `createMockTransport` with unary handlers,
  stream scripts (`events` / `intervalMs` / `end`), `mockGate` for external-timing
  scripts; `__stream.cancel` cancellation parity.
- **Inspector** (`@code-agent/rpc/inspector`): `RpcTracer` ring buffer, payload
  truncation, `StreamTraceMap`, channel constants, trace event types; dev panel window
  (`registerInspectorSchemePrivileges` / `openInspectorPanel`), in-memory HTML page with
  filter / pause / clear / payload accordion.
- **Dual build**: ESM (`dist/`) and CJS (`dist/cjs/`, marked `"type": "commonjs"`)
  with one shared `.d.ts` set.
- **Docs**: English and Chinese READMEs, MIT license, runnable example
  (`examples/electron-basic`).

### Changed

- Preload inspector tap is registered once per `ipcRenderer` (WeakMap), independent of
  per-handle `onStream` subscriptions — no duplicated per-frame events.
- Inspector uploads are rebuilt field-by-field on the main side (`sanitizeTraceEvent`);
  rendering escapes all text and whitelists status class names.
- Inspector source layout split into `core` / `capture` / `panel` (single dependency
  direction `core ← capture ← panel`), panel page split into
  view-model / render / app / html segments.
- Panel no longer opens DevTools automatically (attach manually when needed).

### Security

- DOM XSS hardening on the Inspector panel: all HTML text escaped, status class names
  whitelisted, window-option values escaped.
- Untrusted `rpc:__inspector:upload` payloads are discarded unless they rebuild into a
  valid `RpcTraceEvent`; `webContentsId` is always overridden by `sender.id`.

[0.1.0]: https://github.com/Tiny-Fendy/code-agent/tree/main/libs/rpc
