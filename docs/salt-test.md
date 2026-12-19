# 盐场测试 V8

运行入口为「批量日常 → 副本 → 盐场测试」，自建定时任务调用同一个 `batchSaltTest`。V8 初版基线为 main `8d77a16249e84ec9eeef4d79dab02c72b8d01f42`，诊断版本为 `SALT_TEST_V8_20261207`。原「盐场参与一次」与本入口共用跨标签互斥锁。自动周计划沿用已取消盐场的配置。

## 12 月 19 日 P4 分时加速和就近选点

当前 `patchVersion` 为 `SALT_TEST_V8_20261219_P4`，`sourceBaseline` 为 `19e4dd58ca19556b3efc35ff280456853ac523d4`。手动和自建定时默认每号每批最多处理 15 个据点。纯观察按原规则计入处理数，不计为个人命中。无安全目标、本人死亡、战场结束或待核验等仍可提前停止。主连接超时、并发设置及自动周计划保持原状。

| 北京时间，以每一程保存行军意图为准 | 一跳和两跳的加速上限 | 最后一次确认加速有效后的复查下限 | 新目标顺序 |
| --- | --- | --- | --- |
| 20:10 前 | 2 次 | 45 秒 | 沿用类型优先及原有跳板判断 |
| 20:10 起 | 1 次 | 55 秒 | 中立空点优先，无可用中立点才选无人驻守的敌方点 |

在两跳内从本人当前位置寻路。后段对每一类候选先比跳数，再比道路步数，完全相同才按同团已分配人数均衡选择。类型和 `point` 不参与后段排序。中立指归属为 -1 或 0。空点允许同团协作，外团驻守、成员身份或驻守信息无法核验时不选。本人图与同团共享图同时认可才出发，攻击前重新检查。前段已出发的账号在后段同样复核驻守。

已发出的行军按 `marchPhase` 保持预算，跨时段或掉线重连不重置。升级前无该字段的在途记录沿用按跳数限次和 60 秒下限。有效加速后的复查取时段下限和服务端剩余时间中的较大值。未确认有效时保留原有防重发与保守等待。排队或进场可能继续增加实际等待。到达仍须核验本人空闲及目标坐标。

用 12 月 19 日 P3 日志中 75 次出发前的个人地图分别复算，前段 45 次、后段 30 次，后段均可选中立点。按这些出发时间和原路线，合计加速次数上限由 90 变为 120。该计算没有推演出发时刻、战况和后续据点变化。另用合成地图验证敌方空点兜底、外团到达拦截和 15 号共用 5 槽的跨时段轮换。P4 尚无实服结果。

## 12 月 12 日 P3 首次命中与结束核验

当时 `patchVersion` 为 `SALT_TEST_V8_20261212_P3`，`sourceBaseline` 为 `cb82d80a9130ae32a9d95c272a386c0fa2b5f18c`。手动批次与自建定时沿用同一执行器。安装和恢复见 [项目维护流程](MAINTENANCE.md)。

- 同一批、战场和军团内，已命中的账号若已打过当前点，或剩余 HP 不多于该点活跃分配人数，会查看有没有已确认行军且 12 秒内到复查时间的同点零命中队友。满足条件时每人每点最多主动让位一次，释放连接后等 12 秒，不预留 HP。到达复查时间只用于调度。重连后按本人独立证据复核角色、军团、位置、存活、归属、驻守和 HP。
- 同组仍在执行的账号均已命中，且没有排队的未决、零命中或已等满 12 秒的账号时，当前连接最多额外保留一次。续攻另要求没有命中更少的排队者、剩余冷却不足 2 秒。个人冷却、全局连接数和按 HP 预留均不变。
- 只有首次主连接连续三次超时且每次都未查询盐场入口时，故障号单独失败。成功登记者仍需完成逐人身份核验、持久化记录恢复和首次分配。身份不明、混合失败及无法核实完整地图时保持原拦截。
- 同点冻结时保留原发起人的攻击意图。无本人未决的队友显示 `teammate_frozen`，在旧点无在途及占领待确认、本人空闲且已到点、个人和公共视图均有合法候选且有剩余名额时允许受限改选，改选前旧点计入处理上限。无候选时原地暂停。兼容回滚，浏览器中此类队友仍使用已有的 `teammate_pending` 状态，重进后以本人回读和真实冻结记录为准。
- 本批 `batchHitTargetCount` 按个人已确认的新命中据点去重，`batchObserveOnlyCount` 只计本批无发攻且未核销旧攻击的已确认己方占领点。旧未决补核、发攻无命中、冻结后离开等情形单独处理，两个数字之和未必等于 `batchHandledCount`。不因纯观察追加第 6 个目标。
- 结束、停止或失败时另查本人攻击、占领、冻结、行军及加速未决。未决保留 `verificationRequired`，已经停止的账号保留停止状态，其余按本批命中证据显示部分完成或警告。只有队友被冻结时不会要求本人核销队友请求。

| 事件 | 用途 |
| --- | --- |
| `allocation.discovery.isolated` | 单独记录进场前连接超时的账号及次数 |
| `account.slot.acquired`、`account.connect.ready` | 分开统计等待连接的 `queueMs`、取槽到进场完成的 `entryMs`，总耗时见 `totalMs` |
| `occupation.firstHit.yield`、`account.slot.reused` | 核对首次命中让位及额外保留一次连接的原因，交接次数以 `account.slot.yield` 为准 |
| `occupation.teammate.frozen`、`occupation.teammate.reselect` | 区分队友被阻塞和已经开始改选，实际行军另对照行军意图与回执 |
| `account.batch.finished`、`results` | 查看 `pendingKind`、个人命中点、纯观察点及最终核验标志。仅有回执不能作为命中 |

离线验证采用虚拟时钟和合成快照，首点预置本人已到达。15 个号、3 槽、连续五个 3 HP 据点，每隔 5 秒依次进入执行队列时，P2 为 6 个号命中，P3 为 15 个号命中。间隔 10 秒时 P3 为 13 个号命中。真实进场开销及策略效果见 [TODO-025](TODO.md#todo-025)。

## P2 连接轮换与个人结果（历史基线）

此前补丁为 `SALT_TEST_V8_20261212_P2`，增量输入为 main `d67c72af030556c8185cfaa370483e7adfb585bc`。安装与恢复见 [项目维护流程](MAINTENANCE.md)。诊断格式仍为 V8，核对导出中的 `patchVersion` 和 `sourceBaseline`。

- 全部首次分配保存后，恢复任务先进入执行队列，新分配沿用洗牌后的分配顺序。连接槽受原 `maxActive` 限制。未决优先，其次按入队次序处理已等满 12 秒的请求，再优先处理已到复查时刻且本批零命中的角色。其余以本批命中少、当前点命中少、先入队为序。复查时刻只影响排队，实际到达由本人快照确认。
- 个人结算落盘并释放攻击许可后，若还有人排队，先释放连接再等待剩余冷却。冷却已经结束时也轮换。继续选点前再检查一次排队情况。无人等待时沿用原短冷却处理。仍在核验攻击、加速、行军意图或占领，以及目标被冻结时，不触发主动轮换。
- 重连后重新核对本人、军团、战场和存活状态，只有目标一致、到点空闲、归属和 HP 许可仍满足时才续攻。轮换不清空未决，不重置轮数。到点状态异常时暂停，保留原行军记录。
- `occupied` 保存据点进度。只有本批新发攻的个人命中才能使占领终态显示完成。旧攻击核销、发攻未命中、纯观察占领分别提示。死亡、未决、受阻或停止保留各自终态。观察己方占领也消耗处理目标名额，默认每号最多 5 个。计数仅用于本次运行，刷新后按新批次重新统计。

| 诊断项 | 如何核对 |
| --- | --- |
| `account.slot.acquired`、`account.slot.yield` | 对比 `queueMs`、`active`、`waiting`，查看交接原因 `settled` 或 `next-target` 和剩余 `cooldownMs`。交接只记录主动释放，不含每次正常关闭。 |
| `account.batch.finished`、`results` | `batchRequestCount` 是发攻尝试，`batchHitCount` 是本批新命中，`batchRecoveredHits` 是旧攻击补核命中。回执单看 `occupation.attack.accepted`，本人结算看 `occupation.attack.settled`。登记阶段已停止的账号以最终结果为准。 |
| 目标进度 | `batchObservedCount` 记录队友占领观察事件，可能包含本人此前打过的点。`batchHandledCount` 统计处理过的点，`batchOccupiedCount` 记录本批新增记账，`batchYieldCount` 记录主动交接次数。军团占领仍按目标去重。 |

离线验证采用虚拟时钟和合成回包。单点 30 HP 分别模拟 5 秒与 6.1 秒结算，15 号共用 3 槽，各号均结算 2 次。五轮场景从首点开始，后续错峰，末轮分为三个目标。280 次命中分布为每号 18～19 次。真实重连延时、其他成员参战或剩余 HP 不足均可改变分布。活动验收见 [TODO-025](TODO.md#todo-025)。

## 正常流程与中断恢复

| 阶段 | 发送条件与恢复方式 |
| --- | --- |
| 进场、布阵 | 每次只读进场最多尝试 3 次，进场失败与业务重试分开计数。按战场和角色核对身份，识别已结束的战场后停止。布阵、行军和攻击先记录意图。 |
| 寻路 | 按本人位置选择最多两跳的动态目标。前段按据点类型 6、5、3、2、1 排序，后段按归属和距离排序，选择诊断分别记录类型权重与实时地图字段 `point`。队友可以集火同一点，每人的路径、跳数及加速预算单独核算。服务端明确拒绝的行军目标只在本批排除。改选前重新读取本人位置与状态。已布阵后暂时繁忙时最多观察 15 秒，仍未确认空闲则以 `idle_pending` 暂停。 |
| 中立点及后段敌方点的驻守 | `memberV2` 的键可为角色 ID，值可为时间戳。按角色表确定军团，再用同地块角色交叉核对。发现他团或归属未知的成员时停止。空对象表示已返回空集合，显式 null 或缺少必要信息保留未知。 |
| 同团队友交战 | 核验驻守名单及所有同格活跃角色。完整本人快照中，交战角色均为已登记驻守的同团成员时，可以只读等候真人队友。多条队列须有足够交战角色佐证；选点时跳过证据不足的候选；到点后遇到暂时不可核验的占用则进入观察。已确认外团驻守会拦截该点。同点交战者全部具备当前本地许可且驻守与完整位置证据一致时，可在剩余 HP 容量内继续发攻。等待者释放连接。多名账号遇到真人或未知占用时共用一个观察者，以 2、4、8 秒退避，累计有效采样间隔满 30 秒且 HP 无进展则保留目标。 |
| 加速 | 核对本人的行军 ID、目的地及其剩余时间，剩余超过 10 秒才允许请求。P4 新行军按出发时段限次。发出前记录本次行军、尝试次数、时刻及时间基准。扣除自然流逝后净缩时至少 3 秒才确认效果，第二次须距已确认的第一次至少 3 秒。V4 缺少足够基准的未决请求保守等待到达。 |
| 到达、攻击 | 本人处于空闲且位于目标，重读据点及驻守后再发攻。个人默认冷却 6 秒，硬下限 5 秒。每个角色一笔在途，每个据点的许可总数受该点当前已确认 HP 限制。结算每隔约 1 秒只读核验，轮询窗口 15 秒，单次网络读取另有超时。本人刨地计数增长且回到空闲才记个人命中。公共 HP 变化单独记录。 |
| 冻结、死亡 | 发攻结果或后续读取不明时保留原角色与轮次的意图，队友避开对应目标。重新开批时也加载同战场未选账号的记录。本人死亡计数增长并处于 over 时停止该号，核验后释放其冻结。连续两轮个人已结算但 HP 未降时暂停该点。 |
| 占领与汇总 | HP 归零即停攻。己方归属确认后记一次，原敌方、0 或未更新时保留待确认，新第三方接手后可换点。本人历史和本批新增分别显示，同一军团的同点成果在批次汇总中去重。无目标、达到轮数上限、死亡、停止和战场结束各有终态。 |

## 首次分配与并发

`runSaltTestBatch` 逐号登记，复用 V7 布阵并核验空闲位置，然后关闭连接。已在行军、攻击或待确认占领的账号按原意图恢复。未能识别战场或军团的账号会推迟本批新的首次行军。已知作用域内登记失败时只推迟对应组。完整图缺少组内待分配角色、大本营冲突或位置不符时暂停相应分配。

`updateShared` 按 `battlefieldId + legionId` 接受经过身份核验的完整读回包。跨连接按发起读取的全局次序拒收倒序图，有可比的数值服务器版本时同时拒收较旧版本。连接自己的 `revision` 只用于本连接。公共视图记录道路与据点、归属、原始 `point`、位置、驻守及行军信息。个人计数及死亡由角色的服务器证据核验。一个目标的许可、冻结、占领待确认均可独立于其他目标。

`allocateInitial` 对同一份公共快照从各角色的位置执行道路 BFS。前段比较类型权重、据点跳数、类型 1 的前瞻权重及数量、道路距离和归属。后段按中立优先、就近和同团均衡排序，执行前会重新核对尚未发出的分配。`point` 仅供诊断。最高优先级并列时，对账号实施 Fisher–Yates 洗牌；对并列候选中负载最低的一组随机择一。全部分配落盘后才进入执行。`initialTargetAssignment` 保存候选、权重键、选中点、批号和发送时刻。首次请求超时恢复原意图，确认拒绝或目标已证实失效才可受限改选。后续每号保留自己的目标，切点再次核验本人空闲和可达路线。

`tryAcquireAttackPermit` 同步预留每个目标的剩余 HP，1 HP 最多一笔，0 HP 或未知 HP 暂停发攻。容量不足时按目标 FIFO 释放连接等待，新连接重新核验本人和目标。收到超时或不明回执即冻结此点，已发出的同伴独立结算。每个未决由原角色单独核销。V8 并发攻击或断线留下的意图即使先看到队友已占领，也继续等本人计数与终态。本人命中要求本人 `aB` 增长并回到空闲，公共归属确认只用于占领。多名角色观察到同一次占领时只登记一次。

### 12 月 7 日 P1 增量修复

当 A 的发攻超时、B 的发攻仍在结算时，无未决请求的 C 释放连接等待。确认己方占领后，C 核实本人仍存活且已到点，释放认领，按本批目标上限继续选点。C 观察到的占领不增加个人攻击次数或军团占领次数。A 的未决继续按 A 的角色证据核验。如果其他在途请求均已结束、归属仍未确认，原点继续禁攻。

在同一批次、战场及军团内，`updateShared` 保存已接收过的最高数值版本。完整图显式返回 `null` 或省略以前存在的据点都会留下删除标记。无版本或同版本的完整图仍能更新其他据点，但只有读序靠后且数值版本严格递增的图可以重建已删除的点。此前一直没有数值版本时，首个数值版本只建立比较基准。占领核验使用已接受的建筑状态，个人计数仍取自角色回包。

### V8 核心函数与回归

| 源码 | 核心函数与责任 |
| --- | --- |
| `src/utils/saltTest/model.js` | `saltTestNavigationPlan` 与 `targetPriorityKey / compareTargetPriority` 共用排序，`shuffled / chooseBalanced` 实现可注入随机源的同级分配。`publicBattlefieldView` 复制战场公共字段，`firstMarchStarted` 识别旧执行证据。 |
| `src/utils/saltTest/session.js` | `openSaltTestSession` 通过 `fullView` 的身份与结构校验后生成带读请求次序的 `fullObservation`，推送与其他账号迟到回执不会成为新的完整共享帧。 |
| `src/utils/saltTest/coordinator.js` | `registerRole / updateShared / observeBuilding` 按作用域纳入新图及独立目标状态。`candidatesFor / allocateInitial / selectTarget` 用各号合法路径分配和恢复目标。`claimTarget / releaseTarget` 只改对应角色的认领。 |
| 同上 | `tryAcquireAttackPermit / releaseAttackPermit / waitForTurn / wakeTurns / leaveTurn` 实现按 HP 预留与 FIFO 通知。`recordAttackProgress` 仅接收个人结算证据。`markTargetVerificationPending / clearTargetVerificationPending` 逐人冻结解冻。`markCapturePending / markCaptureConfirmed / isTargetStoppedForGroup` 根据 HP 和归属停止新攻击并去重占领。 |
| `src/utils/saltTest/runner.js` | `discover / runSaltTestBatch` 设置登记和落盘屏障。`open / publishFull / fresh` 发布完整读取，包括加速过程的只读刷新。`prepareAndMarch / invalidateInitial` 在行军前重新核验，明确拒绝后保存候补。`occupyTarget / reconcilePendingAttack / confirmOccupation` 连接个人意图、同点容量及公共占领证据。 |
| `src/utils/batch/tasksSaltTest.js`、`src/utils/saltTest/diagnostics.js`、`src/components/Batch/SaltTestDiagnosticsPanel.vue` | `batchSaltTest` 汇总单点在途峰值，连接包装暴露快照修订。记录器写入 V8 标记及输入 SHA，面板沿用同一个 JSON 导出入口。 |
| `test/saltTest.test.js` | 新增 29 项，覆盖分配顺序与持久化、缺帧与冲突、六向路网、不同 HP 与冻结、5 笔真实重叠的模拟请求、FIFO、明确拒绝及旧意图恢复。原有布阵、加速、冷却、占领、分块及连接队列测试一同执行。 |

在指定基线的独立副本，盐场专项通过 158 项，维护检查与全量离线回归通过 783 项，生产构建通过。模拟 IndexedDB 中新批次 30,752 条事件重载后导出哈希一致，轮换后保留 5 批。V7 实服留存的 27,583 条事件可继续展开。V8 的服务端并发接受率、实际耗时、活动期掉线和后台限速须用新诊断核对。

### 下一场活动的验收

| 查什么 | 在导出的结束批次中如何判断 |
| --- | --- |
| 版本、完整性 | 核对 `diagnosticVersion`、`sourceBaseline`、`captureState=finished`、`droppedEvents=0` 与末条 `batch.finished`。 |
| P4 分时 | 核对 `march.intent.saved` 中的 `marchPhase`、`maxAttempts` 和 `minCheckMs`，对照 `march.acceleration.response` 的 `effectConfirmed`、`remainingAfterMs` 与 `checkAt`，区分调度排队和行军等待。 |
| P4 选点 | 查看 `occupation.target.selected` 中的 `selectionReason`、`priorityKey`。`nearby-neutral` 表示就近中立，`empty-enemy-fallback` 表示无可用中立点时的敌方空点。结合两张图核验每次发攻。 |
| 首次分流 | 按战场、军团、`allocationId` 检查 `allocation.discovery.*` 及 `allocation.assignment` 在首条 `march.intent.saved` 之前。15 号同属三个最高优先级目标应为 5/5/5，四个为 4/4/4/3。候选不同时逐号比对 `candidateIds`。 |
| 共享图 | 查看 `battlefield.shared.updated` 的 `order`、`sourceRoleCodeId`、大本营和目标 HP。用 `stale-rejected`、`identity-conflict` 定位读回包倒序或身份缺失。 |
| 同点并发 | 对齐同点不同角色的 `occupation.attack.permit.granted`、`occupation.attack.accepted`、`occupation.attack.settled`、`occupation.attack.permit.released`；前一轮尚未结算时应能发出后一人的请求。`peakInFlight` 受 HP、可用账号及连接槽共同约束。 |
| 保护 | HP=1 时在途峰值最多 1；0 或未知时后续新攻击为 0。`freeze` 至最后一个 `freeze.cleared` 之间不得新增许可。核对各角色自己的 `round`、`requestAt`、`settledAt`、`aBBefore/aBAfter` 与断线前的已存意图。 |
| 结束与连接 | 区分服务器明确拒绝、回执不明和角色死亡。检查每次停止后的连接释放及后续账号能否取得槽位。对照 `legionGroups` 的逐目标统计及占领去重。 |
| P1 队友与删除记录 | P2 保留 P1 检查。按目标与角色关联 `occupation.teammate.settlement.wait`、`occupation.teammate.capture.observed` 及原发攻人的结算。共享图的 `highestServerVersion` 应保持单调，`retainedDeletions` 给出本帧试图恢复但仍维持删除的据点。 |

### 历史版本安装记录

V8 初版补丁为 `patch_salt_test_v8_20261207.py`。从上述 main 输入提交运行 `--check`、`--apply`。`--rollback` 使用本次安装前保存的原始字节。默认备份在 `_patch_backups/SALT_TEST_V8_20261207/`。备份含安装脚本副本、脚本 SHA-256、各文件原始字节及前后指纹。保留至验收结束。

已提交 V8 的 main `38d5fd7842014089b137b5792a55ea4541cf4ce5` 使用增量补丁 `patch_salt_test_v8_p1_20261207.py`。同样支持 `--check`、`--apply`、`--rollback`，备份位于 `_patch_backups/SALT_TEST_V8_20261207_P1/`。导出的 JSON 保留 V8 的 `diagnosticVersion`，另列 `patchVersion` 和本次输入提交。

## 数据与验证

沿用 `localStorage['xyzw_salt_test_v1']` 和 IndexedDB `xyzw-salt-test-state-v1`、`xyzw-salt-test-diagnostics-v1`，V4 保存的攻击意图、加速尝试和占领待确认均可恢复。跨批恢复使用同一浏览器保存的战场记录。诊断面板保留最近 5 批。

V6 取消单批 12 MiB 和 30,000 条事件上限。事件分块追加到 IndexedDB，同一事务提交分块及批次信息。面板支持运行中与结束后导出。写入失败时面板提示在当前页面导出，下一次保存会重试未写入的分块。V5 的历史记录仍能在 V6 导出，历史 `droppedEvents` 保留原值。浏览器仍有站点配额。诊断数据库升级到版本 2 后，回退 V5 源码也不会降级该库，回退前请先导出需要的批次。

### V7 诊断与验收

进场快照需核对战场、本人、军团、状态及地图相关字段。完整快照或兜底刷新结果可供当前连接在一秒内消费一次；写操作、快照修订或超过有效期后重新读取。等待连接采用同批先进先出，仍向批量页共享连接池领取槽位。无请求序号的同名响应按战场、本人和具体命令证据匹配；加速另核对行军 ID，发攻核对目标据点。收到有效回包后仍按本人计数与终态核验结算。

下载仍为一个普通 JSON。运行中的导出锁定当时的事件范围，结束后的 `captureState` 为 `finished`，末条为 `batch.finished`。保留 IndexedDB v2 和既有五批轮换。事务提交后释放已写入的分块引用；配额写入失败时保留未写尾部，当前页从已提交前缀和未写尾部拼接导出。回退到 V6 后也可下载 V7 紧凑 JSON，解读其中差异需要下述格式。

`evidenceEncoding=event-index-path-edits-v1`。首帧保存完整 `battlefield` 或 `record`。后续 `battlefieldDelta` 或 `recordDelta` 的 `base` 指向同批较早的事件 `index`；复制基准字段并顺序应用 `edits`。`[路径, 值]` 设置值，`[路径]` 删除键，空列表复用整份基准。差异链最多 64 层。前端模块 `diagnostics.js` 提供 `expandSaltTestEvents(events)`；`readSaltTestDiagnostic` 自动还原。日常上传直接选择面板导出的 JSON 即可。

11 月 28 日的四份同点快照均回放为只读等待。角色 401 的第 417 条布阵回执实际携带角色 104，随后第 425 条才出现本人布阵帧。另有 81 条通知及 107 条当时无对应请求的响应。将 808 条留存战场包的旧地图引用补回后，用 V7 编码并逐条还原核对，按包含事件外层字段的紧凑 JSON 比较，V5 为 11,187,650 字节，V7 为 872,824 字节。原始日志被 V5 截断后的 10,421 条没有可供回放的内容。

V7 的现场核对项包括 `droppedEvents`、`storageWarning`、`entry.failed`、`account.slot.acquired`、`session.initial-view`、`occupation.turn.wait`、`occupation.teammate.sample`、`march.idle.*` 及各角色结算。重点检查真实队友接力、后续据点和本号未决写入。实服、真实浏览器配额与后台节流效果待活动核验。

离线回归通过盐场专项 129 项及全仓 704 项。24 号 / 3 槽接力模拟中各号各完成一次，真实投入使用前的实服验收以本批活动 JSON 为准。模拟 IndexedDB 重新加载后导出 34,275 条，末条为 `batch.finished`，事件哈希一致。

### 历史证据

11 月 21 日旧模块地图 13 的 15 个账号均可从初始快照选出目标。用各自抵达的据点、同批可核对的角色军团及原事件时间线回放，71 个驻守条目均可解析（含跨快照重复），15 条本人行军均可识别，15 次本号结算均可确认。历史结算通知在攻击接受后 4.790–5.004 秒到达，首次在主动查询中观察到本号终态为 6.303–6.930 秒。11 月 14 日的实操记录提供了加速命令与同号攻击间隔的协议依据。

11 月 28 日 V5 现场日志在场上确认过己方占领 `8_7`。其中四份完整快照显示，同点有 13 或 15 个己方角色，唯一交战角色持有该点的攻击许可。V6 回放中四次均进入只读等待。V5 实际留存 3,272 条，另有 10,421 条未收录。

V6 离线验收通过 `pnpm test:salt` 117 项、`pnpm verify` 692 项与生产构建。使用真实留存片段和模拟负载生成 34,275 条事件，在 IndexedDB 模拟环境重新加载记录器后导出约 33.5 MiB，事件顺序和摘要一致，末条为 `batch.finished`。覆盖旧库、最近五批轮换、配额错误后的当前页导出和写入重试。实际浏览器配额及下次活动中的多人协作效果待现场验证。
