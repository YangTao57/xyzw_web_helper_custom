// 兼容已保存和导入的自建计划，清理下线的活动入口。
const retired = new Set(['batchbaoku13', 'batchbaoku45', 'batchSmartSendCar', 'batchClaimCars']);
export function removeRetiredTasks(task) {
  if (!task || !Array.isArray(task.selectedTasks)) return task;
  const selectedTasks = normalizeSavedTowerTasks(task.selectedTasks.filter(name => !retired.has(name)));
  if (selectedTasks.length === task.selectedTasks.length) return task;
  return { ...task, selectedTasks, ...(selectedTasks.length ? {} : { enabled: false }) };
}

const towerCombo = "batchWeirdTowerIntegrated";
const towerSteps = ["batchClaimFreeEnergy", "batchUseItems", "batchMergeItems"];

// 仅处理怪异塔的三个子步骤和综合处理。爬塔及其他任务的顺序、次数保持原样。
export function normalizeTowerTasks(names, previous = []) {
  const addedStep = towerSteps.some(name => names.includes(name) && !previous.includes(name));
  const preferSteps = previous.includes(towerCombo) && addedStep;
  const combined = names.includes(towerCombo) && !preferSteps;
  return names.filter((name, index) => {
    if (name === towerCombo) return combined && index === names.indexOf(name);
    if (towerSteps.includes(name)) return !combined && index === names.indexOf(name);
    return true;
  });
}

// 仅在手动勾选相关项时互斥，其他复选框操作不顺带重排原计划。
export function updateTowerSelection(names, previous) {
  const addedTower = [towerCombo, ...towerSteps].some(name => names.includes(name) && !previous.includes(name));
  return addedTower ? normalizeTowerTasks(names, previous) : names;
}

// 现有或导入的混排盐场计划保留全部步骤，避免提前或推迟盐场执行。
export function normalizeSavedTowerTasks(names) {
  if (names.includes("batchSaltOnce") || names.includes("batchSaltTest")) return names;
  return normalizeTowerTasks(names);
}
