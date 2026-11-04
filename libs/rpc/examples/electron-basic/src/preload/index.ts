import { exposeRpcTransport } from '@code-agent/rpc/preload';

// 只暴露哑管道：invoke / onStream，新增服务方法时本文件零改动
exposeRpcTransport();
