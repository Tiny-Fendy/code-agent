/**
 * 服务组装根（Composition Root，见 design.md 第 9 节）：
 * 主进程唯一允许 new 服务的地方；依赖全部显式组装，禁止业务类内部 new 依赖。
 *
 * 注册收口（D12a）：registerAll 传入实例数组，注册名读取各实现类的 serviceName 字段
 * （契约 ServiceDef 显式声明，编译期与 MainServices 键对齐）；白名单不符启动即 throw。
 */

import type { Logger, MainServices, PermissionToolInfo } from '@code-agent/contracts';
import type { RpcRouter } from '@code-agent/rpc/main';
import { ToolManager } from '@code-agent/agent-core';
import { ChatServiceImpl } from './ChatServiceImpl';
import { ConfigServiceImpl } from './ConfigServiceImpl';
import { FileServiceImpl } from './FileServiceImpl';
import { PermissionsServiceImpl } from './PermissionsServiceImpl';
import { PermissionsToolPolicy } from './PermissionsToolPolicy';
import { SessionHost } from './SessionHost';
import { WorkspaceState } from './WorkspaceState';
import { JsonSessionStore } from '../../store/JsonSessionStore';
import { ElectronSecretCodec } from '../../store/ElectronSecretCodec';
import { JsonFileStore } from '../../store/JsonFileStore';
import { StoragePaths } from '../../store/StoragePaths';
import { WorkspaceSnapshot, cleanupAllSnapshots } from '../../store/snapshot';
import { WorkspaceRunDiff } from '../../store/runDiff';
import { WorkspaceRollback } from '../../store/rollback';
import { RunTraceWriter, WorkspaceRunTrace, cleanupAllTraces } from '../../store/trace';
import { PROTECTED_TOOLS } from '../../store/permissionsSchema';
import { PreferencesStore } from '../../store/PreferencesStore';

export async function registerServices(
  router: RpcRouter<MainServices>,
  userDataPath: string,
  logger: Logger,
): Promise<void> {
  const workspace = new WorkspaceState();

  const paths = new StoragePaths(userDataPath);
  // 全部落盘消费者共享一个 JsonFileStore：同一实例内按路径串行化写入
  const fileStore = new JsonFileStore({
    onRecovered: ({ filePath }) => logger.warn('存储文件已从备份恢复', { filePath }),
  });

  const configService = new ConfigServiceImpl({
    paths,
    store: fileStore,
    codec: new ElectronSecretCodec(),
  });
  await configService.load(); // 预载缓存，供会话创建时同步取配置快照

  // 权限规则同样预载：工具可见性与确认判定都要同步读取
  //
  // 工具清单只用于设置页渲染，元数据与工作区无关：惰性建一个 ToolManager 读取名称与元信息，
  // 不参与任何执行；工作区切换不需要重建。
  let catalogManager: ToolManager | null = null;
  const toolCatalog = (): PermissionToolInfo[] => {
    catalogManager ??= new ToolManager(workspace.projectPath ?? process.cwd(), logger);
    const manager = catalogManager;
    return manager.getToolNames().map((name) => {
      const tool = manager.get(name);
      return {
        name,
        description: tool?.description ?? '',
        readOnly: tool?.readOnly ?? false,
        destructive: tool?.destructive ?? false,
        requiresConfirmation: tool?.requiresConfirmation ?? false,
        protectedTool: (PROTECTED_TOOLS as readonly string[]).includes(name),
      };
    });
  };
  const permissionsService = new PermissionsServiceImpl({
    paths,
    store: fileStore,
    logger,
    toolCatalog,
  });
  await permissionsService.load();
  // 策略读缓存：保存后确认/拒绝判定实时生效；可见性随下一次 Agent 重建
  const toolPolicy = new PermissionsToolPolicy(() => permissionsService.getCached());

  // 界面偏好：只影响「新建会话的初始模式」，与 config（模型/凭据）分区存放
  const preferencesStore = new PreferencesStore({ paths, files: fileStore, logger });
  await preferencesStore.load();

  // 会话在启动时预热：send / getSession 因此可同步返回，忙锁由内核保证。
  // ChatServiceImpl 先构造以绑定 ask_user 端口，再 init 固化到会话 ports。
  // 存储使用 userData 下的 JSON 分区；init 会扫描并恢复最近一个未关闭会话。
  const store = new JsonSessionStore({ paths, fileStore });
  // 启动补清理：异常退出可能留下超出保留窗口的快照 / 轨迹
  await cleanupAllSnapshots(paths, logger);
  await cleanupAllTraces(paths, logger);
  // 轨迹写入与读取共用同一分区；写入按 Run 文件串行追加
  const traceWriter = new RunTraceWriter({ paths, logger });
  const sessionHost = new SessionHost({
    config: configService,
    project: workspace,
    logger,
    store,
    // 快照按工作区构造：写入前备份，落盘位置与保留策略由宿主决定
    snapshot: (workspacePath) => new WorkspaceSnapshot({ paths, workspace: workspacePath, logger }),
    // 差异读取按工作区构造：快照侧为变更前，工作区当前为变更后
    runDiff: (workspacePath) => new WorkspaceRunDiff({ paths, workspace: workspacePath, logger }),
    // 回滚按工作区构造：以 changeSet 为边界，恢复快照或删除新建文件
    rollback: (workspacePath) => new WorkspaceRollback({ paths, workspace: workspacePath, logger }),
    // 轨迹：内核投影，宿主落盘；读取时按「无终局 + 无 end」推导崩溃
    traceSink: traceWriter,
    runTrace: new WorkspaceRunTrace({ paths, logger, fileStore }),
    // 权限：permissions.json 的 allow / deny 清单翻译成内核三态判定
    toolPolicy,
    // 偏好：新建会话沿用上次切换的模式；切换成功后回写偏好
    defaultMode: () => preferencesStore.getCached().defaultMode,
    onModeChanged: (mode) => {
      void preferencesStore.setDefaultMode(mode);
    },
  });
  const chatService = new ChatServiceImpl(sessionHost);
  await sessionHost.init();

  router.registerAll([
    configService,
    chatService,
    new FileServiceImpl(workspace),
    permissionsService,
  ]);
}
