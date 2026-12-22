/* 极简清单（manifest.json）与按需取条目的读取器。
 *
 * 设计要点：
 *  - 开局只读 story.json + manifest.json。清单里每个设定条目只有 id / 名字 / 一句简介，
 *    够引擎知道「有什么、能不能引用」，不把设定正文塞进上下文。
 *  - 演到某个节点、节点写了 cast / lookup，才去对应文件里取那一条。
 *  - 清单由 cli.ts --manifest 或后台面板重建；对不上时 --check 会报错。
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  LORE_FILES, LORE_KINDS, MANIFEST_FILE, normalizeRel, storyRel, loreRel, loreKindOfFile,
} from "./scriptfiles.ts";

export type ManifestEntry = { id: string; name: string; oneLine: string };
export type ManifestFile = { file: string; entries: ManifestEntry[] };
export type Manifest = {
  version: number;
  storyId: string;
  files: Record<string, ManifestFile>;
};

function readJson(file: string): any {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

export function manifestPath(themesDir: string, rel: any): string {
  return path.join(themesDir, `${normalizeRel(rel)}/${MANIFEST_FILE}`);
}

function entriesOf(doc: any): ManifestEntry[] {
  const list = Array.isArray(doc?.entries) ? doc.entries : [];
  const out: ManifestEntry[] = [];
  for (const e of list) {
    if (!e || typeof e !== "object") continue;
    const id = String(e.id || "").trim();
    if (!id) continue;
    out.push({
      id,
      name: String(e.name || id),
      oneLine: String(e.oneLine || ""),
    });
  }
  return out;
}

/* 从四份设定文件里抽 id / 名字 / 一句简介，生成清单。 */
export function buildManifest(themesDir: string, rel: any, storyId: string): Manifest {
  const dir = normalizeRel(rel);
  const files: Record<string, ManifestFile> = {};
  LORE_KINDS.forEach((kind, i) => {
    const file = LORE_FILES[i];
    const abs = path.join(themesDir, loreRel(dir, kind));
    const doc = fs.existsSync(abs) ? readJson(abs) : null;
    files[kind] = { file, entries: entriesOf(doc) };
  });
  return { version: 1, storyId, files };
}

export function manifestText(m: Manifest): string {
  return JSON.stringify(m, null, 2) + "\n";
}

export function readManifest(themesDir: string, rel: any): Manifest | null {
  const abs = manifestPath(themesDir, rel);
  const doc = readJson(abs);
  if (!doc || typeof doc !== "object" || !doc.files) return null;
  return doc as Manifest;
}

export function writeManifest(themesDir: string, rel: any, m: Manifest): string {
  const abs = manifestPath(themesDir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, manifestText(m), "utf8");
  return abs;
}

export function manifestIds(m: Manifest | null, kind: string): Set<string> {
  const list = m?.files?.[kind]?.entries || [];
  return new Set(list.map((e) => String(e.id)));
}

export function manifestEntry(m: Manifest | null, kind: string, id: string): ManifestEntry | null {
  const list = m?.files?.[kind]?.entries || [];
  return list.find((e) => String(e.id) === String(id)) || null;
}

/* 清单和设定文件是否一致：条目 id 集合、名字、简介都要对得上。返回人话差异。 */
export function manifestDrift(themesDir: string, rel: any, m: Manifest | null): string[] {
  const dir = normalizeRel(rel);
  if (!m) return ["缺 manifest.json（跑 cli.ts --manifest 生成）"];
  const problems: string[] = [];
  LORE_KINDS.forEach((kind, i) => {
    const file = LORE_FILES[i];
    const abs = path.join(themesDir, loreRel(dir, kind));
    if (!fs.existsSync(abs)) {
      if ((m.files?.[kind]?.entries || []).length) {
        problems.push(`${file} 不在了，但清单里还记着 ${m.files[kind].entries.length} 条`);
      }
      return;
    }
    const live = entriesOf(readJson(abs));
    const listed = m.files?.[kind]?.entries || [];
    const liveIds = new Set(live.map((e) => e.id));
    const listedIds = new Set(listed.map((e) => String(e.id)));
    for (const id of liveIds) if (!listedIds.has(id)) problems.push(`${file} 多了条目 ${id}，清单没跟上`);
    for (const id of listedIds) if (!liveIds.has(id)) problems.push(`${file} 少了条目 ${id}，清单还是旧的`);
    for (const e of live) {
      const old = listed.find((x) => String(x.id) === e.id);
      if (!old) continue;
      if (String(old.oneLine || "") !== e.oneLine) problems.push(`${file} 条目 ${e.id} 的简介改了，清单没跟上`);
    }
  });
  return problems;
}

function sigOf(file: string): string {
  try {
    const st = fs.statSync(file);
    return `${Math.round(st.mtimeMs)}:${st.size}`;
  } catch {
    return "missing";
  }
}

/* 故事目录的签名：story + 四份设定 + 清单，任一改动都会让缓存失效。 */
export function bundleSig(themesDir: string, rel: any): string {
  const dir = normalizeRel(rel);
  return [
    sigOf(path.join(themesDir, storyRel(dir))),
    ...LORE_KINDS.map((kind) => sigOf(path.join(themesDir, loreRel(dir, kind)))),
    sigOf(manifestPath(themesDir, dir)),
  ].join("|");
}

/* 故事版本：剧情 + 设定的「指纹」（mtime+size）按固定顺序取哈希。
 * 只看指纹不看内容：开局算版本不该把四份设定文件全读一遍；
 * 任何一份被改动，指纹就变，存档就能认出「这条线改过了」。 */
export function bundleVersion(themesDir: string, rel: any): string {
  const dir = normalizeRel(rel);
  const hash = createHash("sha256");
  hash.update(sigOf(path.join(themesDir, storyRel(dir))));
  for (const kind of LORE_KINDS) {
    hash.update("|" + sigOf(path.join(themesDir, loreRel(dir, kind))));
  }
  return hash.digest("hex").slice(0, 16);
}

/* 按需读条目：文件解析结果按 mtime+size 缓存，每次只把被引用的那一条交出去。 */
export class LoreStore {
  dir: string;
  private cache = new Map<string, { sig: string; doc: any }>();
  private manifests = new Map<string, { sig: string; doc: Manifest | null }>();

  constructor(themesDir: string) { this.dir = themesDir; }

  /* 极简清单：开局读一次，之后按指纹复用。 */
  manifest(rel: any): Manifest | null {
    const abs = manifestPath(this.dir, rel);
    const sig = sigOf(abs);
    if (sig === "missing") return null;
    const hit = this.manifests.get(abs);
    if (hit && hit.sig === sig) return hit.doc;
    const doc = readJson(abs);
    this.manifests.set(abs, { sig, doc: doc && doc.files ? (doc as Manifest) : null });
    return this.manifests.get(abs)!.doc;
  }

  private docOf(rel: any, kind: string): any {
    const file = path.join(this.dir, loreRel(rel, kind));
    const sig = sigOf(file);
    if (sig === "missing") return null;
    const key = file;
    const hit = this.cache.get(key);
    if (hit && hit.sig === sig) return hit.doc;
    const doc = readJson(file);
    this.cache.set(key, { sig, doc });
    return doc;
  }

  entry(rel: any, kind: string, id: string): any | null {
    const doc = this.docOf(rel, kind);
    const list = Array.isArray(doc?.entries) ? doc.entries : [];
    return list.find((e: any) => e && String(e.id) === String(id)) || null;
  }

  fileLabel(rel: any, kind: string): string {
    return loreRel(normalizeRel(rel), kind);
  }

  clear(): void { this.cache.clear(); this.manifests.clear(); }
}

/* 把一条设定压成几行，交给回复用。detail 太长就截断，别一个节点吃掉几千字上下文。 */
export function entryBlock(kind: string, entry: any, limit = 600): string {
  if (!entry) return "";
  const label = LORE_LABELS[kind] || kind;
  const name = String(entry.name || entry.id || "");
  const body = String(entry.detail || entry.oneLine || "").trim();
  const short = body.length > limit ? `${body.slice(0, limit)}……（后面略）` : body;
  return `〔${label}·${name}〕${short}`;
}

const LORE_LABELS: Record<string, string> = {
  world: "世界观",
  characters: "人物",
  locations: "地点",
  events: "事件",
};

export function manifestKindOfFile(file: string): string {
  return loreKindOfFile(String(file));
}
