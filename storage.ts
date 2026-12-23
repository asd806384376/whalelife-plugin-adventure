/* 运行时目录：所有会写入的东西都放在插件自己的 data/ 下。
 * 新装只创建 data/、data/archive/、data/backups/（以及用到时才建的 data/theme-history/），
 * 插件根目录不再出现 archive/、backups/，商店才能识别已安装的发行包。
 *
 * 旧版默认位置：<插件>/archive、<插件>/backups、<宿主>/theme-history。
 * 启动时发现旧目录（且配置没指定别处）会先把内容迁进 data/ 对应目录，再移走旧目录；
 * 已有同名文件不覆盖：内容相同跳过，jsonl 补缺行，其余同名不同内容另存为 .from-legacy-<hash>。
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
    if (!fs.existsSync(to)) { moveFile(from, to); continue; }
    const incoming = fs.readFileSync(from);
    const existing = fs.readFileSync(to);
    if (incoming.equals(existing)) { fs.unlinkSync(from); continue; }
    if (/\.jsonl$/i.test(to)) {
      /* 归档之类逐行追加的文件：只补目标里还没有的行。 */
      const have = new Set(existing.toString("utf8").split(/\r?\n/).filter((line) => line.trim()));
      const additions = incoming.toString("utf8").split(/\r?\n/).filter((line) => line.trim() && !have.has(line));
      if (additions.length) {
        const tail = existing.length && existing[existing.length - 1] !== 0x0a ? "\n" : "";
        fs.appendFileSync(to, tail + additions.join("\n") + "\n", "utf8");
      }
      fs.unlinkSync(from);
      continue;
    }
    const tag = crypto.createHash("sha256").update(incoming).digest("hex").slice(0, 8);
    let alt = `${to}.from-legacy-${tag}`;
    let n = 1;
    while (fs.existsSync(alt) && !fs.readFileSync(alt).equals(incoming)) alt = `${to}.from-legacy-${tag}-${n++}`;
    if (!fs.existsSync(alt)) fs.writeFileSync(alt, incoming);
    fs.unlinkSync(from);
  }
}

function migrateLegacyDir(from: string, to: string): void {
  try {
    if (!from || from === to) return;
    if (isInside(from, to) || isInside(to, from)) return;
    let stat: fs.Stats;
    try { stat = fs.lstatSync(from); } catch { return; }
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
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

/* 解析 data/归档/备份/题材历史目录，并把旧版散在插件根目录的 archive、backups 搬进 data/。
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
    migrateLegacyDir(history.legacy || "", history.dir);
  }

  return {
    dataDir,
    archiveDir: archive.dir,
    backupDir: backup.dir,
    themeHistoryDir: history.dir,
  };
}
