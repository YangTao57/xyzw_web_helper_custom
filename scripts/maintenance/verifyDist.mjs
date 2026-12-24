import { readFileSync, statSync } from "node:fs";
import { resolve, relative, isAbsolute, sep } from "node:path";

const requireFile = (root, name) => {
  const path = resolve(root, name);
  const part = relative(root, path);
  if (!part || part === ".." || part.startsWith(".." + sep) || isAbsolute(part))
    throw new Error("构建引用超出产物目录 " + name);
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size) throw new Error("构建产物缺失或为空 " + name);
  return path;
};

export function verifyDist(root, out = resolve(root, "dist")) {
  const html = readFileSync(requireFile(out, "index.html"), "utf8").replace(/<!--[\s\S]*?-->/g, "");
  if (!/<[a-z][^>]*\sid\s*=\s*["']app["']/i.test(html)) throw new Error("入口页面缺少 #app");
  const found = new Set();
  let scripts = 0;
  for (const [tag, kind] of html.matchAll(/<(script|link)\b[^>]*>/gi)) {
    const script = kind.toLowerCase() === "script";
    if (!script && !/\srel\s*=\s*["'](?:stylesheet|modulepreload|preload)["']/i.test(tag)) continue;
    const attr = script ? /\ssrc\s*=\s*["']([^"']+)["']/i : /\shref\s*=\s*["']([^"']+)["']/i;
    const url = attr.exec(tag)?.[1];
    if (!url || /^(?:[a-z]+:|\/\/|#)/i.test(url)) continue;
    const path = decodeURIComponent(url.split(/[?#]/)[0]).replace(/^\/+/, "");
    if (path.includes("\\") || path.split("/").includes("..")) throw new Error("非法资源路径 " + url);
    requireFile(out, path);
    found.add(path);
    if (script) scripts++;
  }
  if (!scripts) throw new Error("入口页面没有本地脚本");
  const worker = readFileSync(requireFile(root, "worker.js"));
  if (!worker.equals(readFileSync(requireFile(out, "_worker.js"))))
    throw new Error("构建产物 _worker.js 与源文件不一致");
  return found.size;
}
