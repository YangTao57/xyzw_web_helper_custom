import { createClubRequestPacer } from "../../src/utils/batch/clubRequestPacer.js";

// 只替换计时与休眠，测试走真实的排队、抽样、取消和发送逻辑。
export function testClock({ random = () => 0.5, onSleep } = {}) {
  let t = 0;
  const now = () => t;
  const advance = ms => { t += ms; };
  const pace = createClubRequestPacer({
    now, random,
    sleep: async ms => { advance(ms); onSleep?.(t); },
  });
  return { now, advance, pace };
}
