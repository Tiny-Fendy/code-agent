/**
 * 载荷截断（electron-free，事件产生侧就地执行，spec F10）
 *
 * - 二进制（ArrayBuffer / TypedArray / Buffer）→ 占位描述，不 stringify
 * - 其余 JSON.stringify：序列化长度 ≤2048 时经 JSON 往返保留结构（面板可按 JSON 格式化，
 *   且纯数据仍可结构化克隆）；超长取前 2048 + `…[truncated]`
 * - stringify 抛错（循环引用等）→ `String(value)` 前 256 字符
 *
 * 在 preload 截断后再上报，控制 IPC 载荷体积（D3.3）。
 */

const MAX_LENGTH = 2048;
const FALLBACK_LENGTH = 256;

/** 二进制值的占位描述；非二进制返回 null */
function describeBinary(value: unknown): string | null {
  if (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer) {
    return `[Binary len=${value.byteLength}]`;
  }
  if (ArrayBuffer.isView(value)) {
    // 覆盖 TypedArray（含 Node Buffer，它是 Uint8Array 子类）与 DataView
    return `[TypedArray len=${(value as { byteLength: number }).byteLength}]`;
  }
  return null;
}

export function truncate(value: unknown): unknown {
  const binary = describeBinary(value);
  if (binary !== null) return binary;

  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    // 循环引用 / BigInt 等不可序列化值：退化为短字符串
    return String(value).slice(0, FALLBACK_LENGTH);
  }
  if (text.length > MAX_LENGTH) return `${text.slice(0, MAX_LENGTH)}…[truncated]`;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
