// 选文件时只在本地读取。确认前不请求认证，不写 IndexedDB 或账号列表。
export async function readBinPreview(file, getTokenId) {
  if (!/\.(bin|dmp)$/i.test(file.name)) throw new Error("只支持 .bin 和 .dmp 文件");
  const data = await file.arrayBuffer();
  if (!data.byteLength) throw new Error("文件为空");
  const meta = file.name.match(/^bin-(.*?)服-([0-2])-(\d{6,12})-(.*)\.bin$/i);
  return {
    id: getTokenId(data), data, fileName: file.name,
    name: meta?.[4] || file.name.replace(/\.(bin|dmp)$/i, ""),
    server: meta ? meta[1] + meta[2] : "",
    error: "",
  };
}

export function binProfile(row, form, existing) {
  return {
    name: form.name.trim() || existing?.name || row.name,
    server: form.server.trim() || existing?.server || row.server,
    wsUrl: form.wsUrl.trim() || existing?.wsUrl || "",
  };
}

// 仅确认后调用。只提交账号字段，保留已有账号的 ID、分组、备注等资料。
export async function saveConfirmedBin(row, form, { tokenStore, transformToken, storeArrayBuffer, active }) {
  const token = await transformToken(row.data.slice(0));
  if (!active()) return "cancelled";
  if (typeof token !== "string" || !token.trim()) throw new Error("认证失败");
  if (!(await storeArrayBuffer(row.id, row.data))) throw new Error("文件未保存");
  // 一旦原件写入成功，完成当前账号的同步，避免只更新一半。
  const existing = tokenStore.gameTokens.find(t => t.id === row.id);
  const fields = { token, importMethod: "bin", ...binProfile(row, form, existing) };
  if (existing) {
    for (const key of ["name", "server", "wsUrl"]) {
      if (!form[key].trim() && (existing[key] || key === "wsUrl")) delete fields[key];
    }
    if (!tokenStore.updateToken(row.id, fields)) throw new Error("账号未更新");
    return "updated";
  }
  tokenStore.addToken({ id: row.id, ...fields });
  return "added";
}
