# 盐场测试（Salt Test）：独立模块说明与协议核验状态

- 基线仓库：`yt3238642935-afk/xyzw_web_helper_custom`
- 基线提交：`1ecd74d9343bcd155b217ae439664ac1d3ba47ca`（`main`）
- 诊断版本：`SALT_TEST_V4_20261127`
- 独立存储：`localStorage['xyzw_salt_test_v1']` + IndexedDB `xyzw-salt-test-state-v1` / `xyzw-salt-test-diagnostics-v1`

## 与原「盐场参与一次」的完全隔离

- 原「批量日常 → 副本 → 盐场参与一次」入口、`SaltOnceRunner`、`runSaltBatch`、`xyzw_salt_once_v1`、`xyzw-salt-diagnostics-v1` 与既有测试保持**零改动**。
- 新增独立入口「批量日常 → 副本 → 盐场测试」并同步接入自建定时任务列表与执行映射（`batchSaltTest`，不加入自动周计划）、独立状态卡片、独立停止按钮 `stopSaltTest` 与独立诊断面板 `SaltTestDiagnosticsPanel`。
- 启动时同时申请 `xyzw-salt-test-batch-v1` 与 `xyzw-salt-once-batch-v1` 跨标签锁，防止两模块同时操作同一战场中的同一角色；停止「盐场测试」不会中断原模块。

## 模块文件清单

| 文件 | 职责 |
|---|---|
| `src/utils/saltTest/model.js` | 状态枚举、冷却硬约束（默认 6s / 最低 5s）、扩展快照合并、HP 读取、中立据点驻守失败关闭检查、角色死亡判定与 `xyzw_salt_test_v1` 持久化 |
| `src/utils/saltTest/session.js` | `SaltTestClient`（注册 `war_speedup` 等 7 条盐场命令、严格 `seq/resp` 关联、超时清队列）与 `openSaltTestSession` |
| `src/utils/saltTest/accelerator.js` | 行军加速控制（`war_speedup({ battlefieldId, marchId })`，单次行军最多加速 1 次、剩余 <=10s 不加速、缺字段失败关闭、加速后 60s 开始到达核验） |
| `src/utils/saltTest/coordinator.js` | 按 `battlefieldId + legionID` 多军团独立分组、同军团单目标集火协作、跨军团中立据点冲突检测与避让 |
| `src/utils/saltTest/runner.js` | 连续攻击与自动占领状态机（攻击意图先落盘、HP 实读核验、HP 归零停攻转 `occupation_pending`、归属确认后切下一目标、角色死亡立即停号） |
| `src/utils/saltTest/diagnostics.js` | 独立诊断记录器（行军/攻击/占领/角色四类事件、脱敏 JSON 导出、保留最近 5 批） |
| `src/utils/batch/tasksSaltTest.js` | 批量任务入口、连接槽位管理与跨模块互斥 |
| `src/components/Batch/SaltTestDiagnosticsPanel.vue` | 独立历史记录列表与诊断 JSON 导出组件 |

## 协议证据与尚未实战验证事项

### 已被源码或实操日志证实
1. 现有基础盐场命令：`war_enterbattlefield`、`war_getbattlefieldinfo`、`war_teamsetbattleteam`、`war_setbattleteam`、`war_startmarch`、`war_startattackbuilding`、`war_ping`。
2. 2026-11-14 实操抓包（`server-monitor-main-1794658322542.json`）证实：
   - 加速命令为 `war_speedup`，请求体为 `{ battlefieldId, marchId }`；
   - 同账号对同一据点可连续发送 `war_startattackbuilding`，实测相邻间隔为 5.046s–5.495s。

### 仍需活动期实战验证
1. `war_startmarchresp` 与 `battlefield.marches` 中 `marchId` 及剩余时间的精确服务端字段名（当前已做兼容解析，缺失时失败关闭并落盘原始键名至诊断 JSON）。
2. 中立据点出现他团玩家时，`buildingData[id]` 是否附带 `memberV2`/`battleQueue` 等字段，以及 `war_getbattlefieldinfo` 是否始终下发完整 `roles`（当前缺失可验证信息时默认失败关闭）。
3. 连续攻击后 `hP` 归零与 `belongsLegionId`/`seizeTime`/`protectTime` 更新的实际延迟。
4. 角色 `state === 'over'` 与 `d` 计数的边界刷新时点（当前要求结合 `d` 增长并排除战场结束，避免误判）。
5. 离线测试通过**不代表**真实游戏服务器实战验证通过；首次活动期建议先以单个测试账号小范围核验并导出诊断 JSON。

## V2 协同与核验加固（2026-11-26）

- 攻击后增加结算短轮询（最多 3 次 × 800ms），缺失 HP 失败关闭，连续 2 轮无扣血自动停攻防空转。
- 加速后核对剩余时间是否缩短，未缩短则保守回退 120s 到达检查（不重发加速）；计时以 `acceleratedAt + 60s` 为基准；刷新恢复时若未尝试加速允许受控补加速一次。
- 军团内增加目标级发攻门闩（防残血并发溢出）、错峰轮攻与冷却期释放连接槽位（防止 `maxActive` 饿死）；到达后若中立据点被他团驻守支持自动重选安全据点。

## V3 高分优先、跨跳加速与冻结加固（2026-11-27）

- **高分优先与最多跨 2 跳**：新增独立导航 `saltTestNavigationPlan`，按 `核心(120分) > 100分 > 80分 > 50分 > 30分` 排序，同分值优先 1 跳近距离，开局全 30 分时启用朝向高分据点的跳板前瞻；允许己方大本营（`type=4`）通行，并限制最多跨 2 跳行军。
- **严格加速核验与跨 2 跳双次加速**：扣除自然时间流逝后要求净缩减 >= 3000ms 才判加速成功，无法读取加速后剩余时间时保守回退；1 跳最多加速 1 次，2 跳最多连续加速 2 次（间隔 3 秒），并按跳数/真实剩余时间自适应行军等待。
- **军团目标级待核验冻结与刷新回填**：`attack_unknown` 或轮询未观测到结算变化时，在协调器侧冻结目标阻止队友盲攻；页面刷新后自动回填 `currentTarget`、`targetClaims`、待核验冻结与已占领记录；诊断版本号同步为 `SALT_TEST_V3_20261127`。

## V4 冻结持久化、结算归因与第一阶段容错加固（2026-11-27）

- **冻结状态与拦截表持久化恢复（P0-2）**：`frozenTarget` 落盘并在 `restoreRoleRecord()` 中完整恢复（含 `blocked` 态连续无扣血冻结与 `blockedTargets`），刷新后不再丢失军团冻结。
- **未观测到结算变化立即全军团冻结（P0-3）**：区分“已落地（`aB` 增长）但 HP 未降（保护期/免疫）”与“完全无变化（延迟结算）”；后者保留 `pendingAttack` 并直接全军团冻结，原账号与队友均不再续攻。
- **个人计数优先归因（P1-4）**：`reconcilePendingAttack()` 优先依据本角色 `aB`/`d` 变化或己方占领确认结算，避免他人造成 HP 下降时误判本号已结算。
- **寻路与容错细节（P1-6/P1-7/P2-2/P2-3）**：同跳数 30 分跳板前瞻优先于道路步数；第一阶段行军明确被拒时在当批自动尝试下一候选；`belongsLegionId === 0` 保守纳入中立驻守核验；`explainSaltTestNavigation()` 切换至 `saltTestNavigationPlan()`；诊断版本同步为 `SALT_TEST_V4_20261127`。
