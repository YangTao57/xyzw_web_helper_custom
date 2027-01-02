/**
 * XYZW WebSocket 客户端
 * 基于 readable-xyzw-ws.js 重构，适配本项目架构
 */

import { $CacheManager } from "@/stores/cache";
import { bonProtocol, g_utils } from "./bonProtocol.js";
import { wsLogger, gameLogger } from "./logger.js";

/**
 * 错误码映射表
 * 用于将服务器返回的错误码转换为可读的错误描述
 */
const errorCodeMap = {
  700010: "任务未达成完成条件",
  1400010: "没有购买该月卡,不能领取每日奖励",
  12000116: "今日已领取免费奖励",
  3300060: "扫荡条件不满足",
  1300050: "请修改您的采购次数",
  200020: "出了点小问题，请尝试重启游戏解决～",
  200160: "模块未开启",
  7500140: "请先输入密码",
  7500100: "密码输入错误",
  7500120: "密码输入错误次数已达上限",
  200400: "操作太快，请稍后再试",
  200760: "您当前看到的界面已发生变化，请重新登录",
  2300190: "今天已经签到过了",
  2300370: "俱乐部商品购买数量超出上限",
  400000: "物品不存在",
  1500020: "能量不足",
  2300070: "未加入俱乐部",
  3500020: "没有可领取的奖励",
  12000050: "今日发车次数已达上限",
  12000060: "不在发车时间内",
  400190: "没有可领取的签到奖励",
  1000020: "今天已经领取过奖励了",
  3300050: "购买数量超出限制",
  700020: "已经领取过这个任务",
  12400000: "挂机奖励领取过于频繁",
  2300250: "俱乐部BOSS今日攻打次数已用完",
  400010: "物品数量不足",
  7900023: "已达到使用次数上限",
  12300040: "没有空格子了",
  12300080: "未达到解锁条件",
  200330: "无效的ID",
  1500040: "上座塔的奖励未领取",
  1500010: "已经全部通关",
};




// DREAM_PRODUCTION_V5
const dreamProductionWsDebug = () => {
  try { return globalThis.localStorage?.getItem("dream_debug_verbose") === "true"; }
  catch (_) { return false; }
};
const dreamProductionQuietCommands = new Set([
  "fight_startdungeon", "fight_startdungeonresp", "dungeon_selecthero", "dungeon_buymerchant", "dungeon_buymerchantresp",
]);
const dreamProductionWsQuiet = (cmd) =>
  ["fight_startgenie", "fight_startgenieresp"].includes(String(cmd).toLowerCase())
  || (!dreamProductionWsDebug()
    && dreamProductionQuietCommands.has(typeof cmd === "string" ? cmd.toLowerCase() : cmd));
const dreamProductionPacketQuiet = (packet, promises) => dreamProductionWsQuiet(packet?.cmd)
  || dreamProductionWsQuiet(promises?.[packet?.resp]?.originalCmd);

// DREAM_ROUND_FIX_V4
// DREAM_FINAL_V3
// DREAM_STATE_FIX_V2
// DREAM_DIAGNOSTICS_V1
const dreamV4WireCommands = new Set(["dungeon_selecthero", "fight_startdungeon", "role_getroleinfo", "fight_startlevel", "dungeon_buymerchant"]);
const dreamV4PacketHint = (packet) => {
  // 仓库ProtoMsg没有hint getter；只读取原始报文中的这个字段。
  const value = packet.hint ?? packet._raw?.hint;
  return typeof value === "string" ? value.slice(0, 500) : typeof value === "number" ? value : undefined;
};
const dreamV4HeaderError = (packet) => {
  const value = packet.error ?? packet._raw?.error;
  if (typeof value === "string") return value.slice(0, 500);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (!value || typeof value !== "object") return undefined;
  const result = {};
  for (const key of ["code", "message", "msg", "reason", "desc", "hint", "tip"]) {
    if (typeof value[key] === "string") result[key] = value[key].slice(0, 500);
    else if (typeof value[key] === "number") result[key] = value[key];
  }
  return result;
};
const dreamV4WireKeys = (body) => body && typeof body === "object"
  ? Object.keys(body).filter((key) => !/token|password|cookie|session|authorization|secret|ticket/i.test(key)).slice(0, 20) : [];
const dreamV4WireRequest = (raw, decodedBody) => {
  const preview = {};
  if (decodedBody && typeof decodedBody === "object") {
    for (const key of ["heroId", "battleVersion", "id", "index", "pos"]) {
      const value = decodedBody[key];
      if (value === null || typeof value === "number" || (typeof value === "string" && /^\d{1,15}$/.test(value))) preview[key] = value;
    }
    if (decodedBody.battleTeam && typeof decodedBody.battleTeam === "object") {
      preview.battleTeam = {};
      for (const [key, value] of Object.entries(decodedBody.battleTeam).slice(0, 5)) {
        if (/^[0-4]$/.test(key) && (typeof value === "number" || (typeof value === "string" && /^\d{1,9}$/.test(value)))) preview.battleTeam[key] = value;
      }
    }
  }
  return { cmd: raw.cmd, seq: raw.seq, ack: raw.ack, time: raw.time,
    decoded: decodedBody !== undefined && decodedBody !== null && typeof decodedBody === "object",
    bodyKeys: dreamV4WireKeys(decodedBody), body: preview };
};
const dreamV4ErrorBody = (packet) => {
  const body = packet.rawData ?? packet.decodedBody ?? packet.body;
  const detail = {};
  if (body && typeof body === "object") {
    for (const key of ["code", "errorCode", "errCode", "message", "reason", "desc", "tip", "hint"]) {
      const value = body[key];
      if (typeof value === "number" || typeof value === "boolean") detail[key] = value;
      else if (typeof value === "string") detail[key] = value.slice(0, 500);
    }
  }
  return detail;
};
const dreamDiagnosticWire = (packet, promiseData, requestSeq, matchMode) => ({
  code: packet.code, hint: dreamV4PacketHint(packet), headerError: dreamV4HeaderError(packet),
  requestCmd: promiseData.originalCmd, responseCmd: packet.cmd,
  requestSeq: Number(requestSeq), resp: packet.resp, matchMode,
  serverTime: packet.time, ack: packet.ack,
  request: promiseData.dreamRequest,
  responseBodyKeys: dreamV4WireKeys(packet.rawData ?? packet.decodedBody ?? packet.body),
  serverError: packet.code ? dreamV4ErrorBody(packet) : undefined,
});
const dreamDiagnosticServerError = (packet, promiseData, requestSeq, matchMode) => {
  const errorDesc = errorCodeMap[packet.code] || dreamV4PacketHint(packet) || "未知错误";
  const error = new Error(`服务器错误: ${packet.code} - ${errorDesc}`);
  Object.assign(error, dreamDiagnosticWire(packet, promiseData, requestSeq, matchMode));
  return error;
};
const dreamDiagnosticAttach = (body, packet, promiseData, requestSeq, matchMode) => {
  // Salt diagnostics only: preserve matching rules and never attach request bodies.
  if (promiseData.originalCmd === "bottlehelper_claim" && body && typeof body === "object") {
    try {
      Object.defineProperty(body, "__bottleDiagnostic", { configurable: true, enumerable: false,
        value: { requestCmd: promiseData.originalCmd, responseCmd: packet.cmd,
          requestSeq: Number(requestSeq), resp: packet.resp, code: packet.code, matchMode } });
    } catch (_) { /* Frozen responses remain unchanged and will be reported as unverified. */ }
  }
  if (!dreamV4WireCommands.has(promiseData.originalCmd) || !body || typeof body !== "object") return body;
  try {
    Object.defineProperty(body, "__dreamDiagnostic", {
      value: dreamDiagnosticWire(packet, promiseData, requestSeq, matchMode),
      configurable: true, enumerable: false,
    });
  } catch (_) { /* 不改变冻结响应对象的既有行为 */ }
  return body;
};

// 事件节流定义表，根据实际需要调整命令和节流时间
const CmdDebounceMap = {
  role_getroleinfo: 1000,
  system_claimhangupreward: 1000,
  system_getdatabundlever: 1000,
};

/** 为日志生成安全的 body 预览，避免控制台再次解析原始对象 */
const formatBodyForLog = (body) => {
  if (!body) return "";

  if (body instanceof Uint8Array) {
    return `[BON:${body.length}b]`;
  }

  if (Array.isArray(body)) {
    return `[Array:${body.length}]`;
  }

  if (typeof body === "object") {
    const isNumericObject = Object.keys(body).every(
      (key) => !Number.isNaN(parseInt(key)),
    );
    if (isNumericObject) {
      return `[BON:Object:${Object.keys(body).length}]`;
    }
    try {
      return JSON.stringify(body);
    } catch {
      return "[Object]";
    }
  }

  return String(body);
};

/**
 * 命令注册器：保存每个 cmd 的默认体，发送时与 params 合并
 */
export class CommandRegistry {
  constructor(encoder, enc) {
    this.encoder = encoder;
    this.enc = enc;
    this.commands = new Map();
  }

  /** 注册命令 */
  register(cmd, defaultBody = {}, options = {}) {
    this.commands.set(cmd, (ack = 0, seq = 0, params = {}) => ({
      cmd,
      ack,
      seq,
      time: Date.now(),
      body: options.rawBody
        ? { ...defaultBody, ...params }
        : this.encoder?.bon?.encode
          ? this.encoder.bon.encode({ ...defaultBody, ...params })
          : { ...defaultBody, ...params },
    }));
    return this;
  }

  /** 特例：系统心跳的 ack 用的是 "_sys/ack" */
  registerHeartbeat() {
    this.commands.set("heart_beat", (ack, seq) => ({
      cmd: "_sys/ack",
      ack,
      seq,
      time: Date.now(),
      body: {},
    }));
    return this;
  }

  /** 生成最终可发送的二进制 */
  encodePacket(raw) {
    if (this.encoder?.encode && this.enc) {
      // 使用加密编码
      return this.encoder.encode(raw, this.enc);
    } else {
      // 降级到JSON字符串
      return JSON.stringify(raw);
    }
  }

  /** 构造报文 */
  build(cmd, ack, seq, params) {
    const fn = this.commands.get(cmd);
    if (!fn) throw new Error(`Unknown cmd: ${cmd}`);
    return fn(ack, seq, params);
  }
}

// 仅月赛执行器显式传入发送前检查时生效。日常收信、四圣碎片和皮肤币保持原调用。
const warGuessCommands = new Set(["warguess_getguesscoinreward", "warguess_getrank", "warguess_startguess",
  "mail_getlist", "mail_claimallattachment", "legion_storegoodslist", "legion_storebuygoods"]);

// 只在元旦执行器显式传入 goldfish 检查时启用。共享响应名不能单独作为扣费凭据。
const goldfishReplies = {
  role_getroleinfo: ["role_getroleinforesp", "role_getroleinfo"],
  activity_get: ["activity_getresp", "activity_get"],
  system_buyitem: ["syncrewardresp", "system_buyitemresp"],
  artifact_lottery: ["artifact_lotteryresp", "syncrewardresp"],
  hero_recruit: ["hero_recruitresp"],
  item_openbox: ["item_openboxresp"],
  item_openpack: ["item_openboxresp", "item_openpackresp", "syncrewardresp"],
  item_batchclaimboxpointreward: ["item_openboxresp", "item_batchclaimboxpointrewardresp", "syncrewardresp"],
  activity_claimtaskreward: ["activity_rewardresp", "activity_claimtaskrewardresp"],
};

const starWriteCommands = new Set(["hero_heroupgradestar", "book_upgrade", "book_batchupgrade"]);

// 活动请求均已实测支持 resp 序号。领奖共用回包名，沿用序号匹配。
const dragonTreasureCommands = [
  "activity_claimsignreward", "activity_commonbuygoods", "activity_warorderget",
  "activity_warordertaskclaim", "activity_warorderrewardclaim", "activity_getlotteryinfo",
  "activity_lottery", "activity_claimlotterycumulative", "activity_exchange",
];

/** 预注册游戏命令 */
export function registerDefaultCommands(reg) {
  for (const cmd of dragonTreasureCommands) reg.register(cmd);
  const registry = reg
    .registerHeartbeat()
    // 角色/系统
    .register("role_getroleinfo", {
      clientVersion: "2.21.2-fa918e1997301834-wx",
      inviteUid: 0,
      platform: "hortor",
      platformExt: "mix",
      scene: "",
    })
    .register("system_getdatabundlever", { isAudit: false })
    .register("system_buygold", { buyNum: 1 })
    .register("system_buyitem", { itemId: 1012, buyNum: 1 })
    .register("activity_claimtaskreward", { activityId: 2701011, missionId: 101 })
    .register("system_claimhangupreward")
    .register("system_hangupupgrade", { upgradeNum: 1 })
    .register("system_signinreward")
    .register("system_mysharecallback", { isSkipShareCard: true, type: 2 })
    .register("system_custom", { key: "", value: 0 })
    .register("system_claimcdkreward", { key: "", platformType: "h5" })

    // 任务相关
    .register("task_claimdailypoint", { taskId: 1 })
    .register("task_claimdailyreward", { rewardId: 0 })
    .register("task_claimweekreward", { rewardId: 0 })

    // 好友/招募
    .register("friend_batch", { friendId: 0 })
    .register("hero_recruit", {
      byClub: false,
      recruitNumber: 1,
      recruitType: 3,
    })
    .register("item_openbox", { itemId: 2001, number: 10 })
    .register("item_batchclaimboxpointreward")
    .register("item_openpack")
    .register("item_consume")
    .register("rank_getserverrank")

    // 竞技场
    .register("arena_startarea")
    .register("fight_startlevel") // 获取 battleVersion
    .register("fight_calcleveltime") // 计算主线关卡战斗时长
    .register("fight_level", {}, { rawBody: true }) // 结算主线关卡
    .register("arena_getareatarget", { refresh: false })
    .register("arena_getarearank")

    // 商店
    .register("store_goodslist", { storeId: 1 })
    .register("store_buy", { goodsId: 1 })
    .register("store_purchase", { goodsId: 1 })
    .register("store_refresh", { storeId: 1 })
    .register("store_getpurchase", {})
    .register("store_setpurchase", { purchaseCnt: 0, purchaseItemList: [] })

    // 军团
    .register("legion_getinfo")
    .register("legion_signin")
    .register("legion_getwarrank")
    .register("legionwar_getdetails")
    .register("legion_storegoodslist")
    .register("legion_storebuygoods")
    .register("legion_kickout")
    .register("legion_applylist")
    .register("legion_approveapply")
    .register("legion_refuseapply")
    .register("legion_agree")
    .register("legion_ignore")
    .register("legion_research")
    .register("legion_exchangeresearch")
    .register("legion_resetresearch")

    .register("legion_getinfobyid")
    .register("legion_applyjoin", { legionId: 0 })
    .register("legion_getarearank")
    .register("saltroad_getsaltroadwartotalrank")
    .register("legionwar_getgoldmonthwarrank")
    .register("legion_getopponent")
    .register("legion_getbattlefield")
    .register("legion_claimpayloadtask")
    .register("legion_claimpayloadtaskprogress")
    .register("saltroad_getwartype")
    .register("saltroad_getsaltroadwargrouprank")
    .register("league_getbattlefield")
    .register("league_getgroupopponent")
    .register("legion_signup") // 盐场报名

    // 邮件
    .register("mail_getlist", { category: [0, 4, 5], lastId: 0, size: 60 })
    .register("mail_claimallattachment", { category: 0 })
    .register("mail_getmtlinfo")
    .register("mail_getmtlshortinfo")

    // 学习问答
    .register("study_startgame")
    .register("study_answer")
    .register("study_claimreward", { rewardId: 1 })

    // 战斗相关
    .register("fight_starttower")
    .register("fight_startboss")
    .register("fight_startlegionboss")
    .register("fight_startdungeon")
    .register("fight_startpvp")

    // 怪异咸将塔
    .register("evotower_getinfo")
    .register("evotower_fight")
    .register("evotower_getlegionjoinmembers")
    .register("evotower_readyfight")
    .register("evotower_claimreward")
    .register("mergebox_getinfo")
    .register("mergebox_claimfreeenergy")
    .register("mergebox_openbox")
    .register("mergebox_automergeitem", { actType: 1 })
    .register("mergebox_mergeitem", { actType: 1 })
    .register("mergebox_claimcostprogress", { actType: 1 })
    .register("mergebox_claimmergeprogress", { actType: 1 })
    .register("evotower_claimtask", { taskId: 1 })

    // 瓶子机器人
    .register("bottlehelper_claim")
    .register("bottlehelper_start", { bottleType: -1 })
    .register("bottlehelper_stop", { bottleType: -1 })

    // 军团匹配和签到
    .register("legionmatch_rolesignup")
    .register("legion_signin")

    // 钓鱼
    .register("artifact_lottery", { lotteryNumber: 1, newFree: true, type: 1 })
    .register("artifact_exchange")

    // 灯神相关
    .register("fight_startgenie") // manual ordinary genie challenge; no default nation/pet
    .register("genie_sweep", { genieId: 1 })
    .register("genie_buysweep")

    // 礼包相关
    .register("discount_claimreward", { discountId: 1 })
    .register("collection_claimfreereward")
    .register("card_claimreward", { cardId: 1 })

    // 爬塔相关
    .register("tower_getinfo")
    .register("tower_claimreward")

    // 队伍相关
    .register("presetteam_getinfo")
    .register("presetteam_getinfo")
    .register("presetteam_setteam")
    .register("presetteam_saveteam", { teamId: 1 })
    // CAMP_STAGE1_V1: 只读营地命令
    .register("club_getinfo")
    .register("club_getsignupcnt")
    .register("club_signup")
    .register("club_gettargetteam")
    .register("club_getattackrecord")
    .register("club_getdefenserecord")
    .register("club_getgrouprank")
    .register("club_attack")
    .register("club_attackmonster")
    .register("club_taskclaim")
    .register("role_gettargetteam")
    .register("team_setteam")
    .register("hero_calcpowerbyteam")
    .register("hero_exchange")
    .register("hero_gointobattle")
    .register("hero_gobackbattle")
    .register("artifact_load")
    .register("artifact_unload")
    .register("lordweapon_changedefaultweapon")
    .register("pearl_replaceskill")
    .register("pearl_exchangeskill")
    .register("pearl_unloadskill")

    // 武将升级相关
    .register("hero_heroupgradelevel") //武将升级
    .register("hero_heroupgradeorder") //武将进阶
    .register("hero_rebirth") //武将重新birth

    // 升星相关
    .register("hero_heroupgradestar")
    .register("book_upgrade")
    .register("book_batchupgrade")
    .register("book_claimpointreward")

    // 排名相关
    .register("rank_getroleinfo")

    // 梦魇相关
    .register("nightmare_getroleinfo")
    .register("dungeon_selecthero")
    .register("dungeon_buymerchant")
    // 活动/任务
    .register("activity_get")
    .register("activity_buystoregoods")
    .register("activity_recyclewarorderrewardclaim")
    .register("legion_getpayloadtask")
    .register("legion_getpayloadkillrecord")
    .register("legion_getpayloadbf")
    .register("legion_getpayloadrecord")
    .register("warguess_getrank")
    .register("warguess_startguess")
    .register("warguess_getguesscoinreward")
    .register("legion_payloadsignup") // 蟠桃报名

    // 珍宝阁相关
    .register("collection_claimfreereward")
    .register("collection_goodslist")

    // 扭蛋相关
    .register("gacha_drawreward", { num: 1, isGroup: false })

    // 车辆相关
    .register("car_getrolecar")
    .register("car_refresh", { carId: 0 })
    .register("car_claim", { carId: 0 })
    .register("car_send", { carId: 0, helperId: 0, text: "" })
    .register("car_getmemberhelpingcnt")
    .register("car_getmemberrank")
    .register("car_research")
    .register("car_claimpartconsumereward")

    // 功法
    .register("legacy_getinfo")
    .register("legacy_claimhangup")
    // 功法残卷赠送
    .register("legacy_gift_getlist")
    .register("legacy_gift_send", { recipientId: 0, itemId: 0, quantity: 0 })
    .register("legacy_gift_received")
    // 安全密码验证
    .register("role_commitpassword", { password: "", passwordType: 1 })
    // 功法残卷发送
    .register("legacy_sendgift", { itemCnt: 0, legacyUIds: [], targetId: 0 })

    // 装备淬炼相关
    .register("equipment_confirm", {
      heroId: 0,
      part: 0,
      quenchId: 0,
      quenches: {},
    })
    .register("equipment_quench", {
      heroId: 0,
      part: 0,
      quenchId: 0,
      quenches: {},
      seed: 0,
      skipOrange: false,
    })
    .register("equipment_updatequenchlock", {
      heroId: 0,
      part: 0,
      slot: 0,
      isLocked: false,
    })

    .register("matchteam_getroleteaminfo")
    .register("discount_getdiscountinfo")

    // 换皮闯关相关
    .register("towers_getinfo")
    .register("towers_start")
    .register("towers_fight")
    .register("activity_startactbingo")

    //发送游戏内消息
    .register("system_sendchatmessage")

    // 盐杯竞猜
    .register("saltcup26_getbetinfo")
    .register("saltcup26_placebet", { matchId: "", pick: 0 })

    // 换皮闯关领奖
    .register("activity_startactegame", { actId: 0 })
    .register("activity_actegamestageclaim", { actId: 0 })

    // 逐鹿盐山竞猜
    .register("apex_getroleinfo")
    .register("apex_getguesslist", { scheduleId: 0, idx: 0 })
    .register("apex_guess", { teamId: "" })
    .register("apex_guessclaim", { scheduleId: 0, teamId: "" })
    .register("apex_get64oppomap", { scheduleId: 0, groupId: 0 });
  registry.commands.set(
    "fight_startareaarena",
    (ack = 0, seq = 0, params = {}) => {
      if (params?.targetId === undefined || params?.targetId === null) {
        throw new Error("fight_startareaarena requires targetId in params");
      }
      // battleVersion 由调用方通过 params 传入
      const payload = { ...params };
      const body = registry.encoder?.bon?.encode
        ? registry.encoder.bon.encode(payload)
        : payload;

      return {
        cmd: "fight_startareaarena",
        ack,
        seq,
        time: Date.now(),
        body,
      };
    },
  );

  registry.commands.set("fight_startpvp", (ack = 0, seq = 0, params = {}) => {
    // battleVersion 由调用方通过 params 传入
    const payload = { ...params };
    const body = registry.encoder?.bon?.encode
      ? registry.encoder.bon.encode(payload)
      : payload;

    return {
      cmd: "fight_startpvp",
      ack,
      seq,
      time: Date.now(),
      body,
    };
  });

  return registry;
}

/**
 * XYZW WebSocket 客户端
 */
export class XyzwWebSocketClient {
  constructor({ url, utils, heartbeatMs = 5000 }) {
    this.url = url;
    this.utils = utils || g_utils;
    this.enc = this.utils?.getEnc ? this.utils.getEnc("auto") : undefined;

    this.socket = null;
    this.ack = 0;
    this.seq = 0;
    this.sendQueue = [];
    this.sendQueueTimer = null;
    this.heartbeatTimer = null;
    this.heartbeatInterval = heartbeatMs;
    this.sendCache = $CacheManager.getCache(this.url, { timeout: 1000 });

    this.dialogStatus = false;
    this.messageListener = null;
    this.showMsg = false;
    this.connected = false;
    this.isReconnecting = false; // 重连状态标志
    // 默认保持原项目行为：断线后允许 send() 触发自动重连。
    // 主线推图运行期间会关闭它，由推图模块自己控制“顶号后30分钟重连”。
    this.autoReconnectEnabled = true;

    this.promises = Object.create(null);
    this.registry = registerDefaultCommands(
      new CommandRegistry(this.utils, this.enc),
    );

    // WebSocket客户端初始化

    // 状态回调
    this.onConnect = null;
    this.onDisconnect = null;
    this.onError = null;
  }

  /** 初始化连接 */
  init() {
    wsLogger.info(`连接: ${this.url.split("?")[0]}`);

    this.socket = new WebSocket(this.url);

    this.socket.onopen = () => {
      wsLogger.info("连接成功");
      this.roleInfoReads = new Set();
      this.unnumberedRoleReplies = 0;
      this.connected = true;
      // 启动心跳机制
      this._setupHeartbeat();
      // 启动消息队列处理
      this._processQueueLoop();
      if (this.onConnect) this.onConnect();
    };

    this.socket.onmessage = (evt) => {
      try {
        let packet;
        if (typeof evt.data === "string") {
          packet = JSON.parse(evt.data);
        } else if (evt.data instanceof ArrayBuffer) {
          // 二进制数据需要自动检测并解码
          packet = this.utils?.parse
            ? this.utils.parse(evt.data, "auto")
            : evt.data;

          // 移除特定命令的控制台直出日志，统一用 wsLogger/gameLogger 控制
        } else if (evt.data instanceof Blob) {
          // 处理Blob数据
          // 收到Blob数据
          evt.data.arrayBuffer().then((buffer) => {
            try {
              packet = this.utils?.parse
                ? this.utils.parse(buffer, "auto")
                : buffer;
              // Blob解析完成

              // 处理消息体解码（ProtoMsg会自动解码）
              if (packet instanceof Object && packet.rawData !== undefined) {
                if (!dreamProductionPacketQuiet(packet, this.promises)) gameLogger.verbose(
                  "ProtoMsg Blob消息，使用rawData:",
                  packet.rawData,
                );
              } else if (packet.body && this.shouldDecodeBody(packet.body)) {
                try {
                  if (this.utils && this.utils.bon && this.utils.bon.decode) {
                    // 转换body数据为Uint8Array
                    const bodyBytes = this.convertToUint8Array(packet.body);
                    if (bodyBytes) {
                      const decodedBody = this.utils.bon.decode(bodyBytes);
                      if (!dreamProductionPacketQuiet(packet, this.promises)) gameLogger.debug(
                        "BON Blob解码成功:",
                        packet.cmd,
                        decodedBody,
                      );
                      // 不修改packet.body，而是创建一个新的属性存储解码后的数据
                      packet.decodedBody = decodedBody;
                    }
                  } else {
                    gameLogger.warn("BON解码器不可用 (Blob)");
                  }
                } catch (error) {
                  gameLogger.error(
                    "BON Blob消息体解码失败:",
                    error.message,
                    packet.cmd,
                  );
                }
              }

              // 更新 ack 为服务端最新的 seq（若存在）
              const actualPacket = packet._raw || packet;
              const incomingSeq =
                typeof actualPacket?.seq === "number"
                  ? actualPacket.seq
                  : typeof packet?.seq === "number"
                    ? packet.seq
                    : undefined;
              if (typeof incomingSeq === "number" && incomingSeq >= 0) {
                this.ack = incomingSeq;
              }

              if (this.showMsg) {
                // 收到Blob消息
              }

              // 回调处理
              if (this.messageListener) {
                this.messageListener(packet);
              }

              // Promise 响应处理
              this._handlePromiseResponse(packet);
            } catch (error) {
              gameLogger.error("Blob解析失败:", error.message);
            }
          });
          return; // 异步处理，直接返回
        } else {
          gameLogger.warn("未知数据类型:", typeof evt.data, evt.data);
          packet = evt.data;
        }

        if (this.showMsg && !dreamProductionPacketQuiet(packet, this.promises)) {
          gameLogger.verbose("收到消息:", packet);
        }

        // 处理消息体解码（ProtoMsg会自动解码）
        if (packet instanceof Object && packet.rawData !== undefined) {
          if (!dreamProductionPacketQuiet(packet, this.promises)) gameLogger.verbose("ProtoMsg消息，使用rawData:", packet.rawData);
        } else {
          // 处理可能存在_raw包装的情况
          const actualPacket = packet._raw || packet;

          // 更新 ack 为服务端最新的 seq（若存在）
          const incomingSeq =
            typeof actualPacket.seq === "number"
              ? actualPacket.seq
              : typeof packet.seq === "number"
                ? packet.seq
                : undefined;
          if (typeof incomingSeq === "number" && incomingSeq >= 0) {
            this.ack = incomingSeq;
          }

          if (actualPacket.body && this.shouldDecodeBody(actualPacket.body)) {
            try {
              if (this.utils && this.utils.bon && this.utils.bon.decode) {
                // 转换body数据为Uint8Array
                const bodyBytes = this.convertToUint8Array(actualPacket.body);
                if (bodyBytes) {
                  const decodedBody = this.utils.bon.decode(bodyBytes);
                  if (!dreamProductionPacketQuiet(packet, this.promises)) gameLogger.debug(
                    "BON解码成功:",
                    actualPacket.cmd || packet.cmd,
                    decodedBody,
                  );
                  // 将解码后的数据存储到原始packet中
                  packet.decodedBody = decodedBody;
                  // 如果有_raw结构，也存储到_raw中
                  if (packet._raw) {
                    packet._raw.decodedBody = decodedBody;
                  }
                }
              } else {
                gameLogger.warn("BON解码器不可用");
              }
            } catch (error) {
              gameLogger.error(
                "BON消息体解码失败:",
                error.message,
                actualPacket.cmd || packet.cmd,
              );
            }
          }
        }

        // 回调处理
        if (this.messageListener) {
          this.messageListener(packet);
        }

        // Promise 响应处理
        this._handlePromiseResponse(packet);
      } catch (error) {
        gameLogger.error("消息处理失败:", error.message);
      }
    };

    this.socket.onclose = (evt) => {
      wsLogger.info(`WebSocket 连接关闭: ${evt.code} ${evt.reason || ""}`);
      wsLogger.debug("关闭详情:", {
        code: evt.code,
        reason: evt.reason || "未提供原因",
        wasClean: evt.wasClean,
        timestamp: new Date().toISOString(),
      });
      this.connected = false;
      this._clearTimers();
      if (this.onDisconnect) this.onDisconnect(evt);
      if (this.sendCache) {
        $CacheManager.delCache(this.url);
      }
    };

    this.socket.onerror = (error) => {
      wsLogger.error("WebSocket 错误:", error);
      this.connected = false;
      this._clearTimers();
      if (this.onError) this.onError(error);
    };
  }

  /** 注册消息回调 */
  setMessageListener(fn) {
    this.messageListener = fn;
  }

  /** 控制台消息开关 */
  setShowMsg(val) {
    this.showMsg = !!val;
  }

  /** 判断是否需要解码body */
  shouldDecodeBody(body) {
    if (!body) return false;

    // Uint8Array或Array格式
    if (body instanceof Uint8Array || Array.isArray(body)) {
      return true;
    }

    // 对象格式的数字数组（从图片中看到的格式）
    if (typeof body === "object" && body.constructor === Object) {
      // 检查是否是数字键的对象（例如 {"0": 8, "1": 2, ...}）
      const keys = Object.keys(body);
      return keys.length > 0 && keys.every((key) => !isNaN(parseInt(key)));
    }

    return false;
  }

  /** 转换body为Uint8Array */
  convertToUint8Array(body) {
    if (!body) return null;

    if (body instanceof Uint8Array) {
      return body;
    }

    if (Array.isArray(body)) {
      return new Uint8Array(body);
    }

    // 对象格式的数字数组转换为Uint8Array
    if (typeof body === "object" && body.constructor === Object) {
      const keys = Object.keys(body)
        .map((k) => parseInt(k))
        .sort((a, b) => a - b);
      if (keys.length > 0) {
        const maxIndex = Math.max(...keys);
        const arr = new Array(maxIndex + 1).fill(0);
        for (const [key, value] of Object.entries(body)) {
          const index = parseInt(key);
          if (!isNaN(index) && typeof value === "number") {
            arr[index] = value;
          }
        }
        gameLogger.debug("转换对象格式body为Uint8Array:", arr.length, "bytes");
        return new Uint8Array(arr);
      }
    }

    return null;
  }

  /** 尝试为日志解码BON体，成功返回对象 */
  decodeBodyForLog(body) {
    if (!body) return null;
    const decoder = this.utils?.bon?.decode;
    if (typeof decoder !== "function") return null;

    let bytes = null;
    if (body instanceof Uint8Array) {
      bytes = body;
    } else if (Array.isArray(body)) {
      bytes = new Uint8Array(body);
    } else if (this.shouldDecodeBody(body)) {
      bytes = this.convertToUint8Array(body);
    }

    if (!bytes) return null;

    try {
      return decoder(bytes);
    } catch (error) {
      gameLogger.warn("日志解析BON失败:", error.message);
      return null;
    }
  }

  /**
   * 控制当前客户端是否允许自动重连。
   * true  = 保持原项目行为
   * false = 由上层业务手动控制重连
   */
  setAutoReconnectEnabled(enabled = true) {
    this.autoReconnectEnabled = Boolean(enabled);
    wsLogger.info(
      `WebSocket 自动重连已${this.autoReconnectEnabled ? "开启" : "关闭"}`,
    );
  }

  /** 重连（防重复连接版本） */
  reconnect() {
    // PUSH_SCHEDULER_RECONNECT_GUARD
    if (!this.autoReconnectEnabled) {
      wsLogger.debug("自动重连已由上层推图调度器接管");
      return;
    }

    if (!this.autoReconnectEnabled) {
      wsLogger.info("自动重连已被业务层暂停，跳过 reconnect()");
      return;
    }

    // 防止重复重连
    if (this.isReconnecting) {
      wsLogger.debug("重连已在进行中，跳过此次重连请求");
      return;
    }

    this.isReconnecting = true;
    wsLogger.info("开始WebSocket重连...");

    // 先断开现有连接
    this.disconnect();

    // 延迟重连，避免过于频繁
    setTimeout(() => {
      try {
        this.init();
      } finally {
        // 无论成功或失败都重置重连状态
        setTimeout(() => {
          this.isReconnecting = false;
        }, 2000); // 2秒后允许下次重连
      }
    }, 1000);
  }

  /** 断开连接 */
  disconnect() {
    if (this.socket) {
      this.socket.close();
      this.socket = null;
    }
    this.connected = false;
    this._clearTimers();
  }

  /** debounceSend */
  // 在 CmdDebounceMap 中的命令会被节流，
  // 避免短时间内重复发送同一命令导致服务器压力过大或逻辑错误
  // 例如 "role_getroleinfo" 这种频繁请求角色信息的命令就适合使用 debounceSend
  // 他会在第一次请求后缓存结果，在指定的 timeout 时间内如果再次请求同一命令，就直接返回缓存的结果，而不是再次发送请求
  async debounceSend(cmd, ...args) {
    if (CmdDebounceMap[cmd]) {
      gameLogger.info(`Debounce 发送命令排期: ${cmd}`);
      return this.sendCache.get(
        cmd,
        async (c) => {
          gameLogger.info(`Debounce 发送命令执行: ${c}`);
          return await this.sendWithPromise(cmd, ...args);
        },
        {
          timeout: CmdDebounceMap[cmd],
        },
      );
    } else {
      return this.sendWithPromise(cmd, ...args);
    }
  }

  /** 发送消息 */
  send(cmd, params = {}, options = {}) {
    if (!this.connected) {
      wsLogger.warn(`WebSocket 未连接: ${cmd}`);

      // 主线推图进入30分钟冷却后，不允许旧 client 通过 send() 抢连，
      // 也不把已经过期的消息留到30分钟后发送。
      if (!this.autoReconnectEnabled) {
        wsLogger.warn(`自动重连已暂停，丢弃未连接状态下的消息: ${cmd}`);
        return null;
      }

      // 防止频繁重连
      if (!this.dialogStatus && !this.isReconnecting) {
        this.dialogStatus = true;
        wsLogger.info("自动触发重连...");
        this.reconnect();
        setTimeout(() => {
          this.dialogStatus = false;
        }, 2000);
      }
    }

    // 移除特定命令的控制台直出日志，统一用 wsLogger 控制

    // 统一在入队时分配 seq，避免与 Promise 版本竞争导致重复
    const assignedSeq =
      options.seq !== undefined
        ? options.seq
        : cmd === "heart_beat"
          ? 0
          : ++this.seq;

    const task = {
      cmd,
      params,
      seq: assignedSeq,
      respKey: options.respKey || cmd,
      sleep: options.sleep || 0,
      onSent: options.onSent,
    };

    this.sendQueue.push(task);
    return task;
  }

  /** Promise 版发送 */
  sendWithPromise(cmd, params = {}, timeoutMs = 5000, sendGuard) {
    return new Promise((resolve, reject) => {
      // Promise 请求必须建立在真实可写的连接上。
      // 避免 socket 已 CLOSED 但对象仍存在时进入 send() 并触发抢连。
      if (
        !this.connected ||
        !this.socket ||
        this.socket.readyState !== WebSocket.OPEN
      ) {
        return reject(new Error("WebSocket 连接已关闭"));
      }

      // 为此请求生成唯一的seq值
      const requestSeq = ++this.seq;

      // 设置 Promise 状态，使用seq作为键
      this.promises[requestSeq] = { resolve, reject, originalCmd: cmd };
      const monthly = typeof sendGuard === "function" && warGuessCommands.has(cmd);
      if (monthly) this.promises[requestSeq].warGuess = true;
      const goldfish = typeof sendGuard?.goldfish === "function" && Array.isArray(goldfishReplies[cmd]);
      if (goldfish) this.promises[requestSeq].goldfish = true;
      if (starWriteCommands.has(cmd)) this.promises[requestSeq].starHeroId = params.heroId;
      // Scope strict pairing and queue expiry to the temporary 261225 event.
      if ((params?.actId === 2612251 && ["towers_getinfo", "towers_start", "towers_fight"].includes(cmd))
        || (params?.actId === 2612252 && cmd === "activity_startactbingo")
        || (params?.teamType === 6 && ["role_gettargetteam", "team_setteam"].includes(cmd))) {
        this.promises[requestSeq].skin261225 = true;
      }

      // 超时处理
      const timer = setTimeout(() => {
        const pending = this.promises[requestSeq];
        let saltNotSent = false, warGuessNotSent = false;
        delete this.promises[requestSeq];
        if (pending && (pending.goldfish || pending.warGuess || pending.skin261225 || cmd === "legion_signup" || cmd === "role_getroleinfo" || cmd === "item_openpack" || starWriteCommands.has(cmd) || dragonTreasureCommands.includes(cmd) || ["store_buy", "store_refresh", "store_purchase"].includes(cmd))) {
          const index = this.sendQueue.findIndex(task => task.seq === requestSeq && task.cmd === cmd);
          if (index !== -1) {
            this.sendQueue.splice(index, 1);
            saltNotSent = cmd === "legion_signup";
            warGuessNotSent = !!pending.warGuess;
          }
        }
        const timeoutError = new Error(`请求超时: ${cmd} (${timeoutMs}ms)`);
        if (pending?.goldfish && !pending.goldfishSent) timeoutError.goldfishNotSent = true;
        if (saltNotSent) timeoutError.saltNotSent = true;
        if (warGuessNotSent) timeoutError.warGuessNotSent = true;
        if (pending?.ignoredRoleReply) {
          const ignored = pending.ignoredRoleReply;
          timeoutError.message += "（请求序号 " + requestSeq + "，最近忽略 " + ignored.cmd
            + "，回包对应序号 " + (ignored.resp || "无") + "）";
        }
        if (dreamV4WireCommands.has(cmd)) {
          Object.assign(timeoutError, { requestCmd: cmd, requestSeq, matchMode: "timeout", request: pending?.dreamRequest });
        }
        reject(timeoutError);
      }, timeoutMs);

      // 发送消息，直接传递seq
      const queued = this.send(cmd, params, {
        seq: requestSeq,
        onSent: () => {
          // 消息发送成功后，不要清除超时器，让它继续等待响应
          // 只有在收到响应或超时时才清除
        },
      });
      if (goldfish && queued) {
        const expires = Date.now() + timeoutMs;
        const socket = this.socket;
        queued.allowGoldfish = () => this.socket === socket && Date.now() < expires && sendGuard.goldfish();
      }
      if (monthly && queued) {
        const expires = Date.now() + timeoutMs;
        const socket = this.socket;
        queued.allowWarGuess = () => this.socket === socket && Date.now() < expires && sendGuard();
      }
      if (cmd === "legion_signup" && queued) {
        const expires = Date.now() + timeoutMs;
        const socket = this.socket;
        // 仅盐场报名检查排队后的停止、换号、重连、过期和跨时段。
        queued.allowSaltSignup = () => Date.now() < expires && this.socket === socket
          && (!sendGuard || sendGuard());
      }
    });
  }

  /** 发送心跳 */
  sendHeartbeat() {
    wsLogger.verbose("发送心跳消息");
    this.send("heart_beat", {}, { respKey: "_sys/ack" });
  }

  /** 获取角色信息 */
  getRoleInfo(params = {}) {
    return this.sendWithPromise("role_getroleinfo", params);
  }

  /** 获取数据版本 */
  getDataBundleVersion(params = {}) {
    return this.sendWithPromise("system_getdatabundlever", params);
  }

  /** 签到 */
  signIn() {
    return this.sendWithPromise("system_signinreward");
  }

  /** 领取日常任务奖励 */
  claimDailyReward(rewardId = 0) {
    return this.sendWithPromise("task_claimdailyreward", { rewardId });
  }

  /** =============== 内部方法 =============== */

  /** 设置心跳 */
  _setupHeartbeat() {
    // 延迟3秒后开始发送第一个心跳，避免连接刚建立就发送
    setTimeout(() => {
      if (this.connected && this.socket?.readyState === WebSocket.OPEN) {
        wsLogger.debug("开始发送首次心跳");
        this.sendHeartbeat();
      }
    }, 3000);

    // 设置定期心跳
    this.heartbeatTimer = setInterval(() => {
      if (this.connected && this.socket?.readyState === WebSocket.OPEN) {
        this.sendHeartbeat();
      } else {
        wsLogger.warn("心跳检查失败: 连接状态异常");
      }
    }, this.heartbeatInterval);
  }

  /** 队列处理循环 */
  _processQueueLoop() {
    if (this.sendQueueTimer) clearInterval(this.sendQueueTimer);

    this.sendQueueTimer = setInterval(async () => {
      if (!this.sendQueue.length) return;
      if (!this.connected || this.socket?.readyState !== WebSocket.OPEN) return;

      const task = this.sendQueue.shift();
      if (!task) return;
      if (task.allowGoldfish) {
        const pending = this.promises[task.seq];
        if (!pending?.goldfish || pending.originalCmd !== task.cmd) return;
        let allowed = false;
        try { allowed = task.allowGoldfish(); } catch { /* 保守取消 */ }
        if (!allowed) {
          delete this.promises[task.seq];
          pending.reject(Object.assign(new Error("元旦任务已取消，未发送"), { goldfishNotSent: true }));
          return;
        }
      }
      if (task.allowWarGuess) {
        const pending = this.promises[task.seq];
        if (!pending?.warGuess || pending.originalCmd !== task.cmd) return;
        let allowed = false;
        try { allowed = task.allowWarGuess(); } catch { /* 取消未发送的请求 */ }
        if (!allowed) {
          delete this.promises[task.seq];
          pending.reject(Object.assign(new Error("月赛请求已取消"), { warGuessNotSent: true }));
          return;
        }
      }
      if (task.cmd === "legion_signup" && task.allowSaltSignup) {
        const pending = this.promises[task.seq];
        if (pending?.originalCmd !== task.cmd) return;
        let allowed = false;
        try { allowed = task.allowSaltSignup(); } catch { /* 保守取消 */ }
        if (!allowed) {
          delete this.promises[task.seq];
          pending.reject(Object.assign(new Error("盐场报名已取消"), { saltNotSent: true }));
          return;
        }
      }

      try {
        // 直接使用任务指定的 seq（已在入队时分配）
        const raw = this.registry.build(
          task.cmd,
          this.ack,
          task.seq,
          task.params,
        );

        // 发送前日志（仅标准五段）
        if (raw && raw.cmd !== "_sys/ack") {
          const decodedBody = this.decodeBodyForLog(raw.body);
          const pending = this.promises[task.seq];
          if (pending && dreamV4WireCommands.has(task.cmd)) {
            pending.dreamRequest = dreamV4WireRequest(raw, decodedBody);
          }
          if (!dreamProductionWsQuiet(task.cmd)) wsLogger.info("📤 发送报文", {
            cmd: raw.cmd,
            ack: raw.ack ?? 0,
            seq: raw.seq ?? 0,
            time: raw.time,
            body: decodedBody ?? formatBodyForLog(raw.body),
          });
        }

        // 自增逻辑已在入队时统一处理，这里不再修改 this.seq

        // 编码并发送
        const bin = this.registry.encodePacket(raw);
        this.socket?.send(bin);
        if (task.allowGoldfish && this.promises[task.seq]) this.promises[task.seq].goldfishSent = true;
        if (task.allowWarGuess && this.promises[task.seq]) this.promises[task.seq].warGuessSent = true;
        if (task.cmd === "legion_signup") {
          this.saltSignupSent = (this.saltSignupSent || 0) + 1;
          if (this.promises[task.seq]) this.promises[task.seq].saltSent = true;
        }
        if (task.cmd === "role_getroleinfo" && this.roleInfoReads) {
          // Includes the unpromised bootstrap read. With a long run of lost replies,
          // retain numbered matching and bound the memory used by the legacy fallback.
          if (this.roleInfoReads.size >= 64) this.roleInfoReads = null;
          else this.roleInfoReads.add(task.seq);
        }

        if ((this.showMsg || task.cmd === "heart_beat") && !dreamProductionWsQuiet(task.cmd)) {
          wsLogger.wsMessage("local", task.cmd, false);
          if (this.showMsg) {
            wsLogger.verbose("原始数据:", raw);
            wsLogger.verbose("编码后数据:", bin);
            wsLogger.verbose(
              "编码类型:",
              typeof bin,
              bin instanceof Uint8Array ? "Uint8Array (加密)" : "String (明文)",
            );
            if (bin instanceof Uint8Array && bin.length > 0) {
              wsLogger.verbose(
                `加密验证: 前8字节 [${Array.from(bin.slice(0, 8)).join(", ")}]`,
              );
            }
          }
        }

        // 触发发送回调
        if (task.onSent) {
          try {
            const meta = {
              respKey: task.respKey,
              cmd: task.cmd,
              seq: raw?.seq ?? task.seq,
              ack: raw?.ack ?? this.ack,
              time: raw?.time ?? Date.now(),
            };
            task.onSent(meta);
          } catch (error) {
            wsLogger.warn("发送回调执行失败:", error);
          }
        }

        // 可选延时
        if (task.sleep) await sleep(task.sleep);
      } catch (error) {
        wsLogger.error(`发送消息失败: ${task.cmd}`, error);
      }
    }, 50);
  }

  // A role-info response can belong to the connection bootstrap (send without a Promise).
  // A numbered reply can only settle its exact request. In the legacy unnumbered case
  // only one role read actually sent on this socket can identify the caller.
  _roleInfoReplyId(resp) {
    const sent = this.roleInfoReads;
    const seq = Number(resp);
    if (Number.isSafeInteger(seq) && seq > 0) {
      if (!sent?.has(seq) && this.sendQueue?.some(task => task.seq === seq && task.cmd === "role_getroleinfo")) return null;
      if (sent?.delete(seq) && sent.size === this.unnumberedRoleReplies) {
        sent.clear();
        this.unnumberedRoleReplies = 0;
      }
      return seq;
    }
    if (!(resp == null || resp === 0 || resp === "0") || !sent?.size) return null;
    const sole = sent.size === 1 ? sent.values().next().value : null;
    if (++this.unnumberedRoleReplies === sent.size) {
      sent.clear();
      this.unnumberedRoleReplies = 0;
    }
    return sole;
  }

  /** 处理 Promise 响应 */
  _handlePromiseResponse(packet) {
    const cmd = packet.cmd;
    const respCmdKey = typeof cmd === "string" ? cmd.toLowerCase() : cmd;
    const roleReply = respCmdKey === "role_getroleinforesp" || respCmdKey === "role_getroleinfo";
    let requestId = packet.resp;
    let matchMode = "resp";
    // 有序号的月赛回包不能按名称匹配其他请求。无序号只接受已发出的同名唯一请求。
    const monthlyCmd = typeof respCmdKey === "string" ? respCmdKey.replace(/resp$/, "") : "";
    if (warGuessCommands.has(monthlyCmd)) {
      const matching = Object.entries(this.promises).filter(([, p]) => p.originalCmd === monthlyCmd);
      if (matching.some(([, p]) => p.warGuess)) {
        if ([null, undefined, 0, "0"].includes(requestId)) {
          if (matching.length !== 1 || !matching[0][1].warGuessSent) return;
          requestId = matching[0][0];
          matchMode = "cmd-fallback";
        } else if (this.promises[requestId]?.originalCmd !== monthlyCmd) return;
      }
    }
    const monthlyPending = this.promises[requestId];
    if (monthlyPending?.warGuess && (!monthlyPending.warGuessSent ||
      (monthlyPending.originalCmd !== monthlyCmd && (!packet.code || respCmdKey?.endsWith?.("resp"))))) return;
    // 盐场报名必须已发出。错序回执不降级匹配，无序号仅限本连接唯一一次发送。
    const saltReply = respCmdKey === "legion_signupresp" || respCmdKey === "legion_signup";
    if (saltReply && (requestId == null || Number(requestId) === 0)) {
      const sent = Object.entries(this.promises).filter(([, p]) => p.originalCmd === "legion_signup" && p.saltSent);
      if (this.saltSignupSent !== 1 || sent.length !== 1) return;
      requestId = sent[0][0];
      matchMode = "cmd-fallback";
    }
    const saltPending = this.promises[requestId]?.originalCmd === "legion_signup";
    if (saltReply && !saltPending) return;
    if (saltPending && (!this.promises[requestId].saltSent ||
        (!saltReply && (!packet.code || respCmdKey?.endsWith?.("resp"))))) return;
    if (roleReply) {
      requestId = this._roleInfoReplyId(packet.resp);
      if (requestId == null || this.promises[requestId]?.originalCmd !== "role_getroleinfo") {
        for (const pending of Object.values(this.promises)) {
          if (pending.originalCmd === "role_getroleinfo") {
            pending.ignoredRoleReply = { cmd: respCmdKey, resp: Number(packet.resp) || 0 };
          }
        }
        return;
      }
      if (!Number(packet.resp)) matchMode = "cmd-fallback";
    } else if (this.promises[requestId]?.originalCmd === "role_getroleinfo") {
      // Some errors travel on a generic envelope. Preserve their original error code.
      this._roleInfoReplyId(requestId);
    }
    if (requestId !== undefined && this.promises[requestId]) {
      const promiseData = this.promises[requestId];
      if (promiseData.goldfish && (!promiseData.goldfishSent ||
        (!packet.code && !goldfishReplies[promiseData.originalCmd].includes(respCmdKey)))) return;
      if (promiseData.skin261225) {
        const name = promiseData.originalCmd;
        const expected = respCmdKey === name || respCmdKey === name + "resp"
          || (name === "team_setteam" && respCmdKey === "syncteamresp");
        if (this.sendQueue?.some(task => task.seq === Number(requestId)) || (!packet.code && !expected)) return;
      }
      delete this.promises[requestId];
      const responseBody = packet.rawData !== undefined ? packet.rawData
        : packet.decodedBody !== undefined ? packet.decodedBody : packet.body;
      if (packet.code === 0 || packet.code === undefined) {
        if (matchMode === "cmd-fallback" && responseBody && typeof responseBody === "object" && Object.isExtensible(responseBody)) {
          responseBody._originalCmd = promiseData.originalCmd;
        }
        promiseData.resolve(dreamDiagnosticAttach(responseBody || packet, packet, promiseData, requestId, matchMode));
      } else {
        promiseData.reject(dreamDiagnosticServerError(packet, promiseData, requestId, matchMode));
      }
      return;
    }

    // 兼容旧的基于cmd名称的匹配方式（保留为向后兼容）
    if (!cmd) return;

    // 丢弃序号已过期的战令回执，防止迟到的活动包结算旧版通行证请求。
    if (respCmdKey === "activity_warorderclaimresp" && Number(packet.resp) > 0) return;

    // 命令到响应的映射 - 处理响应命令与原始命令不匹配的情况
    const responseToCommandMap = {
      // 1:1 响应映射（优先级高）
      dungeon_buymerchantresp: "dungeon_buymerchant",
      fight_startdungeonresp: "fight_startdungeon",
      fight_startgenieresp: "fight_startgenie",
      fight_startpvpresp: "fight_startpvp",
      activity_getresp: "activity_get",
      collection_goodslistresp: "collection_goodslist",
      collection_claimfreerewardresp: "collection_claimfreereward",
      legion_getarearankresp: "legion_getarearank",
      legionwar_getgoldmonthwarrankresp: "legionwar_getgoldmonthwarrank",
      nightmare_getroleinforesp: "nightmare_getroleinfo",
      fight_startlevelresp: "fight_startlevel",
      fight_calcleveltimeresp: "fight_calcleveltime",
      fight_levelresp: "fight_level",
      studyresp: "study_startgame",
      apex_getroleinforesp: "apex_getroleinfo",
      apex_getguesslistresp: "apex_getguesslist",
      apex_guessresp: "apex_guess",
      apex_guessclaimresp: "apex_guessclaim",
      apex_get64oppomapresp: "apex_get64oppomap",
      hero_recruitresp: "hero_recruit",
      hero_calcpowerbyteamresp: "hero_calcpowerbyteam",
      friend_batchresp: "friend_batch",
      system_claimhanguprewardresp: "system_claimhangupreward",
      system_hangupupgraderesp: "system_hangupupgrade",
      item_openboxresp: ["item_openbox", "item_batchclaimboxpointreward"],
      item_consumeresp: "item_consume",
      bottlehelper_claimresp: "bottlehelper_claim",
      bottlehelper_startresp: "bottlehelper_start",
      bottlehelper_stopresp: "bottlehelper_stop",
      legion_signinresp: "legion_signin",
      fight_startbossresp: "fight_startboss",
      fight_startlegionbossresp: "fight_startlegionboss",
      fight_startareaarenaresp: "fight_startareaarena",
      arena_startarearesp: "arena_startarea",
      arena_getareatargetresp: "arena_getareatarget",
      arena_getarearankresp: "arena_getarearank",
      presetteam_saveteamresp: "presetteam_saveteam",
      presetteam_getinforesp: "presetteam_getinfo",
      legion_storegoodslistresp: "legion_storegoodslist",
      mail_claimallattachmentresp: "mail_claimallattachment",
      store_goodslistresp: "store_goodslist",
      store_buyresp: ["store_buy", "store_purchase"],
      store_refreshresp: "store_refresh",
      store_getpurchaseresp: "store_getpurchase",
      store_setpurchaseresp: "store_setpurchase",
      system_claimcdkrewardresp: "system_claimcdkreward",
      system_getdatabundleverresp: "system_getdatabundlever",
      tower_claimrewardresp: "tower_claimreward",
      fight_starttowerresp: "fight_starttower",
      evotowerinforesp: "evotower_getinfo",
      evotower_fightresp: "evotower_fight",
      evotower_getlegionjoinmembersresp: "evotower_getlegionjoinmembers",
      mergeboxinforesp: "mergebox_getinfo",
      mergebox_claimfreeenergyresp: "mergebox_claimfreeenergy",
      mergebox_openboxresp: "mergebox_openbox",
      mergebox_automergeitemresp: "mergebox_automergeitem",
      mergebox_mergeitemresp: "mergebox_mergeitem",
      mergebox_claimcostprogressresp: "mergebox_claimcostprogress",
      mergebox_claimmergeprogressresp: "mergebox_claimmergeprogress",
      evotower_claimtaskresp: "evotower_claimtask",
      item_openpackresp: "item_openpack",
      equipment_quenchresp: "equipment_quench",
      rank_getserverrankresp: "rank_getserverrank",
      legion_claimpayloadtaskresp: "legion_claimpayloadtask",
      legion_claimpayloadtaskprogressresp: "legion_claimpayloadtaskprogress",
      saltroad_getwartyperesp: "saltroad_getwartype",
      saltroad_getsaltroadwartotalrankresp: "saltroad_getsaltroadwartotalrank",
      warguess_getrankresp: "warguess_getrank",
      warguess_startguessresp: "warguess_startguess",
      warguess_getguesscoinrewardresp: "warguess_getguesscoinreward",
      league_getbattlefieldresp: "league_getbattlefield",
      league_getgroupopponentresp: "league_getgroupopponent",
      legion_signupresp: "legion_signup",
      legion_payloadsignupresp: "legion_payloadsignup",
      pearl_replaceskillresp: "pearl_replaceskill",
      pearl_exchangeskillresp: "pearl_exchangeskill",
      pearl_unloadskillresp: "pearl_unloadskill",
      matchteam_getroleteaminforesp: "matchteam_getroleteaminfo",
      discount_getdiscountinforesp: "discount_getdiscountinfo",
      // 升星相关响应映射
      hero_heroupgradestarresp: "hero_heroupgradestar",
      hero_heroupgradelevelresp: "hero_heroupgradelevel",
      hero_heroupgradeorderresp: "hero_heroupgradeorder",
      book_upgraderesp: "book_upgrade",
      book_batchupgraderesp: "book_batchupgrade",
      book_claimpointrewardresp: "book_claimpointreward",
      // 军团信息
      legion_getinforesp: "legion_getinfo",
      legion_getinfobyidresp: "legion_getinfobyid",
      legion_applyjoinresp: "legion_applyjoin",
      legion_getinforresp: "legion_getinfo",
      // 车辆相关响应映射
      car_getrolecarresp: "car_getrolecar",
      car_refreshresp: "car_refresh",
      car_claimresp: "car_claim",
      car_sendresp: "car_send",
      car_getmemberhelpingcntresp: "car_getmemberhelpingcnt",
      car_getmemberrankresp: "car_getmemberrank",
      car_researchresp: "car_research",
      car_claimpartconsumerewardresp: "car_claimpartconsumereward",
      // CAMP_STAGE1_V1: 营地查询响应映射
      club_getinforesp: "club_getinfo",
      club_getsignupcntresp: "club_getsignupcnt",
      club_signupresp: "club_signup",
      club_gettargetteamresp: "club_gettargetteam",
      club_getattackrecordresp: "club_getattackrecord",
      club_getdefenserecordresp: "club_getdefenserecord",
      club_getgrouprankresp: "club_getgrouprank",
      club_attackresp: "club_attack",
      club_attackmonsterresp: "club_attackmonster",
      club_taskclaimresp: "club_taskclaim",
      role_gettargetteamresp: "role_gettargetteam",
      syncteamresp: "team_setteam",
      team_setteamresp: "team_setteam",
      activity_warorderclaimresp: "activity_recyclewarorderrewardclaim",
      arena_getarearankresp: "arena_getarearank",
      // 功法相关响应映射
      legacy_getinforesp: "legacy_getinfo",
      legacy_claimhangupresp: "legacy_claimhangup",
      legacy_sendgiftresp: "legacy_sendgift",
      legacy_getgiftsresp: "legacy_getgifts",
      // 盐杯竞猜响应映射
      saltcup26_getbetinforesp: "saltcup26_getbetinfo",
      saltcup26_placebetresp: "saltcup26_placebet",
      activity_takeegamerewardresp: "activity_startactegame",
      // 换皮闯关相关响应映射
      towers_getinforesp: "towers_getinfo",
      towers_startresp: "towers_start",
      towers_fightresp: "towers_fight",
      activity_startactbingoresp: "activity_startactbingo",
      // 特殊响应映射 - 有些命令有独立响应，有些用同步响应
      task_claimdailyrewardresp: "task_claimdailyreward",
      task_claimweekrewardresp: "task_claimweekreward",

      // 同步响应映射（优先级低）

      legion_researchresp: ["legion_research", "legion_resetresearch", "legion_exchangeresearch"],
      syncresp: [
        "system_mysharecallback",
        "task_claimdailypoint",
        "role_commitpassword",
        "hero_gointobattle",
        "hero_gobackbattle",
        "lordweapon_changedefaultweapon",
      ],
      syncrewardresp: [
        "activity_buystoregoods",
        "system_claimcdkreward",
        "system_buygold",
        "discount_claimreward",
        "card_claimreward",
        "artifact_lottery",
        "genie_sweep",
        "genie_buysweep",
        "system_signinreward",
        "dungeon_selecthero",
        "dungeon_buymerchant",
        "artifact_exchange",
        "hero_exchange",
        "hero_rebirth",
      ],
    };

    // 获取原始命令名（支持一对一和一对多映射）
    // 使用小写进行映射匹配，兼容服务端大小写差异
    let originalCmds = responseToCommandMap[respCmdKey];
    if (!originalCmds) {
      originalCmds = [respCmdKey]; // 如果没有映射，使用响应命令本身（小写）
    } else if (typeof originalCmds === "string") {
      originalCmds = [originalCmds]; // 转换为数组
    }

    // Direct packs and point boxes can share item_openboxresp. Only an unambiguous
    // unnumbered reward may settle a direct pack by name. A late sequence belongs to its old request.
    if (respCmdKey === "item_openboxresp" || respCmdKey === "item_openpackresp") {
      if (Number(packet.resp) > 0) return;
      const pending = Object.values(this.promises);
      if (pending.some(request => request.originalCmd === "item_openpack")) {
        if (pending.length !== 1) return;
        const body = packet.rawData ?? packet.decodedBody ?? packet.body;
        if (respCmdKey === "item_openboxresp" && (!body?.role || !Array.isArray(body.reward))) return;
        originalCmds = ["item_openpack"];
      }
    }

    // 黑市的两种购买共用回包名。迟到的有序号回包和含糊的无序号回包都不能归给另一笔交易。
    if (["store_goodslistresp", "store_buyresp", "store_refreshresp"].includes(respCmdKey)) {
      if (Number(packet.resp) > 0) return;
      const candidates = Object.values(this.promises).filter(p => originalCmds.includes(p.originalCmd));
      if (candidates.length !== 1) return;
    }

    // An unnumbered generic sync may settle a star write only for its own hero,
    // with a positive changed field and exactly one in-flight request on this socket.
    if ((respCmdKey === "syncresp" || respCmdKey === "syncrewardresp") && !(Number(packet.resp) > 0)) {
      const pending = Object.values(this.promises);
      if (pending.length === 1) {
        const request = pending[0];
        const hero = respCmdKey === "syncrewardresp";
        const expected = hero ? "hero_heroupgradestar" : "book_upgrade";
        if (request.originalCmd === expected && Number(request.starHeroId) > 0) {
          const body = packet.rawData ?? packet.decodedBody ?? packet.body;
          const value = body?.role?.heroes?.[request.starHeroId]?.[hero ? "star" : "bookStar"];
          if (Number.isInteger(value) && value > 0) originalCmds = [expected];
        }
      }
    }
    if (originalCmds.length === 1 && starWriteCommands.has(originalCmds[0])) {
      if (Number(packet.resp) > 0 || Object.values(this.promises).filter(p => p.originalCmd === originalCmds[0]).length !== 1) return;
    }

    // 查找对应的 Promise - 遍历所有等待中的 Promise（向后兼容）
    for (const [requestId, promiseData] of Object.entries(this.promises)) {
      // 检查 Promise 是否匹配当前响应的任一原始命令
      if (promiseData.goldfish) continue; // 不把迟到或无序号的共享回包交给本期写请求
      if (originalCmds.includes(promiseData.originalCmd)) {
        if (promiseData.skin261225) {
          if (promiseData.originalCmd === "team_setteam") {
            const body = packet.rawData ?? packet.decodedBody ?? packet.body;
            if (!body?.roleTeam?.battleTeamInfo?.[6]) return;
          }
          if (![undefined, null, 0, "0"].includes(packet.resp)
            || this.sendQueue?.some(task => task.seq === Number(requestId))
            || Object.values(this.promises).filter(p => originalCmds.includes(p.originalCmd)).length !== 1) return;
        }
        delete this.promises[requestId];

        // 获取响应数据，优先使用 rawData（ProtoMsg 自动解码），然后 decodedBody（手动解码），最后 body
        const responseBody =
          packet.rawData !== undefined
            ? packet.rawData
            : packet.decodedBody !== undefined
              ? packet.decodedBody
              : packet.body;

        // 附加原始命令名到响应对象
        if (responseBody && typeof responseBody === "object") {
          responseBody._originalCmd = promiseData.originalCmd;
        }

        if (packet.code === 0 || packet.code === undefined) {
          promiseData.resolve(dreamDiagnosticAttach(responseBody || packet, packet, promiseData, requestId, "cmd-fallback"));
        } else {
          promiseData.reject(
            dreamDiagnosticServerError(packet, promiseData, requestId, "cmd-fallback"),
          );
        }
        break;
      }
    }
  }

  /** 清理定时器 */
  _clearTimers() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.sendQueueTimer) {
      clearInterval(this.sendQueueTimer);
      this.sendQueueTimer = null;
    }
  }
}

/** 默认导出 */
export default XyzwWebSocketClient;
