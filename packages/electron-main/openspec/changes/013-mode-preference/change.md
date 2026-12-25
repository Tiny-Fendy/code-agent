# 013 记住上次模式（应用偏好）

> 状态：**已完成（2026-12-25）**。来源：[012 change](../012-plan-build-and-todo/change.md) §5 遗留「记住上次模式」。

## 1. 范围

只做一件事：新建会话沿用上次切换到的模式（plan / build）。

不做（明确划给后续独立阶段）：

- 命令级规则 DSL（与安全防护增强同属权限体系的大改，见 012 §5 与交付计划 §10）；
- 预算 / 成本控制、执行边界统一（安全与成本是独立的大方面，需要专门阶段整体规划）。

## 2. 设计决策

| # | 决策 | 理由 |
| --- | --- | --- |
| D-13.1 | 新增 `preferences.json`，不塞进 `config.json` | `config.json` 是连接与模型配置（含密钥、有确认 UI），偏好是界面级"下次从哪里开始"；混在一起会让"改模型"和"切模式"共用同一条写路径与失败语义 |
| D-13.2 | 只存 `defaultMode`，不存其他会话状态 | 模式本身仍是**会话状态**（`meta.json`，可中途切换）；偏好只决定新会话的初始值，两者语义分开 |
| D-13.3 | 不存在独立 RPC | 切模式已经走 `chat.setMode`，宿主在成功后顺手回写偏好即可；多开一条 `preferences.set` 等于给一个内部偏好造公共 API |
| D-13.4 | 读失败 / 未知值回落 `build` 并告警 | 偏好只影响新会话初始值，不值得因坏文件阻断启动（与权限清单同一取舍） |
| D-13.5 | 先改缓存再落盘，落盘失败只告警 | 本次运行内行为正确优先；偏好丢失的代价是"下次回到 build"，可接受 |

## 3. 任务

- [x] 11.1 偏好存储：`PreferencesStore` + `StoragePaths.preferencesFile()` + 单测（7 例）
- [x] 11.2 宿主接线：`SessionHostDeps.defaultMode` / `onModeChanged`，新建会话传 `mode`，切模式成功回写；单测（3 例）
- [x] 11.3 文档：`storage.md` 布局、`session.md` §3.3 新建语义、`electron-main/Agent.md`、012 §5 状态

## 4. 实现结果

- `store/PreferencesStore.ts`：`load()` / `getCached()` / `setDefaultMode()`；落盘 `{ version: 1, defaultMode }`。
- `SessionHost`：`createFromSnapshot` 注入偏好模式；`setMode` 成功后 `deps.onModeChanged(mode)`。
  组合根把两者接到 `PreferencesStore`，因此界面上切一次模式，下次新建会话即延续。
- 测试 10 例：偏好 7（缺省 / 往返 / 版本号 / 未知值 / 损坏告警 / 幂等不重写 / 缓存副本隔离），
  宿主 3（切模式通知、新建沿用偏好、未注入不传 mode）。
- 验证：`pnpm check` 全绿，1011 项（electron-main 281，其余不变）。

## 5. 遗留

无。命令级规则 DSL 与安全 / 成本相关项不在本 change 范围内。
