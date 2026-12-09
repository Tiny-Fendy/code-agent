/**
 * run_command 工具 - 在项目目录内执行 Shell 命令
 *
 * 让 Agent 具备"验证结果"的能力：跑测试、安装依赖、执行 git 等。
 *
 * 安全设计：
 * 1. 灾难性命令黑名单（rm -rf /、mkfs、dd of=/dev/、fork bomb）直接拒绝
 * 2. 工作目录必须位于项目根目录内（PathGuard 校验，防止 cd 逃逸）
 * 3. 子进程使用最小环境变量白名单，不继承完整 process.env
 * 4. requiresConfirmation = true，执行前需用户确认（高危操作）
 * 5. 超时 / abort 时终止整个进程组（非 win32），防止孤儿进程
 * 6. 输出保留尾部；超限时完整输出落盘，避免撑爆上下文窗口
 *
 * 注意：每次命令独立执行，不保留状态（cd / export 不会影响下次调用）。
 */

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import Type from 'typebox';
import { BaseTool } from '../base.js';
import type { ToolResult, ToolContext } from '../../types.js';
import { PathGuard, PathGuardError } from '../support/PathGuard.js';
import { checkCommandSafety } from './commandSafety.js';

/** 尾部保留上限（字符数），也是触发落盘的阈值 */
const MAX_OUTPUT_CHARS = 10_000;
/** 完整输出的采集上限（字符数），超过后停止累积 */
const MAX_CAPTURE_CHARS = 2_000_000;
/** 默认超时（毫秒） */
const DEFAULT_TIMEOUT_MS = 60_000;
/** 最大超时（毫秒） */
const MAX_TIMEOUT_MS = 300_000;
/** SIGTERM 后强杀的宽限期（毫秒） */
const KILL_GRACE_MS = 3_000;
/** close 迟迟不来时，宽限期后再兜底 resolve 的延迟（毫秒） */
const BAIL_DELAY_MS = 1_000;
/** 落盘目录（相对项目根） */
const RESULT_DIR = path.join('.code-agent', 'tool-results');
/** 落盘文件保留数量（按 mtime 最近） */
const RESULT_KEEP_COUNT = 50;
/** 落盘文件保留天数 */
const RESULT_KEEP_DAYS = 7;

/** 子进程允许继承的环境变量 */
const ENV_ALLOW = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'TERM',
  'SHELL',
  'TMPDIR',
  'USER',
  'LOGNAME',
  'SSH_AUTH_SOCK',
] as const;

/** 参数 schema：唯一事实来源 */
const runCommandParams = Type.Object({
  command: Type.String({ minLength: 1, description: '要执行的 Shell 命令' }),
  cwd: Type.Optional(
    Type.String({ description: '工作目录，相对项目根目录。不填默认为项目根目录' }),
  ),
  timeout_ms: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_TIMEOUT_MS,
      description: `超时时间（毫秒），默认 ${DEFAULT_TIMEOUT_MS}，最大 ${MAX_TIMEOUT_MS}`,
    }),
  ),
});

export class RunCommandTool extends BaseTool<typeof runCommandParams> {
  name = 'run_command';
  description = `在项目目录内执行 Shell 命令并返回输出。适用于：运行测试、安装依赖、git 操作、构建项目等。
注意：
1. 每次执行相互独立，cd / export 等状态不会保留，需要用 cwd 参数或组合命令（如 "cd dir && cmd"）
2. 长时间运行的常驻进程（如 dev server）会在超时后被终止，请改用可退出的命令
3. 优先使用非交互式命令，避免需要用户输入的场景`;
  readonly parameters = runCommandParams;
  requiresConfirmation = true;
  readOnly = false;
  destructive = true;
  network = false;
  abortMode: 'race' | 'self' = 'race';
  maxResultSizeChars = 10_000;
  truncate: 'head' | 'tail' = 'tail';

  private pathGuard: PathGuard;

  constructor(projectPath: string) {
    super();
    this.pathGuard = new PathGuard(projectPath);
  }

  protected async run(
    params: Type.Static<typeof runCommandParams>,
    context: ToolContext,
  ): Promise<ToolResult> {
    const { command } = params;

    // 语义校验：trim 后空白（schema 的 minLength 不 trim）
    if (!command.trim()) {
      return this.error('command 参数不能为空');
    }

    // 灾难性命令直接拒绝，不执行
    const safety = checkCommandSafety(command);
    if (!safety.allowed) {
      return this.error(`命令被安全策略拒绝: ${safety.reason ?? '命中危险命令黑名单'}`);
    }

    const timeoutMs = params.timeout_ms ?? DEFAULT_TIMEOUT_MS;

    // 校验工作目录，防止 cd 逃逸出项目
    let cwd = this.pathGuard.getProjectRoot();
    if (params.cwd) {
      try {
        cwd = await this.pathGuard.resolveAndValidate(params.cwd);
      } catch (err) {
        return this.error(
          err instanceof PathGuardError
            ? err.message
            : `cwd 校验失败: ${(err as Error).message}`,
        );
      }
    }

    const signal = context.signal;
    if (signal?.aborted) {
      return {
        success: false,
        content: '',
        error: '命令执行被中断（未启动）',
        interrupted: true,
      };
    }

    const env = buildSafeEnv();
    const self = this;

    return new Promise<ToolResult>((resolve) => {
      let settled = false;
      let timedOut = false;
      let interrupted = false;
      /** 完整输出（最多 MAX_CAPTURE_CHARS） */
      let full = '';
      /** 始终保留的最后 MAX_OUTPUT_CHARS 字符 */
      let tail = '';
      /** 完整输出是否已超过采集上限 */
      let overflow = false;
      const timers = new Set<NodeJS.Timeout>();

      const child = spawn(command, {
        shell: true,
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });

      function later(fn: () => void, ms: number): void {
        const timer = setTimeout(() => {
          timers.delete(timer);
          fn();
        }, ms);
        timers.add(timer);
      }

      function finish(result: ToolResult): void {
        if (settled) return;
        settled = true;
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
        signal?.removeEventListener('abort', onAbort);
        resolve(result);
      }

      function interruptedResult(): ToolResult {
        return {
          success: false,
          content: '',
          error: '命令执行被中断（进程组已终止）',
          interrupted: true,
        };
      }

      function onAbort(): void {
        if (settled || interrupted) return;
        interrupted = true;
        killTree(child, 'SIGTERM');
        later(() => killTree(child, 'SIGKILL'), KILL_GRACE_MS);
        // close 迟迟不来时兜底 resolve，避免挂起
        later(() => finish(interruptedResult()), KILL_GRACE_MS + BAIL_DELAY_MS);
      }

      function append(chunk: Buffer): void {
        const text = chunk.toString();
        tail = (tail + text).slice(-MAX_OUTPUT_CHARS);
        if (overflow) return;
        full += text;
        if (full.length > MAX_CAPTURE_CHARS) {
          full = full.slice(0, MAX_CAPTURE_CHARS);
          overflow = true;
        }
      }

      async function finalize(
        code: number | null,
        closeSignal: NodeJS.Signals | null,
      ): Promise<void> {
        if (interrupted) {
          finish(interruptedResult());
          return;
        }

        const truncated = full.length > MAX_OUTPUT_CHARS;
        const savedPath = truncated ? await self.persistOutput(full, context) : undefined;

        // 落盘期间可能收到 abort
        if (interrupted) {
          finish(interruptedResult());
          return;
        }

        const exitInfo = timedOut
          ? `命令超时（${timeoutMs}ms），已被终止`
          : code !== null
            ? `退出码: ${code}`
            : `被信号终止: ${closeSignal}`;
        finish(
          self.success(self.formatOutput({ tail, truncated, savedPath, overflow, exitInfo })),
        );
      }

      child.stdout?.on('data', append);
      child.stderr?.on('data', append);

      signal?.addEventListener('abort', onAbort, { once: true });

      const timeoutTimer = setTimeout(() => {
        if (settled || timedOut || interrupted) return;
        timedOut = true;
        killTree(child, 'SIGTERM');
        later(() => killTree(child, 'SIGKILL'), KILL_GRACE_MS);
      }, timeoutMs);
      timers.add(timeoutTimer);

      child.on('error', (err) => {
        if (interrupted) {
          finish(interruptedResult());
          return;
        }
        // spawn 本身失败（如 shell 不存在等极端情况）
        finish(self.error(`命令执行失败: ${err.message}`));
      });

      child.on('close', (code, closeSignal) => {
        void finalize(code, closeSignal);
      });
    });
  }

  /**
   * 完整输出落盘
   *
   * 目录 `<projectRoot>/.code-agent/tool-results/`，文件 0600；
   * 失败只记 warn，不影响命令结果。返回相对项目根的路径。
   */
  private async persistOutput(output: string, context: ToolContext): Promise<string | undefined> {
    const root = this.pathGuard.getProjectRoot();
    const dir = path.join(root, RESULT_DIR);
    const rawId = context.toolCallId ?? randomUUID();
    const fileName = `${rawId.replace(/[^a-zA-Z0-9_-]/g, '') || randomUUID()}.log`;
    const filePath = path.join(dir, fileName);

    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await this.ensureGitignore(path.dirname(dir));
      await writeFile(filePath, output, { mode: 0o600 });
      await this.cleanupResults(dir, context);
      return path.relative(root, filePath);
    } catch (err) {
      context.logger?.warn('run_command 输出落盘失败', {
        error: (err as Error).message,
      });
      return undefined;
    }
  }

  /** `.code-agent/.gitignore` 内容为 `*\n`，已存在则跳过 */
  private async ensureGitignore(agentDir: string): Promise<void> {
    try {
      await writeFile(path.join(agentDir, '.gitignore'), '*\n', { flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }

  /** best-effort 清理：保留最近 50 个文件，并删除超过 7 天的文件 */
  private async cleanupResults(dir: string, context: ToolContext): Promise<void> {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      const files: Array<{ path: string; mtimeMs: number }> = [];

      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.log')) continue;
        const filePath = path.join(dir, entry.name);
        try {
          const info = await stat(filePath);
          files.push({ path: filePath, mtimeMs: info.mtimeMs });
        } catch {
          // 文件在扫描期间消失，忽略
        }
      }

      files.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const cutoff = Date.now() - RESULT_KEEP_DAYS * 24 * 60 * 60 * 1_000;
      const stale = files.filter(
        (file, index) => index >= RESULT_KEEP_COUNT || file.mtimeMs < cutoff,
      );
      await Promise.all(stale.map((file) => unlink(file.path).catch(() => {})));
    } catch (err) {
      context.logger?.warn('run_command 输出清理失败', {
        error: (err as Error).message,
      });
    }
  }

  /** 组装返回给 LLM 的输出：截断提示 → 尾部 → 退出信息（放最后） */
  private formatOutput(output: {
    tail: string;
    truncated: boolean;
    savedPath?: string;
    overflow: boolean;
    exitInfo: string;
  }): string {
    const parts: string[] = [];

    if (output.truncated) {
      const pathText = output.savedPath ? `；完整输出: ${output.savedPath}` : '';
      parts.push(`[输出超过 ${MAX_OUTPUT_CHARS} 字符，仅保留尾部${pathText}]`);
      if (output.overflow) {
        parts.push('完整输出超过 2MB，落盘内容已截断');
      }
    }

    parts.push(output.truncated ? '--- 输出（尾部）---' : '--- 输出 ---');
    parts.push(output.tail.trimEnd() || '（无输出）');
    parts.push(output.exitInfo);

    return parts.join('\n');
  }
}

/** 终止整个进程组（非 win32），失败或 win32 回退到直接杀子进程 */
function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // 进程组已不存在（ESRCH）或无权访问，回退到直接杀子进程
    }
  }
  try {
    child.kill(signal);
  } catch {
    // 进程已退出，忽略
  }
}

/** 构造子进程环境：只含白名单与 CODE_AGENT_ENV_ALLOW 补充项 */
function buildSafeEnv(): Record<string, string> {
  const names = new Set<string>(ENV_ALLOW);
  for (const raw of (process.env.CODE_AGENT_ENV_ALLOW ?? '').split(',')) {
    const name = raw.trim();
    if (name) names.add(name);
  }

  const env: Record<string, string> = {};
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}
