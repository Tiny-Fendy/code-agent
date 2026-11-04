// 为 CJS 产物目录写入 module 类型标记：包根是 "type": "module"，
// dist/cjs 内的 .js 必须按 CommonJS 解析（D25）
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const target = join(root, 'dist', 'cjs', 'package.json');

mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, `${JSON.stringify({ type: 'commonjs' }, null, 2)}\n`);
