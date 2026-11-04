import type { RpcStream } from '@code-agent/rpc/protocol';

/** 流式事件：一秒一跳，归零结束 */
export type CountdownEvent = { type: 'tick'; data: { value: number } };

/** 示例契约：服务名与 Router.registerService 的键一一对应 */
export interface MainServices {
  echo: { hello(name: string): Promise<string> };
  countdown: { countdown(from: number): RpcStream<CountdownEvent, void> };
}
