# 项目维护流程

更新于 2027-01-02。本页记录项目维护与补丁流程。

## 一键元旦拿金鱼 NEW_YEAR_GOLDFISH_20270102

在项目根目录运行 `python patch_new_year_goldfish_20270102.py --check` 校验文件。可改用 `--diff` 预览，`--apply` 备份并安装，`--restore latest` 按原字节恢复。安装和恢复后需自行重新构建和发布。恢复仅影响源码，不能撤回游戏消耗。

运行 `node scripts/maintenance/test.mjs new-year-goldfish` 和 `pnpm verify`。新增命令同时登记在游戏指令和浏览器连接的注册表中。只有传入元旦任务专用发送保护的请求启用排队复核及严格响应匹配。普通任务保留原有调用方式。核对超时清队、换号停止、回包序号及明细复核。

本地 `xyzw_goldfish_2701011:<角色ID>:<任务键>` 仅记未决消费的预期进度。下次运行按本号进度核销，若进度仍不足则跳过该项。遇到中断先核对角色和实际消费，不要直接清理记录重试。首轮实服核验见 [TODO-035](TODO.md#todo-035)。

## 周五凌晨日常跳过每日黑市采购 FRIDAY_MARKET_20261231

输入为 GitHub main 6bd2caa0 的源码快照。项目根目录运行 `python patch_friday_market_20261231.py --check` 预检，`--diff` 预览，无参数备份并安装，`--restore latest` 恢复源码。部署的页面需重新构建、发布和刷新，无需重建计划。

自动周计划传递原有 `scheduleId`，仅周五凌晨计划给本次日常执行器设置 `deferDailyBlackMarket`。运行 `pnpm test:schedule`、`node scripts/maintenance/test.mjs daily-market`、`pnpm verify`。核对凌晨未查询、购买、刷新，白天按原设置采购。手动和自建定时保持原规则，当天重试沿用原计划。回退不改变游戏内已完成的操作。

## 月度补齐时间和请求间隔 MONTHLY_TOPUP_20261231

基于 main 8cd50cbd 的 GitHub 文件快照。项目根目录执行 `python patch_monthly_topup_20261231.py --check` 预检，`--diff` 预览，无参数备份安装，`--restore latest` 按本次补丁备份恢复源码。重新构建、发布并刷新页面后生效。已有定时配置继续使用。回退源码不会撤销游戏内操作。

运行 `node scripts/maintenance/test.mjs monthly-topup`、`pnpm test:schedule`、`pnpm verify`。浏览器使用非北京时间时区，勾选测试账号并保持页面打开，核对北京时间 06:00、22:00 的按钮变化。离线响应均为构造数据，真实限速阈值未知。调整间隔只改 `src/utils/batch/monthlyTopUpPacer.js`，无需改动通用 WebSocket 或俱乐部限速。

## 俱乐部与月赛完整流程约 10 秒 CLUB_10S_20261227

输入为 main a12566eb 加已安装的 CLUB_PACING_20261227。在项目目录运行 `python patch_club_10s_20261227.py --check`。可用 `--diff` 预览。无参数先备份再安装，`--restore latest` 只回退本次源码改动。无须重建任何计划。部署后刷新执行页面。

新连接就绪后、常规商店、月赛及直接连买的间隔见 `src/utils/batch/clubRequestPacer.js`。请求仍逐笔确认，上一笔正常响应的等待计入间隔。跳过或只买部分商品时不补足 10 秒。遇到 400340 核实实际扣款、已购数量和具体命令，保留已有防重记录。

专项检查运行 `node scripts/maintenance/test.mjs club-shop`、`node scripts/maintenance/test.mjs war-guess`、`pnpm test:schedule`。完整验证运行 `pnpm verify`。按实际完成、跳过和部分购买分别观察耗时，不用混合批次平均值推断满购耗时。

## 俱乐部与月赛请求间隔 CLUB_PACING_20261227（前置版本）

输入为已含 CLUB_SHOP_20261227 的 main a12566eb。运行 `python patch_club_pacing_20261227.py --check` 预检，`--diff` 预览，无参数备份后安装。回退使用 `--restore latest`，保留游戏进度和本地防重记录。已部署的页面需按原流程重新构建和发布。

旧版成功和失败后都等待 2–3 秒。安装 CLUB_10S_20261227 后，成功请求改用上节节奏。共用队列、同页串行、等待中可停止、19:55 助威截止及防重记录均保留。

运行 `node scripts/maintenance/test.mjs club-shop`、`pnpm test:schedule` 和 `pnpm verify`。模拟时钟覆盖抽样端点、取消、截止、防重和 20 个账号连续执行。浏览器离线模拟与实服结论需分开记录。

## 俱乐部周购和月赛兑换 CLUB_SHOP_20261227

在项目根目录运行 `python patch_club_shop_20261227.py --check`。可用 `--diff` 预览，无参数先备份后安装。回退使用 `--restore latest`，保留浏览器记录。回退源码不会撤销已完成的游戏内购买。更新执行端时重新构建并刷新网页。

自动周计划已启用的批次会按缺省开关参加周一和周日晚间周购，可在「批次任务配置」里逐批关闭。新规则使用原有本地配置键和执行记录。旧任务无需重建。月赛助威与补领独立使用 1038，已保存的月赛助威自建任务也会执行。无需叠加单品计划。原资源页两个单品按钮的购买数量保持不变。

专项检查运行 `node scripts/maintenance/test.mjs club-shop`。周计划改动另运行 `pnpm test:schedule`，全量检查运行 `pnpm verify`。周计划沿用页面运行、分组绑定与 Web Locks 条件。请求不明时先核对实际余额、商品次数和奖励，避免盲目重试。

## 自建定时月赛助威 WAR_GUESS_SCHEDULE_20261227

运行 `python patch_war_guess_schedule_20261227.py --check` 预检，`--diff` 预览，无参数备份后安装。自动识别已装 WAR_GUESS_REWARDS_20261227 的本地源码以及原始 main e1dc4304。还原使用 `--restore latest`，恢复到这次安装前的版本。回退前停用对应计划，操作不会撤销游戏内助威或兑换。

新增自建定时任务，单独选择月度里的月赛助威和账号。浏览器使用北京时间时，可设每天 10:00 或 Cron `0 10 * * *`。以实际月赛日判断，非赛日跳过。保持执行端页面开启，避免多个设备同时执行。邮件晚到可使用原手动补领。

测试用 `node scripts/maintenance/test.mjs war-guess`、`pnpm test:schedule` 和 `pnpm verify`。定时任务白名单、账号快照和连接清理仅为新增任务扩展，保持手动弹窗及其他定时任务原有逻辑。定时任务使用上一版连接保护及领兑模块。

## 月赛助威邮件和兑换 WAR_GUESS_REWARDS_20261227

运行 `python patch_war_guess_rewards_20261227.py --check`，可用 `--diff` 查看改动。无参数运行先备份再安装，`--restore latest` 恢复安装前的源码，不撤销游戏操作，也不清除本地记录。

专项验证为 `node scripts/maintenance/test.mjs war-guess`，全量验证为 `pnpm verify`。实际日志先买商品 8 再买 7，补丁按用户列出的顺序先 7 再 8。回包的角色或物品 ID 为 0 时，采用独立角色读取和道具表键。增量不能当作完整背包。

WebSocket 补登记 `legion_storegoodslist`。仅月赛执行器显式传入检查函数的请求检查队列时效和回包匹配，保留原盐场报名检查及日常收信、商店 1 和 6 的调用方式。验证时在月赛已满 20 次、邮件迟到、余额不足和商品已购情况下核对日志及实际库存。

## 团长盐场报名 BATCH_SALT_SIGNUP_20261226

项目根目录运行 `python patch_salt_signup_20261226.py --check`，无参数执行会先备份再安装。可加 `--diff` 预览，或加 `--restore latest` 恢复。还原源码不会取消游戏内报名或删除浏览器的记录，回退前请停用该自建计划。

运行 `node scripts/maintenance/test.mjs salt-signup`、`pnpm test:schedule`、`pnpm verify`。共享 WebSocket 仅对 `legion_signup` 增加发送前复核、超时移除未发项及回执匹配。未发送就取消可再次手动发起，结果不明时仅回查。请勿把错误码 2300280 或 2300290 单独解释为成功。

首次在活动页确认当日开放后，选一个团长手动报名，核对游戏状态和二次执行日志。设备使用北京时间时，单独新建周六 10:00 的 Cron 计划 `0 10 * * 6`，只勾选对应团长和「盐场报名」。本任务需单独勾选。保持页面运行且仅安排一个执行端。

## 按选择导出身份牌（2026-12-26）

在项目根目录运行 `python patch_identity_export_20261226.py --check`。可用 `--diff` 预览，无参数或 `--apply` 备份后安装，`--restore latest` 按备份还原。备份保存在 `_patch_backups/BATCH_IDENTITY_EXPORT_20261226/`。切换版本前请暂停批量任务。脚本只更新本地源码、回归测试和维护记录，不改浏览器资料或远端仓库。

运行 `node scripts/maintenance/test.mjs identity-export` 和 `pnpm verify`。实机可先勾选两个账号，核对 Excel 只有这两个账号，再用相同数据与游戏功能中的全量导出比较。当前测试使用模拟连接，浏览器中核对了实际下载的三张表。

## 换皮闯关槽 1 增量 SKIN_SLOT1_20261225

输入为已安装的 SKIN_BINGO_20261225。预检用 `python patch_skin_slot1_20261225.py --check`，无参数备份并安装。备份目录为 `_patch_backups/SKIN_SLOT1_20261225/`。运行 `node scripts/maintenance/test.mjs skin-261225`，完整环境可运行 `pnpm verify`。先暂停任务再更新，并刷新旧标签页。

撤销本次增量用 `python patch_skin_slot1_20261225.py --restore latest`。若需要撤销上一版，先撤销本次增量。恢复源码不会撤销游戏内已保存的活动队伍。沿用原去重记录，teamPending 只标记尚未核实的保存。保存结果不明时，同日再次执行先读取队伍，若仍不符，可在游戏内将换皮活动队伍保存为目标后再试。不要清理网站数据。

## 换皮闯关 SKIN_BINGO_20261225

在根目录用 Python 3.9 以上执行 `python patch_skin_challenge_20261225.py --check`。可选 `--diff` 预览。无参数先检查再备份并安装，恢复用 `--restore latest`。备份在 `_patch_backups/SKIN_BINGO_20261225/`。修改源码不会自动部署、清理站点数据或撤销游戏操作。

运行 `node scripts/maintenance/test.mjs skin-261225` 和 `pnpm verify`。保留原批量及自建定时任务名 skinChallenge。日志仅提取必要字段，补充的主线查询、抽后库存和末日样例为模拟数据。切换版本前先停任务，发布后刷新旧标签，先小范围验证 TODO-028。

## 残卷赛季额度增量修复（2026-12-24）

- 先安装 `BATCH_SAFETY_20261224`，再运行 `python patch_legacy_gift_quota_20261224.py --check`。无参数安装，`--restore latest` 只回退本次增量。备份位于 `_patch_backups/LEGACY_GIFT_QUOTA_20261224/`。如需回退两份补丁，先回退增量。
- 只涉及 `src/utils/batch/legacyGift.js` 的额度计算、展示和临近跨季复核。执行 `node --test test/legacyGiftSafety.test.js` 与 `pnpm verify`。测试结合脱敏历史字段及构造回包，不登录、不发礼物。上次的超时保护、核验上笔、接收者检查和定时跨页锁保留。
- 普通上限按赠送任务 ID 逐项相加，参数参考上游 PR 461。日志中的数字为本季已送。推算特权须同时满足 `statistics["legacy:charge"]` 达到 3000 分、`statisticsTime["legacy:charge"]` 属于当前赛季、功法回包中的赛季编号相符。北京时区 2026-01-16 12:00 起每 28 天一季。若官方调整周期或特权档位，应先重新校准。仅凭超额、等级、历史充值或金色功法计数均不推定无限。

## 残卷赠送与自建定时（2026-12-24）

基于 GitHub main `8036150f29c2bb47c2a1bab7183f7195bc8a5e25`。使用 Python 3.9 以上版本在项目根目录执行 `python patch_batch_safety_20261224.py --check`，`--diff` 可预览。无参数安装，自动备份至 `_patch_backups/BATCH_SAFETY_20261224/`。恢复用 `python patch_batch_safety_20261224.py --restore latest`。最好在没有任务运行时切换版本。补丁只修改文件，不迁移浏览器数据。

- 用 `node scripts/maintenance/test.mjs batch-safety`、`pnpm test:schedule`、`pnpm test:salt` 和 `pnpm verify` 验证。生产构建直接检查 dist，入口、依赖或 Worker 异常都会使构建失败。Vite 原有大分块提示和可选插件提示不等于构建失败。
- 自建计划仍使用 `scheduledTasks`。启用 Web Locks 时用命名锁串行登记，有 IndexedDB 时再通过 `xyzw_batch_mutex_v1` 事务保存每个计划的最新分钟。任一方式单独可用时也支持执行，两者都不可用、存储报错时不冒险执行。`xyzw_schedule_minute_v2:<任务ID>` 在 localStorage 记录最后一分钟、归属及入队、开始、完成、取消或未决等状态。刷新页面不自动补跑当分钟登记过的计划。旧 `lastTaskExecution_<任务ID>` 缺年月，首次遇到同日同时分的旧值时保守跳过一次，此后按完整日期处理。
- `xyzw_legacy_pending_v1:<发送角色ID>` 只记录未决赠送的目标、数量、登记时间、归属及核验状态，不含密码。清理站点数据会丢失这些保护。源码回退不会清除记录，旧版无法识别未决记录，回退前务必核对。多标签保护限同一浏览器、同一存储空间与同源，升级后刷新所有旧页面。不要从不同设备同时运行相同计划。
- 维护检查、离线测试和生产构建在快照上执行。测试采用模拟数据、双线程和模拟存储事务，不代表实际双标签、游戏服或线上部署已通过。

## 盐场测试 V8 P4（2026-12-19）

基于 GitHub main `19e4dd58ca19556b3efc35ff280456853ac523d4`。将 `patch_salt_test_v8_p4_20261219.py` 放在项目根目录。运行 `python patch_salt_test_v8_p4_20261219.py --check` 预检，`--diff` 预览，无参数时自动备份并安装。使用 Python 3.9 或以上版本。出现目标文件冲突时先核对本地修改。恢复命令为 `python patch_salt_test_v8_p4_20261219.py --restore latest`。备份保存在 `_patch_backups/SALT_TEST_V8_20261219_P4/`。

用 `node scripts/maintenance/test.mjs salt`、`node scripts/maintenance/test.mjs schedule` 和 `node scripts/maintenance/verify.mjs` 验证。脚本不会部署或重置浏览器数据。避免在活动运行中热更新，按原流程重新构建后确认诊断中 `patchVersion` 为 `SALT_TEST_V8_20261219_P4`。

## 日常与导入修复（2026-12-19）

从 GitHub main `3a8dfe40f49f46c8b4e5cdbe212b7a551f031778` 生成。项目根目录使用 Python 3.9 以上版本运行 `python patch_daily_fixes_20261219.py --check` 预检，`--diff` 预览，不带参数时先备份再安装。恢复用 `python patch_daily_fixes_20261219.py --restore latest`，备份位于 `_patch_backups/DAILY_FIXES_20261219/`。补丁只操作项目文件，不会自动重建、部署、刷新网页或回退浏览器中的账号及计划。使用开发服务器时写文件可能触发热更新，活动运行期间请避免更换版本。

验证使用 `node scripts/maintenance/test.mjs daily-fixes`、`node scripts/maintenance/test.mjs salt`、`node scripts/maintenance/test.mjs schedule`、`node scripts/maintenance/test.mjs token-config` 和 `node scripts/maintenance/verify.mjs`。实机检查见 [TODO-026](TODO.md#todo-026)。

## 盐场测试 V8 P3（2026-12-12）

在项目根目录使用 Python 3.9 以上版本运行 `python patch_salt_test_v8_p3_20261212.py`。支持 main 的 P2 提交 `cb82d80a9130ae32a9d95c272a386c0fa2b5f18c` 和 P1 提交 `d67c72af030556c8185cfaa370483e7adfb585bc`。P1 直接升级时一并应用 P2 改动。可选 `--check` 预检、`--diff` 查看差异。默认先完整检查再备份安装，混合版本或冲突停止。运行 `python patch_salt_test_v8_p3_20261212.py --restore latest` 恢复到安装前版本。备份在 `_patch_backups/SALT_TEST_V8_20261212_P3/`。

离线检查用 `node scripts/maintenance/test.mjs salt` 与 `node scripts/maintenance/verify.mjs`。脚本不运行游戏、修改部署或清理浏览器数据。网页按原流程构建发布后核对 `patchVersion`。见 [盐场测试说明](salt-test.md) 和 [TODO-025](TODO.md#todo-025)。

## 盐场测试 V8 P2（2026-12-12）

补丁 `patch_salt_test_v8_p2_20261212.py` 对应 main `d67c72af030556c8185cfaa370483e7adfb585bc`。在项目根目录使用 Python 3.9 或更高版本。用 `--check` 预检，`--diff` 预览修改，默认或 `--apply` 先备份后安装，`--restore latest` 恢复原始字节。备份在 `_patch_backups/SALT_TEST_V8_20261212_P2/`。有冲突时停止，不覆盖其他修改。脚本只写入本地项目，不清除浏览器记录。

安装后可以运行 `node scripts/maintenance/test.mjs salt` 和 `node scripts/maintenance/verify.mjs`。网页需按原有流程重新构建发布才生效。检查诊断中的 `patchVersion`、个人命中与轮换次数，详见 [盐场说明](salt-test.md) 与 [TODO-025](TODO.md#todo-025)。

## 巧龙寻宝累计 20 抽补领（2026-12-12）

增量输入为已安装 `DRAGON_TREASURE_DAILY10_20261212` 的目录。项目根目录执行 `python patch_dragon_treasure_rewards20_20261212.py --check`，再执行 `python patch_dragon_treasure_rewards20_20261212.py --apply`。恢复用 `python patch_dragon_treasure_rewards20_20261212.py --restore latest`，回到每日十抽版。不要删除浏览器中的未决记录。

验证用 `node scripts/maintenance/test.mjs dragon-treasure` 和 `pnpm verify`。同日已抽满角色的补领不得再发 `activity_lottery`。核对 `137/138` 的独立已领位和 `261211143` 的战令任务记录，再核对免费通行证与最终背包。同日状态不变复跑须无业务写入。未抽满角色仍执行原有按日补足策略。实服样本和后续缺口见 [当前状态](CURRENT_STATE.md) 和 [TODO-013](TODO.md#todo-013)。

## 巧龙寻宝每日十抽（2026-12-12）

以 GitHub main `3573cd663156d63c7e4fe74f5c6280dba56e5a32` 为输入。项目根目录执行 `python patch_dragon_treasure_daily10_20261212.py --check` 预检，使用 `--apply` 备份并安装，`--restore latest` 恢复。补丁仅涉及活动执行器、专项测试、脱敏样本和维护记录，不清除浏览器中的未决记录。应用后可运行 `node scripts/maintenance/test.mjs dragon-treasure` 与 `pnpm verify`。按钮和定时任务沿用原入口。核验日志须同时看今天已抽、累计、最终库存及同日复跑的实际请求数。实服证据和限制见 [当前状态](CURRENT_STATE.md) 与 [TODO-013](TODO.md#todo-013)。

## 机巧化龙 / 巧龙寻宝原位迁移（2026-12-11）

输入基线为 GitHub main `24c2ad4525888fbf92704d2c395272f23eafd7fa`。将原凤仪祈愿模块原位迁移改造为巧龙寻宝，不新增并行活动执行器：
- 源码迁移：`src/utils/batch/phoenixPrayer.js` → `dragonTreasure.js`，`tasksPhoenixPrayer.js` → `tasksDragonTreasure.js`，移除旧活动专用 `phoenixSign.js`；同步更新 `constants.js`、`scheduledTaskAdapters.js`、`BatchDailyTasks.vue`、`xyzwWebSocket.js`（新增注册 `activity_commonbuygoods`）与 `maintenance/modules.json`。
- 定时兼容：自建定时任务保留旧内部 key `batchPhoenixPrayer`，仅将用户可见 label 改为「巧龙寻宝」，确保已有定时任务无需重建且 UI 只显示一个选项。
- 测试与验证：旧凤仪专项测试与夹具迁移为 `test/dragonTreasure.test.js` 和 `test/fixtures/dragon-treasure-live-20261211.json`；执行 `node scripts/maintenance/test.mjs dragon-treasure`、`pnpm maintenance:check`、`pnpm test:unit`、`pnpm lint:check`、`pnpm build` 与 `pnpm verify`。未执行 commit/push/deploy。

## 原始 BIN 分组迁移与盐场台账（2026-11-22）

基线 `81bf37b509cad9d5dd87f1b9b54f5cc63bb020d0`。在项目根目录运行 `python patch_bin_groups_salt_20261122.py --check` 预检，去掉 `--check` 即备份、应用并执行 `node scripts/maintenance/verify.mjs`。恢复用 `python patch_bin_groups_salt_20261122.py --restore latest`。配置专项为 `node scripts/maintenance/test.mjs token-config`。盐场实服结论在 [当前维护状态](CURRENT_STATE.md)，后续观察在 [TODO-010](TODO.md#todo-010)。

## 凤仪祈愿本期补丁（2026-11-20）

指定基线 `f6797fca59bdb3345e23355638cae38ef8eb8d29`。脚本 `patch_fengyi_f6797fca.py` 支持 `--check`、`--apply` 和 `--rollback`。默认应用时备份目标原件并运行维护检查、全量离线测试与构建。验证、适用期次及商店待核对项见 [本期核验报告](phoenix-prayer-20261120.md)。

## 三周活动免费福利补丁（2026-11-20）

基线为 GitHub main `6d102f1c15b9c3f785941d92dc5ff0fbae339108`。脚本 `patch_recruit_week_benefit_20261120_R2.py` 在现有 `claimBoxWeekBenefit()` 中新增活动6招募周免费商品：活动type=4、buyType=1、goodsIndex=0、price=0、limit=1、奖励招募令（type=3/itemId=1001/value=5）；按既有北京时间周期分流，黑市周活动5/9、招募周活动6、宝箱周活动7。保留原防重键、活动期检查、服务端领取记录、回包核验及领取后activity_get回读，不修改常规task_claimweekreward。

完整实服日志确认了招募周领取前目录、myStoreInfo[6].complete为空，以及activity_buystoregoods code=0和招募令×5回包；日志没有领取后的activity_get。新增fixture与专项测试模拟回读成功、已领取、目录变化、超时未决和三个周的周期分流；实服回读仍待用户应用后验收。R2同时修正batchRuntimeFix.test.js的免费福利排除名单，以及dailyNormalResponses.test.js中招募周应生成活动6任务的旧预期。

项目根目录运行 `python .\patch_recruit_week_benefit_20261120_R2.py --check`、`--apply`。应用前自动备份，并执行 `node scripts/maintenance/verify.mjs`（维护检查、全量离线回归、生产构建）；失败自动回滚。恢复运行 `python .\patch_recruit_week_benefit_20261120_R2.py --restore latest`。备份位于项目根目录同级的 `<项目目录名>_patch_backups/RECRUIT_WEEK_BENEFIT_20261120_R2/`。脚本不发送游戏请求、不提交、不推送、不部署。

## 批量日常与自建定时任务对齐补丁（2026-11-15）

`patch_batch_schedule_task_alignment_20261115.py`基于GitHub main `e877f96587a90fc743d1195fe235c06ff269d4c1`。先执行`--check`，确认目标文件内容与基线一致后再执行`--apply`。补丁新增篝火报名、凤仪祈愿、江湖黑市和逐鹿盐山自动识别四项自建定时任务；删除批量智能发车/一键收车及专属配置；清理旧定时配置中的车辆任务ID；自动周计划说明默认折叠、配置迁移验证说明区域删除。

定时适配复用既有业务执行器，外层定时任务持有抢占租约；篝火/凤仪/江湖/逐鹿盐山保留各自Web Locks，江湖定时读取已保存购买清单，逐鹿盐山固定自动识别，不读取手动ID。四项任务只加入用户自建每日/Cron定时，不加入自动周计划；盐场独立定时入口不变。

`--apply`写入前自动备份，并运行`node scripts/maintenance/verify.mjs`（维护检查、全量离线测试、生产构建）；任何写入或验证失败均自动回滚。恢复使用`python .\patch_batch_schedule_task_alignment_20261115.py --restore latest`。备份保存在项目根目录同级的`<项目目录名>_patch_backups/BATCH_SCHEDULE_TASK_ALIGNMENT_20261115_R2/`，不污染Git工作区。脚本不执行游戏请求、Git提交、推送或部署。车辆展示/俱乐部车辆页面及其独立协议不在删除范围。

## 盐场候选据点补丁（2026-11-14）

`patch_salt_road_candidates_20261114.py`（R2）输入为main `e63cd59c9237c5154fc4923d5310f723eeef2652`（包含凤仪祈愿/竞技场/周福利最新改进）。用户未应用旧版时，重新下载同名脚本后直接使用本版，无需先装R1。先`--check`、再`--apply`，按内容预检、自动备份与恢复；仅更改盐场4个运行模块及测试/管理文档，通用通信和其它活动业务保持原样。完成后`pnpm verify`并由用户自行构建部署。支持`--restore latest`或指定备份目录，保护安装后的额外编辑，不清空浏览器执行记录。诊断标识SALT_ROAD_CANDIDATES_20261114_R2；活动期验证与JSON导出见[salt-road-candidates-20261114.md](salt-road-candidates-20261114.md)。

## 每日黑市维护（2026-11-12实服修正版）

基线为 `d6202fae8e951525478ed68d65bffcc3b30ca6cf`。在项目根目录运行 `python .\patch_daily_black_market.py --check`、`--apply`。用 `node scripts/maintenance/test.mjs daily-market` 回放脱敏样例并检查错误分支，`pnpm verify` 执行维护检查、全量离线测试和生产构建。回退运行 `python .\patch_daily_black_market.py --restore`。备份位于 `_patch_backups/daily_black_market_20261112/`。同一脚本支持干净基线或上一版完整每日黑市补丁，升级时核对全部目标的旧版哈希，备份当前字节；restore恢复到本次执行前的版本。已经提交其他SHA或目标有额外编辑时需按实际版本重新核对。

11月12日实服验证已完成三账号采购和同日重复，第二号两档配置补购扣1100且无额外刷新，回放样例包括BON第0页省略refresh、浮点折扣与整数扣款、余额不足跳过。该批实服回放记录的黄金鱼竿限价为2000；当前默认值为1999，2000价位应跳过。专项26项和全量564项是此前记录的验证结果，最新GitHub Actions的8项测试预期失败见下方限价测试维护记录。

在批量日常的“黑市清单配置”调整低关卡五项最高价，点击“保存配置”后生效。需复现第二份手动记录时，将黄金宝箱设为 300、普通鱼竿设为 800。首轮可用一个账号核对任务日志的已确认组数、扣款和刷新次数，再检查同日重复执行。购买按奖励、实差和已购数确认，刷新按页次和完整角色余额核对；超时后先核对服务器货架。同账号跨标签采购在支持 Web Locks 的浏览器中互斥。协议下单参数仅有货架编号，同时在其他设备手动改页可能改变成交条件。

## 每日黑市限价测试预期维护（2026-11-12）

输入基线：GitHub main `859000b394d1201b8391c07daa6f15eecfd4197f`。黄金鱼竿 goodsId=12 的业务默认限价为1999金砖，折后整组价2000时按超价跳过；本轮不修改 `src/utils/batch/dailyBlackMarket.js`，也不修改历史实服回放中记录的2000限价。

修改范围：仅更新 `test/dailyBlackMarket.test.js` 中依赖旧2000上限的汇总、余额、购买数量和请求数量预期，新增默认1999/整组2000边界测试；同步 CURRENT_STATE、MODULE_MAP、TODO、项目台账。实服BIN、Token、游戏请求和采购配置均不触碰。

在项目根目录运行 `python .\patch_daily_black_market_limit_tests_20261112.py --check`、`--apply`。`--apply` 自动备份目标文件并执行 `node scripts/maintenance/verify.mjs`（维护检查、全量离线回归和生产构建）；任一步失败自动回滚。恢复运行 `python .\patch_daily_black_market_limit_tests_20261112.py --restore latest`。备份位于 `_patch_backups/daily_black_market_limit_tests_20261112/`。本补丁不执行Git提交、推送或部署。

## 一键答题维护（2026-11-11）

输入 GitHub main `7fb016d9c252e617074e15ac830a770724bc012a`。在项目根目录运行 `python .\patch_study_final.py --check`、`--apply`，再运行 `node scripts/maintenance/test.mjs study`、`pnpm maintenance:check`、`pnpm test:unit`、`pnpm build`。回退用同一脚本 `--restore`。备份保留原字节；目标文件出现额外编辑时停止。
浏览器 F12 → Console，启用 Preserve log 和 Verbose；按“一键答题”筛选。周状态记录 action、beginTime、最高正确数与奖励数；“请求时序”的 start/end 为客户端毫秒时间戳，intervalMs 为本账号相邻调用开始时间差。筛选“题库无有效答案”，展开对应对象或右键 Copy object；只分享账号别名、该诊断和任务汇总，避免导出原始角色包或认证信息。
实测优先选已完成号查零写入，再用一个未完成号查全流程。不要为了追同一道题反复开局。501的同轮补验是现场受控验证，插件没有自动补交操作。

## 文档职责

| 文件 | 负责记录 | 更新时机 |
|---|---|---|
| `AGENTS.md` | 定位顺序、边界和验证约定 | 维护约定变化时 |
| `docs/CURRENT_STATE.md` | 当前最终行为、输入版本、证据和限制 | 功能变化或新增验证结论时 |
| `docs/MODULE_MAP.md` | 源码、测试和专题入口 | 新增/移动模块时 |
| `docs/TODO.md` | 未完成事项、证据、目标和验收条件 | 新发现问题或进展变化时 |
| `PROJECT_INDEX_AND_CHANGELOG.txt` | 可检索的简短历史台账 | 每次交付时 |
| `docs/history/`、专题文档 | 历史方案和当时验证依据 | 归档保留，不覆盖当前状态页 |

`maintenance/modules.json` 是维护检查读取的索引，不是业务注册表；尚未覆盖全部新模块。2026-10-29文档维护仅补全人工模块表；本次 `STUDY_ANSWER_20261030` 新增study源码入口与专项测试组登记，不代表业务任务接入自动日常或自动周计划。

## 盐场诊断JSON（2026-11-07）

`patch_salt_json_diagnostics_20261107.py`基于main / `22350ec0924b4dee1985caac44b585addbfe73fe`。先--check再--apply；自动备份和--restore；部署需重建。运行盐场自动采集，批量日常卡片导出，无需控制台开关。记录不改变游戏请求及防重放规则。专题：[交付与验收](salt-json-diagnostics-20261107.md)。

## 界面统一与宝箱周免费福利（2026-11-07）

`patch_ui_box_benefit_20261107.py`基于main / `7f960ab76c76e3ceef8771e20560b531a5126721`，已含此前所有已上传补丁。先--check再--apply，自动备份并打印--restore命令；支持--root，冲突零写入。部署版本需重新构建；不自动推送。专题：[安装和验收](ui-box-benefit-20261107.md)。

## 工具栏布局与验证说明补丁（2026-11-06）

`patch_token_layout_help_20261106.py`输入为81b2ce6加已交付TOKEN_CONFIG_REFRESH_20261106，必须先应用配置刷新补丁。先--check再--apply；按文件内容核对，Git SHA变化不单独阻止应用。支持--root、自动备份和--restore。仅调整两个页面模板/样式、帮助文字及管理文档；需要更新前端构建。见[说明与验收步骤](token-layout-help-20261106.md)。

## 配置刷新来源补丁（2026-11-06）

`patch_token_config_refresh_20261106.py`基于main / `81b2ce679d697b364c6a6d881252e5ee1a7f5290`（已含篝火）。先--check再--apply，支持自动备份/--restore和--root；源码变更需重新构建。专项命令`node scripts/maintenance/test.mjs token-config`，迁移说明见[专题](token-config-refresh-20261106.md)。

## 篝火报名补丁（2026-11-06）

`patch_bonfire_signup_20261106.py`输入main / `33934aacb29f5810e08b9132f4dc884d4b8ccfc8`，已含11月5日改进。先--check再--apply；支持--root、自动备份和--restore，冲突零写入。运行代码有变化，部署需重建；不自动推送。见[交付记录](bonfire-signup-20261106.md)。专项命令：`node scripts/maintenance/test.mjs bonfire`。

## 历史入口与Token刷新补丁（2026-11-05）

`patch_batch_entry_token_20261105.py` 基于 main / `3dc6824d410545b3f03ca817fdcd6f1b24f15290`，已包含上一版逐鹿盐山实现；不需要重跑旧逐鹿盐山补丁。

```powershell
python .\patch_batch_entry_token_20261105.py --check
python .\patch_batch_entry_token_20261105.py --apply
pnpm verify
```

Python 3.9+、标准库。支持 `--root`；无参数默认应用；`--check`零写入。目标及关键共享依赖按内容核验，允许统一LF/CRLF、BOM和末尾换行差异；冲突或部分应用停止。写入前备份，恢复命令使用脚本打印的实际目录；恢复保护应用后的编辑。不会修改Git索引、提交、推送或部署。

本轮运行代码有变化：本地开发刷新页面，部署版本需重新构建。周刷新记录键不变，不清除执行历史；`pnpm test:schedule`现包含Token刷新专项。详细范围与验证见 [交付记录](batch-entry-token-20261105.md)。

## 一次修改的流程

1. 记录实际Git HEAD、工作区改动和已应用本地补丁。无.git时明确说明，不用远端覆盖指定本地增量。
2. 阅读当前状态、目标模块和对应待办。历史解释由来，源码决定实际行为。
3. 明确本次目标和验收方式；待办优先级不表示已授权同时实施。
4. 业务问题先找回归或脱敏样例，复现后最小修改；没有新证据时不为凑数量写重复测试。
5. 按范围验证，区分代码检查、离线回归、页面模拟、真实账号、Git/CI、部署和用户反馈。
6. 更新状态、TODO、索引和TXT，再交付可预检、备份、恢复的补丁。

## 维护命令

维护验证环境：Node `24.22.1`、pnpm `10.19.0`，以 `maintenance/toolchain.json` 为准；不据此改动生产环境。

| 命令 | 用途 |
|---|---|
| `pnpm maintenance:check` | 已登记路径、维护入口和维护脚本语法；不检查全部文档事实 |
| `pnpm test:unit` | 全部 `test/*.test.js` 离线回归，含江湖黑市；不运行旧手工调试脚本 |
| `pnpm test:salt` | 盐场回归 |
| `pnpm test:schedule` | 自动周计划和调度回归 |
| `pnpm test:dream` | 梦境、重试、开放条件回归 |
| `pnpm test:boxes` | 积分开箱回归 |
| `node --test test/jianghuMarket.test.js` | 江湖黑市专项离线回归 |
| `node scripts/maintenance/test.mjs study` | 一键答题与领奖专项离线回归 |
| `pnpm lint:check [路径]` | 只读静态检查；原 `pnpm lint` 带自动修复 |
| `pnpm verify` | 维护检查 + 全部离线回归 + 现有生产构建 |

纯文档改动检查路径、维护入口、安装器恢复和运行文件哈希。运行代码改动执行相关回归，交付前按仓库约定执行verify；通用WebSocket/Token/调度变化覆盖受影响调用方。

全仓静态规则有历史债务；现有只读入口关闭不兼容的import/order规则，lint不属于verify/CI阻塞门槛。不要在功能补丁中全仓自动格式化。

现有CI在main推送、PR或手动触发时分别使用Ubuntu/Windows冻结安装并执行verify。检查实际SHA和结果，不用旧提交成功覆盖新补丁。

## 历史文档补丁（2026-10-29）

文件：`patch_docs_maintenance_20261029.py`，Python 3.9及以上，仅用标准库。

输入为3b7f2527加江湖黑市补丁后的文件。安装器按目标文档及业务文件指纹核对；Git HEAD仅作诊断。同样代码另行提交后HEAD变化不会单独阻止应用，内容不匹配仍停止。

项目根目录运行：

```sh
python patch_docs_maintenance_20261029.py --check
python patch_docs_maintenance_20261029.py --apply
```

不加参数等同于 `--apply`；其他目录可增加 `--root "项目目录"`。预检零写入；应用前备份原字节并打印恢复命令。冲突或部分应用停止；完整重复应用零写入。

恢复使用打印的实际备份目录：

```sh
python patch_docs_maintenance_20261029.py --restore "patch_backups/安装器打印的目录名"
```

恢复只还原本轮文档、移除本轮新建文档，不撤销江湖黑市业务补丁。有应用后的编辑时停止，防止覆盖。备份保留，不改变Git索引，不提交、推送或部署。

本轮仅文本维护，无需为这些文件重启服务或重新构建；后续业务改动另按发布流程操作。

## 故障资料

统一诊断导出实现前，可提供实际Git/补丁版本、任务/时间/账号别名、预期与实际表现、开始到终态日志、相关设置和请求/回包。协议资料保留时间、命令、序号、错误码及必要前后状态。

移除token、BIN、登录签名和带凭据URL；完整迁移备份与诊断资料分开保存。结果未知时保留未决记录，不靠清除记录或盲目重发诊断。

旧维护基础补丁说明已归档：[2026-10-25维护基础](history/maintenance-foundation-before-docs-20261029.md)。不要为本次文档维护重新运行旧补丁。


## 原始Git版本的一键完整安装

文件：patch_study_answer_full_20261030.py；标记：STUDY_ANSWER_FULL_20261030。
适用输入：Git d4583244ced5b6c65d0240143ae35e116c4e2a63 的未应用答题补丁版本。
包含原STUDY_ANSWER_20261030全部功能、专项测试和实测记录，并同步两份旧测试，共13个文件。不需要先执行旧答题补丁或实测记录补丁。
运行代码与已完成三BIN实测的版本逐字节相同；本轮仅整合安装路径，没有重新执行游戏操作。

```powershell
python .\patch_study_answer_full_20261030.py --check
python .\patch_study_answer_full_20261030.py --apply
pnpm verify
```

脚本默认执行应用，支持--root指定项目目录；冲突停止，应用前备份，重复应用零写入。
恢复使用脚本打印的--restore命令；恢复到本次应用前的原始代码，保护应用后的编辑。
旧py文件可保留在项目目录，它们不会造成预检失败。已应用旧答题补丁的工作区不属于本完整包的输入，不能强行覆盖。
本包修改业务源码，开发环境应刷新页面；部署版本需重新构建并由用户自行部署。脚本不会推送或部署。
