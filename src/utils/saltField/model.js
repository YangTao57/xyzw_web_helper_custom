// Field names and odd-column hex layout verified against legionWar.js and
// gterryd/xyzw-web-helper server/lib/legionWar/{saltFieldRunner,hexUtils}.js.
export const MIN_MARCH_MS = 120000;
export const MAX_ATTEMPTS = 3;
export const TEAM = Object.freeze({ '0': 107 });
export const LABELS = { pending: '待布阵', preparing: '布阵中', marching: '行军中',
  ready: '待攻击', fighting: '战斗中', completed: '已完成', failed: '失败',
  unknown: '待核验（禁止重攻）', stopped: '已停止' };
export function pick(obj, name, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 5) return undefined;
  if (obj[name] !== undefined) return obj[name];
  for (const key of ['rawData', '_rawData', 'decodedBody', 'body', 'data', '_raw']) {
    const value = pick(obj[key], name, depth + 1);
    if (value !== undefined) return value;
  }
}
export function mergeBattlefield(snapshot, delta) {
  if (!delta || typeof delta !== 'object') return;
  for (const field of ['roles', 'buildingData', 'marches']) {
    if (!delta[field] || typeof delta[field] !== 'object') continue;
    for (const [key, value] of Object.entries(delta[field])) {
      if (value === null) delete snapshot[field][key];
      else snapshot[field][key] = { ...snapshot[field][key], ...value };
    }
  }
}
export const positionValid = p => p && Number.isInteger(p.x) && Number.isInteger(p.y);
export const samePosition = (a, b) => positionValid(a) && positionValid(b) && a.x === b.x && a.y === b.y;
export const arrived = (role, target) => role?.state === 'idle' && samePosition(role.position, target);
export function neighbors({ x, y }) {
  const shift = x % 2 === 0 ? -1 : 1;
  return [[-1, 0], [-1, shift], [0, -1], [0, 1], [1, 0], [1, shift]]
    .map(([dx, dy]) => ({ x: x + dx, y: y + dy }));
}
const idOf = p => `${p.x}_${p.y}`;
export function targetLegal(building, legionId) {
  return building && [1, 2, 3, 5, 9].includes(Number(building.type))
    && building.belongsLegionId != null && Number.isFinite(Number(building.belongsLegionId))
    && Number(building.belongsLegionId) !== Number(legionId);
}
export function nearestTarget(role, buildings, excluded = []) {
  if (!positionValid(role?.position) || !(Number(role.legionID) > 0)) throw new Error('角色坐标或军团 ID 未确认');
  const queue = [role.position], seen = new Set([idOf(role.position)]), denied = new Set(excluded);
  for (let i = 0; i < queue.length; i++) {
    for (const next of neighbors(queue[i])) {
      const id = idOf(next), tile = buildings[id];
      if (seen.has(id) || !tile) continue;
      seen.add(id);
      if (!denied.has(id) && targetLegal(tile, role.legionID)) return { ...next, buildingId: id };
      // Only traverse known friendly tiles; do not route through enemy strongholds/home/core.
      if ([1, 2, 3, 5, 9].includes(Number(tile.type)) && Number(tile.belongsLegionId) === Number(role.legionID)) queue.push(next);
    }
  }
  throw new Error('没有找到可达的非己方地块；未发送行军/攻击');
}
export function counters(role) {
  const result = {};
  for (const field of ['aB', 'd', 'killCnt']) {
    if (typeof role?.[field] === 'number' && Number.isFinite(role[field]) && role[field] >= 0) result[field] = role[field];
  }
  return result;
}
// A command acknowledgement, elapsed time, changed building owner, or idle alone
// is NOT completion evidence. Require this role's counter advancement + terminal state.
// Settlement timing of aB/d must still be verified on a real test account.
export function settlementEvidence(record, role) {
  if (!record.attackIntentAt || !record.beforeAttack || !role) return null;
  const before = record.beforeAttack, after = counters(role);
  if (role.state === 'over' && after.d > before.d) return '个人死亡次数增加且角色已死亡';
  if (role.state === 'idle' && after.aB > before.aB) return '个人刨地次数增加且角色已空闲';
  return null;
}
export function createRecordStore(storage) {
  const key = 'xyzw_salt_once_v1';
  const read = () => {
    if (!storage) throw new Error('本地记录存储不可用，禁止执行');
    const data = JSON.parse(storage.getItem(key) || '{}');
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('盐场记录损坏，禁止执行');
    return data;
  };
  return {
    get(battlefieldId, roleCodeId) {
      const record = read()[JSON.stringify([String(battlefieldId), String(roleCodeId)])];
      if (record && (!Number.isInteger(record.attempts) || record.attempts < 1 || record.attempts > MAX_ATTEMPTS
        || !Array.isArray(record.excluded) || !LABELS[record.state]
        || String(record.battlefieldId) !== String(battlefieldId) || String(record.roleCodeId) !== String(roleCodeId))) {
        throw new Error('盐场账号记录格式异常，禁止执行');
      }
      return record;
    },
    save(record) {
      const data = read();
      data[JSON.stringify([String(record.battlefieldId), String(record.roleCodeId)])] = { ...record };
      storage.setItem(key, JSON.stringify(data)); // Must succeed before any mutating command.
    },
  };
}
