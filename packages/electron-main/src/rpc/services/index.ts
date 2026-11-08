/**
 * 服务组装根（Composition Root，见 design.md 第 9 节）：
 * 主进程唯一允许 new 服务的地方；依赖全部显式组装，禁止业务类内部 new 依赖。
 *
 * 注册收口（D12a）：registerAll 传入实例数组，注册名读取各实现类的 serviceName 字段
 * （契约 ServiceDef 显式声明，编译期与 MainServices 键对齐）；白名单不符启动即 throw。
 */

import type { Logger, MainServices } from '@code-agent/contracts';
import type { RpcRouter } from '@code-agent/rpc/main';
import { ChatServiceImpl } from './ChatServiceImpl';
import { ConfigServiceImpl } from './ConfigServiceImpl';
import { FileServiceImpl } from './FileServiceImpl';
import { SessionHost } from './SessionHost';
import { WorkspaceState } from './WorkspaceState';
import { JsonSessionStore } from '../../store/JsonSessionStore';
import { ElectronSecretCodec } from '../../store/ElectronSecretCodec';
import { JsonFileStore } from '../../store/JsonFileStore';
import { StoragePaths } from '../../store/StoragePaths';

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

  // 会话在启动时预热：send / getSession 因此可同步返回，忙锁由内核保证。
  // ChatServiceImpl 先构造以绑定 ask_user 端口，再 init 固化到会话 ports。
  // 存储使用 userData 下的 JSON 分区；init 会扫描并恢复最近一个未关闭会话。
  const store = new JsonSessionStore({ paths, fileStore });
  const sessionHost = new SessionHost({
    config: configService,
    project: workspace,
    logger,
    store,
  });
  const chatService = new ChatServiceImpl(sessionHost);
  await sessionHost.init();

  router.registerAll([
    configService,
    chatService,
    new FileServiceImpl(workspace),
  ]);
}
