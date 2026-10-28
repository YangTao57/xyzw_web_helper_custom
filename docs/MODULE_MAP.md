# 功能定位与回归入口

路径及测试组由 `maintenance/modules.json` 校验。该文件只供维护工具使用，不参与运行时任务注册。

| 功能 | 首先定位 | 共享层 / 注意事项 | 验证入口 |
|---|---|---|---|
| 批量日常页面与入口 | `src/views/BatchDailyTasks.vue`、`src/utils/batch/index.js` | 任务列表在 constants.js；页面仍有执行映射，不要只加一个按钮 | `pnpm test:unit` |
| 普通灯神手动挑战 | `src/utils/batch/tasksGenieChallenge.js`、`genieChallengePolicy.js`、`src/utils/batch/genieChallengePlan.js`、`src/components/Batch/GenieChallengeModal.vue` | 手动四国2/2/2/4；共享10次；默认受限首战；单步开始；跨国停止/未决保护；科技联动见genieTechnology.js；科技持久化恢复、基础科技重建101–108；genieWeapon.js只读玩具战力择优 | `pnpm test:unit`（genieChallenge、geniePlan、genieTechnology、genieWeapon、genieTransport） |
| 调度/自动周计划 | `src/utils/autoSchedule/weeklyPlan.js`、`planGenerator.js`、`scheduler.js` | 日常链顺序在 weeklyPlan.js；storage、锁、批次执行；盐场周任务保持取消；黑市下午怪异塔综合处理 | `pnpm test:schedule` |
| 盐场参与一次 | `src/utils/saltField/`、`src/utils/batch/tasksSaltOnce.js` | 目标/持久化、执行、会话、诊断分层；页面也有状态显示 | `pnpm test:salt` |
| 盐罐/挂机/错误与结果 | `src/utils/batch/bottleWorkflow.js`、`hangUpWorkflow.js`、`taskResult.js` | `dailyTaskRunner.js`、`batch/dailyErrorPolicy.js`、`pushPlusNotifier.js`；正常返回按命令/参数限定 | `pnpm test:unit` |
| 积分开箱 | `src/utils/batch/boxPointsRuntime.js`、`tasksItem.js` | 库存核验、有限循环、任务入口 | `pnpm test:boxes` |
| 梦境 | `src/utils/dreamTeam.js`、`dreamStatePolicy.js`、`batch/tasksDungeon.js` | 阵容、活动状态、重试边界；真实活动窗口单独验证 | `pnpm test:dream` |
| Token与连接 | `src/stores/tokenStore.ts`、`src/utils/xyzwWebSocket.js` | 通用通信改动影响多个业务；不要先改BON猜协议 | `pnpm test:unit` |
| 盐场地图页面 | `src/views/LegionWar.vue`、`src/utils/legionWar.js` | 与盐场“一次任务”入口区分；展示静态地图不是目标有效证据 | `pnpm test:salt` + 页面核验 |
| 构建/代理 | `vite.config.js`、`worker.js` | 本轮保持不变；build不等于真实代理可用 | `pnpm build` |
| 可选后端 | `render-backend/server.js` | 独立运行方式，不默认纳入浏览器单元测试 | 按后端实际部署单独验证 |

## 推荐检索范围

优先搜索上述入口、相关模块和 `test/*.test.js`。排除本地备份及历史目录。
需要逆向参考时，再读取 `source/`、`src/xyzw/`、`public/game/` 的明确文件。
不要因为文件名称相同而把 `patch_backups/` 内的旧代码当成当前源码。

## 现有专题文档

- `docs/salt-dynamic-evidence-20261024.md`：当前盐场目标核验改动和实测限制。
- `docs/salt-once-navigation-v2.md`：历史导航v2方案，静态目标推断已被v3收紧。
- `docs/salt-once.md`：一次任务的整体设计；与最新源码冲突时以当前代码和已核实证据为准。
- `PROJECT_INDEX_AND_CHANGELOG.txt`：历史修改索引；不据旧条目中的“未提交”判断当前HEAD。

- `docs/daily-normal-responses-20261025.md`：批量日常正常返回映射、扭蛋活动日与验证边界；回归 `test/dailyNormalResponses.test.js`。

- `docs/daily-bottle-order-20261026.md`：自动日常链领取前置、共享去重与实测边界；回归 `autoSchedule.test.js`、`autoScheduleRuntime.test.js`、`bottleConnectionFix.test.js`。

- `docs/genie-challenge-20261026.md`：普通灯神协议、真实只读验证、宠物支持范围和未验收事项。

- `docs/genie-challenge-20261027.md`：V2本地增量修复、实际战斗证据、受限首战及已知限制。

- `docs/genie-day-fix-20261027.md`：V2旧日期启动受阻修复，未来时间诊断与跨日回归。

- `docs/genie-four-nation-20261028.md`：当前四国配置、启动简化、真实跨日/跨国验证。
- `docs/genie-technology-analysis-20261028.md`：科技协议、职业编号、钻石成本及恢复要求，仅分析。
