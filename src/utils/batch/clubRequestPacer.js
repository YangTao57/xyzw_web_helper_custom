// 俱乐部商店与月赛专用。同一页串行处理，不为少买和跳过的账号凑时长。
// 满额周购约 20 条命令，助威加完整领兑约 25 条。区间按两次发送的起点计算。
// 旧单买皮肤币连续扣款，中间没有复核请求，只有还要继续买时才用较长间隔。
const ranges = {
  shop: [430, 530],
  monthly: [330, 430],
  skin: [2100, 2500],
  open: [350, 450],
  error: [2000, 3000],
};

export function createClubRequestPacer({
  now = () => performance.now(),
  random = Math.random,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  let nextAt = 0;
  let tail = Promise.resolve();
  return function enqueue(send, allowed = () => true, mode = "shop") {
    const step = async () => {
      // 排队期间不启动请求超时，唤醒后不追发积压请求。
      for (;;) {
        if (!allowed()) {
          throw Object.assign(new Error("请求在发送前取消"), { warGuessNotSent: true });
        }
        const left = nextAt - now();
        if (left <= 0) break;
        await sleep(Math.min(200, Math.ceil(left)));
      }
      const start = now();
      let failed = true;
      try {
        const result = await send();
        failed = !!result?.error || Number(result?.code ?? 0) !== 0;
        return result;
      } finally {
        const end = now();
        const [low, high] = ranges[failed ? "error" : mode] ?? ranges.shop;
        const gap = Math.min(high, low + Math.floor(random() * (high - low + 1)));
        // 新连接会自动读取角色，建连和异常从结束起算。正常请求计入响应耗时，
        // 收到回执后至少留出 100 ms。到达目标时间不截断任何购买或复核。
        nextAt = failed || mode === "open" ? end + gap : Math.max(start + gap, end + 100);
      }
    };
    const result = tail.then(step);
    tail = result.then(() => undefined, () => undefined);
    return result;
  };
}

export const paceClubRequest = createClubRequestPacer();

export async function openClubSession(deps, account, stopped, open) {
  const allowed = () => !stopped() && deps.tokens.value.some(t =>
    t.id === account.id && t.token === account.token);
  if (deps.tokenStore.getWebSocketStatus?.(account.id) === "connected" && allowed()) return;
  const pace = deps.clubPace ?? paceClubRequest;
  return pace(() => open(account.id, () => !allowed()), allowed, "open");
}
