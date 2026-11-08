/**
 * 单进程串行队列
 *
 * 按 key 把异步任务排成一条链：同一 key 的任务严格按调用顺序执行。
 * 仅覆盖单进程内的并发；不提供跨进程文件锁。
 */

export class Mutex {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.tails.set(key, tail);

    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}
