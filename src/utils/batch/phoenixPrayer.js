// 2026-11-13 期。后续轮换需要核对活动、券和奖励档位的 ID。
import { gameDateKey } from '../campReadOnly.js';
import { getGameNow } from '../autoSchedule/activityCycle.js';
import { pickArenaTargetId } from './connectionManager.js';

const PASS = 2611131;
const SIGN = 2611135;
const TICKET = 5295;
const START = Date.parse('2026-11-13T00:00:00+08:00');
const END = Date.parse('2026-11-20T00:00:00+08:00');
const DAILY = [[261113101, 1], [261113102, 1], [261113103, 1], [261113104, 5], [261113105, 10]];
// 本期 5/10/15/20 档连续 ID 68..71 来自实包。后续按本期每5抽顺延，
// 只走首版七日每日十抽覆盖的档位，并逐档核对服务端已领记录。
const MILESTONES = Array.from({length: 14}, (_, index) => [(index + 1) * 5, 68 + index]);
const nat = v => Number.isSafeInteger(v) && v >= 0;
const map = v => v !== null && typeof v === 'object' && !Array.isArray(v);
function requireState(condition, message) {
  if (!condition) throw new Error(message);
}
export function drawSize(today, tickets) {
  requireState(nat(today) && nat(tickets), '每日进度或券数无效');
  if (today >= 10 || tickets === 0) return 0;
  return today === 0 && tickets >= 10 ? 10 : 1;
}
function warFrom(data, day) {
  const war = data?.activity?.warOrderActivityInfo?.[PASS];
  requireState(map(war?.complete) && map(war.taskClaimed) && nat(war.dailyTime) &&
    gameDateKey(war.dailyTime * 1000) === day, '战令每日进度或所属日期未确认');
  const today = war.complete[261113105];
  requireState(nat(today) && nat(war.complete[261113142]), '抽奖进度字段缺失');
  return war;
}
function totalFrom(info, war) {
  requireState(map(info), '抽奖查询缺少状态');
  const total = info.lotteryNum === undefined && war.complete[261113142] === 0 ? 0 : info.lotteryNum;
  requireState(nat(total) && total >= war.complete[261113105], '累计抽数与每日进度不符');
  return total;
}
function readTickets(role) {
  requireState(map(role?.items), '角色背包未确认');
  const count = role.items[TICKET] === undefined ? 0 : role.items[TICKET]?.quantity;
  requireState(nat(count), '活动券数量无效');
  return count;
}

export async function runPhoenixPrayer({send, storage, now = Date.now, stopped = () => false, log = () => {}, expectedRole}) {
  const start = now(), day = gameDateKey(start);
  if (start < START || start >= END) return '本期未开放，跳过';
  const check = () => {
    requireState(!stopped(), '用户已停止');
    requireState(now() < END && gameDateKey(now()) === day, '已跨活动日，请重新执行');
  };
  const call = (cmd, body = {}) => { check(); return send(cmd, body); };
  const role = (await call('role_getroleinfo')).role;
  requireState(nat(role?.roleId) && role.roleId > 0, '角色身份未确认');
  const roleId = role.roleId;
  if (expectedRole) requireState(String(roleId) === String(expectedRole), '实服角色与所选账号不匹配');
  const key = 'xyzw_phoenix_2611131:' + roleId + ':' + day;
  const pendingKey = key + ':draw';
  const passKey = key + ':pass';
  const arenaKey = key + ':arena';
  const catalog = (await call('activity_get')).activity;
  requireState(map(catalog?.warOrderActivityInfo) && map(catalog.commonActivityInfo), '活动目录缺失');
  if (!Object.hasOwn(catalog.warOrderActivityInfo, PASS)) return '未开放本期玄鸟战令，跳过';
  let sign = catalog.commonActivityInfo[SIGN];
  requireState(map(sign?.record), '点卯记录缺失');
  const getWar = async () => warFrom(await call('activity_warorderget', {actId: PASS}), day);
  let war = await getWar();
  const getLottery = async () => {
    const info = (await call('activity_getlotteryinfo')).lotteryInfo;
    const total = totalFrom(info, war);
    const claimed = info.cumulativeClaimedMap ?? {};
    requireState(map(claimed), '累计领奖状态无效');
    return {total, claimed};
  };
  let lottery = await getLottery();
  let today = war.complete[261113105];
  const initial = today;
  let tasks = 0, milestones = 0, passRewards = 0;
  const getTickets = async () => {
    const fresh = (await call('role_getroleinfo')).role;
    requireState(fresh?.roleId === roleId, '回读角色不符');
    return readTickets(fresh);
  };
  function reconcileDraw() {
    const raw = storage.getItem(pendingKey);
    if (raw === null) return;
    const p = JSON.parse(raw);
    requireState(nat(p.today) && nat(p.total) && [1,10].includes(p.size) &&
      today >= p.today + p.size && lottery.total >= p.total + p.size,
      '上一次抽奖结果待核验，已停止消费');
    storage.removeItem(pendingKey);
  }
  reconcileDraw();
  requireState(nat(war.complete[261113102]), '竞技场任务进度缺失，未执行祈愿');
  if (war.complete[261113102] >= 1) {
    storage.removeItem(arenaKey);
  } else {
    requireState(storage.getItem(arenaKey) === null, '上次竞技场结果待核验，未重复挑战；请核对游戏内进度');
    const hour = getGameNow(now()).hour;
    requireState(hour >= 6 && hour < 22, '竞技场未达标，当前不在北京时间06:00–22:00开放范围');
    log('竞技场未完成，仅挑战1次，使用当前阵容');
    const battleVersion = (await call('fight_startlevel')).battleData?.version;
    requireState(Number.isSafeInteger(battleVersion) && battleVersion > 0, '当前账号战斗版本未确认，未发起竞技场挑战');
    await call('arena_startarea');
    const targets = await call('arena_getareatarget');
    const targetId = pickArenaTargetId(targets);
    requireState(Number.isSafeInteger(targetId) && targetId > 0 && targetId !== roleId, '竞技场对手未确认，未发起挑战');
    // Re-read before spending a challenge, including changes made on another device.
    war = await getWar();
    if (war.complete[261113102] < 1) {
      requireState(nat(war.complete[261113102]), '竞技场任务进度缺失');
      const marker = JSON.stringify({targetId, at: now()});
      storage.setItem(arenaKey, marker);
      requireState(storage.getItem(arenaKey) === marker, '竞技场防重复记录保存失败');
      try { await call('fight_startareaarena', {targetId, battleVersion}); }
      catch (error) {
        if (Number.isInteger(error.code) && error.code > 0 && error.requestCmd === 'fight_startareaarena') storage.removeItem(arenaKey);
        throw error;
      }
      war = await getWar();
    }
    requireState(nat(war.complete[261113102]) && war.complete[261113102] >= 1,
      '竞技场挑战后进度尚未确认，停止祈愿且不重复挑战');
    storage.removeItem(arenaKey);
    log('竞技场任务已回读确认，继续凤仪祈愿');
    await getTickets();
    today = war.complete[261113105];
    lottery = await getLottery();
    sign = (await call('activity_get')).activity?.commonActivityInfo?.[SIGN];
    requireState(map(sign?.record), '竞技场后点卯记录缺失');
  }
  const signed = Object.values(sign.record).some(t => nat(t) && t > 0 && gameDateKey(t * 1000) === day);
  if (!signed) {
    const reply = await call('activity_claimsignreward', {activityId: SIGN, patchDay: 0});
    const record = reply.activity?.commonActivityInfo?.[SIGN]?.record;
    requireState(map(record) && Object.values(record).some(t => nat(t) && t > 0 && gameDateKey(t * 1000) === day), '点卯回执待核验');
    log('已确认当日点卯');
  }
  async function collect() {
    for (const [threshold, id] of MILESTONES) {
      if (lottery.total < threshold || lottery.claimed[id] === true) continue;
      let reply;
      try { reply = await call('activity_claimlotterycumulative', {id}); }
      catch (error) {
        if (threshold <= 20) throw error;
        log('累计 ' + threshold + ' 抽档位 ' + id + ' 未确认，后续达标奖励请在游戏内领取');
        break;
      }
      requireState(reply.lotteryInfo?.cumulativeClaimedMap?.[id] === true, '累计奖励回执不符：' + id);
      lottery.claimed[id] = true;
      milestones++;
    }
    // 本期任务从 142 起，逐项与本期服务端任务键相交。141 未有对应规则。
    const period = Object.keys(war.complete).map(Number)
      .filter(id => id >= 261113142 && id <= 261113159)
      .map(id => [id, (id - 261113141) * 10]);
    for (const [id, target] of [...DAILY, ...period]) {
      if (!nat(war.complete[id]) || war.complete[id] < target || war.taskClaimed[id] === true) continue;
      storage.setItem(passKey, 'pending');
      let data;
      try { data = await call('activity_warordertaskclaim', {actId: PASS, missionId: id}); }
      catch (error) {
        if (error.code === 700010) { log('任务 ' + id + ' 尚未达标'); continue; }
        throw error;
      }
      requireState(data.activity?.warOrderActivityInfo?.[PASS]?.taskClaimed?.[id] === true, '任务领奖待核验：' + id);
      war.taskClaimed[id] = true;
      tasks++;
    }
    // 以已领任务集合记账，手动先领任务、刷新及中途退出均可继续领战令。
    const revision = JSON.stringify(Object.keys(war.taskClaimed).filter(k => war.taskClaimed[k] === true).sort());
    if (revision === '[]' || storage.getItem(passKey) === revision) return;
    let data;
    try { data = await call('activity_warorderrewardclaim', {actId: PASS}); }
    catch (error) {
      // 同一测试号领完后再次查询该领奖命令，实服返回 3500020。
      if (error.code !== 3500020) throw error;
      storage.setItem(passKey, revision);
      return;
    }
    requireState(map(data.activity?.warOrderActivityInfo?.[PASS]) || Array.isArray(data.reward), '战令领奖回执待核验');
    if (data.reward?.length) passRewards++;
    storage.setItem(passKey, revision);
  }
  let tickets = await getTickets();
  while (true) {
    // 其他设备可能已经完成部分次数，消费前重新读取当日进度。
    if (drawSize(today, tickets)) {
      war = await getWar();
      today = war.complete[261113105];
      lottery = await getLottery();
      tickets = await getTickets();
    }
    const size = drawSize(today, tickets);
    if (size) {
      // 十连只在当日 0 次时执行。服务端未回读确认的抽奖跨刷新保留。
      storage.setItem(pendingKey, JSON.stringify({today, total: lottery.total, size}));
      let reply;
      try { reply = await call('activity_lottery', {times: size}); }
      catch (error) {
        if (Number.isInteger(error.code) && error.code > 0 && error.requestCmd === 'activity_lottery') storage.removeItem(pendingKey);
        throw error;
      }
      requireState(reply?.lotteryInfo?.lotteryNum === lottery.total + size, '抽奖回执待核验');
      war = await getWar();
      today = war.complete[261113105];
      lottery = await getLottery();
      reconcileDraw();
      log('本日已抽 ' + today + '/10 次');
    }
    await collect();
    tickets = await getTickets();
    if (!drawSize(today, tickets)) break;
  }
  return '本日 ' + initial + ' → ' + today + '/10 次，剩券 ' + tickets +
    '；任务 ' + tasks + ' 项，抽奖达标 ' + milestones + ' 档，战令领奖 ' + passRewards + ' 次' +
    (today < 10 ? '（券不足）' : '') + (lottery.total >= 75 ? '；超过本版70抽范围的达标奖励请手动领取' : '');
}
