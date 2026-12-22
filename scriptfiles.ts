/* 故事目录的路径约定（index.json 的 path 字段）。
 *
 * themes/<大分类>/<故事目录>/
 *   story.json      剧情本体（顶层字段与以前完全一样）
 *   world.json      世界观 / 灾难起因 / 时间线 / 秩序 / 运行规则
 *   characters.json 人物档案
 *   locations.json  地点资料
 *   events.json     随机事件 / 隐藏事件 / 遭遇 / 灾害阶段
 *   manifest.json   极简清单（运行时只读这个来知道有哪些条目）
 *   notes.md        设定与资料备注（可选，不参与校验）
 *
 * index.json 的 path 一律指向故事目录，例如 "末日/丧尸"，不再指单个 .json。
 */
export const STORY_FILE = "story.json";
export const MANIFEST_FILE = "manifest.json";

export const LORE_FILES = ["world.json", "characters.json", "locations.json", "events.json"] as const;
export const LORE_KINDS = ["world", "characters", "locations", "events"] as const;

export type LoreKind = (typeof LORE_KINDS)[number];

const LORE_LABEL: Record<LoreKind, string> = {
  world: "世界观",
  characters: "人物",
  locations: "地点",
  events: "事件",
};

export function loreLabel(kind: string): string {
  return LORE_LABEL[kind as LoreKind] || kind;
}

export function loreFileOf(kind: string): string {
  const i = (LORE_KINDS as readonly string[]).indexOf(kind);
  return i >= 0 ? LORE_FILES[i] : "";
}

export function loreKindOfFile(file: string): string {
  const i = (LORE_FILES as readonly string[]).indexOf(file);
  return i >= 0 ? LORE_KINDS[i] : "";
}

/* 去掉 .json、结尾斜杠，统一正斜杠。 */
export function normalizeRel(rel: any): string {
  let s = String(rel ?? "").trim().replace(/\\/g, "/");
  while (s.startsWith("./")) s = s.slice(2);
  s = s.replace(/\/+$/, "");
  return s;
}

/* 索引里的 path 必须是目录；带 .json 的是旧写法。 */
export function isLegacyFile(rel: any): boolean {
  return /\.json$/i.test(normalizeRel(rel));
}

export function storyRel(rel: any): string {
  const s = normalizeRel(rel);
  if (!s) return "";
  return isLegacyFile(s) ? s : `${s}/${STORY_FILE}`;
}

export function manifestRel(rel: any): string {
  const s = normalizeRel(rel);
  return isLegacyFile(s) ? s.replace(/\.json$/i, ".manifest.json") : `${s}/${MANIFEST_FILE}`;
}

export function loreRel(rel: any, kind: string): string {
  const s = normalizeRel(rel);
  const file = loreFileOf(kind);
  if (!file) return "";
  // 旧单文件剧本的设定资料放在同目录，用 <剧本名>.<kind>.json，避免互相覆盖。
  if (isLegacyFile(s)) return s.replace(/\.json$/i, `.${kind}.json`);
  return `${s}/${file}`;
}

export function notesRel(rel: any): string {
  const s = normalizeRel(rel);
  return isLegacyFile(s) ? s.replace(/\.json$/i, ".notes.md") : `${s}/notes.md`;
}

export function dirOfScript(rel: any): string {
  const s = normalizeRel(rel);
  if (!isLegacyFile(s)) return s;
  const cut = s.lastIndexOf("/");
  return cut >= 0 ? s.slice(0, cut) : "";
}

/* 存档 / 缓存用的短键：末日/丧尸 → 末日-丧尸 */
export function pathKeyOf(rel: any): string {
  return normalizeRel(rel).replace(/\.json$/i, "").replace(/\//g, "-");
}

/* "locations:城南医院" → { kind: "locations", id: "城南医院" } */
export function parseRef(ref: any): { kind: string; id: string } | null {
  const value = String(ref ?? "").trim();
  const at = value.indexOf(":");
  if (at <= 0) return null;
  const kind = value.slice(0, at).trim();
  const id = value.slice(at + 1).trim();
  if (!id || !(LORE_KINDS as readonly string[]).includes(kind)) return null;
  return { kind, id };
}
