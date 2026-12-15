import type { Logger } from '@code-agent/contracts';
import { ConsoleLogger } from './ConsoleLogger';
import { JsonlLogger } from './JsonlLogger';
import { TeeLogger } from './TeeLogger';

export { ConsoleLogger } from './ConsoleLogger';
export { JsonlLogger } from './JsonlLogger';
export { TeeLogger } from './TeeLogger';

/** 应用日志：控制台 + `logs/app-YYYYMMDD.jsonl` 双写 */
export function createAppLogger(logsDir: string): Logger {
  return new TeeLogger([new ConsoleLogger(), new JsonlLogger({ dir: logsDir })]);
}
