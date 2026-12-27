import { paceClubRequest } from "./clubRequestPacer.js";
// 月赛助威的邮件和俱乐部兑换。拍手器和助威币为两种独立资源。
import { withBrowserMutex } from "./browserMutex.js";
import { quantity, runClubShop, sumReward } from "./clubShop.js";
import { gameDateKey } from "../campReadOnly.js";

const COIN = 2101;
const GOODS = [
  { id: 7, item: 3007, amount: 100, name: "100红色随机碎片" },
  { id: 8, item: 1022, amount: 2000, name: "2000白玉" },
];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const uint = value => Number.isSafeInteger(value) && value >= 0;
const dict = value => value && typeof value === "object" && !Array.isArray(value);
const fail = reason => { throw Object.assign(new Error(reason), { reason }); };

function checkDelta(data, roleId) {
  if (data?.role?.roleId && data.role.roleId !== roleId) fail("回包角色发生变化");
}

function coinMail(row, roleId) {
  if (row?.category !== 0 || row.state === 3 || row.haveAttachments === false) return false;
  const match = row.attachments?.some(a => Number(a?.type) === 3 && Number(a.id) === COIN && uint(a.num) && a.num > 0);
  if (!match) return false;
  if (![1, 2].includes(row.state) || !uint(row.id) || !row.id || (row.roleId && row.roleId !== roleId))
    fail("助威币邮件状态或角色不匹配");
  return true;
}

async function findMail(request, roleId) {
  let lastId = 0;
  for (let page = 0; page < 4; page++) {
    const data = await request("mail_getlist", { lastId, size: 60, category: [0, 4, 5] });
    if (!Array.isArray(data?.list)) fail("未取得完整邮件列表");
    const target = data.list.find(row => coinMail(row, roleId));
    if (target || !data.left) return target;
    const next = data.list.at(-1)?.id;
    if (!uint(next) || !next || lastId === next) break;
    lastId = next;
  }
  fail("邮件列表未查完，请先在游戏内核对");
}

// 事务中只做同步查重和登记。同一封信以邮件 ID 去重，商品按角色和北京时间日期分别登记。
// 已发出但回执不明的动作不重放。商店已购时直接采信新列表，不再尝试相同商品。
async function mark(options, key, state) {
  return withBrowserMutex(key, tx => {
    const storage = options.storage ?? globalThis.localStorage;
    const prior = tx?.previous ?? storage.getItem(key);
    if (state === "pending" && prior != null) return prior;
    if (state === null) storage.removeItem(key);
    else storage.setItem(key, state);
    if (storage.getItem(key) !== state) fail("无法保存防重复记录");
    tx?.remember(state);
    return null;
  }, options.env);
}

// 限定于当前连接。保护函数只交给本地发送队列，不进入请求参数。
export function warGuessChannel(deps, account, stopped, nextPace = () => "monthly") {
  const { tokenStore: store, tokens } = deps;
  const { id, token } = account;
  const client = store.getWebSocketClient?.(id);
  const socket = client?.socket;
  const current = () => tokens.value.some(t => t.id === id && t.token === token)
    && (!store.getWebSocketClient || (!!client && client === store.getWebSocketClient(id) && socket === client.socket));
  const send = async (cmd, params, timeout = 8000, allowed = () => true) => {
    const ready = () => !stopped() && current() && allowed();
    const pace = deps.clubPace ?? paceClubRequest;
    const data = await pace(() => client?.sendWithPromise && cmd !== "role_getroleinfo"
      ? client.sendWithPromise(cmd, params, timeout, ready)
      : store.sendMessageWithPromise(id, cmd, params, timeout), ready, nextPace());
    if (!current()) fail("账号或连接已更换");
    if (data?.code != null && Number(data.code) !== 0)
      throw Object.assign(new Error(cmd), { code: Number(data.code) });
    return data;
  };
  return { send, current, client };
}

export async function runWarGuessRewards(options) {
  const { send, expectedRole, stopped = () => false, now = Date.now, sleep = pause, afterCheer = false } = options;
  const day = gameDateKey(now());
  const notes = [];
  let roleId, club, balance, latestRole, activeKey, stage = "读取角色", changed = false;
  const result = (status, text) => ({ status, detail: [...notes, text].filter(Boolean).join("，") });
  const ready = () => !stopped() && day === gameDateKey(now());
  const check = () => {
    if (!ready()) fail(stopped() ? "已停止" : "日期已切换");
  };
  let lastCommand;
  async function request(cmd, params = {}) {
    check();
    lastCommand = cmd;
    const data = await send(cmd, params, 8000, ready);
    if (data?.code != null && Number(data.code) !== 0)
      throw Object.assign(new Error(cmd), { code: Number(data.code) });
    return data;
  }
  async function readRole() {
    const role = (await request("role_getroleinfo"))?.role;
    if (!uint(role?.roleId) || !role.roleId || (roleId && role.roleId !== roleId)
      || (Number(expectedRole) > 0 && String(role.roleId) !== String(expectedRole)))
      fail("角色不匹配");
    if (roleId && role.legionId !== club) fail("俱乐部发生变化");
    roleId = role.roleId;
    club = role.legionId;
    latestRole = role;
    const coins = quantity(role, COIN, true);
    if (coins === null) fail("助威币余额无法确认");
    return { role, coins };
  }
  // 道具 1038 与 2101 的余额和限购独立。正常无邮件、币不足、7/8 已购都继续。
  // 沿用原有助威成功、角色核对及结算异常中止规则。
  async function finish(text) {
    if (!Number.isSafeInteger(club) || club <= 0)
      return result(changed ? "completed" : "skipped", "未确认当前俱乐部，跳过兑换");
    notes.push(text);
    stage = "兑换宠物蛋及红玉";
    if (quantity(latestRole, 1038, true) === 0)
      return result(changed ? "completed" : "skipped", "道具 1038 不足，跳过宠物蛋和红玉");
    const extra = await runClubShop({
      send, stopped, now, allowed: ready, expectedRole: roleId, expectedClub: club,
      storage: options.storage, env: options.env,
    }, "monthly");
    return result(changed && extra.status === "skipped" ? "completed" : extra.status, extra.detail);
  }
  async function list() {
    const counts = (await request("legion_storegoodslist"))?.buyGoods;
    if (!dict(counts) || !GOODS.every(g => uint(counts[g.id]))) fail("商品 7 或 8 的已购次数不明确");
    return counts;
  }
  async function write(action, cmd, params) {
    check();
    const key = "xyzw_war_guess_v1:" + roleId + ":" + action;
    const prior = await mark(options, key, "pending");
    if (prior !== null) fail(prior === "verified" ? "本地已完成，服务器记录不一致，未重发" : "已有未核验记录，未重发");
    activeKey = key;
    try {
      check();
      return await request(cmd, params);
    } catch (error) {
      // 仅在确定尚未发送时撤销登记。超时、断线、未知结果一律保留。
      if (error?.warGuessNotSent || error?.reason === "已停止" || error?.reason === "日期已切换") {
        await mark(options, key, null);
        activeKey = null;
      }
      throw error;
    }
  }
  async function verified() {
    await mark(options, activeKey, "verified");
    activeKey = null;
    changed = true;
  }
  try {
    const first = await readRole();
    if (options.claimedRoles?.has(roleId)) return result("skipped", "同一角色本批已处理");
    options.claimedRoles?.add(roleId);
    balance = first.coins;
    stage = "检查邮件";
    let mail = await findMail(request, roleId);
    if (!mail && afterCheer && balance < 40 && ready()) {
      await sleep(1200);
      mail = await findMail(request, roleId);
    }
    if (mail) {
      stage = "领取邮件";
      const data = await write("mail:" + mail.id, "mail_claimallattachment", { category: 0 });
      checkDelta(data, roleId);
      const received = sumReward(data, COIN);
      const recorded = quantity(data?.role, COIN);
      const fresh = await readRole();
      if (!received || fresh.coins !== balance + received || (recorded !== null && recorded !== fresh.coins))
        fail("邮件奖励与实际余额不一致");
      balance = fresh.coins;
      await verified();
      notes.push("邮件领取 " + received + " 助威币");
    } else {
      notes.push("没有待领助威币邮件");
    }
    if (balance < 20) return await finish("助威币剩余 " + balance + "，不足20，跳过碎片和白玉");
    if (!Number.isSafeInteger(club) || club <= 0) return result(changed ? "completed" : "skipped", "未确认当前俱乐部，跳过兑换");

    stage = "读取俱乐部商店";
    let counts = await list();
    for (const good of GOODS) {
      check();
      if (counts[good.id] > 0) { notes.push(good.name + "已购"); continue; }
      if (balance < 20) { notes.push("不足20币，跳过" + good.name); continue; }
      stage = "兑换" + good.name;
      const before = await readRole();
      balance = before.coins;
      if (balance < 20) { notes.push("不足20币，跳过" + good.name); continue; }
      const data = await write(day + ":goods:" + good.id, "legion_storebuygoods", { id: good.id, num: 0 });
      checkDelta(data, roleId);
      const after = await readRole();
      const delta = quantity(data?.role, COIN);
      const fresh = await list();
      const oldItem = quantity(before.role, good.item, true);
      const newItem = quantity(after.role, good.item, true);
      if (sumReward(data, good.item) !== good.amount || oldItem === null || newItem !== oldItem + good.amount ||
          after.coins !== balance - 20 || (delta !== null && delta !== after.coins) ||
          data?.buyGoods?.[good.id] !== 1 || fresh[good.id] !== 1 ||
          GOODS.some(g => g.id !== good.id && fresh[g.id] !== counts[g.id]))
        fail("扣币、奖励或已购次数不一致");
      await verified();
      counts = fresh;
      balance = after.coins;
      notes.push("已兑换" + good.name + "（-20币）");
    }
    return await finish("剩余 " + balance + " 助威币");
  } catch (error) {
    const reason = error?.reason || (Number.isSafeInteger(error?.code) ? "服务器码 " + error.code : "请求异常或记录不可用");
    if (stopped() && !activeKey) return result("stopped", "已停止");
    const command = Number(error?.code) === 400340 && lastCommand ? "，命令 " + lastCommand : "";
    return result("warning", stage + "待核验（" + reason + command + "），已停止后续操作");
  }
}
