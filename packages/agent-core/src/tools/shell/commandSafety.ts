/**
 * 灾难性命令黑名单
 *
 * 只拦截「一旦执行就无法恢复」的已知模式，不承诺穷举：
 * - 递归强制删除根目录 / 家目录（rm -rf /、rm -rf ~、rm -rf $HOME 及其变体）
 * - mkfs 系列格式化
 * - dd 直接写入块设备（of=/dev/）
 * - fork bomb
 *
 * git push --force、git reset --hard 等常见但可能合法的命令不在此列，
 * 它们已有执行前确认弹窗兜底。
 */

export interface CommandSafetyResult {
  allowed: boolean;
  reason?: string;
}

/** rm 命令词（允许 /bin/rm 这类绝对路径） */
const RM_TOKEN = /^(?:\S*\/)?rm(?:\s|$)/i;

/** 以命令词开头的简单判定（允许绝对路径前缀） */
const MKFS_TOKEN = /^(?:\S*\/)?mkfs(?:\.[\w-]+)?(?:\s|$)/i;
const DD_TOKEN = /^(?:\S*\/)?dd(?:\s|$)/i;

/** command 前置修饰词，剥离后再判定命令词 */
const PREFIX_TOKEN = /^(?:sudo|command|env)\s+/i;

export function checkCommandSafety(command: string): CommandSafetyResult {
  // fork bomb 与空白无关：先去空白再做子串匹配
  if (command.replace(/\s+/g, '').includes(':(){:|:&};:')) {
    return deny('检测到 fork bomb 模式');
  }

  for (const rawSegment of command.split(/&&|\|\||[;|&\n]/)) {
    const segment = rawSegment.trim().replace(PREFIX_TOKEN, '');
    if (!segment) continue;

    if (isCatastrophicRm(segment)) {
      return deny('递归强制删除根目录或家目录（rm -rf /）');
    }
    if (MKFS_TOKEN.test(segment)) {
      return deny('磁盘格式化命令（mkfs）');
    }
    if (DD_TOKEN.test(segment) && /\bof=\/dev\//.test(segment)) {
      return deny('直接写入块设备（dd of=/dev/）');
    }
  }

  return { allowed: true };
}

function deny(reason: string): CommandSafetyResult {
  return { allowed: false, reason };
}

/** 是否命中「递归 + 强制 + 根/家目录」组合 */
function isCatastrophicRm(segment: string): boolean {
  if (!RM_TOKEN.test(segment)) return false;

  const args = segment
    .replace(RM_TOKEN, '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const flags = args.filter((arg) => arg.startsWith('-'));
  const targets = args.filter((arg) => !arg.startsWith('-'));

  const recursive = flags.some(
    (flag) => /^--recursive$/i.test(flag) || /^-[a-z]*r[a-z]*$/i.test(flag),
  );
  const force = flags.some((flag) => /^--force$/i.test(flag) || /^-[a-z]*f[a-z]*$/i.test(flag));

  return recursive && force && targets.some(isRootOrHome);
}

/** 目标是否指向根目录或家目录（容忍引号、结尾斜杠与 /* 变体） */
function isRootOrHome(token: string): boolean {
  const target = token.replace(/^['"]+|['"]+$/g, '').replace(/\/+$/, '');
  return (
    target === '' ||
    target === '/' ||
    target === '/*' ||
    target === '~' ||
    target === '~/*' ||
    target === '$HOME' ||
    target === '$HOME/*' ||
    target === '${HOME}' ||
    target === '${HOME}/*'
  );
}
