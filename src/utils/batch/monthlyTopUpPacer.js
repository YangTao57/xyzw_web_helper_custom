// 仅供月度补齐。间隔从上一次应答/异常起算，切换账号或任务时不清零。
const gaps = {
  read: [500, 800],
  action: [1200, 1600],
  fight: [1500, 2000],
  cooldown: [5000, 8000],
};

export function topUpErrorCode(error) {
  const code = error?.code ?? error?.errorCode;
  if (/^[1-9]\d{0,8}$/.test(String(code))) return String(code);
  return String(error?.message ?? error).match(/\b(200400|400340)\b|服务器错误\s*[:：]\s*(\d{1,9})/u)?.slice(1).find(Boolean);
}

// 200400 是已知操作太快。400340 含义未确认，只保守延长间隔。
export function needsCooldown(error) {
  return ["200400", "400340"].includes(topUpErrorCode(error))
    || /(?:操作|请求)(?:过于|过|太)?(?:快|频繁)|too many requests/iu.test(String(error?.message ?? error));
}

export function createTopUpPacer({
  now = () => performance.now(),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  random = Math.random,
} = {}) {
  let nextAt = 0;
  let tail = Promise.resolve();
  return (send, check, mode = "read", minimum = 0) => {
    const step = async () => {
      for (;;) {
        check();
        const left = nextAt - now();
        if (left <= 0) break;
        await sleep(Math.min(200, Math.ceil(left)));
      }
      let interval = mode;
      try {
        // 等待不计入命令超时。异常回包与被拒绝的 Promise 走相同的冷却路径。
        const response = await send();
        if (response?.error || (response?.code != null && Number(response.code) !== 0)) {
          throw Object.assign(new Error(String(response.error || response.message || "请求被拒绝")), {
            code: response.code,
          });
        }
        return response;
      } catch (error) {
        if (needsCooldown(error)) interval = "cooldown";
        throw error;
      } finally {
        const [lo, hi] = gaps[interval];
        const gap = Math.min(hi, lo + Math.floor(random() * (hi - lo + 1)));
        nextAt = now() + Math.max(Number(minimum) || 0, gap);
      }
    };
    const result = tail.then(step);
    tail = result.then(() => {}, () => {});
    return result;
  };
}

export const paceMonthlyTopUp = createTopUpPacer();
