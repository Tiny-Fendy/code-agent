/**
 * RPC 服务契约（类型单源）
 *
 * - 服务端：`class XxxServiceImpl implements XxxService`，实现落后于契约时编译报错
 * - 客户端：`createRpcClient<MainServices>()`，调用侧签名与契约不一致时编译报错
 * - 取消不进契约：流的中断由句柄 abort() 统一承担（Router 内置保留方法 __stream.cancel）
 *
 * 序列化约束：契约参数与返回值只能是可结构化克隆类型（plain object / 基础类型），
 * 不允许函数、class 实例等。
 */

import type { AgentEvent, ChatSendResult } from '../agent-events/events.js';
import type { AppConfig, ConfigStatus, TestConnResult } from '../app-config/config.js';
import type { UserInputResponse } from '../capabilities/index.js';
import type { FileNode } from '../file/node.js';
import type { PermissionRules, PermissionToolInfo } from '../permissions/index.js';
import type {
  AgentMode,
  RollbackResult,
  RunDiff,
  RunTrace,
  SessionInfo,
  SessionId,
  SessionListResult,
  SessionTranscript,
} from '../session/index.js';
import type {
  VerificationConfig,
  VerificationSetup,
  VerificationSource,
} from '../verification/index.js';
import type { RpcStream } from '@code-agent/rpc/protocol';

// ---- 服务元定义 ----

/**
 * 服务定义基础接口：每个服务契约显式声明自己的注册名（单源事实）。
 *
 * - 编译期：字面量类型强制实现类与 MainServices 键对齐，写错即编译报错
 * - 运行时：Router.registerAll 直接读取该字段完成注册，不再从类名推导
 * - 客户端：RpcClient 类型映射已排除该字段，不出现在调用面
 */
export interface ServiceDef<N extends string> {
  readonly serviceName: N;
}

/** 服务名一致性检查：键 ≠ serviceName 时该键映射为含具体名称的错误提示字面量 */
export type ServiceNameMismatch<S> = {
  [K in keyof S & string]: S[K] extends { readonly serviceName: infer N }
    ? N extends K
      ? never
      : `键 "${K}" 与 serviceName "${N & string}" 不一致`
    : `服务 "${K}" 缺少 serviceName 字段`;
};

// ---- 服务契约 ----

export interface ConfigService extends ServiceDef<'config'> {
  get(): Promise<AppConfig>;
  set(config: AppConfig): Promise<void>;
  /** 读取配置存储状态（加密可用性 / apiKey 落盘形态），供设置页提示 */
  getStatus(): Promise<ConfigStatus>;
  testConnection(): Promise<TestConnResult>;
}

export interface ChatService extends ServiceDef<'chat'> {
  /**
   * 发送消息，返回 Agent 事件流句柄（流式方法）。
   * 事件流只含过程数据；终局结果 ChatSendResult（SendResult + 本轮证据）
   * 穷尽四个退出点，由句柄 onEnd 送达（业务失败如 LLM 上游错误也在结果的 llmFailed 中表达）。
   */
  send(message: string): RpcStream<AgentEvent, ChatSendResult>;
  /** 回传工具确认结果 */
  confirmTool(toolCallId: string, ok: boolean): Promise<void>;
  /** 回传 ask_user 的回答（selected 与 text 二选一，由内核回填为可读文本） */
  answerUserInput(toolCallId: string, response: UserInputResponse): Promise<void>;
  /** 读取当前会话信息（sessionId / 状态 / 固定作用域） */
  getSession(): Promise<SessionInfo>;
  /**
   * 重连恢复：收口渲染进程失联后遗留的轮次，返回恢复后的会话信息
   *
   * 渲染进程 reload 后旧流句柄已不存在，但主进程的轮次仍可能停在
   * running / awaiting_confirm；不恢复则后续 send 会一直命中 busy。
   */
  recover(): Promise<SessionInfo>;
  /** 历史列表；恢复失败信息随列表返回，渲染侧据此提示 */
  listSessions(): Promise<SessionListResult>;
  /** 读取指定会话的只读流水；不切换当前活动会话 */
  getTranscript(sessionId: SessionId): Promise<SessionTranscript>;
  /** 新建并切换到新会话 */
  createSession(): Promise<SessionInfo>;
  /**
   * 切换会话模式（plan / build）
   *
   * 仅空闲会话可切：运行中切换会让同一轮的工具表、提示词与已发出的工具调用互相矛盾。
   * 返回切换后的会话信息；忙或已关闭由宿主抛错（信封错误）。
   */
  setMode(mode: AgentMode): Promise<SessionInfo>;
  /**
   * 验证路径探测：已配置则返回落盘命令，否则返回按优先级排列的建议
   *
   * 只读：探测结果不写入 `.agent/`，也不执行任何命令。
   */
  getVerificationSetup(): Promise<VerificationSetup>;
  /**
   * 确认验证命令：由宿主写入工作区 `.agent/verification.json`
   *
   * `source` 记录建议来源（直接确认建议时透传，手工输入为 `manual`）；
   * 空命令或写入失败直接抛错，UI 保持未确认态可重试。
   */
  confirmVerification(command: string, source?: VerificationSource): Promise<VerificationConfig>;
  /**
   * 读取一轮的变更差异（只读）
   *
   * 基于 `Run.changeSet` 与写前快照计算：快照侧为变更前，工作区当前内容为变更后。
   * 无变更集（未开快照 / 没有成功写入）时返回空 `files`。
   */
  getRunDiff(sessionId: SessionId, runId: string): Promise<RunDiff>;
  /**
   * 回滚一轮的变更（写操作）
   *
   * `files` 缺省或为空表示全部回滚；只处理 `Run.changeSet.files` 内的路径。
   * 有写前快照的文件恢复原内容，新建文件删除；不存在的目标按已删除处理。
   */
  rollbackRun(sessionId: SessionId, runId: string, files?: string[]): Promise<RollbackResult>;
  /**
   * 读取一轮的运行轨迹（只读）
   *
   * 来源为 `runs/<runId>.trace.jsonl`；未终局且无 `end` 的 Run 返回
   * `status: 'crashed'` 与已有轨迹，供 UI 展示崩溃现场，不修改任何状态。
   * 缺失轨迹的旧 Run 返回空数组与 `status: 'missing'`。
   */
  getRunTrace(sessionId: SessionId, runId: string): Promise<RunTrace>;
}

export interface FileService extends ServiceDef<'file'> {
  openFolderDialog(): Promise<string | null>;
  getFileTree(projectPath: string): Promise<FileNode[]>;
  readFile(filePath: string): Promise<string>;
}

export interface PermissionsService extends ServiceDef<'permissions'> {
  /** 读取当前生效的工具名清单（deny 已优先，allow 中不含 deny 项） */
  get(): Promise<PermissionRules>;
  /**
   * 覆盖写入清单
   *
   * 宿主负责规范化（去空白 / 去重 / 排序 / deny 优先）与 `finish` / `ask_user` 保护。
   * 生效范围：确认与拒绝判定实时读取新规则；工具可见性是 Agent 构造时快照，
   * 需下一次 Agent 重建（新会话 / 恢复）才会变化。
   */
  set(rules: PermissionRules): Promise<void>;
  /** 可配置工具清单（内置工具元数据），设置页据此渲染勾选项 */
  getTools(): Promise<PermissionToolInfo[]>;
}

/** 聚合根：web 客户端与服务端注册共同的类型依据 */
export interface MainServices {
  config: ConfigService;
  chat: ChatService;
  file: FileService;
  permissions: PermissionsService;
}

// 编译期断言：MainServices 键必须与各服务 serviceName 字面量一致。
// 出现漂移时本行报错（错误提示字面量联合无法赋给 true），提示中含具体键名。
type ServiceNameCheck = ServiceNameMismatch<MainServices>[keyof MainServices & string] extends never
  ? true
  : never;
const _assertServiceNames: ServiceNameCheck = true;
void _assertServiceNames;
