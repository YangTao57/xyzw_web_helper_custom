const PUSHPLUS_ENDPOINT = "https://www.pushplus.plus/send";
const PUSHPLUS_SETTINGS_KEY = "xyzw_pushplus_settings_v1";
const PUSHPLUS_RATE_KEY = "xyzw_pushplus_last_request_v1";
const PUSHPLUS_DEDUPE_KEY = "xyzw_pushplus_delivery_claims_v1";
// Conservative local UTF-8 byte budget, not a claim about the provider's limit.
const MAX_CONTENT_LENGTH = 18000;
const contentSize = value => new TextEncoder().encode(String(value ?? "")).length;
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
    warning: "有警告",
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
    if (contentSize(content) <= MAX_CONTENT_LENGTH) return content;
  }
  throw new Error(`PushPlus 汇报内容超过安全上限 ${MAX_CONTENT_LENGTH} UTF-8字节`);
};

// PUSHPLUS_DAILY_FAILURE_REPORT_V2
export const buildBatchDailyPushReport = ({
  taskName,
  startedAt,
  finishedAt,
  selectedTaskCount,
  runId = "", executionClient = "", taskOrder = [],
  accounts = [],
}) => {
  const counts = accounts.reduce((result, account) => {
    const uncertain = account.verificationRequired === true || account.verificationDetails?.length > 0;
    const key = uncertain && ["completed", "warning", "skipped"].includes(account.status)
      ? "unverified" : account.status || "failed";
    result[key] = (result[key] || 0) + 1;
    return result;
  }, {});
  const pendingAccounts = accounts.filter(account => account.verificationRequired === true || account.verificationDetails?.length > 0).length;
  const summary = `
    <h3 style="margin:0 0 8px">定时任务汇总｜${escapePushPlusHtml(truncate(taskName, 40))}</h3>
    <div>时间：${formatDateTime(startedAt)}—${formatDateTime(finishedAt)}</div>
    <div>耗时：${formatDuration(finishedAt - startedAt)}｜账号：${accounts.length}｜任务：${Number(selectedTaskCount) || 0}</div>
    <div>运行版本：20261023.2（盐罐回包修正/精简推送）</div>
    ${runId ? `<div>运行编号：${escapePushPlusHtml(runId)}｜执行端：${escapePushPlusHtml(executionClient)}</div>` : ""}
    ${taskOrder.length ? `<div>执行顺序：${taskOrder.map(escapePushPlusHtml).join(" → ")}</div>` : ""}
    <div style="margin:4px 0 8px">确认完成 ${counts.completed || 0}｜正常跳过 ${counts.skipped || 0}｜普通警告 ${counts.warning || 0}｜待核验 ${counts.unverified || 0}｜部分异常 ${counts.partial || 0}｜失败 ${counts.failed || 0}｜其他 ${(counts.stopped || 0) + (counts.unavailable || 0)}</div>
    ${pendingAccounts ? `<div>含待核验账号 ${pendingAccounts}（含部分异常／失败账号，不与上列相加）</div>` : ""}
  `;
  const header = '<th style="width:160px;min-width:140px">账号</th><th style="width:70px;min-width:50px">结果</th><th style="width:65px;min-width:50px">完成/跳过</th><th>异常/待核验及执行记录</th>';
  const displayDetail = (value) => escapePushPlusHtml(value)
    .replace(/\r\n?|\n/g, "<br>");
  const renderRow = (account, details, continuation = false) => {
    // A warning ends the workflow but does not prove business success.
    const uncertain = account.verificationRequired === true || account.verificationDetails?.length > 0;
    const result = uncertain && ["completed", "warning", "skipped"].includes(account.status)
      ? "待核验" : `${statusText(account.status)}${uncertain ? "（含待核验）" : ""}`;
    const taskCounts = account.taskCounts;
    const countHtml = taskCounts ? `<br><small>完成${Number(taskCounts.completed) || 0} 跳过${Number(taskCounts.skipped) || 0} 普通警告${Math.max(0, (Number(taskCounts.warning) || 0) - (Number(account.unverifiedWarningCount) || 0))} 待核验${Number(account.verificationCount) || 0} 异常${["partial", "failed", "stopped", "unavailable"].reduce((n, s) => n + (Number(taskCounts[s]) || 0), 0)}</small>` : "";
    const detailHtml = details.length
      ? details.map((detail) => `<div data-failure-detail="true" style="white-space:pre-wrap">${displayDetail(detail)}</div>`).join("")
      : "无";
    return `<tr><td style="min-width:140px;overflow-wrap:anywhere;word-break:normal">${escapePushPlusHtml(account.name)}${continuation ? "<br>（续）" : ""}</td><td>${escapePushPlusHtml(result)}</td><td>${Number(account.completedCount) || 0}/${Number(account.totalCount) || 0}${countHtml}</td><td style="text-align:left;overflow-wrap:anywhere;word-break:break-word">${detailHtml}</td></tr>`;
  };

  // Reserve space for the page number. Full detail text is never truncated.
  const rowBudget = MAX_CONTENT_LENGTH - contentSize(reportShell(summary, header, "")) - 256;
  if (rowBudget < 1024) throw new Error("定时任务汇总表头过长，无法容纳完整失败明细");
  const pages = [];
  let pageRows = "";
  const addRow = (row) => {
    if (contentSize(row) > rowBudget) throw new Error("单行汇总超过安全长度，未截断失败明细");
    if (contentSize(pageRows) + contentSize(row) > rowBudget && pageRows) {
      pages.push(pageRows);
      pageRows = "";
    }
    pageRows += row;
  };

  for (const account of accounts) {
    const details = [...new Set([...(Array.isArray(account.exceptions) ? account.exceptions : []), ...(account.verificationDetails || [])]
      .map(value => String(value ?? "")).filter(value => value.trim()))];
    const normalSteps = [];
    for (const raw of account.observations || []) {
      const line = String(raw ?? "");
      // Counts already describe ordinary success; keep recoveries, missing tasks,
      // unknown diagnostics and all failures. Deduplicate the same task detail.
      if (/^[^｜：]+：(完成|跳过|含待核验|失败|部分异常|有警告)$/.test(line)) continue;
      if (/｜(?:分享一次游戏|挂机加钟|领取功法残卷|重置盐罐计时|免费招募|领取日常任务奖励|领取周常任务奖励)：请求正常返回(?:；|$)/.test(line)) {
        normalSteps.push(line.split("｜").pop().split("：")[0]); continue;
      }
      if (/｜(?:挂机领奖：本入口已确认|本轮盐罐重置复用|盐罐计时重置已确认)/.test(line)) continue;
      const body = line.split("｜").slice(1).join("｜").replace(/^领取盐罐奖励：请求正常返回；/, "").replace(/^领取盐罐奖励：警告；/, "");
      if (body && details.some(existing => existing.includes(body))) continue;
      if (line.trim()) details.push(`执行记录：${line}`);
    }
    if (normalSteps.length) details.push(`日常正常：${[...new Set(normalSteps)].join("、")}`);
    // account.warnings is intentionally omitted from all push content.
    let pending = [];
    let continuation = false;
    const flush = () => {
      if (!pending.length) return;
      addRow(renderRow(account, pending, continuation));
      pending = [];
      continuation = true;
    };
    if (!details.length) {
      addRow(renderRow(account, [], false));
      continue;
    }
    for (const detail of details) {
      if (contentSize(renderRow(account, pending.concat(detail), continuation)) <= rowBudget) {
        pending.push(detail);
        continue;
      }
      flush();
      if (contentSize(renderRow(account, [detail], continuation)) <= rowBudget) {
        pending.push(detail);
        continue;
      }
      // Extremely long single failures are split on Unicode code points.
      // Every fragment is preserved, including HTML characters and newlines.
      const points = Array.from(detail);
      let offset = 0;
      while (offset < points.length) {
        let low = 1;
        let high = points.length - offset;
        let fit = 0;
        while (low <= high) {
          const size = Math.floor((low + high) / 2);
          const candidate = points.slice(offset, offset + size).join("");
          if (contentSize(renderRow(account, [candidate], continuation)) <= rowBudget) {
            fit = size;
            low = size + 1;
          } else {
            high = size - 1;
          }
        }
        if (points[offset + fit - 1] === "\r" && points[offset + fit] === "\n") fit--;
        if (fit === 0) throw new Error("账号信息过长，无法分段保存失败明细");
        addRow(renderRow(account, [points.slice(offset, offset + fit).join("")], continuation));
        continuation = true;
        offset += fit;
      }
    }
    flush();
  }
  if (pageRows || pages.length === 0) pages.push(pageRows);

  const baseTitle = `定时任务汇总｜${truncate(taskName, 48)}`;
  const parts = pages.map((rows, index) => {
    const label = pages.length > 1
      ? `<div style="margin-bottom:8px">第 ${index + 1}/${pages.length} 部分（明细完整保留）</div>`
      : "";
    const content = reportShell(summary + label, header, rows);
    if (contentSize(content) > MAX_CONTENT_LENGTH) throw new Error("定时汇总分页长度校验失败");
    return {
      title: pages.length > 1 ? `${baseTitle}【${index + 1}/${pages.length}】` : baseTitle,
      content,
    };
  });
  return parts.length === 1 ? parts[0] : {
    title: baseTitle,
    content: parts[0].content,
    parts,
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
  if (contentSize(safeContent) > MAX_CONTENT_LENGTH) {
    return { status: "failed", error: `通知内容 ${contentSize(safeContent)} UTF-8字节，超过安全上限 ${MAX_CONTENT_LENGTH}` };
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
      throw new Error(`PushPlus code=${Number.isFinite(Number(payload?.code)) ? Number(payload.code) : "未知"}：${truncate(payload?.msg || "无详细原因", 120)}；正文${contentSize(safeContent)}字节`);
    }
    accepted = true;
    return {
      status: "accepted",
      messageId: payload?.data || "",
      contentLength: safeContent.length,
      contentBytes: contentSize(safeContent),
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
  const scheduled = deliveryQueue.then(async () => {
    if (!Array.isArray(payload?.parts) || payload.parts.length === 0) {
      return sendNow(payload);
    }
    const results = [];
    for (let index = 0; index < payload.parts.length; index++) {
      const part = payload.parts[index];
      const result = await sendNow({
        title: part.title || payload.title,
        content: part.content,
        settings: payload.settings,
        dedupeKey: payload.dedupeKey
          ? `${payload.dedupeKey}:part:${index + 1}/${payload.parts.length}`
          : "",
      });
      results.push({ part: index + 1, ...result });
    }
    const acceptedCount = results.filter((result) => result.status === "accepted").length;
    const failures = results.filter((result) => result.status === "failed");
    const unsent = results.filter((result) =>
      result.status === "skipped" && result.reason !== "duplicate",
    );
    if (failures.length > 0 || (acceptedCount > 0 && unsent.length > 0)) {
      return {
        status: "failed",
        acceptedCount,
        totalParts: results.length,
        results,
        error: failures.concat(unsent).map((result) =>
          `第${result.part}部分：${result.error || result.reason || "未发送"}`,
        ).join("；"),
      };
    }
    if (acceptedCount > 0) {
      return { status: "accepted", acceptedCount, totalParts: results.length, results };
    }
    return {
      status: "skipped",
      reason: results[0]?.reason || "duplicate",
      totalParts: results.length,
      results,
    };
  });
  deliveryQueue = scheduled.catch(() => {});
  return scheduled;
};

export const PUSHPLUS_CONTENT_SAFE_LIMIT = MAX_CONTENT_LENGTH;
export const PUSHPLUS_STORAGE_KEY = PUSHPLUS_SETTINGS_KEY;
