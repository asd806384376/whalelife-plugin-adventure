/* 运行时目录：所有会写入的东西都放在插件自己的 data/ 下。
 * 新装只创建 data/、data/archive/、data/backups/（以及用到时才建的 data/theme-history/），
 * 插件根目录不再出现 archive/、backups/，商店才能识别已安装的发行包。
 *
 * 旧版默认位置：<插件>/archive、<插件>/backups、<宿主>/theme-history。
 * 启动时发现旧目录（且配置没指定别处）会先把内容迁进 data/ 对应目录，再移走旧目录；
 * 已有同名文件不覆盖：内容相同跳过，jsonl 补缺行，其余同名不同内容另存为 .from-legacy-<hash>。
 * 宿主根目录的 theme-history 可能放着别的项目的东西，只迁能确认属于文字冒险的文件，
 * 归属不明的文件与空目录一律留在原处。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type RuntimeDirs = {
  dataDir: string;
  archiveDir: string;
  backupDir: string;
  themeHistoryDir: string;
};

export type RuntimeDirSources = {
  dataDir?: string;
  archiveDir?: string;
  backupDir?: string;
  themeHistoryDir?: string;
};

/* data/ 下这几个固定子目录放归档、备份和历史备份，不是玩家 QQ 目录。 */
export const RESERVED_DATA_DIRS = new Set(["archive", "backups", "theme-history"]);

function toAbs(root: string, value: string): string {
  return path.isAbsolute(value) ? path.resolve(value) : path.resolve(root, value);
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function moveFile(src: string, dest: string): void {
  try {
    fs.renameSync(src, dest);
  } catch (error: any) {
    if (error?.code !== "EXDEV") throw error;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    fs.unlinkSync(src);
  }
}

/* 把单个文件并进目标目录：目标没有就移入；同名同内容去重；jsonl 只补缺行；
 * 其余同名不同内容另存为 <目标>.from-legacy-<sha256 前 8 位>，原目标内容不动。 */
function mergeFile(from: string, to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (!fs.existsSync(to)) { moveFile(from, to); return; }
  const incoming = fs.readFileSync(from);
  const existing = fs.readFileSync(to);
  if (incoming.equals(existing)) { fs.unlinkSync(from); return; }
  if (/\.jsonl$/i.test(to)) {
    /* 归档之类逐行追加的文件：只补目标里还没有的行。 */
    const have = new Set(existing.toString("utf8").split(/\r?\n/).filter((line) => line.trim()));
    const additions = incoming.toString("utf8").split(/\r?\n/).filter((line) => line.trim() && !have.has(line));
    if (additions.length) {
      const tail = existing.length && existing[existing.length - 1] !== 0x0a ? "\n" : "";
      fs.appendFileSync(to, tail + additions.join("\n") + "\n", "utf8");
    }
    fs.unlinkSync(from);
    return;
  }
  const tag = crypto.createHash("sha256").update(incoming).digest("hex").slice(0, 8);
  let alt = `${to}.from-legacy-${tag}`;
  let n = 1;
  while (fs.existsSync(alt) && !fs.readFileSync(alt).equals(incoming)) alt = `${to}.from-legacy-${tag}-${n++}`;
  if (!fs.existsSync(alt)) fs.writeFileSync(alt, incoming);
  fs.unlinkSync(from);
}

function mergeInto(srcDir: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const from = path.join(srcDir, entry.name);
    const to = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      mergeInto(from, to);
      try { fs.rmdirSync(from); } catch { /* 非空或已删 */ }
      continue;
    }
    if (!entry.isFile()) continue;
    mergeFile(from, to);
  }
}

/* 只迁 accept 认可的文件，保留原目录结构；未认可的文件不动，
 * 只有确实搬空了（且本次搬过文件）的目录才会尝试移除，其他项目留下的空目录也不碰。 */
function migrateFilteredDir(from: string, to: string, accept: (rel: string, abs: string) => boolean): void {
  const touched = new Set<string>();
  const walk = (srcDir: string, destDir: string, relDir: string): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(srcDir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const fromPath = path.join(srcDir, entry.name);
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(fromPath, path.join(destDir, entry.name), rel);
        continue;
      }
      if (!entry.isFile()) continue;
      let accepted = false;
      try { accepted = accept(rel, fromPath); } catch { accepted = false; }
      if (!accepted) continue;
      mergeFile(fromPath, path.join(destDir, entry.name));
      /* 记下文件所在目录及每一级祖先，搬空后由深到浅尝试删除。 */
      let dir = srcDir;
      while (dir === from || isInside(from, dir)) {
        touched.add(dir);
        if (dir === from) break;
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
  };
  walk(from, to, "");
  for (const dir of [...touched].sort((a, b) => b.length - a.length)) {
    try { fs.rmdirSync(dir); } catch { /* 非空就留着，不能硬删 */ }
  }
}

function migrateLegacyDir(
  from: string,
  to: string,
  accept?: (rel: string, abs: string) => boolean,
): void {
  try {
    if (!from || from === to) return;
    if (isInside(from, to) || isInside(to, from)) return;
    let stat: fs.Stats;
    try { stat = fs.lstatSync(from); } catch { return; }
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    if (accept) {
      migrateFilteredDir(from, to, accept);
      return;
    }
    if (!fs.existsSync(to)) {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      try {
        fs.renameSync(from, to);
        return;
      } catch (error: any) {
        if (error?.code !== "EXDEV") throw error;
      }
    }
    mergeInto(from, to);
    try { fs.rmdirSync(from); } catch { /* 还有没搬走的东西就留着，不能硬删 */ }
  } catch {
    /* 迁移失败不阻断启动：旧目录内容原样保留，下次启动再试。 */
  }
}

function readJsonObject(abs: string): any {
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile() || stat.size <= 0 || stat.size > 16 * 1024 * 1024) return null;
    const value = JSON.parse(fs.readFileSync(abs, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function isObject(value: any): boolean {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function looksLikeAdventureState(o: any): boolean {
  if (!isObject(o)) return false;
  const body = o.body;
  const bodyLike = isObject(body) &&
    (typeof body.stamina === "number" || typeof body.load === "number" || Array.isArray(body.wounds));
  const themeLike = typeof o.theme === "string" || typeof o.scriptId === "string" ||
    typeof o.themeTitle === "string" || typeof o.scriptPath === "string" || typeof o.scriptVersion === "string";
  if (bodyLike && themeLike) return true;
  return typeof o.theme === "string" && typeof o.node === "string" && typeof o.seed === "number";
}

function looksLikeAdventureSlots(o: any): boolean {
  if (!isObject(o) || !Array.isArray(o.slots)) return false;
  if (o.slots.length) {
    return o.slots.some((slot: any) => isObject(slot) &&
      (typeof slot.theme === "string" || typeof slot.scriptId === "string" ||
        typeof slot.scriptPath === "string" || typeof slot.themeTitle === "string"));
  }
  return typeof o.version === "number" && Object.keys(o).every((key) => key === "version" || key === "slots");
}

function looksLikeAdventureHistory(o: any): boolean {
  if (!isObject(o) || !Array.isArray(o.plays)) return false;
  if (o.plays.length) {
    return o.plays.some((play: any) => isObject(play) && typeof play.scriptId === "string");
  }
  return typeof o.version === "number" && Object.keys(o).every((key) => key === "version" || key === "plays");
}

function looksLikeAdventureIndex(o: any): boolean {
  if (!isObject(o) || !Array.isArray(o.categories)) return false;
  if (o.categories.length) {
    return o.categories.some((group: any) => isObject(group) && Array.isArray(group.scripts) &&
      group.scripts.some((script: any) => isObject(script) && typeof script.id === "string" && typeof script.path === "string"));
  }
  return typeof o.version === "number" && Object.keys(o).every((key) => key === "version" || key === "categories");
}

function looksLikeAdventureStory(o: any): boolean {
  if (!isObject(o) || typeof o.id !== "string" || typeof o.title !== "string") return false;
  const hasStructure = isObject(o.nodes) || isObject(o.world);
  const hasText = typeof o.intro === "string" || typeof o.summary === "string" || typeof o.start === "string";
  return hasStructure && hasText;
}

function looksLikeAdventureManifest(o: any): boolean {
  if (!isObject(o) || typeof o.storyId !== "string" || !isObject(o.files)) return false;
  return ["world", "characters", "locations", "events"].some((kind) => kind in o.files);
}

function looksLikeAdventureLore(o: any): boolean {
  return isObject(o) && typeof o.id === "string" && Array.isArray(o.entries) &&
    typeof o.kind === "string" && ["world", "characters", "locations", "events"].includes(o.kind);
}

const ADVENTURE_CONFIG_KEYS = new Set([
  "whitelist", "admins", "maxSlots", "dataDir", "archiveDir", "backupDir",
  "themeHistoryDir", "rerollCost", "idleShelveDays", "idlePurgeDays",
]);

function looksLikeAdventureConfig(o: any): boolean {
  if (!isObject(o)) return false;
  const keys = Object.keys(o);
  if (!keys.length || !keys.every((key) => ADVENTURE_CONFIG_KEYS.has(key))) return false;
  return keys.some((key) => ["whitelist", "admins", "maxSlots", "rerollCost", "idleShelveDays", "idlePurgeDays"].includes(key));
}

const ADVENTURE_TEXT_MARKERS = [
  "文字冒险", "题材面板", "AdventureEngine", "ADVENTURE_", "validateThemeText", "scriptfiles.ts", "theme-history",
];

function textHasAdventureMarker(abs: string): boolean {
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile() || stat.size <= 0 || stat.size > 2 * 1024 * 1024) return false;
    const text = fs.readFileSync(abs, "utf8");
    return ADVENTURE_TEXT_MARKERS.some((marker) => text.includes(marker));
  } catch {
    return false;
  }
}

/* 单看内容确认这个文件是不是文字冒险写进旧 theme-history 的备份。 */
function hasAdventureHistoryMarker(rel: string, abs: string): boolean {
  const name = rel.slice(rel.lastIndexOf("/") + 1).toLowerCase();
  if (name.endsWith(".json")) {
    const o = readJsonObject(abs);
    if (!o) return false;
    if (name === "state.json") return looksLikeAdventureState(o);
    if (name === "slots.json") return looksLikeAdventureSlots(o);
    if (name === "history.json") return looksLikeAdventureHistory(o);
    if (name === "manifest.json" || name.endsWith(".manifest.json")) return looksLikeAdventureManifest(o);
    if (name === "config.json") return looksLikeAdventureConfig(o);
    if (name === "index.json") return looksLikeAdventureIndex(o);
    if (name === "story.json") return looksLikeAdventureStory(o);
    if (["world.json", "characters.json", "locations.json", "events.json"].includes(name)) return looksLikeAdventureLore(o);
    if (/(^|\/)themes\//.test(rel)) {
      return looksLikeAdventureStory(o) || looksLikeAdventureLore(o) || looksLikeAdventureIndex(o) || looksLikeAdventureManifest(o);
    }
    return false;
  }
  if ((name === "notes.md" || name.endsWith(".notes.md")) && /(^|\/)themes\//.test(rel)) return true;
  if (/\.(?:ts|js|mjs|cjs|html?|bak)(?:$|[-.])/i.test(name)) return textHasAdventureMarker(abs);
  return false;
}

/* 旧面板/玩家维护生成的备份目录名是时间戳（如 20261206120557-8a8f8e），
 * 旧的开发备份也带 8 位日期前缀（20261206-code-backup）。只有这种目录里
 * 且相对路径正好是文字冒险备份布局的，才按结构确认（兼容测试里内容极简的备份）。 */
const STAMPED_BACKUP_ENTRY = /^\d{8}(?:\d{6}-[0-9a-f]{6}|-[A-Za-z0-9_-]+)?$/i;

function isAdventureHistoryLayout(rel: string): boolean {
  const parts = rel.split("/");
  if (parts.length < 2) return false;
  const inner = parts.slice(1);
  if (inner.length === 3 && inner[0] === "data" && /^\d{5,12}$/.test(inner[1]) &&
      /^(?:state|slots|history)\.json$/i.test(inner[2])) return true;
  if (inner[0] === "themes") {
    if (inner.length === 2 && inner[1] === "index.json") return true;
    if (inner.length === 3 && /^[^/]+\.(?:json|notes\.md)$/i.test(inner[2])) return true;
    if (inner.length === 4 && /^(?:story\.json|manifest\.json|world\.json|characters\.json|locations\.json|events\.json|notes\.md)$/i.test(inner[3])) return true;
  }
  if (inner.length === 1 && inner[0] === "config.json") return true;
  if (inner.length === 1 && inner[0] === "panel.html") return true;
  if (inner.length === 2 && inner[0] === "admin" && inner[1] === "panel.html") return true;
  return false;
}

/* 旧 theme-history 里的一个文件是否确认属于文字冒险。 */
function isAdventureThemeHistoryFile(rel: string, abs: string): boolean {
  const parts = rel.split("/");
  const top = parts[0];
  if (parts.length > 1 && STAMPED_BACKUP_ENTRY.test(top) && isAdventureHistoryLayout(rel)) return true;
  return hasAdventureHistoryMarker(rel, abs);
}

/* 解析 data/归档/备份/题材历史目录，并把旧版散在插件根目录的 archive、backups 搬进 data/。
 * 宿主根目录的 theme-history 只按内容/结构挑出文字冒险的备份迁入，其他项目的条目留在原处。
 * options.migrate = false 用于测试/自定义数据目录的引擎实例：只算路径，绝不搬动真实目录。 */
export function resolveRuntimeDirs(
  pluginDir: string,
  raw: RuntimeDirSources = {},
  env: NodeJS.ProcessEnv = process.env,
  options: { migrate?: boolean } = {},
): RuntimeDirs {
  const root = path.resolve(pluginDir);
  const envValue = (key: string) => String(env[key] || "").trim();
  const rawValue = (value: unknown) => String(value || "").trim();

  const dataDir = toAbs(root, envValue("ADVENTURE_DATA_DIR") || rawValue(raw.dataDir) || "data");

  const legacyArchive = path.join(root, "archive");
  const legacyBackup = path.join(root, "backups");
  const legacyHistory = path.resolve(root, "..", "..", "theme-history");

  const pick = (
    envKey: string,
    value: unknown,
    fallbackName: string,
    legacyAbs: string,
  ): { dir: string; legacy: string | null } => {
    const fromEnv = envValue(envKey);
    if (fromEnv) return { dir: toAbs(root, fromEnv), legacy: null };
    const fallback = path.join(dataDir, fallbackName);
    const fromRaw = rawValue(value);
    if (fromRaw) {
      const abs = toAbs(root, fromRaw);
      /* 旧版 config.json 里写死的相对默认值 "archive" / "backups" 视作旧默认位置，
       * 迁进 data/；用户自己填的其他路径（绝对路径或另起的相对名）照旧尊重。 */
      if (abs === legacyAbs || (fallbackName !== "theme-history" && fromRaw === fallbackName)) {
        return { dir: fallback, legacy: legacyAbs };
      }
      return { dir: abs, legacy: null };
    }
    return { dir: fallback, legacy: legacyAbs };
  };

  const archive = pick("ADVENTURE_ARCHIVE_DIR", raw.archiveDir, "archive", legacyArchive);
  const backup = pick("ADVENTURE_BACKUP_DIR", raw.backupDir, "backups", legacyBackup);
  const history = pick("ADVENTURE_THEME_HISTORY_DIR", raw.themeHistoryDir, "theme-history", legacyHistory);

  if (options.migrate !== false) {
    migrateLegacyDir(archive.legacy || "", archive.dir);
    migrateLegacyDir(backup.legacy || "", backup.dir);
    migrateLegacyDir(history.legacy || "", history.dir, isAdventureThemeHistoryFile);
  }

  return {
    dataDir,
    archiveDir: archive.dir,
    backupDir: backup.dir,
    themeHistoryDir: history.dir,
  };
}
