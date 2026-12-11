/**
 * 验证路径探测（宿主职责）
 *
 * 探测顺序（蓝图 4.5）：人工覆盖 > 记忆 > CI 配置实测命令 > 标记文件探测 > 模型自选。
 * 本模块只产出「建议命令」，不执行任何命令；用户确认后才由 `confirm` 写入 `.agent/`。
 *
 * 设计约束：
 * - 语言 / 工程识别只决定探测策略，不直接映射命令（没有「TS → 固定命令」表）；
 * - 全部读取尽力而为：文件缺失或读取失败按「不存在」处理，探测失败不影响对话；
 * - 纯函数 + 注入只读端口，测试不需要真实工作区。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type {
  VerificationConfig,
  VerificationSetup,
  VerificationSuggestion,
  VerificationSource,
} from '@code-agent/contracts';
import { readVerificationConfig, writeVerificationConfig } from './verificationConfig.js';

/** 工作区只读访问端口（相对路径，测试注入内存实现） */
export interface WorkspaceReader {
  /** 读取文本；文件缺失或不可读返回 null */
  readText(relativePath: string): Promise<string | null>;
  exists(relativePath: string): Promise<boolean>;
  /** 目录下的条目名；目录缺失返回空数组 */
  listDir(relativePath: string): Promise<string[]>;
}

/** 真实工作区读取器 */
export function nodeWorkspaceReader(workspace: string): WorkspaceReader {
  const abs = (relativePath: string) => path.join(workspace, relativePath);
  return {
    async readText(relativePath) {
      try {
        return await fs.readFile(abs(relativePath), 'utf8');
      } catch {
        return null;
      }
    },
    async exists(relativePath) {
      try {
        await fs.stat(abs(relativePath));
        return true;
      } catch {
        return false;
      }
    },
    async listDir(relativePath) {
      try {
        return await fs.readdir(abs(relativePath));
      } catch {
        return [];
      }
    },
  };
}

/** 记忆约定行：`验证命令：pnpm test`（允许列表符号与中英文冒号） */
const MEMORY_LINE =
  /^[ \t]{0,3}(?:[-*+]\s+)?(?:验证命令|验证方式|验证|verify(?:[ \t]+command)?)[ \t]*[:：][ \t]*(.+?)[ \t]*$/im;

/** 命令是否属于「测试类」：CI 里只认真正跑测试的步骤，不猜构建 / lint */
const TEST_COMMAND =
  /^(?:(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:test|vitest|jest)\b|pytest\b|python3?\s+-m\s+pytest\b|go\s+test\b|cargo\s+test\b|mvnw?\s+.*\btest\b|\.?\/?gradlew?\s+test\b|make\s+test\b|vitest\b|jest\b)/;

/** 去掉命令两侧的引号与行尾注释噪声 */
function cleanCommand(raw: string): string {
  return raw
    .trim()
    .replace(/^[`"'“”‘’]+|[`"'“”‘’]+$/g, '')
    .replace(/\s+#\s.*$/, '')
    .trim();
}

/** 记忆层：`AGENTS.md` 中的约定行 */
function suggestFromMemory(agentsMd: string | null): VerificationSuggestion | null {
  if (!agentsMd) return null;
  const match = MEMORY_LINE.exec(agentsMd);
  if (!match) return null;
  const command = cleanCommand(match[1]);
  if (!command) return null;
  return {
    command,
    source: 'memory',
    detail: 'AGENTS.md 中的验证命令约定',
  };
}

/** 从 CI 配置里抽出 run 步骤（含 `run: |` 块） */
function extractCiCommands(yaml: string): string[] {
  const lines = yaml.split(/\r?\n/);
  const commands: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^(\s*)(?:-\s*)?run:\s*(.*)$/.exec(lines[i]);
    if (!match) continue;

    const indent = match[1].length;
    const inline = match[2].trim();
    const isBlock = !inline || ['|', '>', '|-', '>-', '|+', '>+'].includes(inline);
    if (!isBlock) {
      commands.push(cleanCommand(inline));
      continue;
    }
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j];
      if (!line.trim()) continue;
      if (line.search(/\S/) <= indent) break;
      commands.push(cleanCommand(line));
    }
  }
  return commands.filter(Boolean);
}

/** CI 层：`.github/workflows/*.yml` 中实际执行的测试命令 */
async function suggestFromCi(reader: WorkspaceReader): Promise<VerificationSuggestion | null> {
  const names = (await reader.listDir('.github/workflows'))
    .filter((name) => /\.ya?ml$/i.test(name))
    .sort();
  for (const name of names) {
    const yaml = await reader.readText(`.github/workflows/${name}`);
    if (!yaml) continue;
    const command = extractCiCommands(yaml).find((candidate) => TEST_COMMAND.test(candidate));
    if (command) {
      return {
        command,
        source: 'ci',
        detail: `.github/workflows/${name} 中执行的测试步骤`,
      };
    }
  }
  return null;
}

/** Node 项目：有 test 脚本才建议，包管理器按 lockfile 判定 */
async function suggestFromPackageJson(
  reader: WorkspaceReader,
): Promise<VerificationSuggestion | null> {
  const raw = await reader.readText('package.json');
  if (!raw) return null;

  let scripts: Record<string, unknown> | undefined;
  try {
    scripts = (JSON.parse(raw) as { scripts?: Record<string, unknown> }).scripts;
  } catch {
    return null;
  }
  if (!scripts || typeof scripts.test !== 'string' || !scripts.test.trim()) return null;

  let runner = 'npm';
  let detail = 'package.json 的 test 脚本';
  if (await reader.exists('pnpm-lock.yaml')) {
    runner = 'pnpm';
    detail = 'package.json 的 test 脚本（pnpm）';
  } else if (await reader.exists('yarn.lock')) {
    runner = 'yarn';
    detail = 'package.json 的 test 脚本（yarn）';
  } else if ((await reader.exists('bun.lockb')) || (await reader.exists('bun.lock'))) {
    runner = 'bun';
    detail = 'package.json 的 test 脚本（bun）';
  }
  return { command: `${runner} test`, source: 'marker', detail };
}

/** 标记文件探测：按常见工程清单给出该生态的默认测试入口 */
async function suggestFromMarkers(
  reader: WorkspaceReader,
): Promise<VerificationSuggestion[]> {
  const out: VerificationSuggestion[] = [];

  const node = await suggestFromPackageJson(reader);
  if (node) out.push(node);

  if (await reader.exists('Cargo.toml')) {
    out.push({ command: 'cargo test', source: 'marker', detail: '检测到 Cargo.toml' });
  }
  if (await reader.exists('go.mod')) {
    out.push({ command: 'go test ./...', source: 'marker', detail: '检测到 go.mod' });
  }
  if (await reader.exists('pom.xml')) {
    out.push({ command: 'mvn test', source: 'marker', detail: '检测到 pom.xml' });
  }
  if ((await reader.exists('build.gradle')) || (await reader.exists('build.gradle.kts'))) {
    out.push({ command: './gradlew test', source: 'marker', detail: '检测到 Gradle 构建脚本' });
  }

  const pytestFiles = ['pytest.ini', 'tox.ini', 'pyproject.toml', 'setup.cfg'];
  for (const file of pytestFiles) {
    if (await reader.exists(file)) {
      out.push({ command: 'pytest', source: 'marker', detail: `检测到 ${file}` });
      break;
    }
  }

  const makefile = await reader.readText('Makefile');
  if (makefile && /^test:/m.test(makefile)) {
    out.push({ command: 'make test', source: 'marker', detail: 'Makefile 中的 test 目标' });
  }

  return out;
}

/** 按优先级探测建议命令（记忆 > CI > 标记文件），按命令去重 */
export async function probeVerification(
  reader: WorkspaceReader,
): Promise<VerificationSuggestion[]> {
  const suggestions: VerificationSuggestion[] = [];

  const memory = suggestFromMemory(await reader.readText('AGENTS.md'));
  if (memory) suggestions.push(memory);

  const ci = await suggestFromCi(reader);
  if (ci) suggestions.push(ci);

  suggestions.push(...(await suggestFromMarkers(reader)));

  const seen = new Set<string>();
  return suggestions.filter((item) => {
    if (seen.has(item.command)) return false;
    seen.add(item.command);
    return true;
  });
}

/** 读取探测结果：已确认则直接返回落盘配置，否则给出建议 */
export async function readVerificationSetup(workspace: string): Promise<VerificationSetup> {
  const current = await readVerificationConfig(workspace);
  if (current) {
    return { status: 'configured', current, suggestions: [], workspace };
  }
  const suggestions = await probeVerification(nodeWorkspaceReader(workspace));
  return {
    status: suggestions.length > 0 ? 'suggested' : 'none',
    suggestions,
    workspace,
  };
}

/** 用户确认：写入 `.agent/verification.json` */
export async function confirmVerification(
  workspace: string,
  command: string,
  source: VerificationSource = 'manual',
): Promise<VerificationConfig> {
  const trimmed = command.trim();
  if (!trimmed) throw new Error('验证命令不能为空');

  const config: VerificationConfig = {
    version: 1,
    command: trimmed,
    source,
    confirmedAt: Date.now(),
  };
  await writeVerificationConfig(workspace, config);
  return config;
}

/** 读取已确认的命令（未配置 / 形状不符为 undefined），供会话 scope 使用 */
export async function readConfirmedCommand(
  workspace: string,
): Promise<string | undefined> {
  return (await readVerificationConfig(workspace))?.command;
}

/** 宿主对外端口：便于 SessionHost 注入替身 */
export interface VerificationPort {
  getSetup(workspace: string): Promise<VerificationSetup>;
  confirm(
    workspace: string,
    command: string,
    source?: VerificationSource,
  ): Promise<VerificationConfig>;
  /** 会话作用域需要的最小信息：已确认的命令 */
  readCommand(workspace: string): Promise<string | undefined>;
}

export const verificationPort: VerificationPort = {
  getSetup: readVerificationSetup,
  confirm: confirmVerification,
  readCommand: readConfirmedCommand,
};
