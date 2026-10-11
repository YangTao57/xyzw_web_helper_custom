import { roadPointList } from '../legionWar.js';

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
      if (value === null && field === 'buildingData') snapshot[field][key] = null;
      else if (value === null) delete snapshot[field][key];
      else snapshot[field][key] = { ...snapshot[field][key], ...value };
    }
  }
}
// SALT_NAVIGATION_V2: the existing map renderer combines roadPointList with
// sparse battlefield.buildingData. The wire map alone is not the complete grid.
export const NAVIGATION_VERSION = 2;
const baseMap = Object.fromEntries(roadPointList.map(tile => [tile.id, tile]));
const integer = value => {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^-?\d+$/.test(value))) return null;
  const result = Number(value);
  return Number.isSafeInteger(result) ? result : null;
};
export function normalizePosition(p) {
  const x = integer(p?.x), y = integer(p?.y);
  return x == null || y == null ? null : { x, y };
}
export const positionValid = p => normalizePosition(p) !== null;
export function samePosition(a, b) {
  const first = normalizePosition(a), second = normalizePosition(b);
  return first && second ? first.x === second.x && first.y === second.y : false;
}
export const arrived = (role, target) => role?.state === 'idle' && samePosition(role.position, target);
export function neighbors(position) {
  const p = normalizePosition(position);
  if (!p) return [];
  const { x, y } = p, shift = x % 2 === 0 ? -1 : 1;
  return [[-1, 0], [-1, shift], [0, -1], [0, 1], [1, 0], [1, shift]]
    .map(([dx, dy]) => ({ x: x + dx, y: y + dy }));
}
const idOf = p => `${p.x}_${p.y}`;
const canonicalId = value => {
  if (typeof value !== 'string' || !/^-?\d+_-?\d+$/.test(value)) return null;
  const [x, y] = value.split('_').map(integer);
  return x == null || y == null ? null : `${x}_${y}`;
};
export function navigationMap(role, buildings) {
  const position = normalizePosition(role?.position);
  if (!position) throw new Error('角色坐标未确认');
  if (!buildings || typeof buildings !== 'object' || !Object.keys(buildings).length) {
    throw new Error('战场动态地图为空，不能仅凭静态地图发送行军');
  }
  const live = {};
  for (const [key, value] of Object.entries(buildings)) {
    const keyId = canonicalId(key), valueId = canonicalId(value?.id);
    if (keyId && valueId && keyId !== valueId) throw new Error('地图坐标键与地块 ID 冲突');
    const id = keyId || valueId;
    if (id && (value === null || (typeof value === 'object' && !Array.isArray(value)))) live[id] = value;
  }
  if (!Object.keys(live).length) throw new Error('动态地图未识别到有效坐标 ID');
  // A known current coordinate anchors the shipped topology. Unknown map layouts
  // can still use explicit live tiles, but never borrow unrelated static roads.
  const useStatic = Boolean(baseMap[idOf(position)]);
  const ids = new Set([...Object.keys(live), ...(useStatic ? Object.keys(baseMap) : [])]);
  const map = {};
  for (const id of ids) {
    const present = Object.prototype.hasOwnProperty.call(live, id);
    const dynamic = live[id], base = useStatic ? baseMap[id] : null;
    if (present && dynamic === null) continue; // explicit deletion must not be resurrected
    const dynamicType = integer(dynamic?.type);
    const type = dynamicType == null || dynamicType === 0 ? base?.type : dynamicType;
    let owner = integer(dynamic?.belongsLegionId);
    // Only ordinary roads may be sourced solely from the shipped topology.
    // Never assume a stronghold's owner when the live ownership field is absent.
    if (owner == null && type === 9 && base && (!present || dynamic?.belongsLegionId === undefined)) owner = -1;
    map[id] = { ...base, ...dynamic, id, type, belongsLegionId: owner,
      source: !present || (type === 9 && dynamic?.belongsLegionId === undefined) ? 'static-road'
        : dynamicType == null || dynamicType === 0 ? 'live+static-type' : 'live' };
  }
  return map;
}
export function targetLegal(building, legionId) {
  const owner = integer(building?.belongsLegionId), legion = integer(legionId);
  return Boolean(building && [1, 2, 3, 5, 9].includes(integer(building.type))
    && owner != null && legion != null && legion > 0 && owner !== legion);
}
export function nearestTarget(role, buildings, excluded = []) {
  const start = normalizePosition(role?.position);
  if (!start || !(integer(role?.legionID) > 0)) throw new Error('角色坐标或军团 ID 未确认');
  const map = navigationMap(role, buildings), queue = [{ ...start, distance: 0 }];
  const seen = new Set([idOf(start)]), denied = new Set(excluded);
  for (let i = 0; i < queue.length;) {
    const layerEnd = queue.length, candidates = [];
    for (; i < layerEnd; i++) {
      for (const next of neighbors(queue[i])) {
        const id = idOf(next), tile = map[id];
        if (seen.has(id) || !tile) continue;
        seen.add(id);
        const distance = queue[i].distance + 1;
        if (!denied.has(id) && targetLegal(tile, role.legionID)) {
          candidates.push({ ...next, buildingId: id, distance, type: tile.type, source: tile.source });
        }
        if ([1, 2, 3, 5, 9].includes(integer(tile.type)) && integer(tile.belongsLegionId) === integer(role.legionID)) {
          queue.push({ ...next, distance });
        }
      }
    }
    // Same shortest path length: prefer an ordinary road over a scored building.
    if (candidates.length) return candidates.sort((a, b) => Number(b.type === 9) - Number(a.type === 9))[0];
  }
  const adjacent = neighbors(start).map(p => {
    const id = idOf(p), tile = map[id];
    return tile ? `${id}(type=${tile.type ?? '?'},归属=${tile.belongsLegionId ?? '?'})` : `${id}(无地块)`;
  }).join('、');
  const error = new Error(`没有找到可达的非己方地块；未发送行军/攻击；位置=${idOf(start)}，动态=${Object.keys(buildings).length}，合并=${Object.keys(map).length}；邻格：${adjacent}`);
  error.code = 'SALT_NO_TARGET';
  throw error;
}
export function canRecoverLegacyTargetFailure(record, role) {
  if (!record || record.navigationVersion >= NAVIGATION_VERSION || record.targetingRecoveryVersion >= NAVIGATION_VERSION
    || record.state !== 'failed' || record.attempts !== MAX_ATTEMPTS
    || record.teamReady !== true || record.teamApplied !== true
    || role?.state !== 'idle' || !positionValid(role.position)) return false;
  // Do not reset any account that may have sent a march/attack, including an
  // explicitly rejected attack whose intent has since been cleared.
  if (record.target != null || record.marchIntentAt != null || record.marchStartedAt != null || record.marchAccepted
    || record.attackIntentAt != null || record.attackAcceptedAt != null || record.beforeAttack != null
    || record.finishedAt != null || record.proof != null || record.excluded?.length) return false;
  return record.error === '没有找到可达的非己方地块；未发送行军/攻击'
    || /(?:请求超时|timeout).*legion_getbattlefield/i.test(record.error || '');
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
