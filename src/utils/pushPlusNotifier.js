const PUSHPLUS_ENDPOINT = "https://www.pushplus.plus/send";
const PUSHPLUS_SETTINGS_KEY = "xyzw_pushplus_settings_v1";
const PUSHPLUS_RATE_KEY = "xyzw_pushplus_last_request_v1";
const PUSHPLUS_DEDUPE_KEY = "xyzw_pushplus_delivery_claims_v1";
const MAX_CONTENT_LENGTH = 18000;
const MIN_REQUEST_INTERVAL_MS = 13000;
const REQUEST_TIMEOUT_MS = 15000;
const CLAIM_TTL_MS = 24 * 60 * 60 * 1000;
const PENDING_CLAIM_TTL_MS = 10 * 60 * 1000;

let deliveryQueue = Promise.resolve();

const defaultSettings = Object.freeze({
  enabled: false,
  token: "",
});

const wait = (milliseconds) => new Promise((resolve) => {
  setTimeout(resolve, Math.max(0, Number(milliseconds) || 0));
});

const safeStorage = () => {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
};

const readJson = (key, fallback) => {
  const storage = safeStorage();
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
};

const writeJson = (key, value) => {
  const storage = safeStorage();
  if (!storage) return false;
  try {
    storage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
};

export const loadPushPlusSettings = () => {
  const stored = readJson(PUSHPLUS_SETTINGS_KEY, {});
  return {
    enabled: stored?.enabled === true,
    token: typeof stored?.token === "string" ? stored.token.trim() : "",
  };
};

export const savePushPlusSettings = (settings = {}) => {
  const normalized = {
    enabled: settings.enabled === true,
    token: typeof settings.token === "string" ? settings.token.trim() : "",
  };
  if (!writeJson(PUSHPLUS_SETTINGS_KEY, normalized)) {
    throw new Error("浏览器无法保存 PushPlus 配置");
  }
  return normalized;
};

export const clearPushPlusToken = () => savePushPlusSettings({
  ...loadPushPlusSettings(),
  enabled: false,
  token: "",
});

export const escapePushPlusHtml = (value) => String(value ?? "")
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;")
  .replace(/'/g, "&#39;");

const truncate = (value, length) => {
  const text = String(value ?? "");
  if (text.length <= length) return text;
  return `${text.slice(0, Math.max(0, length - 1))}…`;
};

const minifyHtml = (html) => String(html ?? "")
  .replace(/[\r\n]+/g, "")
  .replace(/>\s+</g, "><")
  .trim();

const formatDateTime = (timestamp) => {
  const date = new Date(Number(timestamp) || Date.now());
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};

const formatDuration = (milliseconds) => {
  const seconds = Math.max(0, Math.round((Number(milliseconds) || 0) / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  if (hours > 0) return `${hours}时${minutes}分${rest}秒`;
  if (minutes > 0) return `${minutes}分${rest}秒`;
  return `${rest}秒`;
};

const statusText = (status) => {
  const labels = {
    completed: "完成",
    partial: "部分异常",
    failed: "失败",
    skipped: "跳过",
    stopped: "手动停止",
    blocked: "锁停",
    unavailable: "账号异常",
  };
  return labels[status] || "异常";
};

const reportShell = (summary, header, rows) => minifyHtml(`
  <div style="font-family:Arial,sans-serif;color:#333;font-size:13px">
    ${summary}
    <table border="1" cellspacing="0" cellpadding="5" style="width:100%;border-collapse:collapse;text-align:center;border-color:#ddd">
      <thead><tr style="background:#4caf50;color:#fff">${header}</tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>
`);

const ultraCompactShell = (summary, lines) => minifyHtml(`
  <div style="font-family:Arial,sans-serif;color:#333;font-size:13px">
    ${summary}<hr>${lines.map((line) => `<div>${line}</div>`).join("")}
  </div>
`);

const ensureReportLength = (builders) => {
  for (const builder of builders) {
    const content = minifyHtml(builder());
    if (content.length <= MAX_CONTENT_LENGTH) return content;
  }
  throw new Error(`PushPlus 汇报内容超过安全上限 ${MAX_CONTENT_LENGTH} 字`);
};

export const buildBatchDailyPushReport = ({
  taskName,
  startedAt,
  finishedAt,
  selectedTaskCount,
  accounts = [],
}) => {
  const counts = accounts.reduce((result, account) => {
    const key = account.status || "failed";
    result[key] = (result[key] || 0) + 1;
    return result;
  }, {});
  const summary = `
    <h3 style="margin:0 0 8px">定时任务汇总｜${escapePushPlusHtml(truncate(taskName, 40))}</h3>
    <div>时间：${formatDateTime(startedAt)}—${formatDateTime(finishedAt)}</div>
    <div>耗时：${formatDuration(finishedAt - startedAt)}｜账号：${accounts.length}｜任务：${Number(selectedTaskCount) || 0}</div>
    <div style="margin:4px 0 8px">完成 ${counts.completed || 0}｜部分异常 ${counts.partial || 0}｜失败 ${counts.failed || 0}｜跳过 ${counts.skipped || 0}｜其他 ${(counts.stopped || 0) + (counts.unavailable || 0)}</div>
  `;

  const rows = (compact = false) => accounts.map((account) => {
    const exceptions = (account.exceptions || [])
      .map((item) => truncate(item, compact ? 20 : 42))
      .join("、") || "-";
    return `<tr><td>${escapePushPlusHtml(truncate(account.name, compact ? 14 : 22))}</td><td>${escapePushPlusHtml(statusText(account.status))}</td><td>${Number(account.completedCount) || 0}/${Number(account.totalCount) || 0}</td><td>${escapePushPlusHtml(exceptions)}</td></tr>`;
  }).join("");

  const content = ensureReportLength([
    () => reportShell(summary, "<th>账号</th><th>结果</th><th>进度</th><th>异常任务</th>", rows(false)),
    () => reportShell(summary, "<th>账号</th><th>结果</th><th>进度</th><th>异常</th>", rows(true)),
    () => ultraCompactShell(summary, accounts.map((account) => {
      const exceptions = (account.exceptions || []).map((item) => truncate(item, 12)).join("、") || "-";
      return `${escapePushPlusHtml(truncate(account.name, 12))}｜${escapePushPlusHtml(statusText(account.status))}｜${Number(account.completedCount) || 0}/${Number(account.totalCount) || 0}｜${escapePushPlusHtml(exceptions)}`;
    })),
  ]);

  return {
    title: `定时任务汇总｜${truncate(taskName, 48)}`,
    content,
  };
};

export const buildPushingRoundPushReport = ({
  startedAt,
  finishedAt,
  winLimit,
  accounts = [],
}) => {
  const counts = accounts.reduce((result, account) => {
    const key = account.status || "failed";
    result[key] = (result[key] || 0) + 1;
    return result;
  }, {});
  const summary = `
    <h3 style="margin:0 0 8px">主线推图整轮汇总</h3>
    <div>时间：${formatDateTime(startedAt)}—${formatDateTime(finishedAt)}</div>
    <div>耗时：${formatDuration(finishedAt - startedAt)}｜胜场阈值：${Number(winLimit) || 0}｜账号：${accounts.length}</div>
    <div style="margin:4px 0 8px">完成 ${counts.completed || 0}｜锁停 ${counts.blocked || 0}｜手动停止 ${counts.stopped || 0}｜异常 ${counts.unavailable || 0}</div>
  `;

  const rows = (compact = false) => accounts.map((account) => {
    const level = `${Number(account.startLevel) || 0}→${Number(account.endLevel) || 0}`;
    const record = `${Number(account.wins) || 0}/${Number(account.losses) || 0}/${Number(account.battles) || 0}`;
    const note = account.note ? truncate(account.note, compact ? 18 : 36) : "-";
    return `<tr><td>${escapePushPlusHtml(truncate(account.name, compact ? 13 : 20))}</td><td>${escapePushPlusHtml(statusText(account.status))}</td><td>${level}</td><td>${record}</td><td>${escapePushPlusHtml(note)}</td></tr>`;
  }).join("");

  const content = ensureReportLength([
    () => reportShell(summary, "<th>账号</th><th>结果</th><th>关卡</th><th>胜/负/场</th><th>备注</th>", rows(false)),
    () => reportShell(summary, "<th>账号</th><th>结果</th><th>关卡</th><th>胜/负/场</th><th>备注</th>", rows(true)),
    () => ultraCompactShell(summary, accounts.map((account) => {
      const level = `${Number(account.startLevel) || 0}→${Number(account.endLevel) || 0}`;
      const record = `${Number(account.wins) || 0}/${Number(account.losses) || 0}/${Number(account.battles) || 0}`;
      const note = account.note ? truncate(account.note, 12) : "-";
      return `${escapePushPlusHtml(truncate(account.name, 11))}｜${escapePushPlusHtml(statusText(account.status))}｜${level}｜${record}｜${escapePushPlusHtml(note)}`;
    })),
  ]);

  return {
    title: `主线推图整轮汇总｜${formatDateTime(finishedAt)}`,
    content,
  };
};

const pruneClaims = (claims, now = Date.now()) => Object.fromEntries(
  Object.entries(claims || {}).filter(([, entry]) => {
    const age = now - Number(entry?.timestamp || 0);
    const ttl = entry?.status === "pending" ? PENDING_CLAIM_TTL_MS : CLAIM_TTL_MS;
    return age >= 0 && age < ttl;
  }),
);

const acquireClaim = (dedupeKey) => {
  if (!dedupeKey) return { acquired: true, owner: "" };
  const now = Date.now();
  const claims = pruneClaims(readJson(PUSHPLUS_DEDUPE_KEY, {}), now);
  if (claims[dedupeKey]) return { acquired: false, owner: "" };
  const owner = `${now}-${Math.random().toString(36).slice(2)}`;
  claims[dedupeKey] = { status: "pending", timestamp: now, owner };
  writeJson(PUSHPLUS_DEDUPE_KEY, claims);
  const saved = readJson(PUSHPLUS_DEDUPE_KEY, {});
  return { acquired: saved?.[dedupeKey]?.owner === owner, owner };
};

const finishClaim = (dedupeKey, owner, accepted) => {
  if (!dedupeKey) return;
  const claims = pruneClaims(readJson(PUSHPLUS_DEDUPE_KEY, {}));
  if (claims?.[dedupeKey]?.owner !== owner) return;
  if (accepted) {
    claims[dedupeKey] = {
      status: "accepted",
      timestamp: Date.now(),
      owner,
    };
  } else {
    delete claims[dedupeKey];
  }
  writeJson(PUSHPLUS_DEDUPE_KEY, claims);
};

const waitForRateLimit = async () => {
  const storage = safeStorage();
  const lastRequest = Number(storage?.getItem(PUSHPLUS_RATE_KEY) || 0);
  const delay = MIN_REQUEST_INTERVAL_MS - (Date.now() - lastRequest);
  if (delay > 0) await wait(delay);
  try {
    storage?.setItem(PUSHPLUS_RATE_KEY, String(Date.now()));
  } catch {}
};

const sendNow = async ({ title, content, dedupeKey = "", settings = null }) => {
  const currentSettings = settings
    ? {
        enabled: settings.enabled === true,
        token: typeof settings.token === "string" ? settings.token.trim() : "",
      }
    : loadPushPlusSettings();

  if (!currentSettings.enabled) return { status: "skipped", reason: "disabled" };
  if (!currentSettings.token) return { status: "skipped", reason: "token-missing" };

  const safeTitle = truncate(title || "XYZW 运行通知", 100);
  const safeContent = minifyHtml(content);
  if (!safeContent) return { status: "failed", error: "通知内容为空" };
  if (safeContent.length > MAX_CONTENT_LENGTH) {
    return { status: "failed", error: `通知内容 ${safeContent.length} 字，超过安全上限 ${MAX_CONTENT_LENGTH}` };
  }

  const claim = acquireClaim(dedupeKey);
  if (!claim.acquired) return { status: "skipped", reason: "duplicate" };

  await waitForRateLimit();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let accepted = false;

  try {
    const response = await fetch(PUSHPLUS_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: currentSettings.token,
        title: safeTitle,
        content: safeContent,
        template: "html",
      }),
      signal: controller.signal,
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}${payload?.msg ? `：${payload.msg}` : ""}`);
    }
    if (Number(payload?.code) !== 200) {
      throw new Error(payload?.msg || `PushPlus 返回码 ${payload?.code ?? "未知"}`);
    }
    accepted = true;
    return {
      status: "accepted",
      messageId: payload?.data || "",
      contentLength: safeContent.length,
    };
  } catch (error) {
    const message = error?.name === "AbortError"
      ? "PushPlus 请求超时"
      : String(error?.message || error || "PushPlus 请求失败");
    return { status: "failed", error: message };
  } finally {
    clearTimeout(timeout);
    finishClaim(dedupeKey, claim.owner, accepted);
  }
};

export const enqueuePushPlusNotification = (payload) => {
  const scheduled = deliveryQueue.then(() => sendNow(payload));
  deliveryQueue = scheduled.catch(() => {});
  return scheduled;
};

export const PUSHPLUS_CONTENT_SAFE_LIMIT = MAX_CONTENT_LENGTH;
export const PUSHPLUS_STORAGE_KEY = PUSHPLUS_SETTINGS_KEY;
