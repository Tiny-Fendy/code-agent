# 文档入口

> 本目录按用途与生命周期分层。除本文件外，不再向 `docs/` 根添加文档。

## 目录职责

| 目录 | 用途 | 生命周期 |
|------|------|----------|
| `docs/blueprint/` | 长期方向：v1 蓝图与 v2 架构方向 | 长期维护，目标层权威 |
| `docs/engineering/` | 工程规范：工程基线、安全编码规范 | 长期维护，反映当前硬约束 |
| `docs/planning/` | 有时效的计划与流程：交付分期、二期规划与缺口、变更管理机制 | 随计划推进更新；过期后归档 |
| `docs/archive/phase1/` | 一期归档：PRD、技术设计 | **只读，不修改** |

## 权威层级

1. [目标蓝图](./blueprint/agent-v1-blueprint.md)：做什么、为什么做、v1 的验收基准。
2. [v2 架构方向](./blueprint/agent-v2-architecture.md)：内核 / 会话 / 应用的层次边界，方向已定、v1 不实施。
3. [交付分期](./planning/v1-delivery-plan.md)：何时做、什么顺序、每期的交付与结束判定。
4. [工程基线](./engineering/engineering-baseline.md)：做到什么程度算合格、硬约束。
5. [变更管理机制](./planning/change-management.md)：偏离方案时改哪一层、留什么记录、如何复审。

同级冲突时改下位文档；改上位文档必须留变更记录。安全要求见 [安全编码规范](./engineering/security-guidelines.md)，其优先级高于功能与进度。

## 结构视图（参考，非权威）

- [agent-core 结构 UML](./blueprint/agent-core-uml.md)：包内分层、类关系、关键时序与 Session 状态机，随代码演进同步更新。

## 归档与历史档案

- `docs/archive/phase1/` 是**一期交付时的历史快照**，只读不改；后续代码演进不回填该目录，也不在其中补记新决策。
- 它不同于 `packages/*/openspec/changes/`：后者是单次需求的立项与验收历史，已完成的需求包不随后续代码更新；子系统当前事实始终以 `packages/*/openspec/systems/` 为准。
- 变更管理机制产生的 `change.md` 是临时过程记录，合并进 `systems/` 后删除；它也不写入 `docs/archive/`。
- 历史规划（如 [二期大纲](./planning/phase2-outline.md)）同样不追更已完成内容，其状态以 [交付分期](./planning/v1-delivery-plan.md) 与代码为准。
