/* 文字冒险题材面板：只监听 127.0.0.1。
 * 启动：node --experimental-strip-types admin/server.ts
 * 写范围：themes/（题材与索引）、theme-history/（改动前的备份）。
 * 玩家进度页可以改 data/ 下的单局存档、往 archive/ 追加摘要；改前一律先备份到 theme-history/。
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { validateThemeText, validateIndexText, validateConfigText, formatProblem, bundleProblems, rebuildManifest, loreIdIndex, inlineLoreProblems } from "../validate.ts";
import {
  LORE_FILES, LORE_KINDS, normalizeRel, isLegacyFile, storyRel, loreRel, manifestRel, notesRel, pathKeyOf, loreLabel,
} from "../scriptfiles.ts";
import { readManifest, manifestDrift } from "../manifest.ts";
import { worldOf } from "../world.ts";
import { listPlayers, restartPlayer, abandonPlayer, deletePlayer } from "./players.ts";

const adminDir = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(adminDir, "..");
const themesDir = path.join(pluginDir, "themes");
const indexPath = path.join(themesDir, "index.json");
const configPath = path.join(pluginDir, "config.json");
const htmlPath = path.join(adminDir, "panel.html");
const refPath = path.join(pluginDir, "THEME_FORMAT.md");
const port = Number(process.env.ADVENTURE_PANEL_PORT || 9272);
const token = crypto.randomBytes(16).toString("hex");

function readJsonSafe(file: string): any {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function configDataDir(): string {
  const raw = readJsonSafe(path.join(pluginDir, "config.json")) || {};
  const chosen = process.env.ADVENTURE_DATA_DIR || raw.dataDir || "data";
  return path.isAbsolute(chosen) ? chosen : path.resolve(pluginDir, chosen);
}
const dataDir = configDataDir();

function configArchiveDir(): string {
  const raw = readJsonSafe(path.join(pluginDir, "config.json")) || {};
  const chosen = process.env.ADVENTURE_ARCHIVE_DIR || raw.archiveDir || "archive";
  return path.isAbsolute(chosen) ? chosen : path.resolve(pluginDir, chosen);
}
const archiveDir = configArchiveDir();
/* 记忆插件里的会话标题，只用来在面板上显示昵称，取不到就不显示。 */
const memorySessionsDir = path.resolve(pluginDir, "..", "..", "memory", "sessions");

const historyDir = path.resolve(
  process.env.ADVENTURE_THEME_HISTORY_DIR || path.join(pluginDir, "..", "..", "theme-history"),
);
const forbidden = [
  themesDir,
  path.join(pluginDir, "data"), path.join(pluginDir, "archive"), path.join(pluginDir, "backups"),
  dataDir,
];
for (const dir of forbidden) {
  if (historyDir === dir || historyDir.startsWith(dir + path.sep)) {
    throw new Error(`备份目录不能落在受保护目录下：${historyDir}`);
  }
}

function cleanName(value: any): string {
  const s = String(value ?? "").trim();
  if (!s || s === "." || s === ".." || s.length > 40 || /[\\/:*?"<>|\r\n]/.test(s)) {
    throw new Error("大分类/小分类名不合法：不能含斜杠等特殊字符，长度 1-40");
  }
  return s;
}

function themeRel(category: any, name: any): string {
  return `${cleanName(category)}/${cleanName(name)}`;
}

/* 索引里的 path 一律是故事目录：<大分类>/<故事目录>/story.json。
 * 只允许 themes/ 内的相对路径。 */
function resolveTheme(rel: any): string {
  const p = normalizeRel(rel);
  if (!p || p.includes("..") || path.isAbsolute(p) || p.includes("\\")) {
    throw new Error("故事路径不合法");
  }
  if (isLegacyFile(p)) throw new Error("索引里还指着单个 .json，需要迁到故事目录（story.json）");
  const abs = path.resolve(themesDir, storyRel(p));
  if (!abs.startsWith(themesDir + path.sep)) throw new Error("故事路径超出 themes/ 范围");
  return abs;
}

/* 设定资料：<故事目录>/characters.json 等。 */
function resolveLoreFile(rel: any, file: string): string {
  const p = normalizeRel(rel);
  const name = (LORE_FILES as readonly string[]).includes(file) ? file : "";
  if (!p || !name) throw new Error("设定资料路径不合法");
  const abs = path.resolve(themesDir, `${p}/${name}`);
  if (!abs.startsWith(themesDir + path.sep)) throw new Error("设定资料路径超出 themes/ 范围");
  return abs;
}

/* 「设定与资料」备注：<故事目录>/notes.md（旧单文件剧本用同名 .notes.md）。 */
function notesPathFor(rel: string): string {
  return path.resolve(themesDir, notesRel(rel));
}

function atomicWrite(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, "utf8");
  try { fs.renameSync(tmp, file); }
  catch { fs.writeFileSync(file, text, "utf8"); try { fs.unlinkSync(tmp); } catch { /* ignore */ } }
}

function backupFiles(files: string[]): string[] {
  const stamp = new Date().toISOString().replace(/[-:T.]/g, "").slice(0, 14) +
    "-" + crypto.randomBytes(3).toString("hex");
  const destDir = path.join(historyDir, stamp);
  const saved: string[] = [];
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const dest = path.join(destDir, path.relative(pluginDir, file));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(file, dest);
    saved.push(dest);
  }
  return saved;
}

function readIndex(): any {
  return readJsonSafe(indexPath) || { version: 2, categories: [] };
}

function scriptPathKey(rel: string): string {
  return pathKeyOf(rel);
}

/* 读一份剧本的剧情（目录剧本自动落到 story.json）。路径不合法就返回 null，不抛。 */
function readScript(rel: any): any {
  try { return readJsonSafe(resolveTheme(rel)); } catch { return null; }
}

function findGroup(index: any, category: string, name: string): any | null {
  return (index.categories || []).find((g: any) => g && String(g.category) === category && String(g.name) === name) || null;
}

function findScriptEntry(index: any, ref: string): { group: any; script: any } | null {
  for (const group of index.categories || []) {
    for (const script of group.scripts || []) {
      if (String(script.path) === ref || String(script.id) === ref) return { group, script };
    }
  }
  return null;
}

function upsertScript(index: any, entry: { category: string; name: string; script: any }): any {
  const categories = Array.isArray(index.categories) ? index.categories : (index.categories = []);
  let group = findGroup(index, entry.category, entry.name);
  if (!group) {
    group = { category: entry.category, name: entry.name, scripts: [] };
    categories.push(group);
  }
  const scripts = Array.isArray(group.scripts) ? group.scripts : (group.scripts = []);
  const at = scripts.findIndex((s: any) => s && (String(s.path) === String(entry.script.path) || String(s.id) === String(entry.script.id)));
  if (at >= 0) scripts[at] = { ...scripts[at], ...entry.script };
  else scripts.push(entry.script);
  return group;
}

function writeIndex(index: any, backups: string[]): void {
  backupFiles([indexPath]).forEach((b) => backups.push(b));
  atomicWrite(indexPath, JSON.stringify(index, null, 2) + "\n");
}

function scriptStatus(script: any): string {
  if (script.disabled === true) return "停用";
  const theme = readScript(script.path);
  const ready = !!theme && !!theme.start && theme.draft !== true &&
    !!theme.nodes && Object.keys(theme.nodes).length > 0;
  return ready ? "完整" : "空壳";
}

function progressFor(script: any): { states: number; slots: number; qq: string[] } {
  const theme = readScript(script.path);
  const keys = new Set([String(script.id || ""), scriptPathKey(String(script.path || ""))]);
  if (theme && theme.id) keys.add(String(theme.id));
  const result = { states: 0, slots: 0, qq: [] as string[] };
  let dirs: fs.Dirent[] = [];
  try { dirs = fs.readdirSync(dataDir, { withFileTypes: true }); } catch { return result; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = path.join(dataDir, d.name);
    const state = readJsonSafe(path.join(dir, "state.json"));
    if (state && (keys.has(String(state.theme || "")) || keys.has(String(state.scriptId || "")))) {
      result.states++; result.qq.push(d.name);
    }
    const slots = readJsonSafe(path.join(dir, "slots.json"));
    for (const slot of (Array.isArray(slots?.slots) ? slots.slots : [])) {
      if (slot && (keys.has(String(slot.theme || "")) || keys.has(String(slot.scriptId || "")))) result.slots++;
    }
  }
  return result;
}

/* 故事目录里的设定资料 + 清单：面板只读展示（有没有、几条、多大、改于何时）。 */
function loreInfo(rel: any): any[] {
  const p = normalizeRel(rel);
  const manifest = readManifest(themesDir, p);
  const out = LORE_FILES.map((file) => {
    const kind = file.replace(/\.json$/, "");
    let bytes = 0;
    let updatedAt: string | null = null;
    try {
      const st = fs.statSync(path.join(themesDir, p, file));
      bytes = st.size;
      updatedAt = st.mtime.toISOString();
    } catch { /* 缺文件就显示未创建 */ }
    const entries = manifest?.files?.[kind]?.entries?.length ?? 0;
    return { file, path: `${p}/${file}`, kind, exists: bytes > 0, bytes, updatedAt, entries };
  });
  const mf = manifestRel(p);
  let leb = 0, lebAt: string | null = null;
  try {
    const st = fs.statSync(path.join(themesDir, mf));
    leb = st.size;
    lebAt = st.mtime.toISOString();
  } catch { /* 还没生成 */ }
  out.push({
    file: "manifest.json", path: mf, kind: "manifest",
    exists: leb > 0, bytes: leb, updatedAt: lebAt,
    entries: LORE_KINDS.reduce((n, k) => n + (manifest?.files?.[k]?.entries?.length ?? 0), 0),
  });
  return out;
}

/* 设定与资料栏的数据：四个设定文件 → 每条的 id/名字/一句简介/正文。
 * 只读，面板不写它。缺文件、坏 JSON、空壳一律返回空组，不抛错。 */
function loreEntries(rel: any): any {
  const p = normalizeRel(rel);
  const kinds = LORE_KINDS.map((kind) => {
    const abs = path.resolve(themesDir, loreRel(p, kind));
    const doc = fs.existsSync(abs) ? readJsonSafe(abs) : null;
    const list = Array.isArray(doc?.entries) ? doc.entries : [];
    const entries = list
      .filter((e: any) => e && typeof e === "object" && String(e.id ?? "").trim())
      .map((e: any) => ({
        id: String(e.id),
        name: String(e.name || e.id),
        oneLine: String(e.oneLine || ""),
        detail: String(e.detail || ""),
        tags: Array.isArray(e.tags) ? e.tags.map((t: any) => String(t)) : [],
      }));
    return { kind, label: loreLabel(kind), file: `${kind}.json`, path: loreRel(p, kind), exists: !!doc, entries };
  });
  return { path: p, kinds };
}

/* 半开放剧本的阶段表摘要：面板只显示，不在这里改。 */
function worldSummary(theme: any): any {
  const world = worldOf(theme);
  if (!world) return null;
  const clock = world.clock || {};
  return {
    startDay: Number(clock.startDay ?? 1),
    startHour: Number(clock.startHour ?? 0),
    endAfterDay: Number(world.endAfterDay ?? 3),
    meters: Object.entries(world.meters || {}).map(([key, def]: [string, any]) => ({
      key, label: String(def?.label || key), start: def?.start, unit: String(def?.unit || ""),
    })),
    stages: (world.stages || []).map((stage: any) => ({
      id: String(stage.id || ""),
      name: String(stage.name || stage.id || ""),
      fromDay: Number(stage.fromDay ?? 1),
      density: Number(stage.tick?.everyHours ?? 0),
      pools: {
        search: (stage.pools?.search || []).length,
        survivor: (stage.pools?.survivor || []).length,
        special: (stage.pools?.special || []).length,
      },
      beats: (stage.beats || []).length,
    })),
    endings: (world.endings || []).map((e: any) => ({
      id: String(e.id || ""), name: String(e.name || e.id || ""),
      afterDay: Number(e.afterDay ?? world.endAfterDay ?? 3),
      require: Object.keys(e.require || {}),
    })),
  };
}

function listThemes(): any {
  const index = readIndex();
  const groups: any[] = (index.categories || []).map((group: any) => ({
    category: String(group.category || ""),
    name: String(group.name || ""),
    scripts: (group.scripts || []).map((script: any) => ({
      ...script,
      path: normalizeRel(script.path),
      category: String(group.category || ""),
      name: String(group.name || ""),
      bundle: true,
      lore: loreInfo(script.path),
      status: scriptStatus(script),
      progress: progressFor(script),
    })),
  }));
  const indexedPaths = new Set(groups.flatMap((g) => g.scripts.map((s: any) => String(s.path))));

  const files: string[] = [];
  const skip = new Set<string>(["index.json", "story.json", ...LORE_FILES]);
  const walk = (dir: string, prefix = "") => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${d.name}` : d.name;
      const abs = path.join(dir, d.name);
      if (d.isDirectory()) {
        // 索引里登记过的目录剧本不再重复算成「未登记」。
        if (indexedPaths.has(rel)) continue;
        walk(abs, rel);
      } else if (rel.endsWith(".json") && !skip.has(d.name)) files.push(rel);
    }
  };
  try { walk(themesDir); } catch { /* ignore */ }

  for (const rel of files) {
    if (indexedPaths.has(rel)) continue;
    const theme = readJsonSafe(path.join(themesDir, rel)) || {};
    const parts = rel.split("/");
    const category = parts[0] || "未分类";
    const name = (parts[1] || parts[0] || "未分类").replace(/\.json$/, "");
    let group = groups.find((g) => g.category === category && g.name === name);
    if (!group) {
      group = { category, name, scripts: [] };
      groups.push(group);
    }
    const script = {
      id: String(theme.id || scriptPathKey(rel)),
      title: String(theme.title || rel.replace(/\.json$/, "")),
      intro: String(theme.summary || theme.intro || ""),
      path: rel,
      category, name,
      bundle: false,
      lore: [],
      disabled: true,
      status: "停用",
      progress: { states: 0, slots: 0, qq: [] },
    };
    group.scripts.push(script);
  }

  const categories = ["末日", "恐怖", "科幻"];
  for (const g of groups) if (!categories.includes(g.category)) categories.push(g.category);
  return { categories, groups, historyDir, dataReadOnly: true };
}

function send(res: http.ServerResponse, code: number, body: any, type = "text/plain; charset=utf-8"): void {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(text);
}

function json(res: http.ServerResponse, code: number, value: any): void {
  const text = JSON.stringify(value);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(text);
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) { reject(new Error("内容太大")); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/* 面板 HTTP 处理逻辑，供独立服务与宿主设置页共用。
 * base: 路由前缀（独立服务为 ""，宿主插件为 "/plugins/adventure"）。
 * opts.hostCheck: 独立服务校验 Host/Origin；宿主后台已鉴权，跳过。
 * opts.token: 需要的令牌；空字符串表示不校验（宿主后台同源 iframe）。
 * opts.onPlayerChanged: 后台改完某号存档后通知宿主，让引擎丢掉内存里的旧会话。 */
export type PanelOptions = {
  base?: string;
  hostCheck?: boolean;
  token?: string;
  onPlayerChanged?: (qq: string) => void;
};

export function createPanelHandler(opts: PanelOptions = {}) {
  const base = opts.base || "";
  const needToken = typeof opts.token === "string";
  const checkHost = opts.hostCheck === true;
  const playerCtx = {
    pluginDir, themesDir, dataDir, archiveDir, historyDir, memorySessionsDir,
    readIndex, onChanged: opts.onPlayerChanged,
  };
  return async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (checkHost) {
      const host = String(req.headers.host || "").split(":")[0];
      if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(host)) {
        send(res, 403, "只接受本机访问"); return;
      }
      const origin = req.headers.origin ? String(req.headers.origin) : "";
      if (origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) {
        send(res, 403, "只接受本机页面"); return;
      }
    }

    const pathname = base ? (url.pathname.startsWith(base + "/") ? url.pathname.slice(base.length) : url.pathname) : url.pathname;
    if (pathname === "/" || pathname === "/index.html" || pathname === "/settings" || (base && url.pathname === base + "/")) {
      const html = fs.readFileSync(htmlPath, "utf8")
        .replace("__PANEL_TOKEN__", needToken ? (opts.token || "") : "")
        .replace("__API_BASE__", base);
      send(res, 200, html, "text/html; charset=utf-8");
      return;
    }

    if (needToken && req.headers["x-panel-token"] !== opts.token) { send(res, 401, "令牌不对"); return; }
    if (!pathname.startsWith("/api/")) { send(res, 404, "没有这个页面"); return; }

    try {
    if (req.method === "GET" && pathname === "/api/state") { json(res, 200, listThemes()); return; }
    if (req.method === "GET" && pathname === "/api/players") { json(res, 200, listPlayers(playerCtx)); return; }
    if (req.method === "GET" && pathname === "/api/config") {
      const cfg = readJsonSafe(configPath) || {};
      json(res, 200, {
        text: fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "",
        config: cfg,
        historyDir,
      });
      return;
    }
    if (req.method === "GET" && pathname === "/api/reference") {
      send(res, 200, fs.readFileSync(refPath, "utf8")); return;
    }
    if (req.method === "GET" && pathname === "/api/theme") {
      const rel = normalizeRel(url.searchParams.get("path") || "");
      const file = resolveTheme(rel);
      const notesFile = notesPathFor(rel);
      const index = readIndex();
      const found = findScriptEntry(index, rel);
      const theme = readScript(rel) || {};
      const script = found?.script || {
        id: String(theme.id || scriptPathKey(rel)),
        title: String(theme.title || rel.replace(/\.json$/, "")),
        intro: String(theme.summary || theme.intro || ""),
        path: rel,
        disabled: true,
      };
      json(res, 200, {
        text: fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "",
        notes: fs.existsSync(notesFile) ? fs.readFileSync(notesFile, "utf8") : "",
        script: { ...script, path: rel },
        group: found?.group || {
          category: rel.split("/")[0] || "未分类",
          name: (rel.split("/")[1] || rel.split("/")[0] || "未分类").replace(/\.json$/, ""),
        },
        bundle: true,
        storyPath: storyRel(rel),
        world: worldSummary(theme),
        lore: loreInfo(rel),
        manifestDrift: manifestDrift(themesDir, rel, readManifest(themesDir, rel)),
        status: scriptStatus({ ...script, path: rel }),
        progress: progressFor({ ...script, path: rel }),
      });
      return;
    }
    /* 设定资料只读预览：面板不写它，要改就改文件。 */
    if (req.method === "GET" && pathname === "/api/lore") {
      const rel = normalizeRel(url.searchParams.get("path") || "");
      const file = String(url.searchParams.get("file") || "");
      const abs = resolveLoreFile(rel, file);
      json(res, 200, {
        file,
        path: `${rel}/${file}`,
        text: fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : "",
        exists: fs.existsSync(abs),
      });
      return;
    }
    /* 设定与资料栏：一次取四个设定文件的条目摘要（id/名字/一句简介/正文）。
     * 只读接口，缺文件、坏 JSON、空壳都返回空数组，绝不抛错——面板点开空壳也要能看。 */
    if (req.method === "GET" && pathname === "/api/lore/entries") {
      const rel = normalizeRel(url.searchParams.get("path") || "");
      json(res, 200, loreEntries(rel));
      return;
    }

    const body = JSON.parse((await readBody(req)) || "{}");

    const playerOps: Record<string, (ctx: any, qq: any) => any> = {
      "/api/player/restart": restartPlayer,
      "/api/player/abandon": abandonPlayer,
      "/api/player/delete": deletePlayer,
    };
    if (playerOps[pathname]) {
      if (body.confirm !== true) {
        json(res, 200, { ok: false, needConfirm: true, message: "要先在弹窗里确认是哪个号哪条线" });
        return;
      }
      json(res, 200, playerOps[pathname](playerCtx, String(body.qq ?? "")));
      return;
    }

    if (pathname === "/api/validate") {
      const text = String(body.text ?? "");
      if (body.kind === "config") { json(res, 200, validateConfigText(text)); return; }
      const scriptId = String(body.scriptId || "");
      const rel = normalizeRel(body.path || "");
      const ids = rel ? loreIdIndex(themesDir, rel) : undefined;
      const result = validateThemeText(text, { scriptId, loreIds: ids });
      if (rel) {
        // 故事目录：剧情 + 设定 + 清单 + 是否把设定原文抄进了 story，一起查。
        const lore = bundleProblems(themesDir, rel, scriptId);
        const inline = inlineLoreProblems(themesDir, rel, text, scriptId);
        const drift = manifestDrift(themesDir, rel, readManifest(themesDir, rel))
          .map((d) => ({ line: 1, field: "(manifest.json)", message: d, scriptId, file: manifestRel(rel) }));
        json(res, 200, { ok: result.ok && !lore.length && !inline.length, problems: [...result.problems, ...lore, ...inline, ...drift] });
        return;
      }
      json(res, 200, result);
      return;
    }

    if (pathname === "/api/config/save") {
      const text = String(body.text ?? "");
      const check = validateConfigText(text);
      if (!check.ok) { json(res, 200, { ok: false, stage: "设置", ...check }); return; }
      // 只覆盖设置页开放编辑的字段；目录类字段保留原值，防止写到 data/archive/backups 之外的地方。
      const current = readJsonSafe(configPath) || {};
      const next = Object.assign({}, current, JSON.parse(text));
      for (const key of ["dataDir", "archiveDir", "backupDir"]) {
        if (next[key] !== current[key]) next[key] = current[key];
      }
      const nextText = JSON.stringify(next, null, 2) + "\n";
      const backups = backupFiles([configPath]);
      atomicWrite(configPath, nextText);
      json(res, 200, { ok: true, backups, config: next });
      return;
    }

    if (pathname === "/api/save") {
      const rel = normalizeRel(body.path ?? "");
      const file = resolveTheme(rel);
      const text = String(body.text ?? "");
      const index = readIndex();
      const found = findScriptEntry(index, rel);
      const parsed = (() => { try { return JSON.parse(text); } catch { return {}; } })();
      const scriptId = String(body.id || found?.script.id || parsed.id || scriptPathKey(rel)).trim();
      if (!/^[a-z0-9-]+$/.test(scriptId)) {
        json(res, 200, { ok: false, stage: "剧本", message: "剧本 id 只能用小写字母、数字、连字符" });
        return;
      }
      const result = validateThemeText(text, { scriptId, loreIds: loreIdIndex(themesDir, rel) });
      if (!result.ok) { json(res, 200, { ok: false, stage: "剧本", ...result }); return; }
      const lore = bundleProblems(themesDir, rel, scriptId);

      const category = cleanName(body.category);
      const name = cleanName(body.name);
      const title = String(body.title || parsed.title || scriptId).trim();
      const intro = String(body.intro || parsed.intro || parsed.summary || "").trim();
      const script = { id: scriptId, title, intro, path: rel };
      if (found && (String(found.group.category) !== category || String(found.group.name) !== name)) {
        found.group.scripts = (found.group.scripts || []).filter((s: any) => String(s.path) !== rel);
        if (!found.group.scripts.length) {
          index.categories = (index.categories || []).filter((g: any) => g !== found.group);
        }
      }
      upsertScript(index, { category, name, script });
      const indexText = JSON.stringify(index, null, 2) + "\n";
      const indexCheck = validateIndexText(indexText);
      if (!indexCheck.ok) {
        json(res, 200, { ok: false, stage: "索引", problems: indexCheck.problems });
        return;
      }
      const backups: string[] = [];
      backupFiles([file, notesPathFor(rel)]).forEach((b) => backups.push(b));
      writeIndex(index, backups);
      atomicWrite(file, text);
      if (typeof body.notes === "string") atomicWrite(notesPathFor(rel), body.notes);
      // 清单跟着设定走：保存后顺手重建一次，省得忘了导致清单过期。
      try { rebuildManifest(themesDir, rel, scriptId); } catch { /* 设定文件还没写也不影响 */ }
      const global = (await import("../validate.ts")).checkAllThemes(pluginDir);
      json(res, 200, {
        ok: true, path: rel, backups, problems: [], global, script,
        bundle: true, lore,
      });
      return;
    }

    if (pathname === "/api/create") {
      const category = cleanName(body.category);
      const name = cleanName(body.name);
      const id = String(body.id || "").trim() || `script-${Date.now().toString(36)}`;
      if (!/^[a-z0-9-]+$/.test(id)) { json(res, 200, { ok: false, message: "剧本 id 只能用小写字母、数字、连字符" }); return; }
      const title = String(body.title || `${category}·${name}`).trim();
      const intro = String(body.intro || "").trim();
      const fromRel = body.from ? normalizeRel(String(body.from)) : "";
      const source = fromRel ? resolveTheme(fromRel) : null;
      if (fromRel && !fs.existsSync(source!)) { json(res, 200, { ok: false, message: "源剧本读不到" }); return; }

      // 一个故事一个目录：<大分类>/<故事目录>/
      let n = 1;
      let rel = "";
      do {
        rel = n === 1 ? `${category}/${name}` : `${category}/${name}-${n}`;
        n++;
      } while (fs.existsSync(path.join(themesDir, rel)));
      const file = resolveTheme(rel);

      let theme: any;
      if (source) {
        const src = readScript(fromRel);
        if (!src) { json(res, 200, { ok: false, message: "源剧本读不到" }); return; }
        theme = JSON.parse(JSON.stringify(src));
        theme.nodes = {};
        theme.start = "";
        theme.draft = true;
        theme.id = id;
        theme.title = title;
        theme.summary = intro || theme.summary || "";
        theme.intro = intro || theme.intro || "";
      } else {
        theme = {
          id, title, summary: intro, intro, start: "", draft: true,
          rerollCost: { stamina: 12 },
          initial: { stamina: 70, load: 0, wounds: [] },
          items: {}, loot: {}, nodes: {},
        };
      }
      const text = JSON.stringify(theme, null, 2) + "\n";
      const check = validateThemeText(text, { scriptId: id });
      if (!check.ok) { json(res, 200, { ok: false, stage: "剧本", ...check }); return; }

      /* 从已有故事复制：只把**存在**的设定文件带过来，id 换成新的；
       * 源里没有的就不建——空设定文件会被校验当成错，要加设定时再建。 */
      const copiedLore: string[] = [];
      for (const loreFile of LORE_FILES) {
        if (!fromRel) break;
        const srcFile = path.join(themesDir, fromRel, loreFile);
        if (!fs.existsSync(srcFile)) continue;
        const doc = readJsonSafe(srcFile);
        if (!doc || typeof doc !== "object") continue;
        doc.id = id;
        const dest = path.resolve(themesDir, `${rel}/${loreFile}`);
        if (!dest.startsWith(themesDir + path.sep)) continue;
        atomicWrite(dest, JSON.stringify(doc, null, 2) + "\n");
        copiedLore.push(`${rel}/${loreFile}`);
      }

      const index = readIndex();
      upsertScript(index, { category, name, script: { id, title, intro, path: rel } });
      const indexCheck = validateIndexText(JSON.stringify(index, null, 2) + "\n");
      if (!indexCheck.ok) { json(res, 200, { ok: false, stage: "索引", problems: indexCheck.problems }); return; }
      const backups: string[] = [];
      writeIndex(index, backups);
      atomicWrite(file, text);
      rebuildManifest(themesDir, rel, id);
      json(res, 200, { ok: true, path: rel, id, backups, bundle: true, lore: copiedLore });
      return;
    }

    /* 重建极简清单：设定文件改完点一下，或保存故事时自动跑。 */
    if (pathname === "/api/manifest") {
      const rel = normalizeRel(body.path ?? "");
      resolveTheme(rel);
      const scriptId = String(body.id || findScriptEntry(readIndex(), rel)?.script.id || pathKeyOf(rel));
      const backups = backupFiles([path.resolve(themesDir, manifestRel(rel))]);
      const abs = rebuildManifest(themesDir, rel, scriptId);
      const m = readManifest(themesDir, rel);
      json(res, 200, {
        ok: true, path: manifestRel(rel), abs, backups,
        counts: LORE_KINDS.reduce((acc, k) => {
          acc[k] = m?.files?.[k]?.entries?.length ?? 0;
          return acc;
        }, {} as Record<string, number>),
      });
      return;
    }

    if (pathname === "/api/notes") {
      const rel = String(body.path ?? "");
      const file = notesPathFor(rel);
      if (!fs.existsSync(resolveTheme(rel))) { json(res, 200, { ok: false, message: "剧本文件不存在" }); return; }
      const backups = backupFiles([file]);
      atomicWrite(file, String(body.notes ?? ""));
      json(res, 200, { ok: true, backups });
      return;
    }

    if (pathname === "/api/toggle") {
      const rel = String(body.path ?? "");
      const file = resolveTheme(rel);
      const enabled = body.enabled === true;
      const index = readIndex();
      let found = findScriptEntry(index, rel);
      if (!found && enabled) {
        const theme = readJsonSafe(file) || {};
        const category = cleanName(body.category || rel.split("/")[0] || "未分类");
        const name = cleanName(body.name || (rel.split("/")[1] || rel.split("/")[0] || "未分类").replace(/\.json$/, ""));
        upsertScript(index, {
          category, name,
          script: {
            id: String(theme.id || scriptPathKey(rel)), title: String(theme.title || rel),
            intro: String(theme.summary || theme.intro || ""), path: rel,
          },
        });
        found = findScriptEntry(index, rel);
      }
      if (!found) { json(res, 200, { ok: false, message: "索引里没有这条剧本" }); return; }
      if (!enabled) {
        const progress = progressFor(found.script);
        if ((progress.states || progress.slots) && body.confirmProgress !== true) {
          json(res, 200, { ok: false, needConfirm: true, progress,
            message: "这个剧本有玩家进度。停用只是标记为不可玩，文件会留着；确认继续？" });
          return;
        }
        found.script.disabled = true;
      } else {
        delete found.script.disabled;
      }
      const check = validateIndexText(JSON.stringify(index, null, 2) + "\n");
      if (!check.ok) { json(res, 200, { ok: false, problems: check.problems }); return; }
      const backups: string[] = [];
      backupFiles([file]).forEach((b) => backups.push(b));
      writeIndex(index, backups);
      json(res, 200, { ok: true, backups, enabled });
      return;
    }

    json(res, 404, { ok: false, message: "没有这个接口" });
    } catch (error: any) {
      json(res, 200, { ok: false, message: String(error?.message || error) });
    }
  };
}

/* 只有被直接执行时才监听端口；被插件导入时仅提供 createPanelHandler。 */
import { realpathSync } from "node:fs";
const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const handle = createPanelHandler({ token, hostCheck: true });
  const server = http.createServer((req, res) => { void handle(req, res); });
  server.listen(port, "127.0.0.1", () => {
    console.log(`文字冒险题材面板：http://127.0.0.1:${port}/`);
    console.log("只监听回环地址；改动前备份到 " + historyDir);
    console.log("令牌：" + token);
  });
}
