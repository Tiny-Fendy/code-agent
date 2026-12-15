/**
 * 组合日志：同一份日志同时输出到控制台与文件
 *
 * 控制台用于开发调试，文件用于事后排查；任一实现异常都必须被自身消化，
 * 因此这里只做顺序转发，不做错误处理。
 */

import type { Logger } from '@code-agent/contracts';

export class TeeLogger implements Logger {
  constructor(private readonly targets: Logger[]) {}

  debug(message: string, context?: Record<string, unknown>): void {
    for (const target of this.targets) target.debug(message, context);
  }

  info(message: string, context?: Record<string, unknown>): void {
    for (const target of this.targets) target.info(message, context);
  }

  warn(message: string, context?: Record<string, unknown>): void {
    for (const target of this.targets) target.warn(message, context);
  }

  error(message: string, context?: Record<string, unknown>): void {
    for (const target of this.targets) target.error(message, context);
  }
}
