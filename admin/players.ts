/* 玩家进度：后台只读查询 + 单局维护（删除 / 重开到开局 / 放弃）。
 * 规则：
 *  - 动手前先把 data/<qq>/ 整个备份到 theme-history/<时间戳>/data/<qq>/。
 *  - 刚还在玩（默认 10 分钟内动过手）的那局不许改，等一会儿再来。
 *  - 删除与放弃都往 archive/summaries.jsonl 追加一句摘要，不静默抹掉。
 *  - 写完通过 onChanged 让引擎丢掉内存里的旧会话，避免下次落盘把改动覆盖回去。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { storyRel, pathKeyOf } from "../scriptfiles.ts";
import { worldOf, initWorldState, stageOfDay, stageLabel, meterDefs, meterValue, COUNTERS } from "../world.ts";

export type PlayerContext = {
  pluginDir: string;
  themesDir: string;
  dataDir: string;
  archiveDir: string;
  historyDir: string;
  memorySessionsDir?: string;
  activeWindowMin?: number;
  readIndex: () => any;
  onChanged?: (qq: string) => void;
};

const DEFAULT_ACTIVE_MIN = 10;
const STATUS_LABEL: Record<string, string> = {
  active: "进行中", shelved: "搁置", ended: "已结局", abandoned: "已放弃",
};
const WOUND_LABEL: Record<string, string> = {
  leg: "腿伤", arm: "手臂伤", head: "头部伤", chest: "胸伤",
};

function readJson(file: string): any {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function pathKey(rel: string): string {
  return pathKeyOf(rel);
}

function nowIso(): string {
  return new Date().toISOString();
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function woundText(list: any): string {
  const arr = Array.isArray(list) ? list : [];
  return arr.length ? arr.map((w: string) => WOUND_LABEL[w] || w).join("、") : "无";
}

function bodyOf(body: any): { stamina: number; load: number; wounds: string; woundsRaw: string[] } {
  const b = body || {};
  return {
    stamina: Number(b.stamina ?? 0),
    load: Number(b.load ?? 0),
    wounds: woundText(b.wounds),
    woundsRaw: Array.isArray(b.wounds) ? b.wounds.map(String) : [],
  };
}

/* 从索引里找回这一局对应的剧本；兼容旧档的 theme（路径 key）。 */
function scriptOf(ctx: PlayerContext, ref: any): any | null {
  const value = String(ref || "").trim();
  if (!value) return null;
  const index = ctx.readIndex();
  for (const group of index.categories || []) {
    for (const script of group.scripts || []) {
      if (String(script.id) === value || pathKey(String(script.path || "")) === value ||
          String(script.path) === value) {
        return { script, group };
      }
    }
  }
  return null;
}

function themeOf(ctx: PlayerContext, script: any): any | null {
  if (!script || !script.path) return null;
  try { return readJson(path.join(ctx.themesDir, storyRel(script.path))); } catch { return null; }
}

function versionOf(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function scriptVersion(ctx: PlayerContext, script: any): string {
  try {
    return versionOf(fs.readFileSync(path.join(ctx.themesDir, storyRel(script.path)), "utf8"));
  } catch { return ""; }
}

/* 昵称：从记忆插件的会话标题里取，取不到就空着（只是方便认人，不参与逻辑）。 */
function nicknameOf(ctx: PlayerContext, qq: string): string {
  const dir = ctx.memorySessionsDir;
  if (!dir) return "";
  for (const name of [`qq-friend-${qq}`, `qq-group-${qq}`]) {
    const data = readJson(path.join(dir, name, "session.json"));
    const title = String(data?.title || "").trim();
    if (title) return title.replace(/\s*(私聊|群聊|群)$/, "").trim();
  }
  return "";
}

/* 半开放剧本：把天数 / 阶段 / 世界状态 / 经历计数整理成面板能直接显示的样子。 */
function worldOfState(theme: any, state: any): any {
  const world = worldOf(theme);
  if (!world || !state) return null;
  const clockMin = Number(state.clockMin);
  if (!Number.isFinite(clockMin)) return null;
  const stage = stageOfDay(world, Number(state.day ?? 1));
  const meters: { label: string; value: string }[] = [];
  for (const [key, def] of Object.entries(meterDefs(world))) {
    meters.push({
      label: String((def as any)?.label || key),
      value: meterValue(world, key, Number((state.meters || {})[key] ?? 0)),
    });
  }
  const counters: { key: string; label: string; value: number }[] = [];
  for (const [key, value] of Object.entries(state.counters || {})) {
    const n = Number(value);
    if (!n) continue;
    counters.push({ key, label: COUNTERS[key] || key, value: n });
  }
  return {
    day: Number(state.day ?? 1),
    startDay: Number((world as any)?.clock?.startDay ?? 1),
    stageId: String(state.stage || stage?.id || ""),
    stageName: stageLabel(stage),
    pressure: String(stage?.pressure || ""),
    meters,
    counters,
    zones: Array.isArray(state.zones) ? state.zones.map(String) : [],
    metersText: meters.map((m) => `${m.label} ${m.value}`).join(" · "),
    countersText: counters.map((c) => `${c.label} ${c.value}`).join(" · "),
  };
}

function idleDays(lastActiveAt: any): number {
  const t = Date.parse(String(lastActiveAt || ""));
  if (!Number.isFinite(t)) return -1;
  return Math.floor((Date.now() - t) / 86400000);
}

function idleMinutes(lastActiveAt: any): number {
  const t = Date.parse(String(lastActiveAt || ""));
  if (!Number.isFinite(t)) return -1;
  return Math.floor((Date.now() - t) / 60000);
}

function qqDir(ctx: PlayerContext, qq: string): string {
  return path.join(ctx.dataDir, qq);
}

function playerFiles(ctx: PlayerContext, qq: string): string[] {
  const dir = qqDir(ctx, qq);
  const out: string[] = [];
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (entry.isFile()) out.push(path.join(dir, entry.name));
  }
  for (const name of ["state.json", "slots.json", "history.json"]) {
    const file = path.join(dir, name);
    if (fs.existsSync(file) && !out.includes(file)) out.push(file);
  }
  return out;
}

/* 整个 QQ 目录备份到 theme-history/<stamp>/data/<qq>/，返回写下的文件路径。 */
export function backupPlayer(ctx: PlayerContext, qq: string): string[] {
  const src = qqDir(ctx, qq);
  if (!fs.existsSync(src)) return [];
  const stamp = nowIso().replace(/[-:T.]/g, "").slice(0, 14) + "-" + crypto.randomBytes(3).toString("hex");
  const destRoot = path.join(ctx.historyDir, stamp, "data", qq);
  const saved: string[] = [];
  for (const file of playerFiles(ctx, qq)) {
    const dest = path.join(destRoot, path.basename(file));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(file, dest);
    saved.push(dest);
  }
  return saved;
}

function writeJsonAtomic(file: string, value: any): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  const text = JSON.stringify(value, null, 2);
  fs.writeFileSync(tmp, text, "utf8");
  try { fs.renameSync(tmp, file); }
  catch { fs.writeFileSync(file, text, "utf8"); try { fs.unlinkSync(tmp); } catch { /* ignore */ } }
}

function archiveRecord(ctx: PlayerContext, qq: string, state: any, reason: string, extra: any = {}): any {
  const ref = state?.scriptId || state?.theme || "";
  const found = scriptOf(ctx, ref);
  const scriptId = String(found?.script.id || ref || "");
  const title = String(found?.script.title || state?.themeTitle || ref || "未进入剧本");
  const node = String(state?.node || "开头");
  const record = {
    qq,
    name: nicknameOf(ctx, qq),
    theme: title,
    scriptId,
    scriptPath: found?.script.path || state?.scriptPath || null,
    group: found ? `${found.group.category}/${found.group.name}` : (state?.themeGroup || null),
    node,
    ending: state?.ending || "",
    reason,
    lastActiveAt: state?.lastActiveAt || "",
    archivedAt: nowIso(),
    summary: `${title}（剧本 ${scriptId || "?"}） · 跑到 ${node}` +
      (state?.ending ? ` · ${state.ending}` : "") + ` · ${reason}`,
    ...extra,
  };
  fs.mkdirSync(ctx.archiveDir, { recursive: true });
  fs.appendFileSync(path.join(ctx.archiveDir, "summaries.jsonl"), JSON.stringify(record) + "\n", "utf8");
  return record;
}

function activeWindowMs(ctx: PlayerContext): number {
  const min = Number(ctx.activeWindowMin ?? DEFAULT_ACTIVE_MIN);
  return Math.max(1, Number.isFinite(min) ? min : DEFAULT_ACTIVE_MIN) * 60000;
}

function busyOf(ctx: PlayerContext, state: any): boolean {
  const t = Date.parse(String(state?.lastActiveAt || ""));
  if (!Number.isFinite(t)) return false;
  return Date.now() - t < activeWindowMs(ctx);
}

function busyMessage(ctx: PlayerContext, state: any): string {
  const min = Math.max(1, Math.round(activeWindowMs(ctx) / 60000));
  const ago = idleMinutes(state?.lastActiveAt);
  return `这号 ${ago >= 0 ? ago : "?"} 分钟前还在玩，属于「正在玩」，后台先别改。` +
    `等 ${min} 分钟没动静再动，免得把他手上的进度盖掉。`;
}

export function listPlayers(ctx: PlayerContext): any {
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(ctx.dataDir, { withFileTypes: true }); } catch { /* 没有 data 目录 */ }
  const players: any[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const qq = entry.name;
    const state = readJson(path.join(qqDir(ctx, qq), "state.json"));
    const slots = readJson(path.join(qqDir(ctx, qq), "slots.json"));
    const history = readJson(path.join(qqDir(ctx, qq), "history.json"));
    const ref = state?.scriptId || state?.theme || "";
    const found = scriptOf(ctx, ref);
    const theme = found ? themeOf(ctx, found.script) : null;
    const live = found ? scriptVersion(ctx, found.script) : "";
    const saved = String(state?.scriptVersion || "");
    const body = bodyOf(state?.body);
    const node = state?.node ? String(state.node) : "";
    const nodeObj = theme && node ? (theme.nodes || {})[node] : null;
    const status = String(state?.status || (state?.theme ? "active" : "—"));
    players.push({
      qq,
      name: nicknameOf(ctx, qq),
      hasState: !!state,
      scriptId: String(found?.script.id || ref || ""),
      scriptTitle: String(found?.script.title || state?.themeTitle || ""),
      scriptPath: found?.script.path || state?.scriptPath || null,
      group: found ? `${found.group.category}·${found.group.name}` : (state?.themeGroup || ""),
      node,
      nodeLabel: nodeObj ? (nodeObj.ending ? `结局：${nodeObj.ending}` : String(nodeObj.title || "")) : "",
      ending: String(state?.ending || ""),
      stamina: body.stamina,
      load: body.load,
      wounds: body.wounds,
      woundsRaw: body.woundsRaw,
      status,
      statusLabel: STATUS_LABEL[status] || status,
      shelved: status === "shelved",
      ended: status === "ended" || !!state?.ending,
      lastActiveAt: String(state?.lastActiveAt || ""),
      idleDays: idleDays(state?.lastActiveAt),
      idleMinutes: idleMinutes(state?.lastActiveAt),
      busy: busyOf(ctx, state),
      versionChanged: !!(saved && live && saved !== live),
      slots: Array.isArray(slots?.slots) ? slots.slots.length : 0,
      plays: Array.isArray(history?.plays) ? history.plays.length : 0,
      world: worldOfState(theme, state),
      adminEditedAt: String(state?.adminEditedAt || ""),
    });
  }
  players.sort((a, b) => String(b.lastActiveAt).localeCompare(String(a.lastActiveAt)));
  const archiveFile = path.join(ctx.archiveDir, "summaries.jsonl");
  let archiveCount = 0;
  try {
    archiveCount = fs.readFileSync(archiveFile, "utf8").split("\n").filter((l) => l.trim()).length;
  } catch { /* 还没有归档 */ }
  return {
    players,
    dataDir: ctx.dataDir,
    archivePath: archiveFile,
    archiveCount,
    historyDir: ctx.historyDir,
    activeWindowMin: Math.max(1, Math.round(activeWindowMs(ctx) / 60000)),
  };
}

function guard(ctx: PlayerContext, qqRaw: any): { ok: boolean; message?: string; state?: any; qq?: string } {
  const qq = String(qqRaw || "").trim();
  if (!qq || qq.includes("/") || qq.includes("\\") || qq.includes("..")) {
    return { ok: false, message: "QQ 号不合法" };
  }
  const dir = qqDir(ctx, qq);
  if (!fs.existsSync(dir)) return { ok: false, message: "这个号的存档目录不存在（可能已经清掉了）" };
  const state = readJson(path.join(dir, "state.json"));
  if (!state) return { ok: false, message: "这号没有 state.json，没什么可改的" };
  if (busyOf(ctx, state)) return { ok: false, message: busyMessage(ctx, state), state };
  return { ok: true, state, qq };
}

function after(ctx: PlayerContext, qq: string): void {
  try { ctx.onChanged?.(qq); } catch { /* 引擎侧丢会话失败不影响文件结果 */ }
}

export function restartPlayer(ctx: PlayerContext, qqRaw: any): any {
  const checked = guard(ctx, qqRaw);
  if (!checked.ok) return checked;
  const qq = checked.qq!;
  const state = checked.state;
  const ref = state.scriptId || state.theme;
  const found = scriptOf(ctx, ref);
  if (!found) return { ok: false, message: "这局对应的剧本在索引里找不到了，只能放弃或删除。" };
  const theme = themeOf(ctx, found.script);
  if (!theme || !theme.start) return { ok: false, message: "剧本文件读不到或没有 start，不能重开。" };
  if (!(theme.nodes || {})[theme.start]) return { ok: false, message: `剧本的 start 节点 ${theme.start} 不存在，先修剧本。` };

  const backups = backupPlayer(ctx, qq);
  const initial = theme.initial || {};
  const next: any = {
    ...state,
    theme: String(found.script.id),
    scriptId: String(found.script.id),
    scriptPath: found.script.path,
    scriptVersion: scriptVersion(ctx, found.script),
    themeGroup: `${found.group.category}/${found.group.name}`,
    themeTitle: String(found.script.title || theme.title || found.script.id),
    node: String(theme.start),
    flags: [],
    body: {
      stamina: Number(initial.stamina ?? 70),
      load: Number(initial.load ?? 0),
      wounds: Array.isArray(initial.wounds) ? [...initial.wounds] : [],
    },
    status: "active",
    ending: null,
    awaiting: null,
    lastAction: null,
    endingArchived: false,
    adminEditedAt: nowIso(),
  };
  /* 半开放剧本：天数、阶段、世界状态、经历计数一起回到开局。 */
  const world = worldOf(theme);
  if (world) {
    Object.assign(next, initWorldState(theme));
    const start = (theme.nodes || {})[theme.start];
    if (start && typeof start.place === "string") next.place = start.place;
    next.endingText = "";
    next.endedBy = null;
  } else {
    for (const key of ["clockMin", "day", "hour", "stage", "place", "meters", "counters",
      "zones", "notes", "tickDone", "beatsDone", "recentEvents", "doneEvents", "nudgedDay",
      "lootMarks"]) {
      delete next[key];
    }
  }
  writeJsonAtomic(path.join(qqDir(ctx, qq), "state.json"), next);
  after(ctx, qq);
  return {
    ok: true, backups,
    message: `已把 ${qq} 这一局拉回开局（${next.themeTitle} · 剧本 ${next.scriptId} · 节点 ${next.node}）` +
      (world ? `，世界钟回到第 ${next.day} 天（${next.stage}）` : "") +
      "，体力/伤口重置，档位和历史没动。",
  };
}

export function abandonPlayer(ctx: PlayerContext, qqRaw: any): any {
  const checked = guard(ctx, qqRaw);
  if (!checked.ok) return checked;
  const qq = checked.qq!;
  const state = checked.state;

  const backups = backupPlayer(ctx, qq);
  const record = archiveRecord(ctx, qq, state, "后台放弃");
  writeJsonAtomic(path.join(qqDir(ctx, qq), "state.json"), {
    theme: null, scriptId: null, scriptPath: null, scriptVersion: null,
    themeGroup: null, themeTitle: null, node: null, seed: null,
    flags: [], body: {}, status: "abandoned", ending: null, awaiting: null,
    lastActiveAt: state.lastActiveAt || nowIso(),
    activeSlotId: state.activeSlotId ?? null, endingArchived: false,
    adminEditedAt: nowIso(), abandonedFrom: record.summary,
  });
  after(ctx, qq);
  return {
    ok: true, backups, archived: record,
    message: `已放弃 ${qq} 这一局，归档里留了一句：${record.summary}。档位和抽签历史还留着，他下次来是新的一局。`,
  };
}

export function deletePlayer(ctx: PlayerContext, qqRaw: any): any {
  const checked = guard(ctx, qqRaw);
  if (!checked.ok) return checked;
  const qq = checked.qq!;
  const state = checked.state;

  const backups = backupPlayer(ctx, qq);
  const record = archiveRecord(ctx, qq, state, "后台删除");
  fs.rmSync(qqDir(ctx, qq), { recursive: true, force: true });
  after(ctx, qq);
  return {
    ok: true, backups, archived: record,
    message: `已删掉 ${qq} 的存档目录，归档里留了一句：${record.summary}`,
  };
}
