# 系统设计文档

本目录实时记录 `@code-agent/electron-main` 包核心子系统的设计方案。

## 定位

- 记录**核心子系统的方案设计**：把子系统当作产品特性来写——目标、能力边界、关键设计决策，不贴代码实现细节
- 随设计演进持续更新，始终反映最新方案
- 不承载开发流程：待开发的需求/变更仍走 openspec 下的 changes/ 目录（spec / design / tasks / check）

## 收录原则

- 只记录核心子系统，不求大而全
- 每个子系统一个文档，文件名用 kebab-case（如 `rpc-server.md`）

## 当前收录

- [IPC / RPC 通信子系统](./rpc-communication.md)：单通道 dispatch、信封化错误、Unary / Streaming 交互模式、流的终局与取消、服务注册
- [持久化与存储子系统](./storage.md)：路径分区、原子写与备份轮转、会话存储、失败与恢复语义、单实例并发约束
- [权限子系统](./permissions.md)：工具名 allow / deny 清单、规范化口径、`ToolPolicy` 判定链路、可见性快照与 fail-closed
- [性能基线](./performance.md)：冷启动、事件转发延迟、长会话堆内存三项的口径、脚本与首次记录
- 窗口与生命周期管理 — 待记录

## 更新时机

设计定稿、或方案演进时，及时更新对应文档，保持文档始终反映最新设计。
