#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# 每日黑市黄金鱼竿限价测试预期维护补丁。
# 基线：GitHub main / 859000b394d1201b8391c07daa6f15eecfd4197f
# 业务边界：不修改 src/utils/batch/dailyBlackMarket.js；保留 goodsId=12 默认限价 1999。

from __future__ import annotations

import argparse
import hashlib
import json
import os
import stat
import subprocess
import sys
from datetime import datetime
from pathlib import Path

BASELINE_SHA = "859000b394d1201b8391c07daa6f15eecfd4197f"
PATCH_NAME = "daily_black_market_limit_tests_20261112"
TARGETS = [
    "test/dailyBlackMarket.test.js",
    "PROJECT_INDEX_AND_CHANGELOG.txt",
    "docs/CURRENT_STATE.md",
    "docs/MODULE_MAP.md",
    "docs/TODO.md",
    "docs/MAINTENANCE.md",
]
BACKUP_ROOT = Path("_patch_backups") / PATCH_NAME


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def run_git(root: Path, *args: str) -> str:
    result = subprocess.run(
        ["git", *args],
        cwd=root,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        shell=False,
    )
    if result.returncode != 0:
        raise RuntimeError(result.stderr.strip() or "Git 命令执行失败")
    return result.stdout.strip()


def require_baseline(root: Path) -> None:
    head = run_git(root, "rev-parse", "HEAD")
    if head != BASELINE_SHA:
        raise RuntimeError(
            "Git基线不匹配，未写入。\n"
            f"要求：{BASELINE_SHA}\n实际：{head}\n"
            "请先确认本地 main 与指定Git提交一致；不要在未知版本上套用补丁。"
        )
    top = Path(run_git(root, "rev-parse", "--show-toplevel")).resolve()
    if top != root.resolve():
        raise RuntimeError(f"补丁必须放在项目根目录。当前Git根目录：{top}")


def require_clean_targets(root: Path) -> None:
    status = run_git(root, "status", "--porcelain", "--", *TARGETS)
    if status:
        raise RuntimeError(
            "目标文件已有本地修改或暂存内容，补丁停止，未写入：\n" + status
        )


def decode_file(raw: bytes):
    bom = raw.startswith(b"\xef\xbb\xbf")
    body = raw[3:] if bom else raw
    text = body.decode("utf-8")
    newline = "\r\n" if b"\r\n" in body else "\n"
    return bom, newline, text.replace("\r\n", "\n")


def encode_file(text: str, bom: bool, newline: str) -> bytes:
    body = text.replace("\n", newline).encode("utf-8")
    return (b"\xef\xbb\xbf" if bom else b"") + body


def replace_once(text: str, old: str, new: str, label: str) -> str:
    count = text.count(old)
    if count != 1:
        raise RuntimeError(
            f"{label}定位失败：预期恰好匹配1处，实际{count}处。未写入。"
        )
    return text.replace(old, new, 1)


def transform_test(text: str) -> str:
    text = replace_once(
        text,
        'const relaxed = () => ({ ...defaultLowMarketLimits(), 2: 300, 11: 800 });',
        '// 只放宽黄金宝箱和普通鱼竿；黄金鱼竿继续使用默认1999上限。\n'
        'const relaxed = () => ({ ...defaultLowMarketLimits(), 2: 300, 11: 800 });',
        "测试限价说明",
    )

    text = replace_once(
        text,
        '''test("22:25 sample: the five observed groups per page, 7475 bricks, exact balance", async () => {
  const h = harness(); h.limits = relaxed();
  assert.match((await h.run()).detail, /已确认10组.*普通鱼竿×20.*黄金鱼竿×10.*扣7475金砖，刷新1次/);
  assert.equal(h.balance, 1805);
  assert.deepEqual([...h.buys].sort(), captures[1].purchases.map(r => [r.page, r.goodsId]).sort());
  const before = h.writes().length;
  assert.equal((await h.run()).taskStatus, "skipped");
  assert.equal(h.writes().length, before);
});''',
        '''test("22:25 sample: the 1999 gold-rod cap skips 2000 offers, 3475 bricks, exact balance", async () => {
  const h = harness(); h.limits = relaxed();
  assert.match((await h.run()).detail, /已确认8组.*普通鱼竿×20.*扣3475金砖，刷新1次/);
  assert.equal(h.balance, 5805);
  assert.deepEqual([...h.buys].sort(), captures[1].purchases
    .filter(r => r.goodsId !== 12)
    .map(r => [r.page, r.goodsId]).sort());
  const before = h.writes().length;
  assert.equal((await h.run()).taskStatus, "skipped");
  assert.equal(h.writes().length, before);
});''',
        "22:25样例旧2000上限预期",
    )

    text = replace_once(
        text,
        'assert.match((await h.run({ send })).detail, /扣5275金砖，刷新1次/);',
        'assert.match((await h.run({ send })).detail, /扣1275金砖，刷新1次/);',
        "BON省略refresh样例扣款预期",
    )

    text = replace_once(
        text,
        '''test("22:25 sample with initial caps: 5275 including equality at 2000, expensive packs skipped", async () => {
  const h = harness();
  assert.match((await h.run()).detail, /已确认6组.*扣5275金砖.*超价4档/);
  assert.equal(h.balance, 4005); assert.deepEqual(h.buys, [[0,1],[0,3],[0,12],[1,1],[1,3],[1,12]]);
});''',
        '''test("22:25 sample with initial caps: default 1999 gold-rod cap skips 2000 offers", async () => {
  const h = harness();
  assert.match((await h.run()).detail, /已确认4组.*扣1275金砖.*超价6档/);
  assert.equal(h.balance, 8005); assert.deepEqual(h.buys, [[0,1],[0,3],[1,1],[1,3]]);
});

test("gold rod default limit is 1999: a 2000 offer skips unless the user raises the cap", async () => {
  assert.equal(defaultLowMarketLimits()[12], 1999);

  const capped = harness();
  capped.page = 1;
  capped.limits = { 1: 0, 2: 0, 3: 0, 11: 0, 12: 1999 };
  assert.equal((await capped.run()).taskStatus, "skipped");
  assert.deepEqual(capped.buys, []);
  assert.deepEqual(capped.writes(), []);

  const raised = harness();
  raised.page = 1;
  raised.limits = { 1: 0, 2: 0, 3: 0, 11: 0, 12: 2000 };
  assert.equal((await raised.run()).taskStatus, "completed");
  assert.deepEqual(raised.buys, [[1,12]]);
  assert.equal(raised.balance, 7280);
});''',
        "默认限价样例与1999/2000边界测试",
    )

    text = replace_once(
        text,
        'assert.deepEqual(h.buys, [[1,3],[1,12]]); assert.ok(!h.calls.includes("store_refresh"));',
        'assert.deepEqual(h.buys, [[1,3]]); assert.ok(!h.calls.includes("store_refresh"));',
        "已购买货架预期",
    )

    text = replace_once(
        text,
        'assert.equal(out.taskStatus, "completed"); assert.equal(h.buys.length, 3);\n  assert.equal(h.calls.filter(c => c === "store_goodslist").length, 4);',
        'assert.equal(out.taskStatus, "completed"); assert.equal(h.buys.length, 2);\n  assert.equal(h.calls.filter(c => c === "store_goodslist").length, 3);',
        "部分货架回包预期",
    )

    text = replace_once(
        text,
        'assert.equal(a.buys.length, 6); assert.equal(b.buys.length, 6);',
        'assert.equal(a.buys.length, 4); assert.equal(b.buys.length, 4);',
        "并发账号采购数量预期",
    )

    text = replace_once(
        text,
        'assert.match(on.taskResults.find(t => t.name === "每日黑市采购").detail, /扣7475金砖/);',
        'assert.match(on.taskResults.find(t => t.name === "每日黑市采购").detail, /扣3475金砖/);',
        "日常入口采购扣款预期",
    )

    text = replace_once(
        text,
        'assert.equal(h.writes().length, 11);',
        'assert.equal(h.writes().length, 9);',
        "日常入口写请求数量预期",
    )

    text = replace_once(
        text,
        'assert.equal(low.balance, 4005); assert.deepEqual(closed, ["high"]);',
        'assert.equal(low.balance, 8005); assert.deepEqual(closed, ["high"]);',
        "低关账号最终余额预期",
    )

    return text


def transform_current_state(text: str) -> str:
    text = replace_once(
        text,
        '更新于 2026-11-12（北京时间）。每日黑市实服修正版基于 GitHub main 的 `d6202fae8e951525478ed68d65bffcc3b30ca6cf`。',
        '更新于 2026-11-12（北京时间）。每日黑市维护基线为 GitHub main 的 `859000b394d1201b8391c07daa6f15eecfd4197f`。',
        "CURRENT_STATE基线",
    )
    text = replace_once(
        text,
        '| 12 | 黄金鱼竿 1012 | 5 | 2500 | 2000 |',
        '| 12 | 黄金鱼竿 1012 | 5 | 2500 | 1999 |',
        "CURRENT_STATE黄金鱼竿默认限价",
    )
    text = replace_once(
        text,
        '限价以每组金砖计，等于上限可买，0 停购该项。按服务器折扣还原整数折数，非整数价格按上取整判断是否可买。',
        '黄金鱼竿默认最高价固定为1999金砖：折后整组价为2000时超过上限并跳过，避免低关卡日常采购自动购买该商品。用户可在“黑市清单配置”中主动提高限价；限价等于实际整组价格时允许购买。\n\n限价以每组金砖计，等于上限可买，0 停购该项。按服务器折扣还原整数折数，非整数价格按上取整判断是否可买。',
        "CURRENT_STATE限价策略说明",
    )
    text = replace_once(
        text,
        '修正版使用默认限价，284关账号 16026 → 10626（扣5400），467关账号 22295 → 18015（扣4280），485关账号 4661 → 1699（扣2962）。前两号分别到账青铜4、铂金2、黄金鱼竿10，第三号到账青铜4、铂金2、黄金鱼竿5，另一组黄金鱼竿因余额不足跳过。三个账号各刷新一次，最后完整角色包的库存增量与逐笔奖励一致；同日再执行全部跳过，零购买、零刷新、扣款0。随后467关账号将黄金宝箱和普通鱼竿限价设为300/800，在第1页补购黄金宝箱1、普通鱼竿10，扣1100，余额18015 → 16915，刷新0次；再次运行也零写入、零扣款。',
        '11月12日三账号实服验证按当次脱敏回放中记录的限价执行（黄金鱼竿 goodsId=12 的记录限价均为2000，非当前默认值）：284关账号 16026 → 10626（扣5400），467关账号 22295 → 18015（扣4280），485关账号 4661 → 1699（扣2962）。前两号分别到账青铜4、铂金2、黄金鱼竿10，第三号到账青铜4、铂金2、黄金鱼竿5，另一组黄金鱼竿因余额不足跳过。三个账号各刷新一次，最后完整角色包的库存增量与逐笔奖励一致；同日再执行全部跳过，零购买、零刷新、扣款0。随后467关账号将黄金宝箱和普通鱼竿限价设为300/800，在第1页补购黄金宝箱1、普通鱼竿10，扣1100，余额18015 → 16915，刷新0次；再次运行也零写入、零扣款。上述实服采购记录不代表当前默认限价行为；当前默认1999时，2000金砖整组会跳过。',
        "CURRENT_STATE实服限价口径",
    )
    text = replace_once(
        text,
        '黑市专项26项、全量564项离线回归、维护检查和生产构建通过。三个账号及一次配置补购的实服脱敏业务回包加入既有题名为 `daily-market-20261111.json` 的测试样例。验证通过 Node 调用交付业务函数与当前生产 WebSocket 类，BIN认证和网络桥接复用项目协议。Windows Chrome 页面实操、4000关实际开放边界及跨日场景仍见 TODO-022。',
        '此前记录的黑市专项26项、全量564项离线回归、维护检查和生产构建曾通过；但提交 `859000b394d1201b8391c07daa6f15eecfd4197f` 的 GitHub Actions run `43188759390` 实际为556/564通过、8项失败，全部位于 `test/dailyBlackMarket.test.js`，原因是旧断言仍预期黄金鱼竿2000上限可购买。当前补丁仅修正这些测试预期并增加1999/2000边界回归，不修改采购业务代码；应用后由安装器执行完整 `verify`，通过前不将CI标记为恢复。三个账号及一次配置补购的实服脱敏业务回包加入既有题名为 `daily-market-20261111.json` 的测试样例。Windows Chrome页面实操、4000关实际开放边界及跨日场景仍见TODO-022。',
        "CURRENT_STATE CI证据",
    )
    return text


def transform_module_map(text: str) -> str:
    text = replace_once(
        text,
        '更新于 2026-11-12。每日黑市实服核对基线为 `d6202fae8e951525478ed68d65bffcc3b30ca6cf`，路径相对于项目根目录。',
        '更新于 2026-11-12。每日黑市维护基线为 `859000b394d1201b8391c07daa6f15eecfd4197f`，路径相对于项目根目录。',
        "MODULE_MAP基线",
    )
    text = replace_once(
        text,
        '| 每日黑市采购 | `src/utils/batch/dailyBlackMarket.js`、`src/utils/dailyTaskRunner.js`、`src/utils/batch/tasksStore.js`、`src/views/BatchDailyTasks.vue` | 4000关分流、本机整组限价、BON第0页省略字段、首刷与回包核对。服务器清单同步入口仍在 `tasksUpstreamExtras.js` | `node scripts/maintenance/test.mjs daily-market` |',
        '| 每日黑市采购 | `src/utils/batch/dailyBlackMarket.js`、`src/utils/dailyTaskRunner.js`、`src/utils/batch/tasksStore.js`、`src/views/BatchDailyTasks.vue` | 4000关分流、本机整组限价（黄金鱼竿默认1999，整组2000跳过）、BON第0页省略字段、首刷与回包核对。服务器清单同步入口仍在 `tasksUpstreamExtras.js` | `node scripts/maintenance/test.mjs daily-market`；`test/dailyBlackMarket.test.js`覆盖限价边界 |',
        "MODULE_MAP黑市索引",
    )
    return text


def transform_todo(text: str) -> str:
    text = replace_once(
        text,
        '更新于 2026-11-11（北京时间）。每日黑市核对基线为 `d6202fae8e951525478ed68d65bffcc3b30ca6cf`。',
        '更新于 2026-11-12（北京时间）。每日黑市维护基线为 `859000b394d1201b8391c07daa6f15eecfd4197f`。',
        "TODO基线",
    )
    text = replace_once(
        text,
        '| TODO-022 | 中 | 每日黑市按主线分流现场验收 | 三BIN默认限价实购与同日重复已通过，待 Windows Chrome、4000关边界和跨日验收 |',
        '| TODO-022 | 中 | 每日黑市按主线分流现场验收 | 三BIN实服采购与同日重复已通过（按当次回放限价）；当前默认1999限价待现场验收，另待 Windows Chrome、4000关边界和跨日验收 |',
        "TODO-022总表",
    )
    text = replace_once(
        text,
        '- 已完成2026-11-12三BIN默认限价自动实购、完整余额和库存回读、同日再次执行零写入。实服BON第0页省略refresh的兼容已修复，三个账号与配置补购的回包加入专项回归；黄金宝箱300/普通鱼竿800的两组补购和再次零写入也已实测。',
        '- 已完成2026-11-12三BIN实服采购、完整余额和库存回读、同日再次执行零写入。实服BON第0页省略refresh的兼容已修复，三个账号与配置补购的回包加入专项回归；黄金宝箱300/普通鱼竿800的两组补购和再次零写入也已实测。上述实服回放按当次记录的限价执行，黄金鱼竿限价为2000，不代表当前默认值。',
        "TODO-022实服证据口径",
    )
    text = replace_once(
        text,
        '- 待验证 Windows Chrome 页面的实际入口与本机限价持久化，以及次日重新出现第0页时的首刷。',
        '- 当前代码默认黄金鱼竿（goodsId=12）最高价为1999；折后整组价2000时应超价跳过。历史实服回放记录中的该商品限价为2000，保留为历史配置证据，不作为当前默认值验收。\n'
        '- GitHub Actions run `43188759390` 在提交 `859000b394d1201b8391c07daa6f15eecfd4197f` 上为556/564通过，8项失败均为测试仍预期2000限价可买。本补丁仅更新测试和管理文档，增加1999/2000边界断言。\n'
        '- 待验证 Windows Chrome 页面的实际入口与本机限价持久化，以及次日重新出现第0页时的首刷；应用补丁后需运行 `pnpm verify` 并推送后确认Ubuntu/Windows CI恢复。',
        "TODO-022待验收",
    )
    return text


def transform_maintenance(text: str) -> str:
    text = replace_once(
        text,
        '11月12日实服验证已完成三账号默认限价采购和同日重复，第二号两档配置补购扣1100且无额外刷新，回放样例包括BON第0页省略refresh、浮点折扣与整数扣款、余额不足跳过。专项26项和全量564项回归通过。页面和4000关边界仍按TODO-022验收。',
        '11月12日实服验证已完成三账号采购和同日重复，第二号两档配置补购扣1100且无额外刷新，回放样例包括BON第0页省略refresh、浮点折扣与整数扣款、余额不足跳过。该批实服回放记录的黄金鱼竿限价为2000；当前默认值为1999，2000价位应跳过。专项26项和全量564项是此前记录的验证结果，最新GitHub Actions的8项测试预期失败见下方限价测试维护记录。',
        "MAINTENANCE历史实服口径",
    )
    anchor = '## 一键答题维护（2026-11-11）'
    section = '''## 每日黑市限价测试预期维护（2026-11-12）

输入基线：GitHub main `859000b394d1201b8391c07daa6f15eecfd4197f`。黄金鱼竿 goodsId=12 的业务默认限价为1999金砖，折后整组价2000时按超价跳过；本轮不修改 `src/utils/batch/dailyBlackMarket.js`，也不修改历史实服回放中记录的2000限价。

修改范围：仅更新 `test/dailyBlackMarket.test.js` 中依赖旧2000上限的汇总、余额、购买数量和请求数量预期，新增默认1999/整组2000边界测试；同步 CURRENT_STATE、MODULE_MAP、TODO、项目台账。实服BIN、Token、游戏请求和采购配置均不触碰。

在项目根目录运行 `python .\\patch_daily_black_market_limit_tests_20261112.py --check`、`--apply`。`--apply` 自动备份目标文件并执行 `node scripts/maintenance/verify.mjs`（维护检查、全量离线回归和生产构建）；任一步失败自动回滚。恢复运行 `python .\\patch_daily_black_market_limit_tests_20261112.py --restore latest`。备份位于 `_patch_backups/daily_black_market_limit_tests_20261112/`。本补丁不执行Git提交、推送或部署。

'''
    text = replace_once(text, anchor, section + anchor, "MAINTENANCE新增限价维护说明")
    return text


def transform_project_index(text: str) -> str:
    text = replace_once(
        text,
        '最近整理：2026-11-12（北京时间） | DAILY_BLACK_MARKET_LIVE_20261112\n'
        '业务输入：GitHub main / d6202fae8e951525478ed68d65bffcc3b30ca6cf。',
        '最近整理：2026-11-12（北京时间） | DAILY_BLACK_MARKET_LIMIT_TEST_20261112\n'
        '业务输入：GitHub main / 859000b394d1201b8391c07daa6f15eecfd4197f。',
        "项目台账首页基线",
    )
    insert_before = '[2026-11-12] DAILY_BLACK_MARKET_LIVE_20261112'
    section = '''[2026-11-12] DAILY_BLACK_MARKET_LIMIT_TEST_20261112
输入：GitHub main / 859000b394d1201b8391c07daa6f15eecfd4197f。
策略：保留每日黑市黄金鱼竿 goodsId=12 默认最高价1999金砖；折后整组价2000时超价跳过。历史实服回放记录的限价为2000，不代表当前默认配置。
CI：Actions run 43188759390 在该提交上556/564通过，8项失败集中于 test/dailyBlackMarket.test.js，均为旧测试预期黄金鱼竿2000限价可购买，与当前1999默认策略不一致。
修改：仅修正测试预期并新增1999/2000边界回归；同步CURRENT_STATE、MODULE_MAP、TODO、MAINTENANCE及本台账。不修改黑市采购业务代码、历史BIN回放或商品配置。
验证：安装器应用后自动执行 node scripts/maintenance/verify.mjs；未执行前不宣称本地全量验证或GitHub CI恢复。无实服请求，不提交/推送/部署。
交付：patch_daily_black_market_limit_tests_20261112.py，基线SHA预检、目标文件冲突保护、原字节备份、验证失败自动回滚及恢复。

'''
    text = replace_once(text, insert_before, section + insert_before, "项目台账新增记录")
    text = replace_once(
        text,
        '默认限价真实采购扣款5400/4280/2962，三个账号各首刷一次，完整库存增量与奖励一致；同日再次执行全部零写入、零扣款。',
        '按当次回放记录的限价真实采购扣款5400/4280/2962，三个账号各首刷一次，完整库存增量与奖励一致；该批黄金鱼竿限价为2000，属于历史配置；同日再次执行全部零写入、零扣款。',
        "项目台账实服限价口径",
    )
    text = replace_once(
        text,
        '新增三账号及两档补购的脱敏实服回放，黑市26项、全量564项、维护检查与生产构建通过。Windows Chrome、4000关和跨日留在TODO-022。',
        '新增三账号及两档补购的脱敏实服回放；此前本地记录的黑市26项、全量564项、维护检查与生产构建曾通过。随后GitHub Actions发现8项测试预期与当前1999默认限价不一致，详见DAILY_BLACK_MARKET_LIMIT_TEST_20261112。Windows Chrome、4000关和跨日留在TODO-022。',
        "项目台账历史验证状态",
    )
    return text


TRANSFORMS = {
    "test/dailyBlackMarket.test.js": transform_test,
    "docs/CURRENT_STATE.md": transform_current_state,
    "docs/MODULE_MAP.md": transform_module_map,
    "docs/TODO.md": transform_todo,
    "docs/MAINTENANCE.md": transform_maintenance,
    "PROJECT_INDEX_AND_CHANGELOG.txt": transform_project_index,
}


def build_outputs(root: Path):
    outputs = {}
    originals = {}
    for rel in TARGETS:
        path = root / rel
        if not path.is_file():
            raise RuntimeError(f"缺少目标文件：{rel}")
        raw = path.read_bytes()
        bom, newline, text = decode_file(raw)
        transformed = TRANSFORMS[rel](text)
        outputs[rel] = encode_file(transformed, bom, newline)
        originals[rel] = raw
    return originals, outputs


def atomic_write(path: Path, data: bytes) -> None:
    temp = path.with_name(path.name + ".patch_tmp")
    if temp.exists():
        raise RuntimeError(f"发现残留临时文件，停止：{temp}")
    try:
        temp.write_bytes(data)
        os.chmod(temp, stat.S_IMODE(path.stat().st_mode) if path.exists() else 0o644)
        os.replace(temp, path)
    finally:
        if temp.exists():
            temp.unlink()


def latest_backup(root: Path) -> Path:
    folder = root / BACKUP_ROOT
    if not folder.is_dir():
        raise RuntimeError("未找到本补丁备份目录")
    candidates = [p for p in folder.iterdir() if p.is_dir() and (p / "manifest.json").is_file()]
    if not candidates:
        raise RuntimeError("未找到可恢复的备份记录")
    return sorted(candidates, key=lambda p: p.name)[-1]


def load_manifest(folder: Path):
    return json.loads((folder / "manifest.json").read_text(encoding="utf-8"))


def write_manifest(folder: Path, manifest) -> None:
    path = folder / "manifest.json"
    path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def rollback_from_backup(root: Path, folder: Path, manifest, allow_before_or_after=False) -> None:
    entries = manifest["files"]
    for rel, info in entries.items():
        current = (root / rel).read_bytes()
        digest = sha256(current)
        allowed = {info["after_sha256"]}
        if allow_before_or_after:
            allowed.add(info["before_sha256"])
        if digest not in allowed:
            raise RuntimeError(
                f"恢复冲突：{rel} 已被后续编辑，当前SHA256={digest}。"
                "未覆盖任何目标文件。"
            )
    for rel in entries:
        backup = folder / rel
        if not backup.is_file():
            raise RuntimeError(f"备份文件缺失：{backup}")
    for rel in entries:
        atomic_write(root / rel, (folder / rel).read_bytes())


def run_verify(root: Path) -> int:
    print("\n执行完整维护验证：node scripts/maintenance/verify.mjs")
    try:
        result = subprocess.run(
            ["node", "scripts/maintenance/verify.mjs"],
            cwd=root,
            shell=False,
        )
    except FileNotFoundError:
        print("错误：未找到 node，无法执行验证。", file=sys.stderr)
        return 127
    return result.returncode


def do_check(root: Path) -> None:
    require_baseline(root)
    require_clean_targets(root)
    originals, outputs = build_outputs(root)
    print("预检通过，未写入任何文件。")
    print(f"Git基线：{BASELINE_SHA}")
    print(f"目标文件：{len(TARGETS)}")
    for rel in TARGETS:
        print(f"  {rel}: {len(originals[rel])} -> {len(outputs[rel])} bytes")
    print("业务源码 src/utils/batch/dailyBlackMarket.js 不在修改范围内。")


def do_apply(root: Path) -> None:
    require_baseline(root)
    require_clean_targets(root)
    originals, outputs = build_outputs(root)

    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    backup = root / BACKUP_ROOT / stamp
    if backup.exists():
        raise RuntimeError(f"备份目录已存在：{backup}")
    backup.mkdir(parents=True, exist_ok=False)

    manifest = {
        "patch": PATCH_NAME,
        "baseline_sha": BASELINE_SHA,
        "created_at": datetime.now().isoformat(timespec="seconds"),
        "status": "applying",
        "files": {},
    }
    for rel in TARGETS:
        saved = backup / rel
        saved.parent.mkdir(parents=True, exist_ok=True)
        saved.write_bytes(originals[rel])
        manifest["files"][rel] = {
            "before_sha256": sha256(originals[rel]),
            "after_sha256": sha256(outputs[rel]),
        }
    write_manifest(backup, manifest)

    written = []
    try:
        for rel in TARGETS:
            atomic_write(root / rel, outputs[rel])
            written.append(rel)
        manifest["status"] = "applied_verifying"
        write_manifest(backup, manifest)

        code = run_verify(root)
        if code != 0:
            raise RuntimeError(f"完整验证失败，退出码：{code}")

        manifest["status"] = "applied_verified"
        manifest["verified_at"] = datetime.now().isoformat(timespec="seconds")
        write_manifest(backup, manifest)
        print("\n补丁应用及完整验证成功。")
        print(f"备份目录：{backup.relative_to(root)}")
        print("未执行Git提交、推送或部署。")
    except Exception:
        print("\n应用/验证未完成，正在按原始字节自动回滚……", file=sys.stderr)
        for rel in written:
            current = (root / rel).read_bytes()
            if sha256(current) != manifest["files"][rel]["after_sha256"]:
                raise RuntimeError(f"自动回滚冲突：{rel} 已被其他进程修改。备份保留在 {backup}")
        for rel in written:
            atomic_write(root / rel, originals[rel])
        manifest["status"] = "rolled_back_after_failure"
        manifest["rolled_back_at"] = datetime.now().isoformat(timespec="seconds")
        write_manifest(backup, manifest)
        raise


def do_restore(root: Path, which: str) -> None:
    folder = latest_backup(root) if which == "latest" else (root / which).resolve()
    if not folder.is_dir() or not (folder / "manifest.json").is_file():
        raise RuntimeError(f"无效备份目录：{folder}")
    manifest = load_manifest(folder)
    if manifest.get("patch") != PATCH_NAME:
        raise RuntimeError("备份记录不属于本补丁")
    if manifest.get("status") not in {"applied_verified", "applied_verifying"}:
        raise RuntimeError(f"当前备份状态不可恢复：{manifest.get('status')}")
    rollback_from_backup(root, folder, manifest, allow_before_or_after=True)
    manifest["status"] = "restored"
    manifest["restored_at"] = datetime.now().isoformat(timespec="seconds")
    write_manifest(folder, manifest)
    print("已恢复本次补丁应用前的原始文件字节。")
    print(f"备份保留：{folder}")


def do_verify_only(root: Path) -> None:
    folder = latest_backup(root)
    manifest = load_manifest(folder)
    if manifest.get("patch") != PATCH_NAME or manifest.get("status") not in {"applied_verified", "applied_verifying"}:
        raise RuntimeError("未找到已应用的本补丁状态")
    for rel, info in manifest["files"].items():
        current = (root / rel).read_bytes()
        if sha256(current) != info["after_sha256"]:
            raise RuntimeError(f"{rel} 与补丁应用后的内容不一致，停止验证")
    code = run_verify(root)
    if code != 0:
        raise RuntimeError(f"完整验证失败，退出码：{code}")
    manifest["status"] = "applied_verified"
    manifest["verified_at"] = datetime.now().isoformat(timespec="seconds")
    write_manifest(folder, manifest)
    print("完整验证通过。")


def main() -> int:
    parser = argparse.ArgumentParser(description="每日黑市黄金鱼竿1999限价测试维护补丁")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--check", action="store_true", help="只读检查基线和目标内容")
    group.add_argument("--apply", action="store_true", help="备份、应用并运行完整验证")
    group.add_argument("--restore", nargs="?", const="latest", help="恢复 latest 或指定备份目录")
    group.add_argument("--verify-only", action="store_true", help="对已应用补丁重新运行完整验证")
    args = parser.parse_args()

    root = Path(__file__).resolve().parent
    try:
        if args.check:
            do_check(root)
        elif args.apply:
            do_apply(root)
        elif args.restore is not None:
            do_restore(root, args.restore)
        elif args.verify_only:
            do_verify_only(root)
        return 0
    except Exception as exc:
        print(f"停止：{exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
