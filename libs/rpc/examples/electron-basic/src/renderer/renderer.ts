import { createRpcClient } from '@code-agent/rpc/renderer';
import type { Transport } from '@code-agent/rpc/protocol';
import type { MainServices } from '../shared/contracts';

declare global {
  interface Window {
    transport: Transport;
  }
}

const logEl = document.querySelector<HTMLPreElement>('#log')!;
const log = (line: string) => {
  logEl.textContent += `${line}\n`;
};

const client = createRpcClient<MainServices>(window.transport, {
  countdown: { countdown: true },
});

let stream: ReturnType<typeof client.countdown.countdown> | null = null;

document.querySelector('#echo')!.addEventListener('click', async () => {
  const message = await client.echo.hello('world');
  log(`echo → ${message}`);
});

document.querySelector('#countdown')!.addEventListener('click', () => {
  stream?.abort();
  stream = client.countdown.countdown(5);

  stream.on('tick', ({ value }) => log(`tick → ${value}`));
  stream.onEnd((end) => {
    if (end.status === 'completed') log('end → completed');
    else if (end.status === 'failed') log(`end → failed: ${end.error.code}`);
    else log('end → aborted');
  });
});

document.querySelector('#abort')!.addEventListener('click', () => {
  stream?.abort();
});
