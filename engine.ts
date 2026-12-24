/* 文字冒险引擎（Node 版）
 * 行为与 Python 版一致；题材 JSON 原样复用。
 */
import fs from "node:fs";
import path from "node:path";
import { createHash, randomInt } from "node:crypto";
import { storyRel, normalizeRel, pathKeyOf, parseRef } from "./scriptfiles.ts";
import { resolveRuntimeDirs, RESERVED_DATA_DIRS } from "./storage.ts";
import { LoreStore, bundleSig, bundleVersion, manifestEntry, entryBlock } from "./manifest.ts";
import { parseTtsConfig, type TtsConfig } from "./tts-probe.ts";
import {
  worldOf, initWorldState, ensureWorldState, advanceWorld, worldLine, worldReport,
  stageOf, stageLabel, stampOf, dayOf, meterDefs, meterValue, resolveEnding, endingProgress,
  addCounters, addZone, drawEvent, drawFrom, drawableEvents, hoursText, applyMeters,
  POOL_CLASSES, POOL_LABEL, COUNTERS,
  lootStateAt, markLoot, lootShift, lootShiftText,
} from "./world.ts";

export type Json = Record<string, any>;

const MASK = 0xffffffff;

function nextState(state: number): number {
  let s = (Number(state) >>> 0) || 0x9e3779b9;
  s = (s ^ ((s << 13) >>> 0)) >>> 0;
  s = (s ^ (s >>> 17)) >>> 0;
  s = (s ^ ((s << 5) >>> 0)) >>> 0;
  return s >>> 0;
}

function rollD100(state: number): [number, number] {
  const s = nextState(state);
  return [(s % 100) + 1, s];
}

function readJson(file: string, fallback: any = null): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file: string, value: any): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), "utf8");
}

function nowIso(): string {
  return new Date().toISOString();
}

function parseIso(value: any): Date {
  const t = Date.parse(String(value || ""));
  return Number.isFinite(t) ? new Date(t) : new Date();
}

/* 存档目录名：QQ 号是数字，网页版键是 web-<名字>（可能带汉字），所以保留 Unicode 字母/数字/组合记号。
 * 网页版键本身已由 web-player.ts 清理过（无路径分隔符、无 ..、长度有限），这里只是兜底。 */
function safeName(qq: string): string {
  return String(qq).replace(/[^\p{L}\p{N}\p{M}_-]/gu, "_") || "unknown";
}

function clone<T>(value: T): T {
  if (value === undefined || value === null) return value;
  return JSON.parse(JSON.stringify(value));
}

function isObj(v: any): boolean {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function pathKey(rel: string): string {
  return pathKeyOf(rel);
}

function groupKey(group: Json): string {
  return `${group.category || ""}/${group.name || ""}`;
}

function versionOf(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function pickRandom<T>(items: T[]): T | null {
  return items.length ? items[randomInt(items.length)] : null;
}

const RECENT_SCRIPT_DAYS = 3;

/* 半开放剧本在档里多存的几项：天数、阶段、世界状态，跟节点和种子一起存。 */
const WORLD_STATE_KEYS = [
  "clockMin", "day", "hour", "stage", "place", "meters", "counters", "zones",
  "notes", "tickDone", "beatsDone", "recentEvents", "doneEvents", "nudgedDay", "lootMarks",
  "endingText", "endedBy",
];

export class Config {
  pluginDir: string;
  whitelist: Set<string>;
  admins: Set<string>;
  maxSlots: number;
  rerollCost: Json;
  idleShelveDays: number;
  idlePurgeDays: number;
  dataDir: string;
  archiveDir: string;
  backupDir: string;
  themeHistoryDir: string;
  themesDir: string;
  /** 朗读用本机 TTS：手填 url/voice 覆盖自动探测；detected 是启动探测写回的结果。 */
  tts: TtsConfig;

  private overrides: Json;
  private sig: string;

  constructor(pluginDir: string, overrides: Json = {}) {
    this.pluginDir = path.resolve(pluginDir);
    this.overrides = overrides;
    const raw = Object.assign(
      {},
      readJson(path.join(this.pluginDir, "config.json"), {}) || {},
      overrides,
    );
    this.whitelist = new Set((raw.whitelist || []).map(String));
    this.admins = new Set((raw.admins || []).map(String));
    this.maxSlots = Math.max(3, Math.min(5, Number(raw.maxSlots ?? 5)));
    this.rerollCost = raw.rerollCost || { stamina: 12 };
    this.idleShelveDays = Number(raw.idleShelveDays ?? 2);
    this.idlePurgeDays = Number(raw.idlePurgeDays ?? 7);
    /* 默认全在插件自己的 data/ 下：data/、data/archive/、data/backups/、data/theme-history/。
     * 旧版放插件根目录的 archive/、backups/ 会在首次启动时迁进 data/，不丢已有资料；
     * 测试或调用方显式传目录覆盖时不迁移，免得动到真实目录。 */
    const dirOverrides = ["dataDir", "archiveDir", "backupDir", "themeHistoryDir"].some(
      (key) => (overrides as Json)[key] !== undefined,
    );
    const dirs = resolveRuntimeDirs(this.pluginDir, raw, process.env, { migrate: !dirOverrides });
    this.dataDir = dirs.dataDir;
    this.archiveDir = dirs.archiveDir;
    this.backupDir = dirs.backupDir;
    this.themeHistoryDir = dirs.themeHistoryDir;
    this.themesDir = path.join(this.pluginDir, "themes");
    this.tts = parseTtsConfig(raw.tts);
    this.sig = this.fileSig();
    for (const dir of [this.dataDir, this.archiveDir, this.backupDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  private fileSig(): string {
    const file = path.join(this.pluginDir, "config.json");
    try {
      const st = fs.statSync(file);
      return `${st.mtimeMs}|${st.size}`;
    } catch { return "missing"; }
  }

  /* 后台设置页改完 config.json 后，下一次调用即热加载可安全改的字段。
   * 目录类字段不在这里改——改路径要重建 store，交给重启宿主处理。 */
  refresh(): void {
    const sig = this.fileSig();
    if (sig === this.sig) return;
    this.sig = sig;
    const raw = Object.assign(
      {},
      readJson(path.join(this.pluginDir, "config.json"), {}) || {},
      this.overrides,
    );
    this.whitelist = new Set((raw.whitelist || []).map(String));
    this.admins = new Set((raw.admins || []).map(String));
    this.maxSlots = Math.max(3, Math.min(5, Number(raw.maxSlots ?? 5)));
    this.rerollCost = raw.rerollCost || { stamina: 12 };
    this.idleShelveDays = Number(raw.idleShelveDays ?? 2);
    this.idlePurgeDays = Number(raw.idlePurgeDays ?? 7);
    this.tts = parseTtsConfig(raw.tts);
  }

  allows(qq: string): boolean {
    this.refresh();
    return this.whitelist.size === 0 || this.whitelist.has(String(qq));
  }

  isAdmin(qq: string): boolean {
    this.refresh();
    return this.admins.has(String(qq));
  }
}

const TIER_LABEL: Record<string, string> = {
  great: "大成功", pass: "成功", partial: "勉强", fail: "失败",
};
const WOUND_LABEL: Record<string, string> = {
  leg: "腿伤", arm: "手臂伤", head: "头部伤", chest: "胸伤",
};

/* 四档：无血条 / 简单 / 普通 / 困难，由玩家开局选，写进存档（老存档没有 mode 按普通）。
 * - 无血条：不显示体力/负重/伤口，D100 不加身体修正，重掷免费；判定失败不结束也不判死，
 *   只把剧情拐回原处（或另一个非结局分支），照样能往下走。
 * - 简单 / 普通 / 困难：只调判定成功线和失败后果轻重——合计 +10 / 0 / -10，
 *   失败惩罚 ×0.5 / ×1 / ×1.5，重掷代价 ×0.5 / ×1 / ×1.5。困难只降 10，不把成功线压得玩不下去。 */
type ModeSpec = {
  key: string; label: string; rollMod: number; penaltyScale: number; rerollScale: number;
  body: boolean; noFailEnd: boolean;
};
const MODES: Record<string, ModeSpec> = {
  nobody: { key: "nobody", label: "无血条", rollMod: 0, penaltyScale: 0, rerollScale: 0, body: false, noFailEnd: true },
  easy: { key: "easy", label: "简单", rollMod: 10, penaltyScale: 0.5, rerollScale: 0.5, body: true, noFailEnd: false },
  normal: { key: "normal", label: "普通", rollMod: 0, penaltyScale: 1, rerollScale: 1, body: true, noFailEnd: false },
  none: { key: "none", label: "怪谈", rollMod: 0, penaltyScale: 1, rerollScale: 1, body: true, noFailEnd: false },
  hard: { key: "hard", label: "困难", rollMod: -10, penaltyScale: 1.5, rerollScale: 1.5, body: true, noFailEnd: false },
};
const MODE_ORDER = ["nobody", "easy", "normal", "hard"];
/* 怪谈类不走四档：存档 mode 记 none，判定按普通规则（+0 / 惩罚原样），也不能换档用无血条。 */
const KAIDAN_MODE = "none";
const MODE_ALIAS: Record<string, string> = {
  "无血条": "nobody", "无体力": "nobody", "没有血条": "nobody", "没血条": "nobody", "无身体": "nobody", "nobody": "nobody",
  "简单": "easy", "容易": "easy", "新手": "easy", "easy": "easy",
  "普通": "normal", "标准": "normal", "默认": "normal", "normal": "normal",
  "困难": "hard", "难": "hard", "hard": "hard",
  "1": "nobody", "2": "easy", "3": "normal", "4": "hard",
  "一": "nobody", "二": "easy", "三": "normal", "四": "hard",
};
function normalizeMode(value: any): string {
  const key = String(value ?? "").trim().toLowerCase();
  if (key === "none" || key === "kaidan" || key === "怪谈") return KAIDAN_MODE;
  return MODE_ALIAS[key] || "normal";
}
function modeOf(s: Json): ModeSpec {
  return MODES[normalizeMode(s?.mode ?? s?.difficulty)] || MODES.normal;
}
function modeLabel(value: any): string {
  return MODES[normalizeMode(value)]?.label || "普通";
}
function signedNum(n: number): string {
  return `${n >= 0 ? "+" : ""}${n}`;
}

/* 朗读语气：恐怖类（分类/题材名带恐怖、惊悚、怪谈等，或顶层 genre 标了恐怖）用低、慢的 direction。 */
export function isHorrorTheme(theme: Json | null | undefined, s?: Json): boolean {
  const hay = [theme?.genre, s?.themeGroup, theme?.title, s?.themeTitle]
    .filter(Boolean).join(" ");
  return /恐怖|惊悚|怪谈|诡异|克苏鲁|灵异|horror/i.test(hay);
}

/* 怪谈类剧本：顶层 genre 标了「怪谈」，或所在小分类是顶层「怪谈」。这类不走四档，直接进剧情；
 * 判定固定按普通规则，不能用无血条（无敌）档。旧恐怖本（分类是「恐怖」，哪怕名字带怪谈）照旧四档。 */
export function isKaidanTheme(theme: Json | null | undefined, group?: Json | string | null): boolean {
  const genre = String(theme?.genre || "").trim();
  if (genre && /怪谈/.test(genre)) return true;
  let cat = "";
  if (typeof group === "string") cat = group.split("/")[0] || "";
  else if (group && typeof group === "object") cat = String((group as Json).category || "");
  return cat === "怪谈";
}

function parseOnOff(raw: any): boolean | null {
  const t = String(raw ?? "").trim().toLowerCase();
  if (!t) return null;
  if (/^(开|打开|开启|开朗读|on|true|1|要|听)$/.test(t)) return true;
  if (/^(关|关闭|关掉|关朗读|off|false|0|不|不听)$/.test(t)) return false;
  return null;
}

/* 开局选档后的「要不要听」：听/不听/开/关/1/2 都认。 */
export function parseListenChoice(text: string): boolean | null {
  const compact = String(text || "").trim().replace(/\s+/g, "").replace(/^[「“"'【\[]+|[」”"'】\]]+$/g, "");
  if (!compact) return null;
  const digit = compact.match(/^([12一二])(?:[.、:：)）]|$)/);
  if (digit) return digit[1] === "1" || digit[1] === "一";
  const t = compact
    .replace(/^(?:我选|选项|朗读|语音朗读|听书|念书)+/, "")
    .replace(/(?:朗读|吧|呀|啊|呢|的)+$/, "");
  if (/^(听|要听|要|开|打开|开启|听朗读|朗读开|on|yes|好|好的|嗯|行|可以)$/.test(t)) return true;
  if (/^(不听|不要听|不要|不用|不|关|关闭|关掉|不听朗读|朗读关|off|no|不了|先不|不用了)$/.test(t)) return false;
  return null;
}

/* 怪谈类开局已经进了正文，第一回合后的朗读询问：只认「听 / 不听」这类文字回答，
 * 数字 1/2 留给剧情选项（别把「选 1」误当成「听」）。 */
function parseListenAnswer(raw: any): boolean | null {
  const compact = String(raw ?? "").trim().replace(/\s+/g, "").replace(/^[「“"'【\[]+|[」”"'】\]]+$/g, "");
  if (!compact) return null;
  if (/^[12一二](?:[.、:：)）]|$)/.test(compact)) return null;
  return parseListenChoice(raw);
}

/* 新恐怖题材的剧本级开关：noHealthBar（旧名 body:false 兼容）整篇不显示/不使用身体三项。 */
function noHealthBar(theme: Json | null | undefined): boolean {
  return theme?.noHealthBar === true || theme?.body === false;
}
function bodyEnabled(s: Json, theme: Json | null | undefined): boolean {
  return modeOf(s).body && !noHealthBar(theme);
}

/* 剧本级「一条命」：失败直接进死亡结局；死亡前若剧本配了 rescue，掷出高值可救援一次。 */
function deathEndingOf(theme: Json | null | undefined): string {
  const nodes: Json = theme?.nodes || {};
  const declared = String(theme?.deathEnding || "").trim();
  if (declared && nodes[declared] && nodes[declared].ending) return declared;
  const ids = Object.keys(nodes).filter((id) => nodes[id] && nodes[id].ending);
  const flagged = ids.find((id) => nodes[id].death === true);
  if (flagged) return flagged;
  const deathWord = /死|亡|殒|丧|没命|完蛋|毙|绝命|葬/;
  const named = ids.find((id) => deathWord.test(`${nodes[id].ending || ""}${nodes[id].title || ""}`));
  return named || "";
}
function isDeathEnding(theme: Json | null | undefined, id: any): boolean {
  const node = (theme?.nodes || {})[String(id || "")];
  if (!node || !node.ending) return false;
  if (node.death === true) return true;
  if (String(id) === deathEndingOf(theme)) return true;
  return /死|亡|殒|丧|没命|完蛋|毙|绝命|葬/.test(`${node.ending || ""}${node.title || ""}`);
}

/* 失败后果按档位缩放：简单减半（并不留新伤），困难加重；普通原样。 */
function scalePenalty(status: Json, mode: ModeSpec): Json {
  if (!isObj(status) || mode.penaltyScale === 1) return status;
  const out: Json = { ...status };
  for (const key of ["stamina", "load"]) {
    if (!Object.prototype.hasOwnProperty.call(out, key)) continue;
    const v = Number(out[key]);
    if (Number.isFinite(v) && v < 0) out[key] = -Math.round(Math.abs(v) * mode.penaltyScale);
  }
  if (mode.key === "easy" && Array.isArray(out.addWound)) delete out.addWound;
  return out;
}
function penaltyNote(mode: ModeSpec, original: Json, scaled: Json): string {
  if (!isObj(original) || mode.penaltyScale === 1) return "";
  const before = JSON.stringify(original), after = JSON.stringify(scaled);
  if (before === after) return "";
  return `（${mode.label}档：失败惩罚${mode.key === "easy" ? "减半" : "加重"}）`;
}

function newBody(theme: Json): Json {
  const init = clone(theme.initial || {});
  return {
    stamina: Number(init.stamina ?? 70),
    load: Number(init.load ?? 0),
    wounds: Array.isArray(init.wounds) ? [...init.wounds] : [],
  };
}

function modifier(body: Json, attr: string, enabled = true): [number, string[]] {
  if (!enabled) return [0, []];
  let m = 0;
  const why: string[] = [];
  const stamina = Number(body.stamina ?? 70);
  if (stamina < 30) { m -= 15; why.push("体力不支 -15"); }
  else if (stamina < 60) { m -= 5; why.push("体力下降 -5"); }
  const load = Number(body.load ?? 0);
  if (load > 12) { m -= 15; why.push("负重过大 -15"); }
  else if (load > 6) { m -= 5; why.push("负重偏重 -5"); }
  const wounds: string[] = body.wounds || [];
  if (wounds.includes("leg") && ["move", "climb", "stealth", "flee"].includes(attr)) {
    m -= 10; why.push("腿伤 -10");
  }
  if (wounds.includes("arm") && ["fight", "strength", "climb"].includes(attr)) {
    m -= 10; why.push("手臂伤 -10");
  }
  if (wounds.includes("head") && ["perception", "will"].includes(attr)) {
    m -= 10; why.push("头部伤 -10");
  }
  return [m, why];
}

function tierOf(effective: number, difficulty: number): string {
  if (effective >= difficulty + 20) return "great";
  if (effective >= difficulty) return "pass";
  if (effective >= difficulty - 20) return "partial";
  return "fail";
}

function downgrade(tier: string): string {
  return ({ great: "pass", pass: "partial", partial: "fail", fail: "fail" } as Record<string, string>)[tier] || "fail";
}

function woundText(wounds: string[]): string {
  if (!wounds || wounds.length === 0) return "无";
  return wounds.map((w) => WOUND_LABEL[w] || w).join("、");
}

function applyStatus(body: Json, status: Json, enabled = true): string {
  if (!enabled || !status) return "";
  const changes: string[] = [];
  if (Object.prototype.hasOwnProperty.call(status, "stamina")) {
    const delta = Number(status.stamina);
    body.stamina = Math.max(0, Math.min(100, Number(body.stamina ?? 70) + delta));
    changes.push(`体力 ${delta >= 0 ? "+" : ""}${delta}（现为 ${body.stamina}）`);
  }
  if (Object.prototype.hasOwnProperty.call(status, "load")) {
    const delta = Number(status.load);
    body.load = Math.max(0, Number(body.load ?? 0) + delta);
    changes.push(`负重 ${delta >= 0 ? "+" : ""}${delta}（现为 ${body.load}）`);
  }
  for (const w of status.addWound || []) {
    body.wounds = body.wounds || [];
    if (!body.wounds.includes(w)) body.wounds.push(w);
    changes.push(`新增伤口：${WOUND_LABEL[w] || w}`);
  }
  for (const w of status.removeWound || []) {
    body.wounds = body.wounds || [];
    body.wounds = body.wounds.filter((x: string) => x !== w);
    changes.push(`处理了伤口：${WOUND_LABEL[w] || w}`);
  }
  return changes.join("；");
}

function freshSeed(qq = "", theme = ""): number {
  const env = process.env.ADVENTURE_SEED;
  if (env) return Number(env) >>> 0;
  let h = 2166136261 >>> 0;
  const raw = `${qq}|${theme}|${Date.now()}|${Math.random()}`;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

type CachedScript = { sig: string; version: string; theme: Json; script: Json; group: Json };

/* index.json v2：categories[].scripts[]。每个剧本有独立 id、标题、简介、路径。
 * 读取时按文件 mtime+size 失效；版本用文件内容哈希，改一个字也能认出来。 */
export class ThemeRegistry {
  dir: string;
  private indexCache: { sig: string; data: Json } | null = null;
  private cache = new Map<string, CachedScript>();

  constructor(dir: string) { this.dir = dir; }

  private sig(file: string): string {
    try {
      const st = fs.statSync(file);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return "missing";
    }
  }

  get index(): Json {
    const file = path.join(this.dir, "index.json");
    const sig = this.sig(file);
    if (!this.indexCache || this.indexCache.sig !== sig) {
      this.indexCache = { sig, data: readJson(file, { categories: [] }) || { categories: [] } };
    }
    return this.indexCache.data;
  }

  groups(): Json[] { return Array.isArray(this.index.categories) ? this.index.categories : []; }

  scripts(): Json[] {
    const out: Json[] = [];
    for (const group of this.groups()) {
      for (const script of group.scripts || []) out.push({ ...script, category: group.category, name: group.name });
    }
    return out;
  }

  availableScripts(): Json[] {
    return this.scripts().filter((s) => s.disabled !== true);
  }

  list(): Json[] { return this.availableScripts(); }

  key(entry: Json): string {
    return String(entry.id || pathKey(entry.path || ""));
  }

  groupKey(group: Json): string { return groupKey(group); }

  findGroup(query: string): Json | null {
    const q = String(query || "").trim();
    if (!q) return null;
    const groups = this.groups();
    if (/^\d+$/.test(q)) {
      const n = Number(q);
      return n >= 1 && n <= groups.length ? groups[n - 1] : null;
    }
    const nq = q.toLowerCase().replace(/[\s·・,，。:：]/g, "");
    for (const g of groups) {
      const opts = [g.name, g.category, `${g.category}${g.name}`, `${g.name}${g.category}`]
        .map((x) => String(x || "").toLowerCase().replace(/[\s·・,，。:：]/g, ""));
      if (opts.includes(nq)) return g;
    }
    for (const g of groups) {
      const hay = [g.category, g.name, ...(g.scripts || []).flatMap((s: Json) => [s.title, s.id])]
        .join(" ").toLowerCase().replace(/[\s·・,，。:：]/g, "");
      if (hay.includes(nq)) return g;
    }
    return null;
  }

  findScript(query: string): Json | null {
    const q = String(query || "").trim();
    if (!q) return null;
    const nq = q.toLowerCase().replace(/[\s·・,，。:：]/g, "");
    const all = this.availableScripts();
    const exact = (s: Json) => [s.id, s.path, pathKey(s.path), s.title]
      .some((x) => String(x || "").toLowerCase().replace(/[\s·・,，。:：]/g, "") === nq);
    const hit = all.find(exact);
    if (hit) return hit;
    const partial = all.filter((s) => {
      const hay = [s.id, s.title, s.path, s.category, s.name, s.intro]
        .join(" ").toLowerCase().replace(/[\s·・,，。:：]/g, "");
      return hay.includes(nq);
    });
    if (!partial.length) return null;
    // 同名/同关键词命中多份时，优先能玩的，避免把玩家带进空壳。
    return partial.find((s) => this.ready(this.load(this.key(s)) || null)) || partial[0];
  }

  findScriptExact(query: string): Json | null {
    const q = String(query || "").trim();
    if (!q) return null;
    const nq = q.toLowerCase().replace(/[\s·・,，。:：]/g, "");
    return this.scripts().find((s) => [s.id, s.path, pathKey(s.path), s.title]
      .some((x) => String(x || "").toLowerCase().replace(/[\s·・,，。:：]/g, "") === nq)) || null;
  }

  resolveScriptRef(ref: string): Json | null {
    const value = String(ref || "").trim();
    if (!value) return null;
    const direct = this.findScriptExact(value);
    if (direct) return direct;
    const byPathKey = this.scripts().find((s) => pathKey(s.path) === value);
    if (byPathKey) return byPathKey;
    const group = this.findGroup(value);
    if (group) {
      const ready = (group.scripts || []).find((s: Json) => this.ready(this.load(this.key(s)) || null));
      return ready || (group.scripts || [])[0] || null;
    }
    return null;
  }

  groupOf(script: Json): Json | null {
    return this.groups().find((g) => (g.scripts || []).some((s: Json) => s.path === script.path)) || null;
  }

  loadScript(ref: string | Json): CachedScript | null {
    const script = typeof ref === "string"
      ? (this.resolveScriptRef(ref) || this.findScript(ref))
      : ref;
    if (!script) return null;
    const group = this.groupOf(script);
    if (!group) return null;
    /* 开局只碰 story.json；设定文件只在演到引用的节点时按需取一条。 */
    const rel = normalizeRel(script.path);
    const file = path.join(this.dir, storyRel(rel));
    const sig = bundleSig(this.dir, rel);
    if (sig.includes("missing") && !fs.existsSync(file)) return null;
    const hit = this.cache.get(rel);
    if (hit && hit.sig === sig) return hit;
    const theme = readJson(file, null);
    if (!theme) return null;
    theme.id = theme.id || script.id;
    const value = { sig, version: bundleVersion(this.dir, rel), theme, script, group };
    this.cache.set(rel, value);
    return value;
  }

  load(key: string): Json | null {
    return this.loadScript(key)?.theme || null;
  }

  /* 面板写完文件后主动丢弃旧缓存，避免同尺寸同时间戳的极端情况。 */
  refresh(): void {
    this.indexCache = null;
    this.cache.clear();
  }

  ready(theme: Json | null): boolean {
    return !!theme && !!theme.nodes && Object.keys(theme.nodes).length > 0 && !!theme.start;
  }

  menu(): string {
    const lines = ["可以玩的题材（小分类）："];
    this.groups().forEach((g, i) => {
      const scripts = (g.scripts || [])
        .filter((s: Json) => s.disabled !== true)
        .map((s: Json) => ({ script: s, info: this.loadScript(s) }));
      const ready = scripts.filter((x: any) => x.info && this.ready(x.info.theme));
      const detail = ready.length
        ? `（${ready.length} 条线：${ready.map((x: any) => x.script.title || x.script.id).join(" / ")}）`
        : "（空壳，待编写）";
      lines.push(`${i + 1}. ${g.category || ""}·${g.name || ""} ${detail}`);
    });
    lines.push("说「换个题材 丧尸」抽一条；说「换个剧本」在同一小分类里换一条。");
    lines.push("开局前先选档：无血条 / 简单 / 普通 / 困难（怪谈类不走档位，直接进剧情）；说「档位」可以看或换当前档位。");
    return lines.join("\n");
  }

  validate(theme: Json): string[] {
    const problems: string[] = [];
    if (!theme.start) problems.push("缺 start");
    const nodes: Json = theme.nodes || {};
    if (theme.start && !nodes[theme.start]) problems.push(`start 指向不存在的节点 ${theme.start}`);
    for (const [nid, node] of Object.entries(nodes) as [string, Json][]) {
      if (!String(node.text || "").trim() && !Array.isArray(node.text)) problems.push(`节点 ${nid} 没有 text`);
      for (const c of node.choices || []) {
        for (const key of ["to", "failTo"]) {
          const t = c[key];
          if (t && !nodes[t]) problems.push(`节点 ${nid} 的 ${key} 指向不存在的节点 ${t}`);
        }
        for (const spec of [c.check, c.gamble]) {
          if (!spec) continue;
          for (const out of Object.values(spec.outcomes || {}) as Json[]) {
            if (out.to && !nodes[out.to]) problems.push(`节点 ${nid} 的判定指向不存在的节点 ${out.to}`);
          }
        }
        for (const side of ["good", "bad"]) {
          const t = ((c.gamble || {})[side] || {}).to;
          if (t && !nodes[t]) problems.push(`节点 ${nid} 的搏一把指向不存在的节点 ${t}`);
        }
      }
    }
    return problems;
  }
}

export class SaveStore {
  dataDir: string;
  archiveDir: string;
  maxSlots: number;

  constructor(dataDir: string, archiveDir: string, maxSlots: number) {
    this.dataDir = dataDir;
    this.archiveDir = archiveDir;
    this.maxSlots = Math.max(3, Math.min(5, maxSlots));
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.archiveDir, { recursive: true });
  }

  qqDir(qq: string): string { return path.join(this.dataDir, safeName(qq)); }
  statePath(qq: string): string { return path.join(this.qqDir(qq), "state.json"); }
  slotsPath(qq: string): string { return path.join(this.qqDir(qq), "slots.json"); }
  historyPath(qq: string): string { return path.join(this.qqDir(qq), "history.json"); }
  archivePath(): string { return path.join(this.archiveDir, "summaries.jsonl"); }

  readState(qq: string): Json | null { return readJson(this.statePath(qq), null); }
  writeState(qq: string, state: Json): void { writeJson(this.statePath(qq), state); }

  readSlots(qq: string): Json[] {
    const data = readJson(this.slotsPath(qq), {});
    return Array.isArray(data?.slots) ? data.slots : [];
  }

  writeSlots(qq: string, slots: Json[]): void {
    writeJson(this.slotsPath(qq), { version: 2, slots: slots.slice(-this.maxSlots) });
  }

  readHistory(qq: string): Json[] {
    const data = readJson(this.historyPath(qq), {});
    return Array.isArray(data?.plays) ? data.plays : [];
  }

  appendHistory(qq: string, record: Json): void {
    const plays = this.readHistory(qq);
    plays.push({ ...record, at: record.at || nowIso() });
    writeJson(this.historyPath(qq), { version: 1, plays: plays.slice(-200) });
  }

  recentScriptIds(qq: string, days = RECENT_SCRIPT_DAYS): Set<string> {
    const cutoff = Date.now() - Math.max(1, days) * 86400000;
    const ids = new Set<string>();
    for (const play of this.readHistory(qq)) {
      if (Date.parse(String(play.at || "")) >= cutoff && play.scriptId) ids.add(String(play.scriptId));
    }
    return ids;
  }

  saveSlot(qq: string, state: Json): { id: number; count: number } {
    let slots = this.readSlots(qq).filter((s) => s && typeof s === "object");
    let target: Json | null = null;
    if (slots.length >= this.maxSlots) {
      target = slots.reduce((a, b) => String(a.updatedAt || "") <= String(b.updatedAt || "") ? a : b);
    }
    const used = new Set(slots.map((s) => Number(s.id || 0)));
    let id = 1;
    while (used.has(id)) id++;
    const record: Json = {
      id: target ? Number(target.id) : id,
      theme: state.theme, themeTitle: state.themeTitle,
      scriptId: state.scriptId || state.theme,
      scriptPath: state.scriptPath || null,
      scriptVersion: state.scriptVersion || null,
      themeGroup: state.themeGroup || null,
      node: state.node, seed: state.seed,
      flags: [...(state.flags || [])], body: clone(state.body || {}),
      mode: normalizeMode(state.mode ?? state.difficulty),
      rescueUsed: state.rescueUsed === true,
      readAloud: state.readAloud === true,
      updatedAt: nowIso(),
    };
    /* 半开放剧本：天数、阶段、世界状态和经历计数跟节点、种子一起进档。 */
    if (Number.isFinite(Number(state.clockMin))) {
      Object.assign(record, {
        clockMin: state.clockMin, day: state.day, hour: state.hour, stage: state.stage,
        place: state.place || "", meters: clone(state.meters || {}),
        counters: clone(state.counters || {}), zones: [...(state.zones || [])],
        notes: [...(state.notes || [])], tickDone: clone(state.tickDone || {}),
        beatsDone: [...(state.beatsDone || [])], recentEvents: [...(state.recentEvents || [])],
        doneEvents: [...(state.doneEvents || [])], nudgedDay: state.nudgedDay ?? null,
        lootMarks: clone(state.lootMarks || {}),
      });
    }
    if (target) Object.assign(target, record);
    else slots.push(record);
    this.writeSlots(qq, slots);
    return { id: Number(record.id), count: slots.length };
  }

  appendArchive(record: Json): void {
    fs.mkdirSync(this.archiveDir, { recursive: true });
    fs.appendFileSync(this.archivePath(), JSON.stringify(record) + "\n", "utf8");
  }

  archiveLines(): Json[] {
    const text = readText(this.archivePath());
    return text.split("\n").filter((l) => l.trim()).map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean) as Json[];
  }

  listQq(): string[] {
    if (!fs.existsSync(this.dataDir)) return [];
    return fs.readdirSync(this.dataDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !RESERVED_DATA_DIRS.has(d.name)).map((d) => d.name).sort();
  }

  deleteQq(qq: string): void {
    fs.rmSync(this.qqDir(qq), { recursive: true, force: true });
  }
}

function makeSummary(qname: string, state: Json, reason: string): Json {
  const title = state.themeTitle || state.theme || "未进入题材";
  const when = Number.isFinite(Number(state.clockMin)) ? stampOf(Number(state.clockMin)) : "";
  const stage = state.stage ? `（${state.stage}）` : "";
  const prefix = when ? `${when}${stage} · ` : "";
  return {
    qq: qname, theme: title, node: state.node || "-", ending: state.ending || "",
    day: state.day ?? null, stage: state.stage ?? null,
    reason, lastActiveAt: state.lastActiveAt || "", archivedAt: nowIso(),
    summary: `${title} · ${prefix}跑到 ${state.node || "开头"}${state.ending ? ` · ${state.ending}` : ""} · ${reason}`,
  };
}

function copyDir(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(from, to);
    else fs.copyFileSync(from, to);
  }
}

export function runBackup(config: Config, store: SaveStore, active: Set<string>): Json {
  const now = new Date();
  const stamp = now.toISOString().replace(/[-:T]/g, "").slice(0, 15);
  const backupRoot = path.join(config.backupDir, stamp);
  /* 备份现在放在 data/backups 里，只拷玩家存档目录；不能整个 data/ 递归拷自己。 */
  if (fs.existsSync(store.dataDir)) {
    for (const name of store.listQq()) {
      copyDir(path.join(store.dataDir, name), path.join(backupRoot, "data", name));
    }
  }

  const seen = new Set<string>();
  for (const line of store.archiveLines()) {
    if (line.ending) seen.add(`${line.qq}|${line.ending}`);
  }
  const report = {
    backup: backupRoot, shelved: [] as string[], purged: [] as string[],
    archived: [] as string[], keptEnding: [] as string[], skippedActive: [] as string[],
  };
  for (const qname of store.listQq()) {
    if (active.has(qname)) { report.skippedActive.push(qname); continue; }
    const state = store.readState(qname);
    if (!state) continue;
    if (state.status === "ended") {
      const key = `${qname}|${state.ending || "结局"}`;
      if (!seen.has(key)) {
        store.appendArchive(makeSummary(qname, state, "结局留存"));
        seen.add(key);
        report.archived.push(qname);
      }
      report.keptEnding.push(qname);
      continue;
    }
    const days = Math.floor((now.getTime() - parseIso(state.lastActiveAt).getTime()) / 86400000);
    if (days >= config.idlePurgeDays) {
      store.appendArchive(makeSummary(qname, state, "闲置清理"));
      store.deleteQq(qname);
      report.purged.push(qname);
    } else if (days >= config.idleShelveDays && state.status !== "shelved") {
      state.status = "shelved";
      store.writeState(qname, state);
      report.shelved.push(qname);
    }
  }
  return report;
}

const CN_NUM: Record<string, number> = {
  "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5,
  "六": 6, "七": 7, "八": 8, "九": 9,
  "1": 1, "2": 2, "3": 3, "4": 4, "5": 5, "6": 6, "7": 7, "8": 8, "9": 9,
  "１": 1, "２": 2, "３": 3, "４": 4, "５": 5, "６": 6, "７": 7, "８": 8, "９": 9,
};
const NUM = "[一二两三四五六七八九1-9１-９]";
type Rule = [string, RegExp, ((m: RegExpMatchArray) => any) | null];
const RULES: Rule[] = [
  ["backup", /^(备份|做备份|备份一下)$/, null],
  ["help", /^(帮助|指令|怎么用|help)$/, null],
  ["readAloud", /^(?:朗读|语音朗读|念书|听书)\s*[：:，,\s]*(开|打开|开启|关|关闭|关掉|off|on)?$/, (m) => (m[1] || "").trim()],
  ["readAloud", /^(打开|开启|关闭|关掉|开|关)(?:朗读|语音朗读)$/, (m) => (/^[打开启]/.test(m[1]) ? "开" : "关")],
  ["difficulty", /^(?:切换|设置|换|改|调|设)?(?:难度|档位|模式)(?:档|模式)?\s*(?:改成|换成|调成|调为|设为|设成|切到|切成|为|是)?\s*[：:，,\s]*(.*)$/, (m) => m[1].trim()],
  ["difficulty", /^(?:用|按|改成|换成|调成|开|选)?\s*(无血条|无体力|没有血条|简单|普通|困难)(?:难度|模式|档位|档)(?:玩|吧)?$/, (m) => m[1]],
  ["difficulty", /^(?:换档|换模式)\s*[：:，,\s]*(.*)$/, (m) => m[1].trim()],
  ["slots", /^(看看档|我的档|存档列表|有哪些档|看档|查档)$/, null],
  ["status", /^(我这局玩到哪了|玩到哪了|看看进度|我的进度|当前进度|进度)$/, null],
  ["world", /^(世界|世界状态|看看世界|现在几点|几点了|什么时候了|天气|看看天|第几天了|现在是第几天)$/, null],
  ["loadSlot", new RegExp(`^读(第)?(${NUM})(个|档|号|份)?$`), (m) => CN_NUM[m[2]]],
  ["loadSlot", new RegExp(`^读档\\s*(${NUM})$`), (m) => CN_NUM[m[1]]],
  ["load", /^(读档|读一下档|读取存档|载入存档|载入|读)$/, null],
  ["save", /^(存个档|存一下|存档|保存一下|保存|记个档|存)$/, null],
  ["scriptSwitch", /^(换个?剧本|换一条线|换条线|换一份剧本|换一个剧本|换个本子|这条玩腻了.*换一个|玩腻了.*换一个)$/, null],
  ["scriptSwitch", /^(换个?剧本|换一条线|换条线|换个本子)\s*[：:，,\s]*(.+)$/, (m) => m[2].trim()],
  ["scriptPlay", /^(?:我要玩|我想玩|我玩|要玩|想玩|玩)\s*[：:，,\s]*(.+?)(?:那条|这条|线|剧本)?$/, (m) => m[1].trim()],
  ["scriptPlay", /^(?:换到|换成)\s*[：:，,\s]*(.+)$/, (m) => m[1].trim()],
  ["theme", /^(换个?题材|切换题材|换题材|选题材)\s*[：:，,\s]*(.+)$/, (m) => m[2].trim()],
  ["theme", /^(换个?题材|切换题材|换题材|选题材|题材列表|有哪些题材)$/, () => ""],
  ["restart", /^(重开一局|重新开始|重来一局|重来|重开)$/, null],
  ["startAny", /^(开一局|开一把|开个局|开局|来一局)$/, null],
  ["jumpStart", /^(跳到开头|回到开头|从头开始|从头来)$/, null],
  ["quit", /^(不玩了|不玩|退出|结束游戏|结束)$/, null],
  ["idleContinue", /^(接着玩|继续玩|接着上次的|继续上次的|接着上局)$/, null],
  ["reroll", /^(重掷|再掷一次|重摇|重新掷|重投)$/, null],
  ["continue", /^(继续|往下|往下走|下一页|下一段|接着)$/, null],
  ["choice", new RegExp(`^(?:我选|选|选项|选的是)?\\s*(${NUM})\\s*(?:号|项|个)?$`), (m) => CN_NUM[m[1]]],
];

export function parseCommand(text: string): [string, any] {
  const t = String(text || "").trim();
  for (const [name, pattern, getter] of RULES) {
    const m = t.match(pattern);
    if (m) return [name, getter ? getter(m) : null];
  }
  return ["plain", t];
}

export const HELP = [
  "能听懂的话（不用斜杠）：",
  "存个档 / 读档 / 读第二个 / 看看档 / 我这局玩到哪了 / 世界状态",
  "开一局 / 换个题材（先列分类：甜品级 / 恐怖 / 怪谈，再选剧本）/ 换个剧本 / 我玩医院那条 / 这条玩腻了换一个",
  "重开一局 / 跳到开头 / 不玩了",
  "继续 / 往下 / 我选 1 / 选二（进了局才当游戏指令；没开局时先问要不要开）",
  "重掷（带体力的档位会扣体力；无血条档重掷免费）",
  "档位 / 档位 无血条 / 档位 简单 / 档位 普通 / 档位 困难（看或换当前档位；开局前会先让你选档，写进存档；怪谈类不走四档、不能换档）",
  "四档：无血条不显示体力/负重/伤口，判定失败只拐剧情、不结束也不判死；简单判定 +10、失败惩罚减半；普通原样；困难判定 -10、失败惩罚加重。怪谈类固定按普通规则，没有无血条档。",
  "朗读 开 / 朗读 关（开关本回合朗读：只念每回合叙事正文，选项列表不念；恐怖类用低沉、慢一点的语气；本机 TTS 不可用时静默跳过，不耽误玩）",
  "半开放剧本里，每个动作都花时间：攒够一回合，世界钟走一格，水位气温会变，",
  "变了我会在正文里说一句。熬到日子也不一定给结局，得攒够经历。",
  "帮助",
  "斜杠开头的输入我只当普通字，不认斜杠指令。",
].join("\n");

/* 开局选分类：顶层按现成目录归成三类——甜品级（末日/科幻那批普通本子）、恐怖、怪谈；
 * 只有一本的分类选了就直接进那本；没有剧本的分类不显示。 */
const PICK_CATEGORY_ORDER = ["甜品级", "恐怖", "怪谈"];
const PICK_CATEGORY_ALIAS: Record<string, string[]> = {
  "甜品级": ["甜品级", "甜品", "普通", "普通本", "日常"],
  "恐怖": ["恐怖"],
  "怪谈": ["怪谈"],
};
function pickCategoryKey(category: string): string {
  if (category === "恐怖") return "恐怖";
  if (category === "怪谈") return "怪谈";
  return "甜品级";
}
function normPickQuery(raw: string): string {
  return String(raw || "").trim().toLowerCase()
    .replace(/^[「“"'【\[]+|[」”"'】\]]+$/g, "")
    .replace(/[\s·・\-_/\\,，。:：;；、!！?？]/g, "");
}
function pickNumber(raw: string, max: number): number | null {
  const t = String(raw || "").trim();
  const m = t.match(/^(?:第|选|选第)?(\d+)(?:$|[.、:：)）\s]|(?:个|本|类|号|项))/);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 && n <= max ? n : null;
}
type PickEntry = { script: Json; info: any; label: string; ready: boolean };
type PickBucket = { key: string; label: string; entries: PickEntry[]; aliases: string[] };

export class AdventureEngine {
  config: Config;
  registry: ThemeRegistry;
  store: SaveStore;
  lore: LoreStore;
  sessions = new Map<string, Json>();
  active = new Set<string>();
  private narrator: { speak?: (qq: string, text: string, opts: { horror: boolean }) => void; stop?: () => void } | null = null;
  private turnText: string | null = null;

  setNarrator(narrator: any): void {
    this.narrator = narrator || null;
  }

  constructor(pluginDir: string, overrides: Json = {}) {
    this.config = new Config(pluginDir, overrides);
    this.registry = new ThemeRegistry(this.config.themesDir);
    this.store = new SaveStore(this.config.dataDir, this.config.archiveDir, this.config.maxSlots);
    this.lore = new LoreStore(this.config.themesDir);
  }

  /* 后台改完某个号的存档后调用：丢掉内存里的旧会话，下次消息从新的 state.json 重新读。
   * 不丢的话，玩家下一句话会把内存里的旧进度重新落盘，后台的改动就白做了。 */
  dropSession(qqRaw: string): void {
    const qq = String(qqRaw || "").trim();
    if (!qq) return;
    this.sessions.delete(qq);
    this.active.delete(safeName(qq));
  }

  private getSession(qq: string): Json {
    if (this.sessions.has(qq)) return this.sessions.get(qq)!;
    const stored = this.store.readState(qq);
    let s: Json;
    if (stored && stored.theme) {
      s = clone(stored);
      // 旧存档的 theme 是路径 key（如「末日-丧尸」），迁移成新索引里的剧本 id。
      const info = this.registry.resolveScriptRef(s.scriptId || s.theme)
        ? this.registry.loadScript(s.scriptId || s.theme)
        : null;
      if (info) {
        s.scriptId = info.script.id;
        s.theme = info.script.id;
        s.scriptPath = info.script.path;
        s.scriptVersion = s.scriptVersion || info.version;
        s.themeGroup = groupKey(info.group);
        s.themeTitle = info.script.title || info.theme.title || s.themeTitle;
        if (isKaidanTheme(info.theme, info.group)) s.mode = KAIDAN_MODE;
      }
      const age = Math.floor((Date.now() - parseIso(stored.lastActiveAt).getTime()) / 86400000);
      if (stored.status !== "ended" && (stored.status === "shelved" || age >= this.config.idleShelveDays)) {
        s.status = "shelved";
        s.awaiting = "idle";
      }
    } else {
      s = {
        theme: null, scriptId: null, scriptPath: null, scriptVersion: null,
        themeGroup: null, themeTitle: null, node: null, seed: null, flags: [], body: {},
        mode: normalizeMode(stored?.mode ?? stored?.difficulty),
        rescueUsed: false,
        readAloud: stored?.readAloud === true,
        awaiting: stored?.awaiting || null,
        pendingStart: isObj(stored?.pendingStart) ? stored.pendingStart : null,
        pendingPick: isObj(stored?.pendingPick) ? stored.pendingPick : null,
        status: "active", ending: null, lastActiveAt: nowIso(), activeSlotId: null,
      };
      if (stored && stored.activeSlotId) s.activeSlotId = stored.activeSlotId;
    }
    s.flags = s.flags || [];
    s.body = s.body || {};
    s.mode = normalizeMode(s.mode ?? s.difficulty);
    delete s.difficulty;
    s.rescueUsed = s.rescueUsed === true;
    s.readAloud = s.readAloud === true;
    s.awaiting = s.awaiting || null;
    s.pendingStart = isObj(s.pendingStart) ? s.pendingStart : null;
    s.pendingPick = isObj(s.pendingPick) ? s.pendingPick : null;
    s.lastAction = s.lastAction || null;
    s.endingArchived = s.endingArchived || false;
    this.sessions.set(qq, s);
    return s;
  }

  private persist(qq: string, s: Json): void {
    s.lastActiveAt = nowIso();
    const payload: Json = {
      theme: s.theme, themeTitle: s.themeTitle, scriptId: s.scriptId || s.theme,
      scriptPath: s.scriptPath || null, scriptVersion: s.scriptVersion || null,
      themeGroup: s.themeGroup || null,
      node: s.node, seed: s.seed,
      flags: s.flags, body: s.body, mode: normalizeMode(s.mode),
      rescueUsed: s.rescueUsed === true,
      readAloud: s.readAloud === true,
      pendingStart: ["mode", "listen"].includes(s.awaiting) ? (isObj(s.pendingStart) ? s.pendingStart : null) : null,
      pendingPick: ["pickCat", "pickScript"].includes(s.awaiting) ? (isObj(s.pendingPick) ? s.pendingPick : null) : null,
      status: s.status, ending: s.ending,
      lastActiveAt: s.lastActiveAt, awaiting: s.awaiting,
      activeSlotId: s.activeSlotId, endingArchived: s.endingArchived,
    };
    if (Number.isFinite(Number(s.clockMin))) {
      Object.assign(payload, {
        clockMin: s.clockMin, day: s.day, hour: s.hour, stage: s.stage,
        place: s.place || "", meters: s.meters || {}, counters: s.counters || {},
        zones: s.zones || [], notes: s.notes || [], tickDone: s.tickDone || {},
        beatsDone: s.beatsDone || [], recentEvents: s.recentEvents || [],
        doneEvents: s.doneEvents || [], nudgedDay: s.nudgedDay ?? null,
        lootMarks: s.lootMarks || {},
        endingText: s.endingText || "",
        endedBy: s.endedBy || null,
      });
    }
    this.store.writeState(qq, payload);
  }

  /* 换到另一条线时把世界钟的痕迹清干净，免得读档把上一条线的天数带过来。 */
  private resetWorldFor(s: Json, theme: Json): void {
    for (const key of WORLD_STATE_KEYS) delete s[key];
    const world = worldOf(theme);
    if (!world) return;
    Object.assign(s, initWorldState(theme));
    const start = (theme.nodes || {})[theme.start];
    if (start && typeof start.place === "string") s.place = start.place;
  }

  private scriptInfo(s: Json): { theme: Json; script: Json; group: Json; version: string } | null {
    const ref = s.scriptId || s.theme;
    if (!ref) return null;
    const info = this.registry.loadScript(ref);
    if (!info) return null;
    s.scriptId = info.script.id;
    s.theme = info.script.id;
    s.scriptPath = info.script.path;
    s.scriptVersion = s.scriptVersion || info.version;
    s.themeGroup = groupKey(info.group);
    s.themeTitle = info.script.title || info.theme.title || s.themeTitle;
    /* 怪谈类固定 none（读旧档、后台改档都拉回来），不参与四档。 */
    if (isKaidanTheme(info.theme, info.group)) s.mode = KAIDAN_MODE;
    return info;
  }

  private theme(s: Json): Json | null { return this.scriptInfo(s)?.theme || null; }
  private isKaidanState(s: Json): boolean {
    const info = this.scriptInfo(s);
    return !!info && isKaidanTheme(info.theme, info.group);
  }

  /* 半开放剧本才有 world 段；没写的老剧本一律走原来的节点链。 */
  private world(s: Json): Json | null { return worldOf(this.theme(s)); }

  /* 当前地点：移动过就以移动后的为准，没移动过用节点自带的 place。 */
  private place(s: Json, node: Json | null): string {
    const moved = String(s.place || "").trim();
    if (moved) return moved;
    return String(node?.place || "").trim();
  }

  private placeName(s: Json, node: Json | null): string {
    const id = this.place(s, node);
    if (!id) return "";
    const info = this.scriptInfo(s);
    if (!info) return id;
    const entry = this.lore.entry(normalizeRel(info.script.path), "locations", id);
    return String(entry?.name || id);
  }

  /* 进入剧本节点：节点写了地点就跟着节点走。 */
  private enterNode(s: Json, node: Json | null): void {
    if (node && typeof node.place === "string" && node.place.trim()) s.place = node.place.trim();
  }

  /* 一个动作花多少小时：rest（睡）优先，其次 time，再否则剧本的 defaultTime。 */
  private choiceHours(world: Json, ch: Json): number {
    if (!world) return 0;
    const rest = Number(ch?.rest);
    if (Number.isFinite(rest) && rest > 0) return rest;
    const t = Number(ch?.time);
    if (Number.isFinite(t) && t > 0) return t;
    const def = Number(world.defaultTime);
    return Number.isFinite(def) && def > 0 ? def : 0;
  }


  /* 选项编号按**原始位置**给，不按过滤后的顺序重排。
     半开放剧本里事件演完了选项会收起，重排会让「我选 2」悄悄变成另一件事——
     宁可留个空号、回一句「没有第 2 个选项」。 */
  private numbered(s: Json, node: Json): { no: number; ch: Json }[] {
    const all = node.choices || [];
    const shown = new Set(this.visible(s, node));
    const out: { no: number; ch: Json }[] = [];
    all.forEach((ch: Json, i: number) => {
      if (shown.has(ch)) out.push({ no: i + 1, ch });
    });
    return out;
  }

  /* 这个选项是不是「翻这一处」。搜刮有两种写法：抽 search 池的，和直接挂 loot 表的。 */
  private isLootChoice(ch: Json): boolean {
    if (!isObj(ch)) return false;
    if (ch.loot !== undefined) return true;
    return String(ch.event || "") === "search";
  }

  /* 这一处翻空没有。账里有 dry 标记就算；老档没记 dry，就看遍数——掉落表就那几档，
   * 遍数过了档位数，压也压到底了。 */
  private lootDryOf(s: Json, node: Json, st: { total: number; dry: boolean }): boolean {
    if (st.dry) return true;
    const tableId = String(node.searchLoot || "").trim();
    if (!tableId) return false;
    const theme = this.theme(s);
    const table = theme && isObj(theme.loot) ? theme.loot[tableId] : null;
    const bands = Array.isArray(table?.bands) ? table.bands.length : 0;
    return bands > 1 && st.total >= bands;
  }

  private visible(s: Json, node: Json): Json[] {
    const theme = this.theme(s);
    const world = theme ? worldOf(theme) : null;
    /* 半开放剧本的选项按「当前阶段 × 当前地点」现算：这类事在这一带演完了，选项就收起，
       别留一个点下去只会回「这一带这类事都经历过了」的死键。 */
    const here = world ? this.place(s, node) : "";
    /* 搜刮按节点记（教学楼三层和小学操场各算各的）：这一处刚翻过、或者已经翻空，
       「翻…」就不摆出来——翻空的地方点了也是空手，留着只是让人白耗时间。 */
    const spot = String(s.node || "");
    const lootState = world && spot ? lootStateAt(s, spot) : null;
    const lootDry = !!(lootState && this.lootDryOf(s, node, lootState));
    return (node.choices || []).filter((c: Json) => {
      if (lootState && this.isLootChoice(c) && (lootDry || lootState.waitMin > 0)) return false;
      const req = c.require || {};
      const flags: string[] = s.flags || [];
      if (req.flag && !flags.includes(req.flag)) return false;
      if (req.notFlag && flags.includes(req.notFlag)) return false;
      // 半开放剧本：选项也能按天数和经历计数出现/隐藏。
      if (req.day !== undefined) {
        const need = Number(isObj(req.day) ? req.day.gte ?? req.day : req.day);
        const day = Number.isFinite(Number(s.clockMin)) ? dayOf(Number(s.clockMin)) : 1;
        if (Number.isFinite(need) && day < need) return false;
      }
      if (isObj(req.counter)) {
        for (const [key, spec] of Object.entries(req.counter)) {
          const have = Number((s.counters || {})[key] || 0);
          const need = Number(isObj(spec) ? spec.gte ?? spec : spec);
          if (Number.isFinite(need) && have < need) return false;
        }
      }
      if (req.zone && !(s.zones || []).includes(String(req.zone))) return false;
      if (world && c.event !== undefined) {
        const cls = String(c.event);
        if ((POOL_CLASSES as readonly string[]).includes(cls) && !drawableEvents(world, s, cls, here).length) {
          return false;
        }
      }
      return true;
    });
  }

  private fmt(text: any, s: Json, values: Record<string, any> = {}): string {
    const body = s.body || {};
    const bodyOn = bodyEnabled(s, this.theme(s));
    const all: Record<string, any> = {
      roll: null, mod: null, effective: null, difficulty: null, tier: null, why: "无修正",
      stamina: bodyOn ? body.stamina : "", load: bodyOn ? body.load : "", wounds: bodyOn ? woundText(body.wounds) : "",
      ...values,
    };
    // 半开放剧本额外可用的占位：{day} {time} {stage} {water} {temp} {supply} {rescue}
    if (Number.isFinite(Number(s.clockMin))) {
      all.day = dayOf(Number(s.clockMin));
      all.time = stampOf(Number(s.clockMin));
      all.stage = stageLabel(stageOf(this.world(s), Number(s.clockMin)));
      const meters = (s.meters || {}) as Json;
      for (const key of Object.keys(meterDefs(this.world(s)))) all[key] = meterValue(this.world(s), key, Number(meters[key] || 0));
    }
    let out = String(text ?? "");
    for (const [k, v] of Object.entries(all)) {
      out = out.split(`{${k}}`).join(v === null || v === undefined ? "" : String(v));
    }
    return out;
  }

  /* 只把这一节点 cast / lookup 指向的条目取出来，别的条目一个字都不读。
   * 先查极简清单：清单里没有这个 id 就不去碰设定文件；
   * 设定文件没写、id 对不上时静默略过（校验器会提前拦住）。 */
  private loreBlock(info: CachedScript | null, node: Json, extra: string[] = []): string {
    if (!info) return "";
    const dir = normalizeRel(info.script.path);
    const manifest = this.lore.manifest(dir);
    const lines: string[] = [];
    const seen = new Set<string>();
    const take = (kind: string, id: string) => {
      const key = `${kind}:${id}`;
      if (seen.has(key)) return;
      seen.add(key);
      if (manifest && !manifestEntry(manifest, kind, id)) return;
      const entry = this.lore.entry(dir, kind, id);
      if (entry) lines.push(entryBlock(kind, entry));
    };
    for (const v of Array.isArray(node.cast) ? node.cast : []) take("characters", String(v).trim());
    /* 节点写了 place，就把这处地点的设定取出来（只取这一条）。 */
    if (typeof node.place === "string" && node.place.trim()) take("locations", node.place.trim());
    for (const v of [...(Array.isArray(node.lookup) ? node.lookup : []), ...extra]) {
      const ref = parseRef(v);
      if (ref) take(ref.kind, ref.id);
    }
    return lines.join("\n");
  }

  private view(s: Json, prefix = "", suffix = ""): string {
    const info = this.scriptInfo(s);
    const theme = info?.theme || null;
    if (!theme) return prefix + "先选个题材吧。\n\n" + this.registry.menu() + suffix;
    if (info && s.scriptVersion && info.version !== s.scriptVersion) {
      prefix += "【提示】这条线改过了，可能会对不上。\n\n";
      s.scriptVersion = info.version;
    }
    if (!this.registry.ready(theme)) {
      return prefix + `「${theme.title || "这个题材"}」还是空壳，暂时没得玩。\n\n` + this.registry.menu() + suffix;
    }
    const world = worldOf(theme);
    if (world) ensureWorldState(theme, s);
    const node = (theme.nodes || {})[s.node];
    if (!node) return prefix + "这一段找不到了，说「跳到开头」或「换个题材」。" + suffix;
    const body = s.body || {};
    const stage = world ? stageOf(world, Number(s.clockMin)) : null;
    /* 同一个地点在不同阶段该有不同样子：写了 textByStage 就按阶段换正文。 */
    const raw = stage && isObj(node.textByStage) && node.textByStage[stage.id] !== undefined
      ? node.textByStage[stage.id]
      : node.text;
    const text = Array.isArray(raw) ? raw.map((x: any) => String(x)).join("\n") : String(raw || "");
    const blocks = [
      world ? worldLine(world, s) : "",
      this.fmt(text, s),
      // 演到这里才去设定文件里取被引用的那一条；没引用就一行都不读。
      this.loreBlock(info, node, Array.isArray(stage?.lookup) ? stage!.lookup.map(String) : []),
      bodyEnabled(s, theme) ? `【体力 ${body.stamina} · 负重 ${body.load} · 伤口 ${woundText(body.wounds)}】` : "",
    ].filter((x) => !!x);
    /* 半开放剧本的结局由经历条件判，不在节点上；给了结局就不再摆选项。 */
    if (world && s.ending) {
      const endingText = String(s.endingText || "").trim();
      blocks.push(`【结局：${s.ending}】${endingText ? "\n" + this.fmt(endingText, s) : ""}`);
      blocks.push("这一局收尾了。说「重开一局」从头再来，或「换个题材」。");
      const content = blocks.join("\n\n");
      this.turnText = content;
      return prefix + content + suffix;
    }
    const choices = this.numbered(s, node);
    if (choices.length) {
      const lines = choices.map(({ no, ch }) => {
        const cost = this.timeTag(world, ch);
        return `${no}. ${this.fmt(ch.text || "?", s)}${cost}`;
      });
      /* 「翻…」收起来时说一句为什么，不然玩家只看见选项少了一条。 */
      const lootNote = world ? this.lootHiddenNote(s, node) : "";
      if (lootNote) lines.push(lootNote);
      lines.push("回「我选 1」这样选；「存个档」「看看档」「世界状态」「帮助」也认。");
      blocks.push(lines.join("\n"));
    } else if (node.ending) {
      blocks.push(`【结局：${node.ending}】说「重开一局」或「换个题材」。`);
    } else {
      blocks.push("（这段没有选项，说「跳到开头」或「换个题材」。）");
    }
    const content = blocks.join("\n\n");
    this.turnText = content;
    return prefix + content + suffix;
  }

  /* 选项上的耗时标签：睡 / 走 / 翻这类写死的直接标出来；抽事件的不写死，演到时正文会说。 */
  private timeTag(world: Json | null, ch: Json): string {
    if (!world) return "";
    if (ch.event !== undefined) return "";
    const hours = this.choiceHours(world, ch);
    return hours > 0 ? `（${hoursText(hours)}）` : "";
  }

  /* 这一处的「翻…」为什么没摆出来：翻空了 / 这一回合已经翻过。 */
  private lootHiddenNote(s: Json, node: Json): string {
    const spot = String(s.node || "");
    if (!spot) return "";
    if (!(node.choices || []).some((c: Json) => this.isLootChoice(c))) return "";
    const st = lootStateAt(s, spot);
    /* 搜刮是一处一处记的，所以这里报节点名（教学楼三层 / 小学操场），不报大类地点。 */
    const where = String(node.title || "").trim() || this.placeName(s, node) || "这一处";
    if (this.lootDryOf(s, node, st)) return `（${where}已经翻空了，不用再翻。）`;
    if (st.waitMin > 0) return `（${where}刚翻过一遍，等时间往前走一段再翻。）`;
    return "";
  }

  /* 一个选项都不剩（翻空之后这一带也没别的动静）：不摆一屏空白，让世界钟往前推一截，
   * 看是不是又有了可做的事。有别的选项就留着别的，这里什么都不做。 */
  private settleDeadEnd(qq: string, s: Json, theme: Json | null, pieces: string[]): void {
    const world = theme ? worldOf(theme) : null;
    if (!theme || !world || s.ending) return;
    const node = (theme.nodes || {})[s.node];
    if (!node || node.ending) return;
    const at = pieces.length;
    let waited = 0;
    for (let i = 0; i < 3; i++) {
      if (this.numbered(s, node).length) break;
      const step = Math.max(1, Number(world.defaultTime) || 1);
      waited += step;
      this.advance(s, theme, step, pieces);
    }
    if (!waited) return;
    pieces.splice(at, 0, `【这一处没别的事可做】你在这儿干等着，时间往前走了 ${hoursText(waited)}。`);
    this.checkEnding(qq, s, theme, pieces);
  }

  handle(qqRaw: string, textRaw: string): string {
    const qq = String(qqRaw || "").trim();
    this.turnText = null;
    const reply = this.handleInner(qqRaw, textRaw);
    try {
      this.afterTurn(qq);
    } catch { /* 朗读失败绝不影响游戏 */ }
    return reply;
  }

  /* 这一回合有叙事正文、且玩家开着朗读，就交给朗读器（异步播放，不阻塞回合）。 */
  /* 本机有没有可用的 TTS：手填了地址，或启动探测探到了。都没有就不问「要不要听」，直接跳过。 */
  private ttsAvailable(): boolean {
    const t = this.config.tts;
    const url = String(t?.url || "").trim();
    if (url && /^https?:\/\//i.test(url)) return true;
    return t?.detected?.ok === true;
  }

  /* 怪谈类开局后第一回合的朗读询问：已开局、只等这一句回答（pendingStart.afterStart 标记）。 */
  private pendingAfterStart(s: Json): Json | null {
    const pending = isObj(s.pendingStart) ? s.pendingStart : null;
    return s.awaiting === "listen" && pending && pending.afterStart === true ? pending : null;
  }

  /* 回答「听 / 不听」：写进同一份 readAloud 开关；选听就把第一回合的正文补念出来。 */
  private finishAfterStart(qq: string, s: Json, on: boolean): string {
    const pending = this.pendingAfterStart(s);
    const firstTurn = String(pending?.firstTurn || "");
    s.readAloud = on;
    s.awaiting = null;
    s.pendingStart = null;
    if (!on) { try { this.narrator?.stop?.(); } catch { /* ignore */ } }
    this.persist(qq, s);
    if (on) {
      if (firstTurn) this.turnText = firstTurn;
      return "好，朗读打开：之后每回合只念正文（选项列表不念）。";
    }
    return "好，朗读关闭：之后只出文字。想听随时说「朗读 开」。";
  }

  private afterTurn(qq: string): void {
    const raw = this.turnText;
    this.turnText = null;
    if (!raw || !qq) return;
    const s = this.sessions.get(qq);
    if (!s || s.readAloud !== true) return;
    const theme = this.theme(s);
    try {
      this.narrator?.speak?.(qq, raw, { horror: isHorrorTheme(theme, s) });
    } catch { /* ignore */ }
  }

  private handleInner(qqRaw: string, textRaw: string): string {
    const qq = String(qqRaw || "").trim();
    this.config.refresh();
    if (this.store && this.store.maxSlots !== this.config.maxSlots) {
      this.store.maxSlots = this.config.maxSlots;
    }
    if (!this.config.allows(qq)) return "抱歉，你还没在白名单里，这局先不能开。";
    const text = String(textRaw || "").trim();
    this.active.add(safeName(qq));
    const s = this.getSession(qq);
    const [cmd, arg] = parseCommand(text);

    /* 朗读开关随时可切，不受选档、搁置、追问影响；开着才念，关掉什么都不做。 */
    if (cmd === "readAloud") {
      const on = parseOnOff(arg);
      const afterStart = this.pendingAfterStart(s);
      if (on === null) {
        const now = `朗读现在${s.readAloud === true ? "开着" : "关着"}。说「朗读 开」打开，或「朗读 关」关闭。`;
        if (s.awaiting === "mode") return now + "\n\n" + this.modePrompt(s);
        if (afterStart) return now + "\n\n" + this.listenPrompt(s);
        if (s.awaiting === "listen") return now + "\n\n" + this.listenPrompt(s);
        return now;
      }
      if (afterStart) return this.finishAfterStart(qq, s, on);
      s.readAloud = on;
      if (!on) { try { this.narrator?.stop?.(); } catch { /* ignore */ } }
      if (s.awaiting === "listen" && isObj(s.pendingStart)) {
        this.persist(qq, s);
        return `朗读已${on ? "打开" : "关闭"}。\n\n` + this.beginPending(qq, s);
      }
      this.persist(qq, s);
      if (s.awaiting === "mode") return `朗读已${on ? "打开" : "关闭"}。\n\n` + this.modePrompt(s);
      return `朗读已${on ? "打开" : "关闭"}。` + (on
        ? "下一回合开始念正文（选项列表不念）；恐怖类会用低沉、慢一点的语气。"
        : "之后只出文字，不再念。");
    }

    /* 开局选分类：先列分类，再列该分类下的剧本；「算了」逐层退回。 */
    if (s.awaiting === "pickCat" || s.awaiting === "pickScript") {
      return this.handlePick(qq, s, text, cmd, arg);
    }

    /* 开局选档：回数字 1-4、档名，或「难度 简单」这类都认；不想开说「算了」。 */
    if (s.awaiting === "mode") {
      const picked = this.parseModeChoice(text);
      if (picked) return this.startPending(qq, s, picked);
      if (/^(算了|不开了|不换了|取消|不玩了|先不|不用了|不要了)$/.test(text)) return this.cancelPending(qq, s);
      if (cmd === "startAny" || cmd === "theme" || cmd === "scriptPlay" || cmd === "scriptSwitch") {
        s.awaiting = null;
        s.pendingStart = null;
        this.persist(qq, s);
        // 放行到下面的开局入口，重新抽/换一本再问档位
      } else {
        return "没听懂这个档位。回数字 1-4，或直接说「无血条」「简单」「普通」「困难」；不想开就说「算了」。\n\n" + this.modePrompt(s);
      }
    }

    /* 选完档顺带问一句「要不要听」：回「听」或「不听」；之后随时说「朗读 开/关」。
     * 怪谈类开局第一回合后的那句询问（afterStart）：只认文字回答，数字留给选项；没回答就直接往下走，不卡剧情。 */
    if (s.awaiting === "listen") {
      const afterStart = this.pendingAfterStart(s);
      if (afterStart) {
        const listen = parseListenAnswer(text);
        if (listen !== null) return this.finishAfterStart(qq, s, listen);
        s.awaiting = null;
        s.pendingStart = null;
        this.persist(qq, s);
        // 没回答朗读询问：当作跳过，放行到下面的正常剧情/指令处理
      } else {
        const listen = parseListenChoice(text);
        if (listen !== null) {
          s.readAloud = listen;
          this.persist(qq, s);
          return this.beginPending(qq, s);
        }
        if (/^(算了|不开了|不换了|取消|不玩了|先不|不用了|不要了)$/.test(text)) return this.cancelPending(qq, s);
        if (cmd === "startAny" || cmd === "theme" || cmd === "scriptPlay" || cmd === "scriptSwitch") {
          s.awaiting = null;
          s.pendingStart = null;
          this.persist(qq, s);
          // 放行到下面的开局入口，重新抽/换一本再问档位
        } else {
          return "要不要听朗读？回「听」或「不听」就行（之后说「朗读 开 / 朗读 关」也能切）。\n\n" + this.listenPrompt(s);
        }
      }
    }

    /* 档位随时可切，不受「搁置待确认」「要不要开一局」这些追问影响。 */
    if (cmd === "difficulty") return this.modeCmd(qq, s, arg);

    if (s.awaiting === "idle") {
      if (cmd === "idleContinue" || cmd === "continue") {
        s.awaiting = null;
        if (s.status === "shelved") s.status = "active";
        this.persist(qq, s);
        return this.view(s, "好，接着上回。\n\n");
      }
      if (cmd === "restart") { s.awaiting = null; return this.restart(qq, s); }
      return "这局搁置好几天了。接着玩，还是重开一局？";
    }

    /* 局外说过「1」「继续」这类短句后追问过一次：只有明确说「开」才进，别让短句误开局。 */
    if (s.awaiting === "confirmStart") {
      if (/^(开|开一局|开一把|开个局|好|要|嗯|行|来吧|开始)$/.test(text) || cmd === "startAny") {
        s.awaiting = null;
        return this.startAny(qq, s);
      }
      if (/^(不开|算了|不玩|不玩了|取消|不要|先不|不用)$/.test(text)) {
        s.awaiting = null;
        this.persist(qq, s);
        return "好，那先不开。想玩时说「开一局」，或说「我玩XX那条」点名。";
      }
      // 点名剧本/换题材/换剧本，或纯查询：清掉追问，放行到下面的正常入口
      if (cmd === "scriptPlay" || cmd === "scriptSwitch" || cmd === "theme" ||
          cmd === "help" || cmd === "slots" || cmd === "status" || cmd === "world") {
        s.awaiting = null;
        this.persist(qq, s);
      } else {
        return "要开一局吗？说「开」我就抽一条，或说「我玩XX那条」点名。";
      }
    }

    if (text.startsWith("/")) return this.slash(qq, s, text);
    if (cmd === "help") return HELP;
    if (cmd === "backup") {
      if (!this.config.isAdmin(qq)) return "备份是管理动作，普通玩家用不了。";
      return this.backup();
    }
    if (cmd === "theme") return this.themeCmd(qq, s, arg);
    if (cmd === "scriptSwitch") return this.scriptCmd(qq, s, arg || "");
    if (cmd === "scriptPlay") return this.scriptCmd(qq, s, arg || "");
    if (cmd === "slots") return this.slots(qq);
    if (cmd === "status") return this.status(s, qq);
    if (cmd === "world") return this.worldCmd(s);
    if (!s.theme) {
      if (cmd === "startAny") return this.startAny(qq, s);
      // 数字、继续、我选 N 这类短句在局外不算开局指令，先问一句，等明确说「开」
      if (cmd === "choice" || cmd === "continue" || cmd === "idleContinue") {
        s.awaiting = "confirmStart";
        this.persist(qq, s);
        return "要开一局吗？说「开」我就抽一条，或说「我玩XX那条」点名。";
      }
      return "还没进题材。\n\n" + this.registry.menu();
    }
    if (cmd === "save") return this.save(qq, s);
    if (cmd === "load") return this.load(qq, s, null);
    if (cmd === "loadSlot") return this.load(qq, s, arg);
    if (cmd === "restart") return this.restart(qq, s);
    if (cmd === "startAny") return this.startAny(qq, s);
    if (cmd === "jumpStart") return this.jump(qq, s);
    if (cmd === "quit") return this.quit(qq, s);
    if (cmd === "reroll") return this.reroll(qq, s);
    if (cmd === "continue") return this.continueGame(qq, s);
    if (cmd === "choice") return this.execute(qq, s, arg);
    return this.plain(qq, s, text);
  }

  private slash(qq: string, s: Json, text: string): string {
    const theme = this.theme(s);
    if (theme && s.node) {
      const node = (theme.nodes || {})[s.node] || {};
      for (const { no, ch } of this.numbered(s, node)) {
        if (String(ch.text || "").trim() === text) return this.execute(qq, s, no);
      }
    }
    return "斜杠开头的我只当普通文字看，这里不认斜杠指令。说「帮助」看指令。";
  }

  private plain(qq: string, s: Json, text: string): string {
    const theme = this.theme(s);
    if (theme && s.node) {
      const node = (theme.nodes || {})[s.node] || {};
      for (const { no, ch } of this.numbered(s, node)) {
        if (String(ch.text || "").trim() === text) return this.execute(qq, s, no);
      }
    }
    return this.viewOrSettle(qq, s, "没听懂这句，再说一遍或用「帮助」看看指令。\n\n");
  }

  /* 已经没选项可点了（老档、或者这一处翻空又没别的路）：先把时间往前推一截，
   * 再摆选项；免得玩家只看到一屏空白。 */
  private viewOrSettle(qq: string, s: Json, prefix = ""): string {
    const pieces: string[] = [];
    this.settleDeadEnd(qq, s, this.theme(s), pieces);
    if (!pieces.length) {
      const viewText = this.view(s);
      return prefix + viewText;
    }
    this.persist(qq, s);
    const viewText = this.view(s);
    const body = pieces.join("\n\n") + "\n\n" + (this.turnText || viewText);
    this.turnText = body;
    return prefix + body;
  }

  private readyScripts(group: Json): { script: Json; info: { theme: Json; script: Json; group: Json; version: string } }[] {
    const out: { script: Json; info: any }[] = [];
    for (const script of group.scripts || []) {
      if (script.disabled === true) continue;
      const info = this.registry.loadScript(script);
      if (info && this.registry.ready(info.theme)) out.push({ script, info });
    }
    return out;
  }

  /* 抽一条：先避开这个 QQ 最近 3 天玩过的剧本；全玩过就纯随机。 */
  private drawScript(qq: string, group: Json, excludeId: string | null = null): any | null {
    const ready = this.readyScripts(group);
    if (!ready.length) return null;
    const recent = this.store.recentScriptIds(qq, RECENT_SCRIPT_DAYS);
    let pool = ready.filter((x) => !recent.has(String(x.script.id)));
    if (excludeId) {
      const without = pool.filter((x) => String(x.script.id) !== excludeId);
      if (without.length) pool = without;
      else pool = ready.filter((x) => String(x.script.id) !== excludeId);
    }
    if (!pool.length) pool = ready;
    return pickRandom(pool);
  }

  /* 开局先选分类：按目录把能玩的剧本归成 甜品级 / 恐怖 / 怪谈 三类；空分类不显示。
   * 只有一本的分类选完直接进那本；多本的第二层再列剧本名。 */
  private pickBuckets(): PickBucket[] {
    const map = new Map<string, PickBucket>();
    for (const group of this.registry.groups()) {
      const cat = String(group.category || "");
      const key = pickCategoryKey(cat);
      for (const script of group.scripts || []) {
        if (!script || script.disabled === true) continue;
        const info = this.registry.loadScript(script);
        if (!info) continue;
        let bucket = map.get(key);
        if (!bucket) {
          bucket = { key, label: key, entries: [], aliases: [...(PICK_CATEGORY_ALIAS[key] || [])] };
          map.set(key, bucket);
        }
        if (cat && !bucket.aliases.includes(cat)) bucket.aliases.push(cat);
        const title = String(script.title || info.theme.title || script.id || "");
        const prefix = cat ? `${cat}·` : "";
        const label = prefix && title.startsWith(prefix) ? title.slice(prefix.length) : title;
        bucket.entries.push({ script, info, label, ready: this.registry.ready(info.theme) });
      }
    }
    const out: PickBucket[] = [];
    for (const key of PICK_CATEGORY_ORDER) {
      const b = map.get(key);
      if (b && b.entries.length) out.push(b);
    }
    return out;
  }

  private bucketByKey(key: any): PickBucket | null {
    return this.pickBuckets().find((b) => b.key === String(key || "")) || null;
  }

  private matchPickBucket(query: string, buckets: PickBucket[]): PickBucket | null {
    const n = pickNumber(query, buckets.length);
    if (n) return buckets[n - 1];
    const nq = normPickQuery(query);
    if (!nq) return null;
    const exact = buckets.filter((b) =>
      [b.label, ...b.aliases].some((x) => normPickQuery(x) === nq));
    if (exact.length === 1) return exact[0];
    const partial = buckets.filter((b) =>
      [b.label, ...b.aliases].some((x) => {
        const nx = normPickQuery(x);
        return nx && nq && nx.startsWith(nq);
      }));
    return partial.length === 1 ? partial[0] : null;
  }

  private pickCategoryPrompt(buckets = this.pickBuckets()): string {
    if (!buckets.length) return "现在还没有能玩的剧本。";
    const lines = ["【选分类】先选分类："];
    buckets.forEach((b, i) => lines.push(`${i + 1} ${b.label}（${b.entries.length} 本）`));
    lines.push("回数字或分类名；说「算了」退出。");
    return lines.join("\n");
  }

  private pickScriptPrompt(bucket: PickBucket): string {
    const lines = [`【${bucket.label}】选一本：`];
    bucket.entries.forEach((e, i) => lines.push(`${i + 1} ${e.label}${e.ready ? "" : "（空壳，待写）"}`));
    lines.push("回数字或本名；说「算了」退回分类。");
    return lines.join("\n");
  }

  private openCategoryPicker(qq: string, s: Json): string {
    const buckets = this.pickBuckets();
    s.pendingStart = null;
    s.pendingPick = null;
    if (!buckets.length) {
      s.awaiting = null;
      this.persist(qq, s);
      return "现在还没有能玩的剧本。";
    }
    s.awaiting = "pickCat";
    this.persist(qq, s);
    return this.pickCategoryPrompt(buckets);
  }

  private choosePickCategory(qq: string, s: Json, bucket: PickBucket): string {
    s.pendingStart = null;
    if (bucket.entries.length === 1) {
      s.awaiting = null;
      s.pendingPick = null;
      return this.choosePickEntry(qq, s, bucket.entries[0], bucket);
    }
    s.awaiting = "pickScript";
    s.pendingPick = { category: bucket.key };
    this.persist(qq, s);
    return this.pickScriptPrompt(bucket);
  }

  private matchPickEntry(query: string, bucket: PickBucket): { entry: PickEntry | null; ambiguous: boolean } {
    const nq = normPickQuery(query);
    if (!nq) return { entry: null, ambiguous: false };
    const namesOf = (e: PickEntry) => [e.label, e.script.title, e.script.id].map((x) => normPickQuery(String(x || "")));
    const exact = bucket.entries.filter((e) => namesOf(e).includes(nq));
    if (exact.length === 1) return { entry: exact[0], ambiguous: false };
    if (exact.length > 1) return { entry: null, ambiguous: true };
    const partial = bucket.entries.filter((e) => namesOf(e).some((x) => x && (x.includes(nq) || nq.includes(x))));
    if (partial.length === 1) return { entry: partial[0], ambiguous: false };
    return { entry: null, ambiguous: partial.length > 1 };
  }

  private choosePickEntry(qq: string, s: Json, entry: PickEntry, bucket: PickBucket): string {
    const info = entry.info || this.registry.loadScript(entry.script);
    s.pendingStart = null;
    s.pendingPick = null;
    if (!info || !this.registry.ready(info.theme)) {
      if (bucket.entries.length > 1) {
        s.awaiting = "pickScript";
        s.pendingPick = { category: bucket.key };
        this.persist(qq, s);
        return `「${entry.label}」还是空壳，暂时没得玩。\n\n` + this.pickScriptPrompt(bucket);
      }
      s.awaiting = "pickCat";
      this.persist(qq, s);
      return `「${entry.label}」还是空壳，暂时没得玩。\n\n` + this.pickCategoryPrompt();
    }
    s.awaiting = null;
    return this.requestStart(qq, s, { script: entry.script, info }, `【开一局】${entry.script.title || entry.label}`);
  }

  private handlePick(qq: string, s: Json, text: string, cmd: string, arg: any): string {
    if (s.awaiting === "pickCat") {
      const buckets = this.pickBuckets();
      if (!buckets.length) { s.awaiting = null; s.pendingPick = null; this.persist(qq, s); return "现在还没有能玩的剧本。"; }
      if (/^(算了|取消|不开了|不换了|不玩了|先不|不用了|不要了|退出)$/.test(text)) return this.cancelPending(qq, s);
      if (cmd === "startAny" || (cmd === "theme" && !arg)) return this.openCategoryPicker(qq, s);
      if (cmd === "theme" && arg) {
        const known = this.matchPickBucket(arg, buckets);
        if (known) return this.choosePickCategory(qq, s, known);
        s.awaiting = null;
        s.pendingPick = null;
        this.persist(qq, s);
        return this.themeCmd(qq, s, arg);
      }
      const hit = this.matchPickBucket(text, buckets);
      if (hit) return this.choosePickCategory(qq, s, hit);
      return "没听懂这个分类。\n\n" + this.pickCategoryPrompt(buckets);
    }
    /* pickScript：数字/本名选剧本；「算了」退回上一层分类；「取消」退出。 */
    const bucket = this.bucketByKey(s.pendingPick?.category);
    if (!bucket) return this.openCategoryPicker(qq, s);
    if (/^(算了|退回|返回|上一步|回上一步|退一层)$/.test(text)) return this.openCategoryPicker(qq, s);
    if (/^(取消|不开了|不选了|不玩了|退出|不用了|不要了)$/.test(text)) return this.cancelPending(qq, s);
    if (cmd === "startAny" || (cmd === "theme" && !arg)) return this.openCategoryPicker(qq, s);
    if (cmd === "theme" && arg) {
      const known = this.matchPickBucket(arg, this.pickBuckets());
      if (known) return this.choosePickCategory(qq, s, known);
      s.awaiting = null;
      s.pendingPick = null;
      this.persist(qq, s);
      return this.themeCmd(qq, s, arg);
    }
    const n = pickNumber(text, bucket.entries.length);
    if (n) return this.choosePickEntry(qq, s, bucket.entries[n - 1], bucket);
    const hit = this.matchPickEntry(text, bucket);
    if (hit.entry) return this.choosePickEntry(qq, s, hit.entry, bucket);
    if (hit.ambiguous) return "有几本都对得上，回数字选。\n\n" + this.pickScriptPrompt(bucket);
    return "没找到这本。\n\n" + this.pickScriptPrompt(bucket);
  }

  /* 「开一局」：先选分类，不再一次把所有剧本摊出来。 */
  private startAny(qq: string, s: Json): string {
    return this.openCategoryPicker(qq, s);
  }

  /* 开局前先选档：把要开的剧本记在 pendingStart 里，等玩家回档位再真正开局。 */
  private requestStart(qq: string, s: Json, picked: any, prefix = ""): string {
    const { script, info } = picked;
    const head = String(prefix || "").replace(/\n+$/, "");
    /* 怪谈类不走选档：直接进剧情，档位固定 none（普通规则、无无血条档）。 */
    if (isKaidanTheme(info?.theme, info?.group)) {
      s.mode = KAIDAN_MODE;
      s.pendingStart = { scriptId: String(script.id), prefix: head, mode: KAIDAN_MODE };
      s.awaiting = null;
      return this.beginPending(qq, s);
    }
    s.pendingStart = { scriptId: String(script.id), prefix: head };
    s.awaiting = "mode";
    this.persist(qq, s);
    const headText = s.pendingStart.prefix ? s.pendingStart.prefix + "\n\n" : "";
    return headText + this.modePrompt(s);
  }

  private pendingTheme(s: Json): Json | null {
    const pending = isObj(s.pendingStart) ? s.pendingStart : null;
    if (!pending) return null;
    const script = this.registry.findScript(String(pending.scriptId || ""));
    const info = script ? this.registry.loadScript(script) : null;
    return info?.theme || null;
  }

  private modePrompt(s: Json): string {
    const theme = this.pendingTheme(s);
    const lines: string[] = [];
    if (theme?.oneLife) {
      lines.push("【剧本特性】这本是一条命：选错直接进死亡结局（选哪档都一样）；掷出大值可触发一次随机救援，剧情继续、不判死。");
    }
    if (theme && noHealthBar(theme)) lines.push("【剧本特性】这本不显示血条（体力/负重/伤口整篇关掉）。");
    lines.push("【开局选档】先选这一局的档位（写进存档）：");
    lines.push("1. 无血条 —— 不显示体力/负重/伤口；判定失败不结束也不判死，只把剧情拐回原处，照样能往下走");
    lines.push("2. 简单 —— 判定 +10，失败惩罚减半，重掷半价");
    lines.push("3. 普通 —— 判定不加不减，失败惩罚原样，重掷原价");
    lines.push("4. 困难 —— 判定 -10，失败惩罚加重，重掷加半");
    lines.push("回数字 1-4，或直接说「无血条」「简单」「普通」「困难」；不想开就说「算了」。");
    lines.push("（选完档再问一句要不要听朗读；随时说「朗读 开 / 朗读 关」也能切。）");
    return lines.join("\n");
  }

  /* 选完档后的「要不要听」：顺带问一句，不回答就不开局。 */
  private listenPrompt(s: Json): string {
    return [
      "【要不要听】这一局要不要听朗读？",
      "回「听」打开：每回合只念叙事正文（选项列表不念），用本机 TTS；恐怖类会用低沉、慢一点的语气。",
      "回「不听」关闭：只出文字。之后随时说「朗读 开」或「朗读 关」也能切。",
    ].join("\n");
  }

  private parseModeChoice(text: string): string | null {
    const compact = String(text || "").trim().replace(/\s+/g, "").replace(/^[「“"'【\[]+|[」”"'】\]]+$/g, "");
    if (!compact) return null;
    const digit = compact.match(/^([1-4一二三四])(?:[.、:：)）]|$)/);
    if (digit) return MODE_ALIAS[digit[1]] || null;
    let t = compact.replace(/^(?:我选|选项|难度档|档位|换难度|换模式|换档|难度|模式|换成|改成|调成|设置|用|按|开|选)+/, "");
    t = t.replace(/(?:档位|难度|模式|档|玩|吧|号|项|个)+$/, "");
    return MODE_ALIAS[t] || MODE_ALIAS[t.toLowerCase()] || null;
  }

  private cancelPending(qq: string, s: Json): string {
    s.awaiting = null;
    s.pendingStart = null;
    s.pendingPick = null;
    this.persist(qq, s);
    if (s.theme && s.node) return "好，不换了，接着这一局。\n\n" + this.viewOrSettle(qq, s);
    return "好，那先不开。想玩时说「开一局」，或说「我玩XX那条」点名。";
  }

  /* 档位选好了：先记进 pendingStart，再问「要不要听」，等玩家回听/不听才真正开局。 */
  private startPending(qq: string, s: Json, modeKey: string): string {
    const pending = isObj(s.pendingStart) ? s.pendingStart : {};
    const script = this.registry.findScript(String(pending.scriptId || ""));
    const info = script ? this.registry.loadScript(script) : null;
    if (!script || !info || !this.registry.ready(info.theme)) {
      s.awaiting = null;
      s.pendingStart = null;
      this.persist(qq, s);
      return "刚才要开的那条剧本找不到了，重新说「开一局」或「换个题材」吧。\n\n" + this.registry.menu();
    }
    s.mode = normalizeMode(modeKey);
    s.pendingStart = { ...pending, mode: s.mode };
    s.awaiting = "listen";
    this.persist(qq, s);
    return `档位选好了：${modeOf(s).label}。\n\n` + this.listenPrompt(s);
  }

  private beginPending(qq: string, s: Json): string {
    const pending = isObj(s.pendingStart) ? s.pendingStart : {};
    const script = this.registry.findScript(String(pending.scriptId || ""));
    const info = script ? this.registry.loadScript(script) : null;
    s.awaiting = null;
    s.pendingStart = null;
    if (!script || !info || !this.registry.ready(info.theme)) {
      this.persist(qq, s);
      return "刚才要开的那条剧本找不到了，重新说「开一局」或「换个题材」吧。\n\n" + this.registry.menu();
    }
    const kaidan = isKaidanTheme(info.theme, info.group);
    s.mode = kaidan ? KAIDAN_MODE : normalizeMode(pending.mode ?? s.mode);
    const mode = modeOf(s);
    const head = String(pending.prefix || "").trim();
    const listen = s.readAloud === true ? "朗读开" : "朗读关";
    const tag = kaidan ? `怪谈 · ${listen}` : `档位：${mode.label} · ${listen}`;
    const prefix = `（${tag}）\n\n` + (head ? head + "\n\n" : "");
    const reply = this.startScript(qq, s, { script, info }, prefix);
    /* 怪谈类：第一回合正文出来后问一句要不要听（跟四档一样只问一次，回答写进 readAloud）。
     * 本机没探到 TTS 就不问、直接跳过，不卡剧情；先不自动念这一回合，等回答「听」再补念。 */
    if (kaidan && this.ttsAvailable()) {
      const firstTurn = this.turnText || "";
      s.awaiting = "listen";
      s.pendingStart = { scriptId: String(script.id), mode: KAIDAN_MODE, afterStart: true, firstTurn };
      this.persist(qq, s);
      this.turnText = null;
      return reply + "\n\n" + this.listenPrompt(s);
    }
    return reply;
  }

  private startScript(qq: string, s: Json, picked: any, prefix = ""): string {
    const { script, info } = picked;
    Object.assign(s, {
      theme: script.id, scriptId: script.id, scriptPath: script.path,
      scriptVersion: info.version, themeGroup: groupKey(info.group),
      themeTitle: script.title || info.theme.title || script.id,
      node: info.theme.start, flags: [], body: newBody(info.theme),
      mode: isKaidanTheme(info.theme, info.group) ? KAIDAN_MODE : normalizeMode(s.mode),
      rescueUsed: false,
      seed: freshSeed(qq, script.id), status: "active",
      ending: null, awaiting: null, pendingStart: null, lastAction: null, endingArchived: false,
    });
    this.resetWorldFor(s, info.theme);
    this.store.appendHistory(qq, {
      scriptId: script.id, path: script.path, group: groupKey(info.group),
      title: s.themeTitle,
    });
    this.persist(qq, s);
    const intro = info.theme.intro || info.theme.summary || script.intro || "";
    const viewText = this.view(s);
    this.turnText = (intro ? intro + "\n\n" : "") + (this.turnText || viewText);
    return prefix + (intro ? intro + "\n\n" : "") + viewText;
  }

  private themeCmd(qq: string, s: Json, arg: string): string {
    if (!arg) return this.openCategoryPicker(qq, s);
    // 先看是不是直接点了某条线的全名/id；「换个题材 丧尸」仍然按小分类抽。
    const exact = this.registry.findScriptExact(arg);
    if (exact) {
      const info = this.registry.loadScript(exact);
      if (exact.disabled === true) return `「${exact.title || exact.id}」已经停用了。`;
      if (!info || !this.registry.ready(info.theme)) {
        return `「${exact.title || exact.id}」还是空壳，暂时没得玩。\n\n` + this.pickCategoryPrompt();
      }
      return this.requestStart(qq, s, { script: exact, info },
        `【开一局】${exact.title || exact.id}`);
    }
    const bucket = this.matchPickBucket(arg, this.pickBuckets());
    if (bucket) return this.choosePickCategory(qq, s, bucket);
    const group = this.registry.findGroup(arg);
    if (!group) return "没找到这个题材。\n\n" + this.pickCategoryPrompt();
    const picked = this.drawScript(qq, group);
    if (!picked) {
      return `「${group.category}·${group.name}」下面还没有能玩的剧本。\n\n` + this.pickCategoryPrompt();
    }
    return this.requestStart(qq, s, picked,
      `【抽到】${group.category}·${group.name} → ${picked.script.title || picked.script.id}`);
  }

  private scriptCmd(qq: string, s: Json, arg: string): string {
    if (arg) {
      const script = this.registry.findScript(arg);
      if (!script) return "没找到这条剧本。说「换个题材」看看有哪些小分类。";
      const info = this.registry.loadScript(script);
      if (!info || !this.registry.ready(info.theme)) {
        return `「${script.title || script.id}」还是空壳，暂时没得玩。`;
      }
      return this.requestStart(qq, s, { script, info },
        `【换到】${script.title || script.id}`);
    }
    const current = this.scriptInfo(s);
    if (!current) return "还没进题材，先说「换个题材」选一个小分类。\n\n" + this.registry.menu();
    const group = current.group;
    const ready = this.readyScripts(group);
    if (ready.length <= 1) {
      return `「${group.category}·${group.name}」只有这一条能玩的线；要换小分类说「换个题材」。`;
    }
    const picked = this.drawScript(qq, group, current.script.id);
    if (!picked || String(picked.script.id) === String(current.script.id)) {
      return "这个小分类里暂时没有别的线可换。";
    }
    return this.requestStart(qq, s, picked,
      `【换剧本】${group.category}·${group.name} → ${picked.script.title || picked.script.id}`);
  }

  private restart(qq: string, s: Json): string {
    const theme = this.theme(s);
    if (!theme) return "还没进题材。\n\n" + this.registry.menu();
    Object.assign(s, {
      node: theme.start, flags: [], body: newBody(theme), status: "active",
      rescueUsed: false,
      ending: null, awaiting: null, pendingStart: null, lastAction: null, endingArchived: false,
    });
    // 重开 = 新的一局：世界钟、阶段、经历计数全部回到开局。
    this.resetWorldFor(s, theme);
    this.persist(qq, s);
    const mode = modeOf(s);
    const kaidan = this.isKaidanState(s);
    const hint = bodyEnabled(s, theme)
      ? "骰子还是那副，想换手气得重掷付代价"
      : "骰子还是那副";
    const tail = kaidan
      ? `重开一局（怪谈类，不走档位；${hint}）。`
      : `重开一局（档位：${mode.label}；${hint}；想换档说「换档 无血条/简单/普通/困难」）。`;
    return tail + "\n\n" + this.view(s);
  }

  private jump(qq: string, s: Json): string {
    const theme = this.theme(s);
    if (!theme) return "还没进题材。\n\n" + this.registry.menu();
    s.node = theme.start;
    s.awaiting = null;
    s.lastAction = null;
    this.enterNode(s, (theme.nodes || {})[theme.start] || null);
    this.persist(qq, s);
    return (bodyEnabled(s, theme)
      ? "拉回开头（身体、标记和已经过去的日子都没重置）。\n\n"
      : "拉回开头（标记和已经过去的日子都没重置）。\n\n") + this.view(s);
  }

  private quit(qq: string, s: Json): string {
    this.persist(qq, s);
    this.sessions.delete(qq);
    this.active.delete(safeName(qq));
    return "好，这局先停这儿。进度还在档里，说「读档」能回来。";
  }

  private save(qq: string, s: Json): string {
    if (!s.theme) return "还没开局，没什么可存的。";
    const result = this.store.saveSlot(qq, s);
    s.activeSlotId = result.id;
    this.persist(qq, s);
    return `存好了：第 ${result.id} 档（现有 ${result.count}/${this.config.maxSlots} 档，满了盖最旧那份）。`;
  }

  private load(qq: string, s: Json, number: number | null): string {
    const slots = this.store.readSlots(qq);
    if (!slots.length) return "还没有档。说「存个档」先存一个。";
    let target: Json | null = null;
    if (number === null) {
      target = slots.slice().sort((a, b) =>
        String(a.updatedAt || "").localeCompare(String(b.updatedAt || "")) ||
        Number(a.id || 0) - Number(b.id || 0)).slice(-1)[0];
    } else {
      target = slots.find((x) => Number(x.id) === number) || null;
    }
    if (!target) return `没有第 ${number} 档。说「看看档」能列出所有档。`;
    const ref = target.scriptId || target.theme;
    const info = this.registry.loadScript(ref);
    if (!info) return "这档对应的剧本文件找不到了，没法读回同一条线。";
    for (const k of ["node", "seed", "flags", "body"]) {
      s[k] = clone(target[k]);
    }
    const kaidan = isKaidanTheme(info.theme, info.group);
    s.mode = kaidan ? KAIDAN_MODE : normalizeMode(target.mode ?? target.difficulty);
    s.rescueUsed = target.rescueUsed === true;
    if (target.readAloud !== undefined) s.readAloud = target.readAloud === true;
    if (bodyEnabled(s, info.theme)) {
      const init = newBody(info.theme);
      s.body = Object.assign(init, isObj(s.body) ? s.body : {});
    }
    /* 天数、阶段、世界状态跟着节点和种子一起读回来。 */
    for (const k of WORLD_STATE_KEYS) {
      if (target[k] !== undefined) s[k] = clone(target[k]);
    }
    const world = worldOf(info.theme);
    if (world) {
      if (target.clockMin === undefined) {
        // 这条线以前没有世界钟：从这一版的起始时刻接上，并说清楚。
        Object.assign(s, initWorldState(info.theme));
      } else {
        ensureWorldState(info.theme, s);
      }
    } else {
      for (const k of WORLD_STATE_KEYS) delete s[k];
    }
    s.theme = info.script.id;
    s.scriptId = info.script.id;
    s.scriptPath = info.script.path;
    s.scriptVersion = info.version;
    s.themeGroup = groupKey(info.group);
    s.themeTitle = info.script.title || info.theme.title || info.script.id;
    s.activeSlotId = Number(target.id || 1);
    s.status = "active";
    s.ending = null;
    s.awaiting = null;
    s.pendingStart = null;
    s.lastAction = null;
    s.endingArchived = false;
    const versionChanged = !!target.scriptVersion && target.scriptVersion !== info.version;
    const node = info.theme.nodes && info.theme.nodes[s.node];
    if (node && node.ending) { s.status = "ended"; s.ending = node.ending; }
    if (world) {
      const ended = resolveEnding(info.theme, s);
      if (ended) {
        s.status = "ended";
        s.ending = String(ended.name || ended.id);
        s.endingText = String(ended.text || "");
        s.endedBy = String(ended.id);
      }
    }
    this.store.appendHistory(qq, {
      scriptId: info.script.id, path: info.script.path, group: groupKey(info.group),
      title: s.themeTitle,
    });
    this.persist(qq, s);
    let notice = world
      ? `读回第 ${s.activeSlotId} 档：${stampOf(Number(s.clockMin))}（${stageLabel(stageOf(world, Number(s.clockMin)))}）。` +
        "天数、阶段、世界状态和骰子都跟着回去了。"
      : "读回第 " + s.activeSlotId + " 档，剧本和种子一起回去了（不会换一条线，也不会换骰子）。";
    if (versionChanged) {
      notice += "\n【提示】这条线改过了，可能会对不上。";
      if (!node) notice += "\n存档里的节点在这版里已经没了，说「跳到开头」能从这版重新走。";
    }
    return this.viewOrSettle(qq, s, notice + "\n\n");
  }

  private slots(qq: string): string {
    const slots = this.store.readSlots(qq);
    if (!slots.length) return "还没有档。说「存个档」先存一个。";
    const lines = [`你的档位（最多 ${this.config.maxSlots} 个）：`];
    for (const slot of slots.slice().sort((a, b) => Number(a.id || 0) - Number(b.id || 0))) {
      const info = this.registry.loadScript(slot.scriptId || slot.theme);
      const title = (info && info.script.title) || slot.themeTitle || slot.theme || "?";
      const sid = (info && info.script.id) || slot.scriptId || slot.theme || "?";
      const changed = slot.scriptVersion && info && slot.scriptVersion !== info.version ? "（这条线改过了）" : "";
      const when = slot.clockMin !== undefined
        ? ` · ${stampOf(Number(slot.clockMin))}${slot.stage ? `（${slot.stage}）` : ""}`
        : "";
      const slotKaidan = isKaidanTheme(info?.theme, info?.group);
      lines.push(`第 ${slot.id} 档：${title} · 剧本 ${sid} · 档位 ${slotKaidan ? "怪谈" : modeLabel(slot.mode ?? slot.difficulty)} · 节点 ${slot.node}${when} · ${slot.updatedAt || ""}${changed}`);
    }
    lines.push("说「读档」读最新，或「读第二个」指定档位。");
    return lines.join("\n");
  }

  private status(s: Json, qq = ""): string {
    const theme = this.theme(s);
    /* 没开局 / 放弃过：不把 null 和 undefined 摊给玩家看。读档要用的那几项一个都没有，就别假装在局里。 */
    if (!theme || !s.node || !s.scriptId) {
      const slots = qq ? this.store.readSlots(qq).filter((x: Json) => isObj(x)).length : 0;
      const tail = slots ? `\n存档里有 ${slots} 个档位，说「看看档」挑一个读。` : "";
      if (s.status === "abandoned") return "你这局已经放弃了。说「开始」或「换个题材」重开一条线。" + tail;
      return "你还没开局。说「开始」或「换个题材」抽一条线（「换个题材 丧尸」能指定小分类）。" + tail;
    }
    const title = (theme || {}).title || s.themeTitle || s.theme || "没进题材";
    const body = isObj(s.body) ? s.body : {};
    const statusMap: Record<string, string> = { active: "进行中", shelved: "搁置", ended: "已结局", abandoned: "已放弃" };
    const num = (v: any, fallback: string) => (Number.isFinite(Number(v)) ? String(Number(v)) : fallback);
    const diffMode = modeOf(s);
    const bodyPart = bodyEnabled(s, theme)
      ? ` · 体力 ${num(body.stamina, "?")} · 负重 ${num(body.load, "?")} · 伤口 ${woundText(body.wounds)}`
      : "";
    const base = `你这局：${title} · 剧本 ${s.scriptId || s.theme || "?"} · 档位 ${diffMode.label} · 朗读 ${s.readAloud === true ? "开" : "关"} · 跑到 ${s.node || "?"}${bodyPart} · 种子尾号 ${String(Number(s.seed || 0) % 1000).padStart(3, "0")} · 存档 ${s.activeSlotId || "还没存"} · 状态 ${statusMap[s.status] || s.status || "?"}`;
    const world = worldOf(theme);
    if (!world) return base;
    ensureWorldState(theme!, s);
    const stage = stageOf(world, Number(s.clockMin));
    return `${base}\n${worldLine(world, s)} 阶段 ${stageLabel(stage)}` +
      `｜经历：${Object.keys(s.counters || {}).filter((k) => Number(s.counters[k]) > 0)
        .map((k) => `${COUNTERS[k] || k} ${s.counters[k]}`).join("、") || "还没攒下"}`;
  }

  private rerollStamina(theme: Json | null, mode: ModeSpec): number {
    const cost = (theme || {}).rerollCost || this.config.rerollCost;
    const base = Number(cost.stamina || 0);
    if (!Number.isFinite(base) || base <= 0) return 0;
    return Math.max(0, Math.round(base * mode.rerollScale));
  }

  private modeCmd(qq: string, s: Json, arg: string): string {
    const raw = String(arg ?? "").trim();
    const theme = this.theme(s);
    /* 怪谈类固定按普通规则、不走四档（也不能用无血条无敌档），换档不生效。 */
    if (this.isKaidanState(s)) {
      return "这本是怪谈类，不走四档（也没有无血条档）：判定固定按普通规则，骰子合计 +0、失败惩罚原样，换档不生效。";
    }
    const bodyOn = bodyEnabled(s, theme);
    const cur = modeOf(s);
    if (!raw) {
      return [
        `当前档位：${cur.label}。`,
        "无血条：不显示体力/负重/伤口；判定失败不结束也不判死，只把剧情拐回原处，照样能往下走（重掷免费）",
        "简单：判定 +10，失败惩罚减半，重掷半价",
        "普通：判定 +0，失败惩罚原样，重掷原价",
        "困难：判定 -10，失败惩罚加重，重掷加半",
        bodyOn ? `现在重掷一次扣 ${this.rerollStamina(theme, cur)} 体力。` : "当前不显示体力，重掷免费。",
        "说「换档 无血条」「换档 简单」「换档 普通」「换档 困难」切换；档位跟着这一局走，存档也会记。",
      ].join("\n");
    }
    const key = this.parseModeChoice(raw) || MODE_ALIAS[raw.toLowerCase()];
    if (!key) {
      return `没听懂「${raw}」这个档位。能选的是：无血条 / 简单 / 普通 / 困难，例如说「换档 困难」。`;
    }
    s.mode = key;
    this.persist(qq, s);
    const mode = MODES[key];
    const parts: string[] = [mode.rollMod ? `之后判定 ${signedNum(mode.rollMod)}` : "之后判定不加不减"];
    if (key === "nobody") parts.push("不显示体力/负重/伤口，判定失败只拐剧情、不结束也不判死", "重掷免费");
    else {
      parts.push(`失败惩罚${key === "easy" ? "减半" : key === "hard" ? "加重" : "原样"}`);
      parts.push(bodyOn ? `重掷体力代价 ${this.rerollStamina(theme, mode)}` : "重掷免费");
    }
    return `档位已切成「${mode.label}」：${parts.join("，")}。` +
      (s.theme && s.node ? "从下一段开始按这个算。" : "开局后也按这个档位。");
  }

  private worldCmd(s: Json): string {
    const theme = this.theme(s);
    if (!theme) return "还没进题材。\n\n" + this.registry.menu();
    ensureWorldState(theme, s);
    const world = worldOf(theme);
    if (!world) return "这条线没有世界钟（不是半开放剧本）：说「我这局玩到哪了」看进度。";
    return worldReport(theme, s, endingProgress(theme, s));
  }

  private continueGame(qq: string, s: Json): string {
    if (s.ending && s.status === "ended") return this.view(s);
    const theme = this.theme(s);
    const node = theme && (theme.nodes || {})[s.node];
    if (!node) return this.view(s);
    const choices = this.numbered(s, node);
    if (!choices.length) return this.viewOrSettle(qq, s);
    if (choices.length === 1) return this.execute(qq, s, choices[0].no);
    return "这段有好几条路，选一个：\n\n" + this.view(s);
  }

  private execute(qq: string, s: Json, idx: number, reroll = false): string {
    const theme = this.theme(s);
    const node = theme && (theme.nodes || {})[s.node];
    if (!theme || !node) return "这段找不到了，说「跳到开头」或「换个题材」。";
    const world = worldOf(theme);
    if (world) ensureWorldState(theme, s);
    const choices = this.numbered(s, node);
    const picked = choices.find((c) => c.no === idx);
    if (!picked) {
      const open = choices.map((c) => c.no).join(" / ");
      return this.viewOrSettle(qq, s, `没有第 ${idx} 个选项。${open ? `现在能选的是 ${open}。` : ""}\n\n`);
    }
    const ch = picked.ch;
    const snapshot: Json = {
      node: s.node, seed: s.seed, flags: clone(s.flags), body: clone(s.body),
      rescueUsed: s.rescueUsed === true,
      world: world ? this.worldSnapshot(s) : null,
    };
    const pieces: string[] = [];
    let hours = world ? this.choiceHours(world, ch) : 0;
    const judged = !!(ch.check || ch.gamble);
    if (ch.check) pieces.push(this.doCheck(s, theme, ch.check));
    else if (ch.gamble) pieces.push(this.doGamble(s, theme, ch.gamble));
    else if (ch.loot) pieces.push(this.doLoot(s, theme, ch.loot, ch.to, false, world ? String(s.node) : "", hours));
    else if (world && ch.event !== undefined) {
      // 支线从「当前阶段 × 当前地点」的事件池里抽，抽到的事件自带耗时。
      const drawn = this.doPool(s, theme, world, node, ch);
      pieces.push(drawn.text);
      if (drawn.hours > 0) hours = drawn.hours;
    } else if (world && ch.move) {
      s.place = String(ch.move);
      pieces.push(`你到了〔${this.placeName(s, node)}〕。`);
    } else if (ch.to) {
      s.node = ch.to;
      this.enterNode(s, (theme.nodes || {})[s.node] || null);
    }
    for (const flag of ch.setFlag || []) if (!s.flags.includes(flag)) s.flags.push(flag);
    if (ch.status) {
      const change = applyStatus(s.body, ch.status, bodyEnabled(s, theme));
      if (change) pieces.push("状态变化：" + change);
    }
    /* 判定类的计数写在结果档位里（成功才算救到人），其余动作写在选项上。 */
    if (!judged) {
      const counterLines: string[] = [];
      addCounters(s, ch.counters, counterLines);
      if (ch.zone) addZone(s, ch.zone, counterLines);
      if (counterLines.length) pieces.push("（" + counterLines.join("、") + "）");
    }
    if (world) {
      this.advance(s, theme, hours, pieces);
      this.checkEnding(qq, s, theme, pieces);
    }
    if (!reroll) s.lastAction = { idx, snapshot };
    return this.after(qq, s, pieces);
  }

  /* 半开放剧本：抽一条当前阶段 × 当前地点的事件演出来。 */
  private doPool(s: Json, theme: Json, world: Json, node: Json, ch: Json): { text: string; hours: number } {
    const cls = String(ch.event || "");
    if (!(POOL_CLASSES as readonly string[]).includes(cls)) {
      return { text: `（选项的 event 写错了：${cls}；只能是 ${POOL_CLASSES.join(" / ")}）`, hours: 0 };
    }
    const place = this.place(s, node);
    const drawn = drawEvent(world, s, cls, place);
    s.seed = drawn.seed;
    if (!drawn.event) {
      const where = place ? `（${this.placeName(s, node)}）` : "";
      return { text: `这里暂时没有${POOL_LABEL[cls] || cls}可做${where}，换个地方，或者先歇一歇。`, hours: 0 };
    }
    const ev = drawn.event;
    s.recentEvents = Array.isArray(s.recentEvents) ? s.recentEvents : [];
    s.recentEvents.push(drawn.id);
    while (s.recentEvents.length > 3) s.recentEvents.shift();
    /* once: true 的事只演一次，之后从池子里永久摘掉。 */
    if (ev.once === true) {
      s.doneEvents = Array.isArray(s.doneEvents) ? s.doneEvents : [];
      if (!s.doneEvents.includes(drawn.id)) s.doneEvents.push(drawn.id);
    }

    const hours = Number(ev.time) > 0 ? Number(ev.time) : this.choiceHours(world, ch);
    /* 搜刮按「当前地点」起头：事件标题和正文都不许写死某一处，
     * 场景那句来自节点的 searchText。 */
    const isSearch = cls === "search";
    const parts: string[] = [isSearch ? "【搜刮】" : `【${POOL_LABEL[cls] || cls}·${ev.title || drawn.id}】`];
    const scene = isSearch ? String(node.searchText || "").trim() : "";
    if (scene) parts.push(this.fmt(scene, s));
    parts.push(this.fmt(ev.text || "", s));
    // 事件里写了 cast / lookup，照旧按需去设定文件取那一条。
    const info = this.scriptInfo(s);
    const lore = this.loreBlock(info, { cast: ev.cast || [], lookup: ev.lookup || [] });
    if (lore) parts.push(lore);
    /* 搜刮用哪张表由节点说了算（node.searchLoot）：表是按"这一处有什么"写的，
     * 让事件随机决定，就会出现"人在器材室、翻出食堂的蒸箱"。 */
    if (isSearch && node.searchLoot) parts.push(this.doLoot(s, theme, String(node.searchLoot), undefined, true, String(s.node), hours));
    else if (ev.loot) parts.push(this.doLoot(s, theme, String(ev.loot), undefined, true, String(s.node), hours));
    if (ev.status) {
      const change = applyStatus(s.body, ev.status, bodyEnabled(s, theme));
      if (change) parts.push("状态变化：" + change);
    }
    const meterLines: string[] = [];
    applyMeters(world, s, ev.meters, meterLines);
    if (meterLines.length) parts.push("世界变化：" + meterLines.join("；"));
    const counterLines: string[] = [];
    addCounters(s, ev.counters, counterLines);
    if (ev.zone) addZone(s, ev.zone, counterLines);
    if (counterLines.length) parts.push("（" + counterLines.join("、") + "）");
    for (const flag of ev.setFlag || []) if (!s.flags.includes(flag)) s.flags.push(flag);
    if (ev.to) {
      s.node = String(ev.to);
      this.enterNode(s, (theme.nodes || {})[s.node] || null);
    }
    return { text: parts.filter(Boolean).join("\n"), hours };
  }

  private advance(s: Json, theme: Json, hours: number, pieces: string[]): void {
    if (!worldOf(theme)) return;
    if (!(Number(hours) > 0)) return;
    const result = advanceWorld(theme, s, Number(hours));
    for (const line of result.pieces) pieces.push(line);
  }

  /* 结局：到日子且经历条件满足才给；不满足就把差什么说出来，绝不硬收尾。 */
  private checkEnding(qq: string, s: Json, theme: Json, pieces: string[]): void {
    const world = worldOf(theme);
    if (!world || s.ending) return;
    const ending = resolveEnding(theme, s);
    if (ending) {
      s.status = "ended";
      s.ending = String(ending.name || ending.id);
      s.endingText = String(ending.text || "");
      s.endedBy = String(ending.id);
      // 结局正文由 view() 统一摆在末尾，这里不再重复一行。
      if (!s.endingArchived) {
        this.store.appendArchive(makeSummary(qq, s, "结局留存"));
        s.endingArchived = true;
      }
      return;
    }
    const day = dayOf(Number(s.clockMin));
    const gate = Math.max(1, Number(world.endAfterDay ?? 3));
    if (day >= gate && Number(s.nudgedDay || 0) !== day) {
      s.nudgedDay = day;
      const lines = endingProgress(theme, s).map((x) => "· " + x);
      pieces.push(`【还没有能收尾的经历】到第 ${day} 天了，硬收尾的事我不干；差这些：\n` + lines.join("\n"));
    }
  }

  private worldSnapshot(s: Json): Json {
    return {
      clockMin: s.clockMin, day: s.day, hour: s.hour, stage: s.stage, place: s.place,
      meters: clone(s.meters || {}), counters: clone(s.counters || {}),
      zones: clone(s.zones || []), notes: clone(s.notes || []),
      tickDone: clone(s.tickDone || {}), beatsDone: clone(s.beatsDone || []),
      recentEvents: clone(s.recentEvents || []), doneEvents: clone(s.doneEvents || []),
      nudgedDay: s.nudgedDay, lootMarks: clone(s.lootMarks || {}),
      ending: s.ending, endingText: s.endingText, endedBy: s.endedBy, status: s.status,
    };
  }

  private restoreWorld(s: Json, snap: Json): void {
    if (!snap) return;
    for (const key of ["clockMin", "day", "hour", "stage", "place", "meters", "counters",
      "zones", "notes", "tickDone", "beatsDone", "recentEvents", "doneEvents", "nudgedDay",
      "lootMarks", "ending", "endingText", "endedBy", "status"]) {
      const v = key === "lootMarks" ? (snap.lootMarks || {}) : snap[key];
      if (v === undefined) {
        /* 快照里 value 是 undefined（比如还没结局时的 ending）：清成空值，
           别留着动作之后才写上的东西。 */
        if (key === "lootMarks") s.lootMarks = {};
        else if (key === "ending" || key === "endingText" || key === "endedBy" || key === "status") s[key] = null;
        continue;
      }
      s[key] = clone(v);
    }
  }

  private isEndingNode(theme: Json, id: any): boolean {
    const n = (theme.nodes || {})[String(id || "")];
    return !!(n && n.ending);
  }

  /* 节点级骰子救援：当前节点写了 rescueOnHigh: { min, event }，失败掷出的 D100 原值 ≥ min 时，
   * 本局第一次触发救援——不判死，跳去 event 节点继续。每局最多一次（state.rescueUsed）。 */
  private tryRescue(s: Json, theme: Json, roll: number): { rescued: boolean; text: string } {
    if (s.rescueUsed) return { rescued: false, text: "" };
    const node = (theme.nodes || {})[s.node] || {};
    const cfg = node.rescueOnHigh;
    if (!isObj(cfg)) return { rescued: false, text: "" };
    const min = Number(cfg.min ?? 0);
    const eventId = String(cfg.event || "");
    const target = (theme.nodes || {})[eventId];
    if (!Number.isFinite(min) || !target) return { rescued: false, text: "" };
    if (roll >= min) {
      s.rescueUsed = true;
      s.node = eventId;
      this.enterNode(s, target);
      return {
        rescued: true,
        text: `【骰子救援】掷出 ${roll}（达到救援线 ${min}）—— 不判死，跳去「${target.title || eventId}」。`,
      };
    }
    return { rescued: false, text: `（骰子救援没触发：掷出 ${roll}，要到 ${min} 才行。）` };
  }

  /* 失败要命时的统一出口：一条命剧本失败即死（去死亡结局节点），普通剧本只有失败本身通向结局才算死；
   * 死亡前先看当前节点有没有 rescueOnHigh，够高就改道救援节点，剧情继续。 */
  private resolveLethal(s: Json, theme: Json, targetTo: string, roll: number): { rescued: boolean; text: string } {
    const nodes: Json = theme.nodes || {};
    const target = String(targetTo || "");
    const targetIsEnding = !!(target && nodes[target] && nodes[target].ending);
    const deathId = targetIsEnding ? target : deathEndingOf(theme);
    const rescue = this.tryRescue(s, theme, roll);
    if (rescue.rescued) return rescue;
    const dest = deathId && nodes[deathId] ? deathId : (target && nodes[target] ? target : "");
    if (dest) {
      s.node = dest;
      this.enterNode(s, nodes[dest]);
    }
    return rescue;
  }

  private doCheck(s: Json, theme: Json, spec: Json): string {
    const attr = spec.attr || "move";
    const diff = Number(spec.difficulty ?? 50);
    const [roll, seed] = rollD100(Number(s.seed || 0) >>> 0);
    s.seed = seed;
    const bodyOn = bodyEnabled(s, theme);
    const [mod, why] = modifier(s.body, attr, bodyOn);
    const diffMode = modeOf(s);
    const dmod = diffMode.rollMod;
    const effective = roll + mod + dmod;
    let tier = tierOf(effective, diff);
    let suppressed = false;
    if (spec.climb && bodyOn && (s.body.wounds || []).includes("leg")) {
      const next = downgrade(tier);
      suppressed = next !== tier;
      tier = next;
    }
    const failed = tier === "partial" || tier === "fail";
    const outcomes = spec.outcomes || {};
    let out: Json = outcomes[tier] || {};
    if (!out || !Object.keys(out).length) {
      out = failed
        ? { to: spec.failTo, text: spec.failText || "", status: spec.failStatus }
        : { to: spec.to, text: spec.text || "", status: spec.status };
    }
    /* 无血条档（非一条命剧本）：失败不结束也不判死，结局分支改走另一个非结局失败分支，没有就留在原处。 */
    let bounced = false;
    if (failed && !theme.oneLife && diffMode.noFailEnd && out.to && this.isEndingNode(theme, out.to)) {
      let alt: Json | null = null;
      for (const k of (tier === "fail" ? ["partial", "fail"] : ["fail", "partial"])) {
        if (k === tier) continue;
        const cand = outcomes[k];
        if (cand && (!cand.to || !this.isEndingNode(theme, cand.to))) { alt = cand; break; }
      }
      if (alt) out = alt;
      else { out = { ...out, to: undefined }; bounced = true; }
    }
    const diffPart = dmod ? `，难度档 ${diffMode.label} ${signedNum(dmod)}` : "";
    let head = `【${spec.label || "判定"}】掷 D100 = ${roll}，修正 ${signedNum(mod)}` +
      (why.length ? `（${why.join("、")}）` : "") + diffPart +
      `，合计 ${effective}，难度 ${diff} → ${TIER_LABEL[tier]}。`;
    if (suppressed) head += " 腿伤压了一档。";
    let text = this.fmt(out.text || (bounced ? "这一步没成，你退回原处。" : (spec.label || "判定")), s, {
      roll, mod: signedNum(mod + dmod), effective, difficulty: diff,
      tier: TIER_LABEL[tier],
      why: [...why, ...(dmod ? [`难度档 ${diffMode.label} ${signedNum(dmod)}`] : [])].join("、"),
    });
    if (out.status) {
      const scaled = failed ? scalePenalty(out.status, diffMode) : out.status;
      const change = applyStatus(s.body, scaled, bodyOn);
      if (change) text += "\n状态变化：" + change + (failed ? penaltyNote(diffMode, out.status, scaled) : "");
    }
    // 判定成功才该记的账写在这里：救了几个人、进了哪个地界。
    if (out.counters || out.zone) {
      const lines: string[] = [];
      addCounters(s, out.counters, lines);
      if (out.zone) addZone(s, out.zone, lines);
      if (lines.length) text += "\n（" + lines.join("、") + "）";
    }
    const lethal = failed && (theme.oneLife || this.isEndingNode(theme, out.to));
    if (lethal) {
      const res = this.resolveLethal(s, theme, out.to ? String(out.to) : "", roll);
      if (res.text) text += "\n" + res.text;
    } else if (out.to) {
      s.node = out.to;
      this.enterNode(s, (theme.nodes || {})[out.to] || null);
    }
    if (bounced) text += "\n（无血条档：失败不结束也不判死，剧情拐回原处，换条路照样往下走。）";
    /* 攀爬摔落：一条命剧本的失败已按死亡处理，这里只处理普通剧本的摔落后果。 */
    if (spec.climb && spec.fallOnFail && tier === "fail" && !theme.oneLife) {
      const fall = { stamina: -15, addWound: ["leg"] };
      if (bodyOn) {
        const scaled = scalePenalty(fall, diffMode);
        const change = applyStatus(s.body, scaled, bodyOn);
        text += "\n没撑住，当场栽了下去。" + change + penaltyNote(diffMode, fall, scaled);
      }
      if (spec.fallTo) {
        if (diffMode.noFailEnd && this.isEndingNode(theme, spec.fallTo)) {
          text += "\n（无血条档：失败不结束也不判死，剧情拐回原处，换条路照样往下走。）";
        } else if (this.isEndingNode(theme, spec.fallTo)) {
          const res = this.resolveLethal(s, theme, String(spec.fallTo), roll);
          if (res.text) text += "\n" + res.text;
        } else {
          s.node = spec.fallTo;
          this.enterNode(s, (theme.nodes || {})[spec.fallTo] || null);
        }
      }
    }
    return head + "\n" + text;
  }

  private doGamble(s: Json, theme: Json, spec: Json): string {
    const attr = spec.attr || "will";
    const diff = Number(spec.difficulty ?? 50);
    const [roll, seed] = rollD100(Number(s.seed || 0) >>> 0);
    s.seed = seed;
    const bodyOn = bodyEnabled(s, theme);
    const [mod, why] = modifier(s.body, attr, bodyOn);
    const diffMode = modeOf(s);
    const dmod = diffMode.rollMod;
    const effective = roll + mod + dmod;
    const ok = effective >= diff;
    let side: Json = ok ? (spec.good || {}) : (spec.bad || {});
    /* 无血条档：押输了本来要进结局的，改成留在原处继续。 */
    let bounced = false;
    if (!ok && !theme.oneLife && diffMode.noFailEnd && side.to && this.isEndingNode(theme, side.to)) {
      side = { ...side, to: undefined };
      bounced = true;
    }
    const diffPart = dmod ? `，难度档 ${diffMode.label} ${signedNum(dmod)}` : "";
    let head = `【${spec.label || "搏一把"}】掷 D100 = ${roll}，修正 ${signedNum(mod)}` +
      (why.length ? `（${why.join("、")}）` : "") + diffPart +
      `，合计 ${effective}，难度 ${diff} → ${ok ? "押中了" : "翻车了"}。`;
    let text = this.fmt(side.text || (bounced ? "这一把没押中，你退回原处。" : ""), s, {
      roll, mod: signedNum(mod + dmod), effective, difficulty: diff,
      why: [...why, ...(dmod ? [`难度档 ${diffMode.label} ${signedNum(dmod)}`] : [])].join("、"),
    });
    if (ok) {
      const items = (side.items || []).slice(0, 2);
      const table = theme.items || {};
      const names = items.map((i: string) => (table[i] || {}).name || i);
      if (bodyOn) {
        const load = items.reduce((sum: number, i: string) => sum + Number((table[i] || {}).load || 0), 0);
        s.body.load = Number(s.body.load || 0) + load;
        if (names.length) text += `\n补到两件：${names.join("、")}（负重 +${load}）`;
      } else if (names.length) {
        text += `\n补到两件：${names.join("、")}`;
      }
      for (const flag of side.setFlag || []) if (!s.flags.includes(flag)) s.flags.push(flag);
    } else if (side.status) {
      const scaled = scalePenalty(side.status, diffMode);
      const change = applyStatus(s.body, scaled, bodyOn);
      if (change) text += "\n状态变化：" + change + penaltyNote(diffMode, side.status, scaled);
    }
    if (side.counters || side.zone) {
      const lines: string[] = [];
      addCounters(s, side.counters, lines);
      if (side.zone) addZone(s, side.zone, lines);
      if (lines.length) text += "\n（" + lines.join("、") + "）";
    }
    if (!ok && (theme.oneLife || this.isEndingNode(theme, side.to))) {
      const res = this.resolveLethal(s, theme, side.to ? String(side.to) : "", roll);
      if (res.text) text += "\n" + res.text;
    } else if (side.to) {
      s.node = side.to;
      this.enterNode(s, (theme.nodes || {})[side.to] || null);
    }
    if (bounced) text += "\n（无血条档：失败不结束也不判死，剧情拐回原处，换条路照样往下走。）";
    return head + "\n" + text;
  }

  /* 搜刮：掷骰决定这一趟捞到什么。正文只负责「怎么翻」，战利品一律由这里说，
     所以台词放在掷骰之后——先说摸到了什么、再判空手，就自相矛盾了。 */
  /* 搜刮。同一处「一回合只翻一次，翻得越多剩得越少」：账记在 lootMarks 里（按节点那一处记），
   * 第 1 遍满档，第 2 遍往下压一档……压到最底一档（只剩垃圾/空手）就算翻空，
   * 这一处以后不再摆「翻…」这个选项（见 visible）。骰子照旧掷、照旧显示，压的是落到的档位。 */
  private doLoot(s: Json, theme: Json, tableId: string, to: string | undefined, bare = false, spot = "", hours = 0): string {
    const table = (theme.loot || {})[tableId];
    if (!table) return `【搜刮】找不到掉落表 ${tableId}。`;
    const inWorld = !!spot && Number.isFinite(Number(s.clockMin)) && !!worldOf(theme);
    /* 已经翻空的地方不再给东西：选项那边已经收起来了，这里只是兜一层。 */
    if (inWorld && lootStateAt(s, spot).dry) return "【搜刮】这一处已经翻空了，柜子抽屉都敞着，没什么可翻的。";
    const [roll, seed] = rollD100(Number(s.seed || 0) >>> 0);
    s.seed = seed;
    const bands: Json[] = (Array.isArray(table.bands) ? table.bands.slice() : [])
      .filter((b: Json) => isObj(b))
      .sort((a: Json, b: Json) => Number(a.min ?? 0) - Number(b.min ?? 0));
    let band: Json = { text: "什么也没翻到。", items: [] };
    let shift = 0;
    let total = 0;
    let dry = false;
    if (bands.length) {
      const base = bands.findIndex((b: Json) => Number(b.min ?? 0) <= roll && roll <= Number(b.max ?? 100));
      const at = base < 0 ? 0 : base;
      /* 没有世界钟的剧本（老节点链）不做这层压制，免得同一处越翻越空却永远不恢复。 */
      if (inWorld) {
        const before = lootStateAt(s, spot);
        /* 老档没记 dry：遍数早过了档位数，一样算翻空。 */
        if (bands.length > 1 && before.total >= bands.length) {
          return "【搜刮】这一处已经翻空了，柜子抽屉都敞着，没什么可翻的。";
        }
        total = before.total + 1;
        shift = lootShift(total, bands.length);
        /* 压到最底档 = 这一处被翻空了，以后别再摆出来。只有一档的表不算。 */
        dry = bands.length > 1 && shift >= bands.length - 1;
        markLoot(s, spot, total, hours, dry);
      }
      band = bands[Math.max(0, at - shift)] || band;
    }
    const items = band.items || [];
    const tableItems = theme.items || {};
    const names = items.map((i: string) => (tableItems[i] || {}).name || i);
    const bodyOn = bodyEnabled(s, theme);
    let gain: string;
    if (bodyOn) {
      const load = items.reduce((sum: number, i: string) => sum + Number((tableItems[i] || {}).load || 0), 0);
      s.body.load = Number((Number(s.body.load || 0) + load).toFixed(2));
      gain = names.length
        ? `捞到：${names.join("、")}（${load > 0 ? `负重 +${load}` : "不占负重"}）`
        : "（负重没变）";
    } else {
      gain = names.length ? `捞到：${names.join("、")}` : "（什么都没翻到）";
    }
    for (const flag of band.setFlag || []) if (!s.flags.includes(flag)) s.flags.push(flag);
    const head = bare ? "" : `【${table.label || "搜刮"}】`;
    const note = dry ? "这一处翻空了。" : lootShiftText(total, shift);
    let text = `${head}掷 D100 = ${roll}。${band.text || ""}\n${gain}`;
    if (note) text += `\n${note}`;
    if (to) {
      s.node = to;
      this.enterNode(s, (theme.nodes || {})[to] || null);
    }
    return text;
  }

  private after(qq: string, s: Json, pieces: string[]): string {
    const theme = this.theme(s);
    const node = theme && (theme.nodes || {})[s.node];
    if (node) {
      const enter = node.onEnter || {};
      for (const flag of enter.setFlag || []) if (!s.flags.includes(flag)) s.flags.push(flag);
      if (enter.status) {
        const change = applyStatus(s.body, enter.status, bodyEnabled(s, theme));
        if (change) pieces.push("状态变化：" + change);
      }
      if (node.ending) {
        s.status = "ended";
        s.ending = node.ending;
        if (!s.endingArchived) {
          this.store.appendArchive(makeSummary(qq, s, "结局留存"));
          s.endingArchived = true;
        }
      }
    }
    this.settleDeadEnd(qq, s, theme, pieces);
    this.persist(qq, s);
    const viewText = this.view(s);
    const body = pieces.filter(Boolean).concat([this.turnText || viewText]).join("\n\n");
    this.turnText = body;
    return body;
  }

  private reroll(qq: string, s: Json): string {
    const action = s.lastAction;
    if (!action) return "还没有可重掷的判定。";
    const theme = this.theme(s);
    const snapshot = action.snapshot || {};
    s.node = snapshot.node;
    s.seed = snapshot.seed;
    s.flags = clone(snapshot.flags || []);
    s.body = clone(snapshot.body || {});
    s.rescueUsed = snapshot.rescueUsed === true;
    // 世界钟也回到动作之前：重掷不该把时间走两遍。
    this.restoreWorld(s, snapshot.world);
    const base = Number(snapshot.seed || 0) >>> 0;
    const oldRoll = (nextState(base) % 100) + 1;
    s.seed = nextState(base);
    let newRoll = (nextState(Number(s.seed) >>> 0) % 100) + 1;
    let guard = 0;
    while (newRoll === oldRoll && guard < 16) {
      s.seed = nextState(Number(s.seed) >>> 0);
      newRoll = (nextState(Number(s.seed) >>> 0) % 100) + 1;
      guard++;
    }
    const bodyOn = bodyEnabled(s, theme);
    const delta = bodyOn ? -this.rerollStamina(theme, modeOf(s)) : 0;
    const change = delta ? applyStatus(s.body, { stamina: delta }, bodyOn) : "";
    const result = this.execute(qq, s, Number(action.idx || 1), true);
    return `重掷（代价：${change || "无"}）\n\n${result}`;
  }

  private backup(): string {
    const report = runBackup(this.config, this.store, this.active);
    return [
      "备份完成。",
      `备份位置：${report.backup}`,
      `新标搁置：${report.shelved.join("、") || "无"}`,
      `闲置清理（只留摘要）：${report.purged.join("、") || "无"}`,
      `结局记录：${report.keptEnding.join("、") || "无"}`,
      `正在玩已跳过：${report.skippedActive.join("、") || "无"}`,
    ].join("\n");
  }

  checkThemes(): string[] {
    const problems: string[] = [];
    for (const entry of this.registry.list()) {
      const key = this.registry.key(entry);
      const theme = this.registry.load(key);
      if (!theme) { problems.push(`[${key}] ${entry.path}: 文件缺失`); continue; }
      if (theme.draft) continue;
      for (const p of this.registry.validate(theme)) problems.push(`[${key}] ${entry.path}: ${p}`);
    }
    return problems;
  }
}
