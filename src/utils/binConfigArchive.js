import {
  decodeConfigBin, encodeConfigBin, importTokenRecords, resolveTokenRefreshSource,
} from "./tokenRefreshSource.js";

export const BIN_ARCHIVE = "xyzw-bin-archive";

async function readOriginal(account, accounts, access) {
  // 旧版按唯一名称保存；查重必须看全设备账号，不能只看本次勾选项。
  const source = await resolveTokenRefreshSource({ ...account, importMethod: "bin" }, access.read, accounts);
  return source.data;
}

export async function exportBinArchive(selected, accounts, access) {
  const files = [];
  const missing = [];
  for (const account of selected) {
    const bytes = await readOriginal(account, accounts, access);
    if (!bytes) {
      missing.push(account.name || account.id);
      continue;
    }
    files.push({ id: account.id, name: account.name || account.id, binBase64: encodeConfigBin(bytes) });
  }
  if (missing.length) {
    const labels = missing.slice(0, 5).join("、");
    throw new Error(`有 ${missing.length} 个所选账号缺少原始 BIN（${labels}${missing.length > 5 ? " 等" : ""}）。请取消勾选这些账号，或改用账号配置导出。`);
  }
  if (!files.length) throw new Error("请至少选择一个账号");
  return { format: BIN_ARCHIVE, version: 1, files };
}

export async function importBinArchive(archive, current, access, authenticate, assertCurrent = () => {}) {
  if (archive.format !== BIN_ARCHIVE || archive.version !== 1 || !Array.isArray(archive.files) || !archive.files.length) {
    throw new Error("纯 BIN 配置格式或版本无效");
  }
  // 先检查整份文件，再进行认证。相同字节代表同一份 BIN，重名不代表同一账号。
  const ids = new Map();
  const files = new Map();
  for (const file of archive.files) {
    if (typeof file?.id !== "string" || !file.id.trim() || typeof file.name !== "string") {
      throw new Error("BIN 文件缺少账号标识或名称");
    }
    if (ids.has(file.id) && ids.get(file.id) !== file.binBase64) throw new Error("同一账号 ID 对应不同 BIN");
    ids.set(file.id, file.binBase64);
    const same = files.get(file.binBase64);
    if (same) same.ids.add(file.id);
    else files.set(file.binBase64, { ...file, bytes: decodeConfigBin(file.binBase64), ids: new Set([file.id]) });
  }

  // 识别在另一台设备上单独添加过、但本地 ID 不同的同一份 BIN。
  const localById = new Map(current.map(account => [account.id, account]));
  for (const account of current) {
    const bytes = await readOriginal(account, current, access);
    if (!bytes) continue;
    const key = encodeConfigBin(bytes);
    if (ids.has(account.id) && ids.get(account.id) !== key) throw new Error("本地账号 ID 与导入的 BIN 冲突");
    files.get(key)?.ids.add(account.id);
  }

  const planned = [];
  for (const file of files.values()) {
    const matches = [...file.ids].map(id => localById.get(id)).filter(Boolean);
    if (matches.length > 1) throw new Error("一份 BIN 匹配多个本地账号，请先核对重复账号");
    const account = matches[0];
    const id = account?.id || file.id;
    const stored = await access.read(id);
    if (stored && encodeConfigBin(stored) !== file.binBase64) throw new Error("本地存储与导入的 BIN 冲突");
    planned.push({ file, account, id });
  }

  const records = [];
  for (const { file, account, id } of planned) {
    let token = account?.token;
    if (!token) {
      try {
        token = await authenticate(file.bytes);
        if (typeof token !== "string" || !token.trim()) throw new Error();
      } catch {
        throw new Error(`账号“${file.name || file.id}”的 BIN 认证失败，请检查网络或原文件后重试。本次未写入账号。`);
      }
    }
    records.push({ id, name: file.name || id, token, binBase64: file.binBase64, importMethod: "bin" });
  }
  assertCurrent();
  const result = await importTokenRecords(records, current, access, { retainEmbeddedBin: true });
  return { ...result, duplicates: archive.files.length - result.added };
}
