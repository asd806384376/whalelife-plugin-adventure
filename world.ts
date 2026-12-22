/* 世界时间与阶段推进（半开放生存）。
 *
 * 只在 story.json 里写了 world 段时生效；没写的老剧本照旧按节点链走，行为一点不变。
 *
 * 约定：
 *  - 世界钟的最小刻度是「1 小时」，也是「一回合」。动作标 time（小时，可小数），
 *    攒满 1 小时走一格，走一格就按当前阶段的 tick 规则改世界状态。
 *  - 阶段按天数推进（fromDay 起），不靠走完某条节点链。
 *  - 世界状态（水位/气温/物资/救援）每次变化都要在正文里说一句，不偷偷改数。
 *  - 结局由「经历条件」判，不靠走到最后：条件不满足就不给结局。
 */

export type Json = Record<string, any>;

export const POOL_CLASSES = ["search", "survivor", "special"] as const;
export type PoolClass = (typeof POOL_CLASSES)[number];

export const POOL_LABEL: Record<string, string> = {
  search: "搜刮", survivor: "幸存者", special: "特殊遭遇",
};

/* 引擎里真实存在的计数项。结局条件只能引用这些（zones / flags 是集合）。 */
export const COUNTERS: Record<string, string> = {
  rescued: "救下的人",
  met: "遇上的人",
  looted: "搜刮次数",
  clues: "关键线索",
  danger: "险情",
};
export const COUNTER_KEYS = Object.keys(COUNTERS);
export const SET_KEYS = ["zones", "flags"];
export const REQUIRE_KEYS = [...COUNTER_KEYS, ...SET_KEYS];

const MINUTES_PER_DAY = 24 * 60;
/* 一次动作最多推两天，防止剧本写错把世界钟推飞。 */
const MAX_HOURS = 48;

function isObj(v: any): boolean {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function num(v: any, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function worldOf(theme: any): Json | null {
  const w = theme?.world;
  if (!isObj(w)) return null;
  if (!Array.isArray(w.stages) || !w.stages.length) return null;
  return w;
}

export function meterDefs(world: Json): Json {
  return isObj(world?.meters) ? world.meters : {};
}

export function meterStart(world: Json): Json {
  const out: Json = {};
  for (const [key, def] of Object.entries(meterDefs(world))) {
    out[key] = num((def as Json)?.start, 0);
  }
  return out;
}

/* ---------- 世界钟 ---------- */

export function clockMinOf(day: number, hour: number): number {
  return Math.round((Math.max(1, day) - 1) * MINUTES_PER_DAY + hour * 60);
}

export function dayOf(clockMin: number): number {
  return Math.floor(Math.max(0, Math.round(clockMin)) / MINUTES_PER_DAY) + 1;
}

export function hourOf(clockMin: number): number {
  const rem = Math.max(0, Math.round(clockMin)) % MINUTES_PER_DAY;
  return Math.round((rem / 60) * 100) / 100;
}

export function startClockMin(world: Json): number {
  const clock = isObj(world.clock) ? world.clock : {};
  const day = Math.max(1, Math.floor(num(clock.startDay, 1)));
  const hour = Math.min(23.99, Math.max(0, num(clock.startHour, 0)));
  return clockMinOf(day, hour);
}

/* 「第 2 天 06:30」 */
export function stampOf(clockMin: number): string {
  const total = Math.max(0, Math.round(clockMin));
  const day = Math.floor(total / MINUTES_PER_DAY) + 1;
  const rem = total % MINUTES_PER_DAY;
  const hh = Math.floor(rem / 60);
  const mm = rem % 60;
  return `第 ${day} 天 ${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

export function hoursText(hours: number): string {
  const n = Number(hours);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1) return `${Math.round(n * 60)} 分钟`;
  return Number(n.toFixed(1)) === Math.round(n) ? `${Math.round(n)} 小时` : `${Number(n.toFixed(1))} 小时`;
}

/* ---------- 阶段表 ---------- */

export function stagesOf(world: Json): Json[] {
  return (Array.isArray(world?.stages) ? world.stages : [])
    .filter((s: any) => isObj(s) && String(s.id || "").trim())
    .slice()
    .sort((a: Json, b: Json) => num(a.fromDay, 1) - num(b.fromDay, 1));
}

export function stageOfDay(world: Json, day: number): Json | null {
  const stages = stagesOf(world);
  if (!stages.length) return null;
  let hit = stages[0];
  for (const stage of stages) {
    if (num(stage.fromDay, 1) <= day) hit = stage;
  }
  return hit;
}

export function stageOf(world: Json, clockMin: number): Json | null {
  return stageOfDay(world, dayOf(clockMin));
}

export function stageLabel(stage: Json | null): string {
  if (!stage) return "无阶段";
  return String(stage.name || stage.id || "无阶段");
}

/* 阶段起点：第一段从开局时刻算起，后面的段从当天 00:00 算起。 */
function stageBaseMin(world: Json, stage: Json): number {
  const stages = stagesOf(world);
  const fromDay = num(stage.fromDay, 1);
  const base = clockMinOf(fromDay, 0);
  return stage === stages[0] ? Math.max(base, startClockMin(world)) : base;
}

export function nextStageStartMin(world: Json, stage: Json): number {
  const stages = stagesOf(world);
  const at = stages.findIndex((s: Json) => String(s.id) === String(stage.id));
  const next = at >= 0 ? stages[at + 1] : null;
  return next ? clockMinOf(num(next.fromDay, 1), 0) : Number.POSITIVE_INFINITY;
}

/* ---------- 世界状态 ---------- */

export function initWorldState(theme: Json): Json {
  const world = worldOf(theme)!;
  const clockMin = startClockMin(world);
  const stage = stageOf(world, clockMin);
  return {
    clockMin,
    day: dayOf(clockMin),
    hour: hourOf(clockMin),
    stage: String(stage?.id || ""),
    place: String(isObj(world) ? world.startPlace || "" : ""),
    meters: meterStart(world),
    counters: {},
    zones: [],
    notes: [],
    tickDone: {},
    beatsDone: [],
    doneEvents: [],
    lootMarks: {},
    endedBy: null,
  };
}

/* 老档 / 中途加 world 段：缺哪项补哪项，已有的不动。 */
export function ensureWorldState(theme: Json, s: Json): boolean {
  const world = worldOf(theme);
  if (!world) return false;
  const init = initWorldState(theme);
  let changed = false;
  const fill = (key: string, value: any, check: (v: any) => boolean) => {
    if (check(s[key])) return;
    s[key] = value;
    changed = true;
  };
  fill("clockMin", init.clockMin, (v) => v !== null && v !== undefined && Number.isFinite(Number(v)));
  fill("meters", init.meters, isObj);
  fill("counters", init.counters, isObj);
  fill("zones", init.zones, Array.isArray);
  fill("notes", init.notes, Array.isArray);
  fill("tickDone", init.tickDone, isObj);
  fill("beatsDone", init.beatsDone, Array.isArray);
  fill("doneEvents", init.doneEvents, Array.isArray);
  fill("place", init.place, (v) => typeof v === "string");
  // 新世界状态有了没写进档里的项，补一次默认值。
  for (const key of Object.keys(meterDefs(world))) {
    if (!Number.isFinite(Number(s.meters[key]))) { s.meters[key] = num(meterDefs(world)[key]?.start, 0); changed = true; }
  }
  s.day = dayOf(Number(s.clockMin));
  s.hour = hourOf(Number(s.clockMin));
  s.stage = String(stageOf(world, Number(s.clockMin))?.id || s.stage || "");
  return changed;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function clampMeter(world: Json, key: string, value: number): number {
  const def = meterDefs(world)[key];
  const min = num(def?.min, -Infinity);
  const max = num(def?.max, Infinity);
  return round2(Math.min(max, Math.max(min, value)));
}

export function meterValue(world: Json, key: string, value: number): string {
  const def = meterDefs(world)[key] || {};
  const unit = String(def.unit || "");
  const rounded = Number(Number(value).toFixed(2));
  const needSpace = /[\u4e00-\u9fa5]/.test(unit);
  return unit ? `${rounded}${needSpace ? " " : ""}${unit}` : String(rounded);
}

/* 一行世界状态：第 2 天 06:30 · 暴雨洪水｜水位 2 · 气温 12℃ · 物资紧张 3 · 救援 1 */
export function worldLine(world: Json, s: Json): string {
  const stage = stageOf(world, Number(s.clockMin));
  const bits: string[] = [];
  for (const key of Object.keys(meterDefs(world))) {
    const def = meterDefs(world)[key];
    const label = String(def?.label || key);
    bits.push(`${label} ${meterValue(world, key, num(s?.meters?.[key], 0))}`);
  }
  return `【${stampOf(num(s.clockMin))} · ${stageLabel(stage)}${bits.length ? `｜${bits.join(" · ")}` : ""}】`;
}

/* 世界状态明细（「世界状态」指令用）：差多少、压力是什么、还剩哪些收尾条件。 */
export function worldReport(theme: Json, s: Json, endingLines: string[] = []): string {
  const world = worldOf(theme);
  if (!world) return "这条线没有世界钟（不是半开放剧本）。";
  const stage = stageOf(world, Number(s.clockMin));
  const lines = [worldLine(world, s)];
  lines.push(`阶段：${stageLabel(stage)}${stage?.pressure ? ` · ${stage.pressure}` : ""}`);
  const stageList = stagesOf(world).map((st: Json) => {
    const from = num(st.fromDay, 1);
    return `${st.name || st.id}（第 ${from} 天起）`;
  });
  lines.push(`阶段表：${stageList.join(" → ")}`);
  const cs = s.counters || {};
  const cparts = COUNTER_KEYS.filter((k) => Number(cs[k] || 0) > 0)
    .map((k) => `${COUNTERS[k]} ${cs[k]}`);
  lines.push(`经历：${cparts.join(" · ") || "还没攒下"}` +
    `｜进过的地界 ${(s.zones || []).length ? (s.zones || []).join("、") : "无"}`);
  if (endingLines.length) lines.push(`收尾条件：\n${endingLines.map((x) => "· " + x).join("\n")}`);
  if ((s.notes || []).length) lines.push(`世界近况：\n${(s.notes || []).slice(-4).map((x: string) => "· " + x).join("\n")}`);
  return lines.join("\n");
}

/* 事件 / 选项直接改世界状态（决堤抬高水位、下雪压气温），改完要报出来。 */
export function applyMeters(world: Json, s: Json, deltas: any, out: string[] = []): void {
  if (!isObj(deltas)) return;
  s.meters = isObj(s.meters) ? s.meters : {};
  for (const [key, delta] of Object.entries(deltas)) {
    if (!meterDefs(world)[key]) continue;
    const before = num(s.meters[key], 0);
    const after = clampMeter(world, key, before + num(delta, 0));
    if (Math.abs(after - before) < 0.001) continue;
    s.meters[key] = after;
    out.push(`${String(meterDefs(world)[key]?.label || key)} ${meterValue(world, key, before)} → ${meterValue(world, key, after)}`);
  }
}

/* ---------- 推进世界钟 ---------- */

type AdvanceResult = { hours: number; pieces: string[] };

/* 用一套和引擎一致的 xorshift 抽事件；种子照旧存在档里，读档能复现。 */
function nextSeed(state: number): number {
  let s = (Number(state) >>> 0) || 0x9e3779b9;
  s = (s ^ ((s << 13) >>> 0)) >>> 0;
  s = (s ^ (s >>> 17)) >>> 0;
  s = (s ^ ((s << 5) >>> 0)) >>> 0;
  return s >>> 0;
}

export function drawFrom<T>(items: T[], seed: number): { pick: T | null; seed: number } {
  if (!items.length) return { pick: null, seed };
  const next = nextSeed(seed);
  return { pick: items[next % items.length], seed: next };
}

/* 「当前阶段 × 当前地点」这类事件还剩哪些能演。
 * 抽取和选项生成共用这一份判断——选项留在原地、点下去却抽空，是最容易让玩家以为卡死的坑。 */
export function drawableEvents(world: Json, s: Json, cls: string, place: string): string[] {
  const stage = stageOf(world, Number(s.clockMin));
  const table = isObj(world.events) ? world.events : {};
  const pool: string[] = Array.isArray(stage?.pools?.[cls]) ? stage.pools[cls].map(String) : [];
  if (!pool.length) return [];
  const anywhere = (id: string) => {
    const ev = table[id];
    if (!isObj(ev)) return false;
    return !Array.isArray(ev.where) || !ev.where.length;
  };
  const here = (id: string) => {
    const ev = table[id];
    if (!isObj(ev)) return false;
    if (anywhere(id)) return true;
    return (ev.where || []).map(String).includes(place);
  };
  /* 演过一次的事（once: true）永久摘掉：救过的人不会再被压在同一块板子下面。 */
  const done = new Set((Array.isArray(s.doneEvents) ? s.doneEvents : []).map(String));
  return pool.filter(here).filter((id) => isObj(table[id])).filter((id) => !done.has(id));
}

/* 事件池抽取：只从「当前阶段 × 当前地点」里拿，结构上抽不到别的阶段。
 * 最近演过的几条先避让，避不开就允许重复。 */
export function drawEvent(
  world: Json, s: Json, cls: string, place: string,
): { event: Json | null; id: string; seed: number; reason?: string } {
  const stage = stageOf(world, Number(s.clockMin));
  const table = isObj(world.events) ? world.events : {};
  const pool: string[] = Array.isArray(stage?.pools?.[cls]) ? stage.pools[cls].map(String) : [];
  if (!pool.length) return { event: null, id: "", seed: num(s.seed), reason: "这个阶段没有这类事件" };
  let candidates = drawableEvents(world, s, cls, place);
  if (!candidates.length) {
    return { event: null, id: "", seed: num(s.seed), reason: "这一带这类事都经历过了" };
  }
  const recent = new Set((Array.isArray(s.recentEvents) ? s.recentEvents : []).map(String));
  const fresh = candidates.filter((id) => !recent.has(id));
  if (fresh.length) candidates = fresh;
  const { pick, seed } = drawFrom(candidates, num(s.seed));
  return { event: pick ? table[pick] : null, id: pick ? String(pick) : "", seed };
}

/* 真正推进：分段处理（跨阶段时按段算 tick），返回正文里要说的那几句。 */
export function advanceWorld(theme: Json, s: Json, hours: number): AdvanceResult {
  const world = worldOf(theme);
  if (!world) return { hours: 0, pieces: [] };
  const cost = Math.min(MAX_HOURS, Math.max(0, num(hours, 0)));
  if (cost <= 0) return { hours: 0, pieces: [] };
  const from = Math.max(0, Math.round(num(s.clockMin)));
  const to = from + Math.round(cost * 60);
  const before: Json = { ...(isObj(s.meters) ? s.meters : {}) };
  const prevStage = String(s.stage || stageOf(world, from)?.id || "");
  const beats: string[] = [];
  const stageChanges: string[] = [];

  let cur = from;
  let guard = 0;
  while (cur < to && guard++ < 64) {
    const stage = stageOf(world, cur);
    if (!stage) break;
    const end = Math.min(to, nextStageStartMin(world, stage));
    if (end <= cur) break;
    applyTicks(world, s, stage, cur, end);
    fireBeats(world, s, stage, cur, end, beats);
    cur = end;
  }
  s.clockMin = to;
  s.day = dayOf(to);
  s.hour = hourOf(to);
  const stageNow = stageOf(world, to);
  if (stageNow && String(stageNow.id) !== prevStage) {
    stageChanges.push(`进入「${stageLabel(stageNow)}」${stageNow.pressure ? `：${stageNow.pressure}` : ""}`);
  }
  s.stage = String(stageNow?.id || s.stage || "");

  const changes: string[] = [];
  for (const key of Object.keys(meterDefs(world))) {
    const oldV = num(before[key], 0);
    const newV = num(s.meters?.[key], 0);
    if (Math.abs(newV - oldV) < 0.001) continue;
    changes.push(`${String(meterDefs(world)[key]?.label || key)} ${meterValue(world, key, oldV)} → ${meterValue(world, key, newV)}`);
  }

  const pieces: string[] = [];
  const head = `【世界钟】过了 ${hoursText(cost)}，到${stampOf(to)}（${stageLabel(stageNow)}）。`;
  const tail = changes.length ? changes.join("；") + "。" : "";
  pieces.push([head, tail].filter(Boolean).join(" "));
  // 先报这一段里发生的事（属于原来的阶段），再说换阶段。
  for (const line of beats) pieces.push(`【世界】${line}`);
  for (const line of stageChanges) pieces.push(`【阶段】${line}`);
  const notes = (s.notes as string[]) || (s.notes = []);
  for (const line of beats) notes.push(`${stampOf(to)} ${line}`);
  while (notes.length > 8) notes.shift();
  return { hours: cost, pieces };
}

function applyTicks(world: Json, s: Json, stage: Json, from: number, to: number): void {
  const tick = isObj(stage.tick) ? stage.tick : null;
  if (!tick) return;
  const every = Math.max(1, Math.round(num(tick.everyHours, 6)));
  const span = every * 60;
  const base = stageBaseMin(world, stage);
  const doneBefore = Math.max(0, Math.floor(num(s.tickDone?.[stage.id], 0)));
  const doneNow = Math.max(0, Math.floor((to - base) / span));
  const delta = doneNow - doneBefore;
  if (!Number.isFinite(delta)) return;
  s.tickDone = isObj(s.tickDone) ? s.tickDone : {};
  if (delta <= 0) { s.tickDone[stage.id] = Math.max(doneNow, doneBefore); return; }
  s.meters = isObj(s.meters) ? s.meters : {};
  for (const [key, def] of Object.entries(stage.tick.meters || {})) {
    const step = num((def as any), 0);
    if (!step) continue;
    const oldV = num(s.meters[key], 0);
    s.meters[key] = clampMeter(world, key, oldV + step * Math.min(delta, 32));
  }
  s.tickDone[stage.id] = doneNow;
}

function fireBeats(world: Json, s: Json, stage: Json, from: number, to: number, out: string[]): void {
  const done = new Set((Array.isArray(s.beatsDone) ? s.beatsDone : []).map(String));
  for (const beat of Array.isArray(stage.beats) ? stage.beats : []) {
    if (!isObj(beat)) continue;
    const at = clockMinOf(num(beat.day, num(stage.fromDay, 1)), num(beat.hour, 0));
    if (!(at > from && at <= to)) continue;
    const key = `${stage.id}@${num(beat.day, 1)}:${num(beat.hour, 0)}`;
    if (done.has(key)) continue;
    done.add(key);
    (s.beatsDone as string[]).push(key);
    if (isObj(beat.meters)) {
      s.meters = isObj(s.meters) ? s.meters : {};
      for (const [key2, delta] of Object.entries(beat.meters)) {
        s.meters[key2] = clampMeter(world, key2, num(s.meters[key2], 0) + num(delta, 0));
      }
    }
    const text = String(beat.text || "").trim();
    if (text) out.push(text);
  }
}

/* ---------- 同一地点反复搜刮 ---------- */

/* 一处只能隔一回合翻一次：一次搜刮本身就占 0.5–1 回合，所以「隔一回合」按
 * 动作结束之后的世界钟算——记账记的是这一趟走完的那一刻。翻完这一处就把
 * 「翻…」选项收起来，世界钟再往前走过一回合才重新摆出来。 */
export const LOOT_WINDOW_HOURS = 1;

export function lootMarksOf(s: Json): Json {
  if (!isObj(s.lootMarks)) s.lootMarks = {};
  return s.lootMarks;
}

/* 这一处现在的账：翻过几遍、翻空没有、还要等多久才重新摆出来（分钟）。 */
export function lootStateAt(s: Json, spot: string): { total: number; dry: boolean; waitMin: number } {
  const marks = lootMarksOf(s);
  const row = isObj(marks[spot]) ? marks[spot] : null;
  const clock = num(s.clockMin, 0);
  const total = row ? Math.max(0, Math.floor(num(row.total, 0))) : 0;
  const dry = !!row && row.dry === true;
  const spent = row ? clock - num(row.at, clock) : LOOT_WINDOW_HOURS * 60;
  const waitMin = dry ? 0 : Math.max(0, LOOT_WINDOW_HOURS * 60 - spent);
  return { total, dry, waitMin };
}

/* 记一笔：这一处在「这一趟走完之后」的那个时刻被翻过一遍。
 * dry 一旦为真就一直留着——翻空的地方不会自己长出东西来。 */
export function markLoot(s: Json, spot: string, total: number, hours = 0, dry = false): void {
  const marks = lootMarksOf(s);
  const prev = isObj(marks[spot]) ? marks[spot] : {};
  marks[spot] = {
    at: num(s.clockMin, 0) + Math.max(0, num(hours, 0)) * 60,
    total: Math.max(0, Math.floor(num(total, 0))),
    dry: dry || prev.dry === true,
  };
}

/* 本遍要往下压几档：第 1 遍满档，第 2 遍压一档……压到最底档就是「翻空」。
 * 换句话说，同一处翻得越多越差，账一直记着，隔多久回来都一样。 */
export function lootShift(total: number, bands: number): number {
  const bottom = Math.max(0, Math.floor(bands) - 1);
  if (!bottom) return 0;
  return Math.min(bottom, Math.max(0, Math.floor(num(total, 1)) - 1));
}

/* 正文里那一句提示：为什么这次掏得比上次少。 */
export function lootShiftText(total: number, shift: number): string {
  if (shift <= 0) return "";
  const n = Math.max(2, Math.floor(num(total, 2)));
  if (shift >= 2) return `同一处翻到第 ${n} 遍，能搬的早被搬空了。`;
  return `同一处翻第 ${n} 遍，柜子深处早被人挑过一轮。`;
}

/* ---------- 计数与结局 ---------- */

export function addCounters(s: Json, counters: Json | undefined, out: string[] = []): void {
  if (!isObj(counters)) return;
  s.counters = isObj(s.counters) ? s.counters : {};
  for (const [key, delta] of Object.entries(counters)) {
    const n = num(delta, 0);
    if (!n) continue;
    const before = num(s.counters[key], 0);
    s.counters[key] = before + n;
    const label = COUNTERS[key] || key;
    out.push(`${label} ${n > 0 ? "+" : ""}${n}（现为 ${s.counters[key]}）`);
  }
}

export function addZone(s: Json, zone: any, out: string[] = []): void {
  const id = String(zone || "").trim();
  if (!id) return;
  s.zones = Array.isArray(s.zones) ? s.zones : [];
  if (!s.zones.includes(id)) {
    s.zones.push(id);
    out.push(`记下了：进过 ${id}`);
  }
}

function reqOk(key: string, spec: any, s: Json): boolean {
  if (key === "zones" || key === "flags") {
    const hay: string[] = Array.isArray(s[key]) ? s[key].map(String) : [];
    if (isObj(spec)) {
      if (spec.has !== undefined && !hay.includes(String(spec.has))) return false;
      if (spec.count !== undefined && hay.length < num(spec.count)) return false;
      return true;
    }
    return hay.includes(String(spec));
  }
  const have = num((s.counters || {})[key], 0);
  if (isObj(spec)) {
    if (spec.gte !== undefined && !(have >= num(spec.gte))) return false;
    if (spec.lte !== undefined && !(have <= num(spec.lte))) return false;
    if (spec.eq !== undefined && have !== num(spec.eq)) return false;
    return true;
  }
  return have >= num(spec, 1);
}

export function satisfy(require: any, s: Json): boolean {
  if (!isObj(require)) return true;
  for (const [key, spec] of Object.entries(require)) {
    if (!reqOk(key, spec, s)) return false;
  }
  return true;
}

export function endingsOf(world: Json): Json[] {
  return (Array.isArray(world.endings) ? world.endings : [])
    .filter((e: any) => isObj(e) && String(e.id || "").trim())
    .slice()
    .sort((a: Json, b: Json) => num(b.priority, 0) - num(a.priority, 0));
}

/* 到了 afterDay 且条件都满足才给结局；一条都不满足就返回 null，绝不硬给。 */
export function resolveEnding(theme: Json, s: Json): Json | null {
  const world = worldOf(theme);
  if (!world) return null;
  const day = dayOf(num(s.clockMin));
  for (const ending of endingsOf(world)) {
    const afterDay = Math.max(1, Math.round(num(ending.afterDay, num(world.endAfterDay, 3))));
    if (day < afterDay) continue;
    if (!satisfy(ending.require, s)) continue;
    return ending;
  }
  return null;
}

/* 结局条件差在哪：给「世界状态」和到点提示用。 */
export function endingProgress(theme: Json, s: Json): string[] {
  const world = worldOf(theme);
  if (!world) return [];
  const lines: string[] = [];
  for (const ending of endingsOf(world)) {
    const afterDay = Math.max(1, Math.round(num(ending.afterDay, num(world.endAfterDay, 3))));
    const parts: string[] = [];
    const require = isObj(ending.require) ? ending.require : {};
    for (const [key, spec] of Object.entries(require)) {
      if (key === "zones") {
        const has = isObj(spec) ? String(spec.has ?? "") : String(spec);
        const ok = (s.zones || []).includes(has);
        parts.push(`${ok ? "✓" : "✗"} 进过 ${has}`);
      } else if (key === "flags") {
        const has = isObj(spec) ? String(spec.has ?? "") : String(spec);
        const ok = (s.flags || []).includes(has);
        parts.push(`${ok ? "✓" : "✗"} ${has}`);
      } else {
        const need = isObj(spec) ? num(spec.gte ?? spec.eq, 1) : num(spec, 1);
        const have = num((s.counters || {})[key], 0);
        parts.push(`${have >= need ? "✓" : "✗"} ${COUNTERS[key] || key} ${have}/${need}`);
      }
    }
    const gate = dayOf(num(s.clockMin)) < afterDay ? `（第 ${afterDay} 天起可收尾）` : "";
    lines.push(`${ending.name || ending.id}${gate}：${parts.join("、")}`);
  }
  return lines;
}

export function poolChoices(world: Json, clockMin: number): Json[] {
  const stage = stageOf(world, clockMin);
  const pools = isObj(stage?.pools) ? stage!.pools : {};
  const out: Json[] = [];
  for (const cls of POOL_CLASSES) {
    const list = Array.isArray(pools[cls]) ? pools[cls] : [];
    out.push({ class: cls, label: POOL_LABEL[cls], size: list.length });
  }
  return out;
}
