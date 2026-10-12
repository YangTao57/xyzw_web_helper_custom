export const BATCH_IDS = ["A", "B", "C"];
export const CHAINS = {
  light: ["claimHangUpRewards", "batchlingguanzi", "batchStudy"],
  daily: ["startBatch", "claimHangUpRewards", "resetBottles", "batchlingguanzi"],
  dream: ["batchmengjing", "batchBuyDreamItems"],
  camp: ["batchCampChallengePet"],
  salt: ["batchSaltOnce"],
};
// Times are minutes after Beijing midnight; reserved duration is never a timeout.
export const WEEKLY_RULES = [
  { id: "nightLight", days: [0, 1, 2, 3, 4, 6], times: [30, 90, 150], chain: "light", label: "夜间基础", duration: 20, priority: 60 },
  { id: "nightTower", days: [0, 1, 2, 3, 4, 6], times: [50, 110, 170], chain: "tower", label: "塔任务", duration: 40, priority: 70 },
  { id: "fridayDaily", days: [5], times: [30, 90, 150], chain: "daily", label: "周五凌晨日常", duration: 60, priority: 80 },
  { id: "dream", days: [0, 1, 3, 4], times: [210, 270, 330], chain: "dream", label: "梦境及购买", duration: 60, priority: 90 },
  { id: "morningDaily", days: [0, 1, 2, 3, 4, 6], times: [390, 450, 510], chain: "daily", label: "早间日常", duration: 60, priority: 80 },
  { id: "fridayLight", days: [5], times: [450, 480, 510], chain: "light", label: "周五早间基础", duration: 30, priority: 60 },
  { id: "camp", days: [2, 3, 4], times: [570, 600, 630], chain: "camp", label: "营地空投保底", duration: 30, priority: 90 },
  { id: "noonDaily", times: [750, 810, 870], chain: "daily", label: "中午日常", duration: 60, priority: 80 },
  { id: "fridayWeirdTower", days: [5], times: [930, 960, 990], cycle: "blackMarket", chain: "weird", label: "怪异塔", duration: 30, priority: 70 },
  { id: "eveningDaily", times: [1110, 1140, 1170], chain: "daily", label: "晚间日常", duration: 30, priority: 80 },
  { id: "salt", days: [6], times: [1200], batches: ["ALL"], chain: "salt", label: "盐场参与一次", duration: 60, priority: 100 },
];
