/* 剧本校验器：cli --check 与后台面板共用。
 * 输出带行号与字段路径的问题，方便面板直接定位。
 */
import fs from "node:fs";
import path from "node:path";
import {
  LORE_KINDS, normalizeRel, storyRel, loreRel, manifestRel, parseRef,
} from "./scriptfiles.ts";
import { buildManifest, writeManifest, readManifest, manifestDrift } from "./manifest.ts";
import { POOL_CLASSES, POOL_LABEL, COUNTER_KEYS, REQUIRE_KEYS, SET_KEYS } from "./world.ts";

export type Problem = {
  line: number;
  field: string;
  message: string;
  scriptId?: string;
};

export type Validation = {
  ok: boolean;
  problems: Problem[];
};

const ATTRS = new Set(["move", "climb", "stealth", "fight", "strength", "flee", "will", "perception"]);
const TIERS = ["great", "pass", "partial", "fail"];
/* --verify 自查：固定模板句一律不许出现（写在任何节点的正文/选项里都算）。 */
const TEMPLATE_PHRASES = ["·另一侧", "沿主通道调查现场", "整理现有线索，前往最后现场", "你选择了更谨慎的办法"];

type Frame = { kind: "obj" | "arr"; path: string; index: number };

/* 扫描 JSON 源码，记录每个字段路径第一次出现的行号。 */
export function jsonLineMap(text: string): Map<string, number> {
  const map = new Map<string, number>();
  let i = 0;
  let line = 1;
  const n = text.length;
  const stack: Frame[] = [];

  const joinKey = (parent: string, key: string): string => {
    const safe = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key);
    const seg = safe ? key : `["${key.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`;
    return parent ? `${parent}${seg.startsWith("[") ? "" : "."}${seg}` : seg;
  };
  const skipWs = () => {
    while (i < n && /\s/.test(text[i])) {
      if (text[i] === "\n") line++;
      i++;
    }
  };
  const readString = (): string => {
    const start = i + 1;
    i++;
    let out = "";
    while (i < n) {
      const ch = text[i];
      if (ch === "\\") {
        i++;
        if (i < n) { out += text[i]; i++; }
        continue;
      }
      if (ch === '"') { i++; break; }
      out += ch;
      i++;
    }
    return out;
  };
  const readScalar = () => {
    while (i < n && text[i] !== "," && text[i] !== "}" && text[i] !== "]") {
      if (text[i] === "\n") line++;
      i++;
    }
  };

  while (i < n) {
    skipWs();
    if (i >= n) break;
    const ch = text[i];
    const top = stack[stack.length - 1];

    if (ch === "{" || ch === "[") {
      let p = top ? top.path : "";
      if (top?.kind === "arr") {
        p = `${top.path}[${top.index++}]`;
        map.set(p, line);
      }
      i++;
      stack.push({ kind: ch === "{" ? "obj" : "arr", path: p, index: 0 });
      continue;
    }
    if (ch === "}" || ch === "]" || ch === "," || ch === ":") {
      if (ch === "}" || ch === "]") stack.pop();
      i++;
      continue;
    }
    if (top?.kind === "arr") {
      const p = `${top.path}[${top.index++}]`;
      map.set(p, line);
    }
    if (ch === '"') {
      const value = readString();
      let j = i;
      while (j < n && /\s/.test(text[j])) j++;
      if (top?.kind === "obj" && text[j] === ":") {
        const p = joinKey(top.path, value);
        map.set(p, line);
        i = j + 1;
        skipWs();
        map.set(p, line);
        if (text[i] === "{" || text[i] === "[") {
          const kind = text[i] === "{" ? "obj" : "arr";
          i++;
          stack.push({ kind, path: p, index: 0 });
        } else {
          readScalar();
        }
      }
      continue;
    }
    readScalar();
  }
  return map;
}

function syntaxLine(text: string, message: string): number {
  const m = message.match(/line (\d+)/i) || message.match(/位置 (\d+)/);
  if (m) return Math.max(1, Number(m[1]));
  const pos = message.match(/position (\d+)/i);
  if (pos) {
    const before = text.slice(0, Number(pos[1]));
    return before.split("\n").length;
  }
  return 1;
}

function isObj(v: any): boolean {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function targetsOf(choice: any): { to: string; field: string }[] {
  const out: { to: string; field: string }[] = [];
  if (!isObj(choice)) return out;
  if (typeof choice.to === "string" && choice.to) out.push({ to: choice.to, field: "to" });
  for (const [spec, prefix] of [[choice.check, "check"], [choice.gamble, "gamble"]] as any[]) {
    if (!isObj(spec)) continue;
    for (const [tier, value] of Object.entries(spec.outcomes || {}) as [string, any][]) {
      if (isObj(value) && typeof value.to === "string" && value.to) {
        out.push({ to: value.to, field: `${prefix}.outcomes["${tier}"].to` });
      }
    }
    for (const key of ["to", "failTo"]) {
      if (typeof spec[key] === "string" && spec[key]) out.push({ to: spec[key], field: `${prefix}.${key}` });
    }
    if (spec.fallOnFail && typeof spec.fallTo === "string" && spec.fallTo) {
      out.push({ to: spec.fallTo, field: `${prefix}.fallTo` });
    }
    for (const side of ["good", "bad"]) {
      const t = isObj(spec[side]) ? spec[side].to : null;
      if (typeof t === "string" && t) out.push({ to: t, field: `${prefix}.${side}.to` });
    }
  }
  return out;
}

/* 校验一份剧本原文；draft 题材只查语法与已写内容的引用，不要求结局。
 * scriptId 来自索引；报错会带上它，同一小分类下有多份时也能分清是哪份。
 * loreIds 是设定文件里的 id 集合：给了就校验 cast / lookup 指向，不给只校验写法。 */
export function validateThemeText(
  text: string,
  opts: { draft?: boolean; scriptId?: string; loreIds?: Record<string, Set<string>>; verify?: boolean; rel?: string } = {},
): Validation {
  const problems: Problem[] = [];
  const lines = jsonLineMap(text);
  const normalize = (s: string) => s.replace(/\["([A-Za-z_$][A-Za-z0-9_$]*)"\]/g, ".$1");
  const lineOf = (field: string): number => {
    const key = normalize(field);
    if (lines.has(key)) return lines.get(key)!;
    const cut = key.lastIndexOf(".");
    const parent = cut >= 0 ? key.slice(0, cut) : "";
    return lines.has(parent) ? lines.get(parent)! : 1;
  };
  const add = (field: string, message: string) =>
    problems.push({ line: lineOf(field), field, message, scriptId: opts.scriptId });

  let theme: any;
  try {
    theme = JSON.parse(text);
  } catch (error: any) {
    return {
      ok: false,
      problems: [{
        line: syntaxLine(text, String(error?.message || error)),
        field: "(JSON 语法)",
        message: String(error?.message || error),
        scriptId: opts.scriptId,
      }],
    };
  }
  if (!isObj(theme)) {
    return {
      ok: false,
      problems: [{ line: 1, field: "(根节点)", message: "剧本根节点必须是对象", scriptId: opts.scriptId }],
    };
  }

  const sid = String(opts.scriptId || theme.id || "").trim();
  const withSid = (p: Problem): Problem => ({ ...p, scriptId: p.scriptId || sid || undefined });
  if (theme.body !== undefined && typeof theme.body !== "boolean") {
    add("body", "body 只能是 true 或 false（旧写法；新剧本请用 noHealthBar）");
  }
  if (theme.genre !== undefined && (typeof theme.genre !== "string" || !theme.genre.trim())) {
    add("genre", "genre 要写一个非空的分类名（新分类，别和现有分类重名）");
  }
  for (const key of ["oneLife", "noHealthBar"]) {
    if (theme[key] !== undefined && typeof theme[key] !== "boolean") {
      add(key, `${key} 只能是 true 或 false`);
    }
  }
  if (theme.deathEnding !== undefined && (typeof theme.deathEnding !== "string" || !theme.deathEnding.trim())) {
    add("deathEnding", "deathEnding 要写死亡结局节点的 id");
  }
  if (theme.id !== undefined && !/^[a-z0-9-]+$/.test(String(theme.id))) {
    add("id", "id 只能用小写字母、数字、连字符，不能有下划线");
  }
  if (opts.scriptId && theme.id !== undefined && String(theme.id) !== opts.scriptId) {
    add("id", `剧本里的 id（${theme.id}）和索引里的 id（${opts.scriptId}）不一致`);
  }
  const draft = opts.draft === true || theme.draft === true;
  /* 半开放剧本：故事里写了 world 段，玩法换成「世界钟 + 阶段 + 事件池 + 条件结局」。
   * 这种剧本不要求节点走到结局，改由 endings 表判。 */
  const worldMode = !draft && isObj(theme.world);
  const world: any = worldMode ? theme.world : null;
  const stageIds = new Set<string>();
  const meterKeys = new Set<string>(worldMode ? Object.keys(isObj(world.meters) ? world.meters : {}) : []);
  const locationIds = opts.loreIds?.locations || null;
  if (worldMode && Array.isArray(world.stages)) {
    for (const stage of world.stages) if (isObj(stage) && stage.id) stageIds.add(String(stage.id));
  }
  const badLocations = (id: any) => {
    if (!locationIds || !locationIds.size) return false;
    return !locationIds.has(String(id));
  };
  if ((typeof theme.start !== "string" || !theme.start.trim()) && !draft) {
    add("start", "缺 start：要写第一个节点的 key");
  }
  const nodes: Record<string, any> = isObj(theme.nodes) ? theme.nodes : {};
  if ((!isObj(theme.nodes) || Object.keys(nodes).length === 0) && !draft) {
    add("nodes", "nodes 必须是至少有一个节点的对象");
  }
  const items: Record<string, any> = isObj(theme.items) ? theme.items : {};
  const loot: Record<string, any> = isObj(theme.loot) ? theme.loot : {};
  const nodeIds = new Set(Object.keys(nodes));

  if (theme.start && !nodeIds.has(String(theme.start))) {
    add("start", `start 指向不存在的节点 ${theme.start}`);
  }

  const reverse = new Map<string, Set<string>>();
  const reachable = new Set<string>();
  const endings = new Set<string>();
  for (const id of nodeIds) reverse.set(id, new Set());
  const link = (from: string, to: string) => {
    if (!nodeIds.has(to)) return;
    reverse.get(from)!.add(to);
    reachable.add(to);
  };

  for (const [id, node] of Object.entries(nodes)) {
    const base = `nodes["${id}"]`;
    if (!isObj(node)) {
      add(base, "节点必须是对象");
      continue;
    }
    const hasText = (typeof node.text === "string" && node.text.trim()) ||
      (Array.isArray(node.text) && node.text.some((x: any) => String(x || "").trim()));
    if (!hasText) add(`${base}.text`, "节点没有 text");
    if (node.ending) {
      if (!String(node.ending).trim()) add(`${base}.ending`, "ending 名不能为空");
      endings.add(id);
    }
    if (node.death !== undefined && typeof node.death !== "boolean") {
      add(`${base}.death`, "death 只能是 true 或 false：标 true 表示这是死亡结局节点");
    }
    if (node.rescueOnHigh !== undefined) {
      const rr = node.rescueOnHigh;
      if (!isObj(rr)) add(`${base}.rescueOnHigh`, "rescueOnHigh 必须是对象，例如 {\"min\": 90, \"event\": \"rescued\"}");
      else {
        const min = Number(rr.min);
        if (!Number.isInteger(min) || min < 1 || min > 100) {
          add(`${base}.rescueOnHigh.min`, "min 是 D100 掷出值门槛，必须是 1-100 的整数");
        }
        const ev = String(rr.event || "").trim();
        if (!ev) add(`${base}.rescueOnHigh.event`, "event 要写救援事件节点的 id");
        else if (!nodeIds.has(ev)) add(`${base}.rescueOnHigh.event`, `指向不存在的节点 ${ev}`);
        else if (nodes[ev] && nodes[ev].ending) {
          add(`${base}.rescueOnHigh.event`, `救援节点 ${ev} 是结局节点：救援要跳去能继续玩的节点，不能是结局`);
        } else link(id, ev); // 救援跳转也是真实的边，救援节点不算孤岛
      }
    }
    if (node.onEnter !== undefined && !isObj(node.onEnter)) add(`${base}.onEnter`, "onEnter 必须是对象");
    /* 节点只写引用：cast 是人物 id，lookup 是 "类别:id"。设定原文一概不进来。 */
    for (const wrongKey of ["detail", "lore", "loreText", "profile"]) {
      if (node[wrongKey] !== undefined) {
        add(`${base}.${wrongKey}`,
          `节点里不许夹设定原文（${wrongKey}）；只写 cast / lookup 引用，正文留在 characters.json 这类文件里`);
      }
    }
    if (node.cast !== undefined) {
      if (!Array.isArray(node.cast)) {
        add(`${base}.cast`, `cast 必须是数组，写人物 id，例如 ["lin-yisheng"]`);
      } else {
        node.cast.forEach((v: any, ci: number) => {
          const value = typeof v === "string" ? v.trim() : "";
          if (!value) { add(`${base}.cast[${ci}]`, "cast 要写人物 id 字符串"); return; }
          if (!/^[a-z0-9-]+$/.test(value)) {
            add(`${base}.cast[${ci}]`,
              `cast 只写 id（小写字母、数字、连字符），不写名字；当前 ${value}。名字放 characters.json 的 name 里`);
            return;
          }
          const pool = opts.loreIds?.characters;
          if (pool && !pool.has(value)) {
            add(`${base}.cast[${ci}]`, `引用的 ${value} 在 characters.json 里没有这个 id`);
          }
        });
      }
    }
    if (node.lookup !== undefined) {
      if (!Array.isArray(node.lookup)) {
        add(`${base}.lookup`, `lookup 必须是数组，写 "类别:id"，例如 ["locations:chengnan-hospital"]`);
      } else {
        node.lookup.forEach((v: any, li: number) => {
          const ref = parseRef(v);
          if (!ref) {
            add(`${base}.lookup[${li}]`,
              `要写 "类别:id"，类别只能是 ${LORE_KINDS.join(" / ")}；当前 ${JSON.stringify(v)}`);
            return;
          }
          const pool = opts.loreIds?.[ref.kind];
          if (pool && !pool.has(ref.id)) {
            add(`${base}.lookup[${li}]`, `引用的 ${ref.id} 在 ${ref.kind}.json 里没有这个 id`);
          }
        });
      }
    }
    /* 节点写了 place，引擎就会把那处地点取出来——不管是不是半开放剧本，都得查存在性。 */
    if (node.place !== undefined) {
      const loc = typeof node.place === "string" ? node.place.trim() : "";
      if (!loc) add(`${base}.place`, "place 要写地点 id（locations.json 里的那个），例如 \"school\"");
      else if (badLocations(loc)) add(`${base}.place`, `地点 ${loc} 在 locations.json 里没有这个 id`);
    }
    if (worldMode) {
      if (node.textByStage !== undefined) {
        if (!isObj(node.textByStage)) add(`${base}.textByStage`, "textByStage 必须是对象，例如 {\"flood\": \"…\"}");
        else for (const key of Object.keys(node.textByStage)) {
          if (!stageIds.has(key)) add(`${base}.textByStage["${key}"]`, `没有这个阶段：${key}（阶段 id 见 world.stages）`);
          else if (!String(node.textByStage[key] || "").trim()) add(`${base}.textByStage["${key}"]`, "按阶段的正文不能为空");
        }
      }
      /* 搜刮的场景那句写在节点上：事件是按地点抽的，正文里没法知道玩家站在哪。 */
      const scene = typeof node.searchText === "string" ? node.searchText.trim() : "";
      const canSearch = Array.isArray(node.choices) &&
        node.choices.some((c: any) => isObj(c) && c.event === "search");
      if (node.searchText !== undefined && !scene) {
        add(`${base}.searchText`, "searchText 写空等于没写：要么删掉这个字段，要么写一句「眼前这一处是什么」");
      } else if (canSearch && !scene) {
        add(`${base}.searchText`, "这个节点能搜刮（选项里有 event: \"search\"），却没写 searchText；搜刮正文要按当前这一处起头，不写就只能拿事件里那句通用话，人在操场也会念「踩楼板上三楼」");
      } else if (scene.length > 120) {
        add(`${base}.searchText`, `searchText 控制在 120 字内（现在 ${scene.length} 字）：它是正文里的一句，不是设定`);
      }
      if (node.searchLoot !== undefined) {
        const table = String(node.searchLoot || "").trim();
        if (!table) add(`${base}.searchLoot`, "searchLoot 要写掉落表名（loot 里的 key），不能空着");
        else if (!loot[table]) add(`${base}.searchLoot`, `找不到掉落表 ${table}（loot 里没有这个 key）`);
      } else if (canSearch) {
        add(`${base}.searchLoot`, "这个节点能搜刮，却没写 searchLoot。搜刮表按「这一处有什么」写，让事件随机决定就会出现人在器材室、翻出食堂蒸箱");
      }
    }
    if (!(node.choices === undefined || Array.isArray(node.choices))) {
      add(`${base}.choices`, "choices 必须是数组");
      continue;
    }
    if (worldMode && Array.isArray(node.choices) && node.choices.length === 0 && !node.ending) {
      add(`${base}.choices`, "这个节点没有选项也没有 ending，玩家会卡死在这儿");
    }
    /* 选项全挂在事件池上：池子抽空后引擎会把它们收起来（否则就是点了没反应的死键），
       那时这个节点就一条路都不剩了。 */
    if (worldMode && !node.ending && Array.isArray(node.choices) && node.choices.length &&
        node.choices.every((c: any) => isObj(c) && c.event !== undefined)) {
      add(`${base}.choices`, "这个节点的选项全靠事件池。这一带的事演完之后选项会被收起来，玩家就卡在这儿了——至少留一条「走走 / 歇一歇 / 判定」这种不靠池子的");
    }
    if (node.ending && Array.isArray(node.choices) && node.choices.length > 0) {
      add(`${base}.choices`, `结局节点 ${id} 不该带选项（引擎会优先显示选项，结局可能走不到）`);
    }
    for (let ci = 0; ci < (node.choices || []).length; ci++) {
      const choice = node.choices[ci];
      const cf = `${base}.choices[${ci}]`;
      if (!isObj(choice)) {
        add(cf, "选项必须是对象");
        continue;
      }
      if (!String(choice.text || "").trim()) add(`${cf}.text`, "选项缺 text");
      if (choice.require !== undefined && !isObj(choice.require)) add(`${cf}.require`, "require 必须是对象");

      /* 半开放剧本的选项：抽事件池 / 换地点 / 标耗时 / 记经历。 */
      if (worldMode) {
        if (choice.event !== undefined) {
          const cls = String(choice.event);
          if (!(POOL_CLASSES as readonly string[]).includes(cls)) {
            add(`${cf}.event`, `event 只能是 ${POOL_CLASSES.join(" / ")}，当前 ${cls}`);
          }
        }
        if (choice.move !== undefined) {
          const loc = String(choice.move || "").trim();
          if (!loc) add(`${cf}.move`, "move 要写地点 id");
          else if (badLocations(loc)) add(`${cf}.move`, `地点 ${loc} 在 locations.json 里没有这个 id`);
        }
        for (const key of ["time", "rest"]) {
          if (choice[key] === undefined) continue;
          const n = Number(choice[key]);
          if (!Number.isFinite(n) || n < 0) add(`${cf}.${key}`, `${key} 是小时数，不能是负数或文字`);
        }
        if (choice.counters !== undefined) {
          if (!isObj(choice.counters)) add(`${cf}.counters`, "counters 必须是对象，例如 {\"rescued\": 1}");
          else for (const key of Object.keys(choice.counters)) {
            if (!COUNTER_KEYS.includes(key)) {
              add(`${cf}.counters.${key}`, `引擎里没有「${key}」这个计数项；可用的有 ${COUNTER_KEYS.join(" / ")}`);
            }
          }
        }
        if (choice.zone !== undefined && badLocations(choice.zone)) {
          add(`${cf}.zone`, `地点 ${choice.zone} 在 locations.json 里没有这个 id`);
        }
      } else if (choice.event !== undefined || choice.move !== undefined || choice.place !== undefined) {
        add(cf, "这条剧本没有 world 段，用不了 event / move：要用世界钟和事件池，先在 story.json 里写 world");
      }

      if (choice.loot !== undefined && !loot[String(choice.loot)]) {
        add(`${cf}.loot`, `找不到掉落表 ${choice.loot}`);
      }
      for (const spec of [choice.check, choice.gamble]) {
        if (spec === undefined) continue;
        const sf = choice.check === spec ? `${cf}.check` : `${cf}.gamble`;
        if (!isObj(spec)) {
          add(sf, "判定必须是对象");
          continue;
        }
        // 引擎不认 success / fail：这两个键不会跳转，玩家会卡在当前节点。
        for (const wrong of ["success", "fail"]) {
          if (spec[wrong] !== undefined) {
            add(`${sf}.${wrong}`,
              `判定没有 ${wrong} 这个键，引擎不会跳转。成功用 to（或 outcomes.pass），失败用 failTo（或 outcomes.fail）`);
          }
        }
        const diff = spec.difficulty;
        if (typeof diff !== "number" || !Number.isFinite(diff) || diff < 1 || diff > 100) {
          add(`${sf}.difficulty`, `难度必须是 1-100 的数字（当前 ${JSON.stringify(diff)}）`);
        }
        if (spec.attr !== undefined && !ATTRS.has(String(spec.attr))) {
          add(`${sf}.attr`, `attr 只能是 ${[...ATTRS].join("、")}，当前 ${spec.attr}`);
        }
        if (spec.outcomes !== undefined) {
          if (!isObj(spec.outcomes)) add(`${sf}.outcomes`, "outcomes 必须是对象");
          else {
            for (const tier of Object.keys(spec.outcomes)) {
              if (!TIERS.includes(tier)) add(`${sf}.outcomes["${tier}"]`, `档位只能是 ${TIERS.join("、")}`);
            }
          }
        }
      }
      for (const target of targetsOf(choice)) {
        const field = `${cf}.${target.field}`;
        if (!nodeIds.has(target.to)) add(field, `指向不存在的节点 ${target.to}`);
        else link(id, target.to);
      }
    }
  }

  /* 一条命剧本必须找得到死亡结局：写了 deathEnding、节点标了 death:true，或结局名带「死/亡」。 */
  if (theme.oneLife === true) {
    const declared = String(theme.deathEnding || "").trim();
    if (declared && !endings.has(declared)) add("deathEnding", `deathEnding 指向的 ${declared} 不是结局节点`);
    const deathWord = /死|亡|殒|丧|没命|完蛋|毙|绝命|葬/;
    const hasDeath = [...endings].some((id) =>
      nodes[id].death === true || id === declared ||
      deathWord.test(`${nodes[id].ending || ""}${nodes[id].title || ""}`));
    if (!hasDeath) {
      add("deathEnding", "oneLife 剧本需要一个死亡结局节点：写 deathEnding，或给死亡结局节点加 \"death\": true（或结局名里带「死/亡」）");
    }
  }

  /* ---------- --verify 追加的自查项（交稿前检查） ---------- */
  if (opts.verify && !draft) {
    /* 1. 孤岛节点：从 start 沿选项图走不到的节点 */
    if (!worldMode && theme.start && nodeIds.has(String(theme.start))) {
      const seen = new Set<string>();
      const queue = [String(theme.start)];
      while (queue.length) {
        const cur = queue.shift()!;
        if (seen.has(cur)) continue;
        seen.add(cur);
        for (const next of reverse.get(cur) || []) queue.push(next);
      }
      for (const id of nodeIds) {
        if (!seen.has(id)) {
          add(`nodes["${id}"]`, `孤岛节点：从起点出发的选项图里走不到这个节点（没有任何选项指过去）`);
        }
      }
    }

    /* 2. 同一个节点里两条选项指向同一个节点（收窄：两条选项所有档的目标集合完全一样才报） */
    for (const [id, node] of Object.entries(nodes)) {
      if (!isObj(node) || !Array.isArray(node.choices)) continue;
      const choices = node.choices;
      const keyOfChoice = (c: any): string => {
        const tos = [...new Set(targetsOf(c).map((t) => t.to))].sort();
        return tos.join(" + ");
      };
      const keys = choices.map(keyOfChoice);
      for (let j = 0; j < keys.length; j++) {
        if (!keys[j]) continue;
        for (let i = 0; i < j; i++) {
          if (keys[i] === keys[j]) {
            add(`nodes["${id}"].choices[${j}]`,
              `第 ${i + 1} 条和第 ${j + 1} 条选项所有档都落到同一组节点（${keys[j]}）：两条选项得有区别`);
          }
        }
      }
    }

    /* 3. 顶层 items 登记了、全本没有 loot 或 gamble 的 items 发出去 */
    const given = new Set<string>();
    for (const table of Object.values(loot)) {
      const bands = Array.isArray((table as any)?.bands) ? (table as any).bands : [];
      for (const band of bands) {
        for (const it of Array.isArray(band?.items) ? band.items : []) given.add(String(it));
      }
    }
    for (const node of Object.values(nodes)) {
      if (!isObj(node) || !Array.isArray(node.choices)) continue;
      for (const c of node.choices) {
        if (!isObj(c) || !isObj(c.gamble)) continue;
        for (const side of ["good", "bad"]) {
          const items = isObj(c.gamble[side]) && Array.isArray(c.gamble[side].items) ? c.gamble[side].items : [];
          for (const it of items) given.add(String(it));
        }
      }
    }
    for (const [key, def] of Object.entries(items)) {
      if (!given.has(key)) {
        add(`items["${key}"]`,
          `顶层 items 里的「${String((def as any)?.name || key)}」（${key}）全本没有用 loot 或 gamble 的 items 发出去；要么补进掉落/搏一把，要么删掉`);
      }
    }

    /* 4. 怪谈必须留一次 rescueOnHigh，判定至少 6 处 */
    const rel = String(opts.rel || "").replace(/\\/g, "/");
    const isKaidan = String(theme.genre || "").trim() === "怪谈" || rel.startsWith("怪谈/");
    if (isKaidan) {
      const hasRescue = Object.values(nodes).some((n: any) => isObj(n) && isObj(n.rescueOnHigh));
      if (!hasRescue) {
        add("rescueOnHigh", "怪谈要留一次骰子救援：至少一个会掷骰的节点要挂 rescueOnHigh");
      }
      let judgeCount = 0;
      for (const node of Object.values(nodes)) {
        if (!isObj(node) || !Array.isArray(node.choices)) continue;
        for (const c of node.choices) {
          if (isObj(c) && (isObj(c.check) || isObj(c.gamble))) judgeCount++;
        }
      }
      if (judgeCount < 6) {
        add("nodes", `怪谈至少要有 6 处判定（check / gamble），现在只有 ${judgeCount} 处`);
      }
    }

    /* 5. 模板句命中就报 */
    const joinKey = (parent: string, key: string): string => {
      const safe = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key);
      return parent ? `${parent}${safe ? "." + key : `["${key}"]`}` : safe ? key : `["${key}"]`;
    };
    const scan = (value: any, pathSoFar: string) => {
      if (typeof value === "string") {
        const phrase = TEMPLATE_PHRASES.find((p) => value.includes(p));
        if (phrase) {
          const field = pathSoFar || "(根节点)";
          const line = lineOf(field);
          problems.push({
            line, field,
            message: `模板句「${phrase}」：别用固定句式填内容，这一段的正文/选项要按当前场景重写`,
            scriptId: opts.scriptId,
          });
        }
        return;
      }
      if (Array.isArray(value)) {
        value.forEach((v, i) => scan(v, `${pathSoFar}[${i}]`));
        return;
      }
      if (isObj(value)) {
        for (const [k, v] of Object.entries(value)) scan(v, joinKey(pathSoFar, k));
      }
    };
    scan(theme, "");
  }

  /* ---------- 世界钟、阶段表、事件池、条件结局 ---------- */
  if (worldMode) {
    const w = world;
    const num = (v: any) => Number(v);

    if (!isObj(w.meters) || !Object.keys(w.meters).length) {
      add("world.meters", "world.meters 至少要有一项世界状态（水位 / 气温 / 物资 / 救援）");
    } else {
      for (const [key, def] of Object.entries(w.meters)) {
        const base = `world.meters.${key}`;
        if (!isObj(def)) { add(base, "世界状态项必须是对象：{ label, start, min, max }"); continue; }
        if (!String((def as any).label || "").trim()) add(`${base}.label`, "缺 label：正文里要按这个名字报给玩家");
        if ((def as any).start !== undefined && !Number.isFinite(num((def as any).start))) {
          add(`${base}.start`, "start 必须是数字");
        }
        if ((def as any).min !== undefined && (def as any).max !== undefined &&
            num((def as any).min) > num((def as any).max)) {
          add(`${base}.min`, "min 不能大于 max");
        }
      }
    }

    const clock = isObj(w.clock) ? w.clock : {};
    if (clock.startDay !== undefined && (!Number.isInteger(num(clock.startDay)) || num(clock.startDay) < 1)) {
      add("world.clock.startDay", "startDay 要从 1 起的整数天");
    }
    if (clock.startHour !== undefined && !(num(clock.startHour) >= 0 && num(clock.startHour) < 24)) {
      add("world.clock.startHour", "startHour 要在 0-23.99 之间");
    }

    const events: Record<string, any> = isObj(w.events) ? w.events : {};
    const stages = Array.isArray(w.stages) ? w.stages : [];
    if (!stages.length) add("world.stages", "world.stages 至少要有一个阶段；不写阶段就没有世界钟可推");
    const owner = new Map<string, string>();
    const seenStageId = new Set<string>();
    let prevFrom = 0;

    stages.forEach((stage: any, si: number) => {
      const base = `world.stages[${si}]`;
      if (!isObj(stage)) { add(base, "阶段必须是对象"); return; }
      const sid = String(stage.id || "").trim();
      if (!sid) add(`${base}.id`, "阶段缺 id");
      else if (!/^[a-z0-9-]+$/.test(sid)) add(`${base}.id`, `阶段 id 只能用小写字母、数字、连字符，当前 ${sid}`);
      else if (seenStageId.has(sid)) add(`${base}.id`, `阶段 id 重复：${sid}`);
      else seenStageId.add(sid);
      if (!String(stage.name || "").trim()) add(`${base}.name`, "阶段缺 name：正文里要写「进入某某阶段」");

      const from = num(stage.fromDay);
      if (!Number.isInteger(from) || from < 1) {
        add(`${base}.fromDay`, `fromDay 要写从第几天起（整数），当前 ${JSON.stringify(stage.fromDay)}`);
      } else {
        if (si === 0 && from > num(clock.startDay ?? 1)) {
          add(`${base}.fromDay`, `第一段要从开局那天（第 ${num(clock.startDay ?? 1)} 天）开始，不能晚于它`);
        }
        if (prevFrom && from <= prevFrom) {
          add(`${base}.fromDay`, `阶段要从第 ${prevFrom + 1} 天往后排：现在这两个阶段的起始天没有递增`);
        }
        prevFrom = Math.max(prevFrom, from);
      }

      /* 每个阶段的池子都不能空：三类支线（搜刮 / 幸存者 / 特殊遭遇）各自至少一条。 */
      if (!isObj(stage.pools)) {
        add(`${base}.pools`, `阶段缺 pools：${POOL_CLASSES.map((c) => POOL_LABEL[c]).join(" / ")}各一个池`);
      } else {
        for (const cls of POOL_CLASSES) {
          const pool = stage.pools[cls];
          if (!Array.isArray(pool) || !pool.length) {
            add(`${base}.pools.${cls}`, `「${POOL_LABEL[cls]}」池是空的：每个阶段的这三类都得有事件，不然玩家在这阶段会没得做`);
            continue;
          }
          pool.forEach((raw: any, pi: number) => {
            const field = `${base}.pools.${cls}[${pi}]`;
            const id = String(raw ?? "").trim();
            if (!id) { add(field, "事件 id 不能为空"); return; }
            const ev = events[id];
            if (!isObj(ev)) { add(field, `引用的事件 ${id} 在 world.events 里没有`); return; }
            if (String(ev.class) !== cls) {
              add(field, `事件 ${id} 的 class 是 ${ev.class}，不能放进「${POOL_LABEL[cls]}」池`);
            }
            const prev = owner.get(id);
            if (prev && prev !== sid) {
              add(field, `事件 ${id} 已经挂在阶段「${prev}」上了：同一件事不能跨阶段复用，否则会抽到还没发生的事`);
            } else if (!prev) {
              owner.set(id, sid);
            }
          });
        }
      }

      if (stage.tick !== undefined) {
        if (!isObj(stage.tick)) add(`${base}.tick`, "tick 必须是对象：{ everyHours, meters }");
        else {
          if (stage.tick.everyHours === undefined) {
            add(`${base}.tick.everyHours`, "tick 要写 everyHours：多少小时变一次");
          } else if (!(num(stage.tick.everyHours) >= 1)) {
            add(`${base}.tick.everyHours`, "everyHours 必须 ≥ 1（世界钟最小刻度是一小时）");
          }
          for (const key of Object.keys(isObj(stage.tick.meters) ? stage.tick.meters : {})) {
            if (!meterKeys.has(key)) add(`${base}.tick.meters.${key}`, `world.meters 里没有 ${key}`);
          }
        }
      }

      (Array.isArray(stage.beats) ? stage.beats : []).forEach((beat: any, bi: number) => {
        const field = `${base}.beats[${bi}]`;
        if (!isObj(beat)) { add(field, "beat 必须是对象"); return; }
        const day = num(beat.day);
        if (!Number.isInteger(day) || day < 1) add(`${field}.day`, "beat 要写第几天（整数）");
        else if (Number.isInteger(from) && day < from) add(`${field}.day`, `第 ${day} 天还没到这个阶段（本阶段从第 ${from} 天起）`);
        if (beat.hour !== undefined && !(num(beat.hour) >= 0 && num(beat.hour) < 24)) {
          add(`${field}.hour`, "hour 要在 0-23 之间");
        }
        if (!String(beat.text || "").trim()) {
          add(`${field}.text`, "beat 要写一句世界变化：世界变了必须在正文里说出来");
        }
        for (const key of Object.keys(isObj(beat.meters) ? beat.meters : {})) {
          if (!meterKeys.has(key)) add(`${field}.meters.${key}`, `world.meters 里没有 ${key}`);
        }
      });
    });

    for (const [id, ev] of Object.entries(events)) {
      const base = `world.events["${id}"]`;
      if (!isObj(ev)) { add(base, "事件必须是对象"); continue; }
      const cls = String(ev.class || "");
      if (!(POOL_CLASSES as readonly string[]).includes(cls)) {
        add(`${base}.class`, `class 只能是 ${POOL_CLASSES.join(" / ")}，当前 ${cls || "（空）"}`);
      }
      if (!String(ev.text || "").trim()) add(`${base}.text`, "事件缺 text：正文就是它");
      if (ev.once !== undefined && typeof ev.once !== "boolean") {
        add(`${base}.once`, "once 只能是 true / false");
      }
      /* 叙事事件必须表态：不写的话同一个故事会被抽到好几遍（同一块板子下面救两次同一个孩子）。 */
      if (cls !== "search" && ev.once !== true && ev.once !== false) {
        add(`${base}.once`,
          "叙事事件要明确写 once：true = 只演一次（这种该写 true），false = 允许反复演（余震、决堤这种真会连着来的才写 false）");
      }
      if (ev.time !== undefined && !(num(ev.time) >= 0)) add(`${base}.time`, "time 是小时数，不能是负数");
      /* 带 loot 的事件：捞到什么由掉落表掷骰决定，正文里先说了就会和空手档打架。 */
      if (ev.loot !== undefined) {
        if (!loot[String(ev.loot)]) {
          add(`${base}.loot`, `找不到掉落表 ${ev.loot}`);
        } else {
          const said = Object.entries(items)
            .filter(([iid, it]) => {
              const name = String((it as any)?.name || iid);
              return name.length >= 2 && String(ev.text || "").includes(name);
            })
            .map(([iid, it]) => String((it as any)?.name || iid));
          if (said.length) {
            add(`${base}.text`, `正文已经把捞到什么说了（${said.join("、")}）；捞到什么由掉落表 ${ev.loot} 掷骰决定，掷到空手就自相矛盾。正文只写怎么翻、看见什么，战利品让掉落表说`);
          }
        }
      }
      /* 搜刮的正文只写「怎么翻」。这地方会不会抽到是随机的，
         写死某一处（「踩楼板上三楼」）就会在人站在操场器材室时念出来。 */
      if (String(ev.class || "") === "search") {
        const body = String(ev.text || "");
        for (const other of Object.values(nodes)) {
          const title = isObj(other) ? String(other.title || "").trim() : "";
          if (title.length >= 3 && body.includes(title)) {
            add(`${base}.text`, `搜刮正文里写死了场景「${title}」；搜刮是按当前地点抽的，换个地方就对不上。正文只写怎么翻，场景那句写在节点的 searchText 里`);
            break;
          }
        }
      }
      for (const key of Object.keys(isObj(ev.counters) ? ev.counters : {})) {
        if (!COUNTER_KEYS.includes(key)) {
          add(`${base}.counters.${key}`, `引擎里没有「${key}」这个计数项；能记的只有 ${COUNTER_KEYS.join(" / ")}`);
        }
      }
      for (const key of Object.keys(isObj(ev.meters) ? ev.meters : {})) {
        if (!meterKeys.has(key)) add(`${base}.meters.${key}`, `world.meters 里没有 ${key}`);
      }
      if (ev.where !== undefined) {
        if (!Array.isArray(ev.where)) add(`${base}.where`, "where 必须是地点 id 数组；不写表示哪儿都能碰上");
        else ev.where.forEach((loc: any, li: number) => {
          if (badLocations(String(loc))) add(`${base}.where[${li}]`, `地点 ${loc} 在 locations.json 里没有这个 id`);
        });
      }
      if (ev.to !== undefined && !nodeIds.has(String(ev.to))) add(`${base}.to`, `指向不存在的节点 ${ev.to}`);
      if (ev.cast !== undefined && !Array.isArray(ev.cast)) {
        add(`${base}.cast`, "cast 必须是人物 id 数组");
      }
      if (ev.lookup !== undefined && !Array.isArray(ev.lookup)) {
        add(`${base}.lookup`, "lookup 必须是 \"类别:id\" 数组");
      }
      if (!owner.has(id)) {
        add(base, `这个事件没挂进任何阶段的池子（${POOL_CLASSES.map((c) => POOL_LABEL[c]).join(" / ")}），永远抽不到`);
      }
    }

    /* 结局由经历条件判：引用的计数项必须是引擎里真有的，否则永远判不成立。 */
    const endingsList = Array.isArray(w.endings) ? w.endings : [];
    if (!endingsList.length) {
      add("world.endings", "半开放剧本要写 endings 表：结局按经历条件判，条件不满足就不给");
    }
    const seenEnding = new Set<string>();
    endingsList.forEach((ending: any, ei: number) => {
      const base = `world.endings[${ei}]`;
      if (!isObj(ending)) { add(base, "结局必须是对象"); return; }
      const eid = String(ending.id || "").trim();
      if (!eid) add(`${base}.id`, "结局缺 id");
      else if (!/^[a-z0-9-]+$/.test(eid)) add(`${base}.id`, `结 id 只能用小写字母、数字、连字符，当前 ${eid}`);
      else if (seenEnding.has(eid)) add(`${base}.id`, `结局 id 重复：${eid}`);
      else seenEnding.add(eid);
      if (!String(ending.name || "").trim()) add(`${base}.name`, "结局缺 name：正文里要写「结局：某某」");
      if (!String(ending.text || "").trim()) add(`${base}.text`, "结局要写一段收尾正文，光给名字太干");
      if (ending.afterDay !== undefined &&
          (!Number.isInteger(num(ending.afterDay)) || num(ending.afterDay) < 1)) {
        add(`${base}.afterDay`, "afterDay 要从第几天起可收尾（整数）");
      }
      if (!isObj(ending.require)) {
        add(`${base}.require`, "结局要写 require（按经历判）：不写就成了按天硬给结局");
      } else {
        for (const [key, spec] of Object.entries(ending.require)) {
          const field = `${base}.require.${key}`;
          if (!REQUIRE_KEYS.includes(key)) {
            add(field, `引擎里没有「${key}」这个计数项，这个条件永远判不成立。能用的只有：${REQUIRE_KEYS.join(" / ")}`);
            continue;
          }
          if ((SET_KEYS as string[]).includes(key)) {
            const has = isObj(spec) ? spec.has : spec;
            if (has === undefined) add(field, "要写 {\"has\": \"id\"}");
            else if (key === "zones" && badLocations(String(has))) {
              add(field, `封锁区 ${has} 在 locations.json 里没有这个 id`);
            }
          } else if (isObj(spec)) {
            for (const op of ["gte", "lte", "eq"]) {
              if ((spec as any)[op] !== undefined && !Number.isFinite(num((spec as any)[op]))) {
                add(`${field}.${op}`, `${op} 必须是数字`);
              }
            }
          } else if (!Number.isFinite(num(spec))) {
            add(field, "计数条件要写数字或 {\"gte\": n}");
          }
        }
      }
    });

    if (w.endAfterDay !== undefined && (!Number.isInteger(num(w.endAfterDay)) || num(w.endAfterDay) < 1)) {
      add("world.endAfterDay", "endAfterDay 要从第几天起才判结局（整数）");
    }
  }

  if (!draft && !worldMode) {
    if (endings.size === 0) add("nodes", "没有任何结局节点：至少要有一个节点写 ending");
    if (theme.start && nodeIds.has(String(theme.start))) {
      reachable.clear();
      const queue = [String(theme.start)];
      const seen = new Set<string>();
      while (queue.length) {
        const cur = queue.shift()!;
        if (seen.has(cur)) continue;
        seen.add(cur);
        for (const next of reverse.get(cur) || []) queue.push(next);
      }
      const canEnd = new Set<string>(endings);
      let changed = true;
      while (changed) {
        changed = false;
        for (const [from, tos] of reverse) {
          if (canEnd.has(from)) continue;
          for (const to of tos) {
            if (canEnd.has(to)) { canEnd.add(from); changed = true; break; }
          }
        }
      }
      for (const id of seen) {
        if (!canEnd.has(id)) add(`nodes["${id}"]`, `节点 ${id} 走不到任何结局`);
      }
    }
  }

  return { ok: problems.length === 0, problems: problems.map(withSid) };
}

/* 校验 index.json 结构。version 2 起按「大分类/小分类」分组，每组 scripts 是剧本清单。
 * checkFiles=false 用于保存前的预检（文件还没写）。 */
export function validateIndexText(text: string, opts: { checkFiles?: boolean; themesDir?: string } = {}): Validation {
  const problems: Problem[] = [];
  const lines = jsonLineMap(text);
  const lineOf = (field: string) => lines.get(field) || lines.get(field.replace(/\[\d+\].*$/, "")) || 1;
  const add = (field: string, message: string) => problems.push({ line: lineOf(field), field, message });
  let index: any;
  try {
    index = JSON.parse(text);
  } catch (error: any) {
    return { ok: false, problems: [{ line: syntaxLine(text, String(error?.message || error)), field: "(JSON 语法)", message: String(error?.message || error) }] };
  }
  if (!isObj(index) || !Array.isArray(index.categories)) {
    return {
      ok: false,
      problems: [{
        line: 1,
        field: "categories",
        message: "index.json 必须用 version 2 的 categories 数组（旧版 themes 扁平结构已不再支持）",
      }],
    };
  }
  const seenId = new Map<string, number>();
  const seenPath = new Map<string, number>();
  const seenGroup = new Map<string, number>();

  index.categories.forEach((group: any, gi: number) => {
    const gbase = `categories[${gi}]`;
    if (!isObj(group)) { add(gbase, "小分类必须是对象"); return; }
    for (const field of ["category", "name"]) {
      if (!String(group[field] || "").trim()) add(`${gbase}.${field}`, `小分类缺 ${field}`);
    }
    const groupKey = `${group.category || ""}/${group.name || ""}`;
    if (seenGroup.has(groupKey)) add(gbase, `小分类重复：${groupKey}`);
    else seenGroup.set(groupKey, gi);
    if (!Array.isArray(group.scripts) || group.scripts.length === 0) {
      add(`${gbase}.scripts`, "小分类至少要有一份剧本");
      return;
    }
    group.scripts.forEach((script: any, si: number) => {
      const sbase = `${gbase}.scripts[${si}]`;
      if (!isObj(script)) { add(sbase, "剧本条目必须是对象"); return; }
      for (const field of ["id", "title", "intro", "path"]) {
        if (!String(script[field] || "").trim()) add(`${sbase}.${field}`, `剧本条目缺 ${field}`);
      }
      const id = String(script.id || "");
      if (id && !/^[a-z0-9-]+$/.test(id)) {
        add(`${sbase}.id`, `id 只能用小写字母、数字、连字符，当前 ${id}`);
      }
      if (id && seenId.has(id)) add(`${sbase}.id`, `剧本 id 重复：${id}（第 ${seenId.get(id)! + 1} 条已用过）`);
      else if (id) seenId.set(id, si);
      const p = normalizeRel(script.path);
      if (p) {
        const last = p.slice(p.lastIndexOf("/") + 1);
        if (p.includes("..") || path.isAbsolute(p) || p.includes("\\")) {
          add(`${sbase}.path`, `path 必须是相对 themes/ 的目录，当前 ${p}`);
        } else if (/\.json$/i.test(p)) {
          add(`${sbase}.path`,
            `path 要指故事目录（如 "末日/丧尸"），不再指单个 .json；把文件挪进目录改名 story.json`);
        } else if (!/^[a-z0-9\u4e00-\u9fa5][a-z0-9\u4e00-\u9fa5._-]*$/i.test(last)) {
          add(`${sbase}.path`, `目录名只能用小写字母、数字、中文、点、连字符、下划线，当前 ${last}`);
        }
      }
      const pkey = p.replace(/\/+$/, "");
      if (pkey && seenPath.has(pkey)) add(`${sbase}.path`, `path 重复：${pkey}（第 ${seenPath.get(pkey)! + 1} 条已用过）`);
      else if (pkey) seenPath.set(pkey, si);
      if (opts.checkFiles && opts.themesDir && p && !p.includes("..") && !path.isAbsolute(p) && !p.includes("\\")) {
        const story = path.join(opts.themesDir, storyRel(p));
        if (!fs.existsSync(story)) {
          add(`${sbase}.path`, `目录里缺 story.json：${p}`);
        }
      }
    });
  });
  return { ok: problems.length === 0, problems };
}

export function formatProblem(p: Problem): string {
  return `${p.scriptId ? `[${p.scriptId}] ` : ""}第 ${p.line} 行 [${p.field}] ${p.message}`;
}

/* 校验后台「设置」页提交的 config.json 文本，返回带行号的问题。
 * 只校验可安全热改的字段；目录类字段由服务端固定，不开放编辑。 */
export function validateConfigText(text: string): Validation {
  const problems: Problem[] = [];
  const lines = jsonLineMap(text);
  const lineOf = (field: string): number => {
    if (lines.has(field)) return lines.get(field)!;
    const cut = field.lastIndexOf(".");
    const parent = cut >= 0 ? field.slice(0, cut) : "";
    return lines.has(parent) ? lines.get(parent)! : 1;
  };
  const add = (field: string, message: string) => problems.push({ line: lineOf(field), field, message });

  let cfg: any;
  try {
    cfg = JSON.parse(text);
  } catch (error: any) {
    return { ok: false, problems: [{ line: 1, field: "config.json", message: `JSON 语法错误：${String(error?.message || error)}` }] };
  }
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    return { ok: false, problems: [{ line: 1, field: "config.json", message: "顶层必须是对象" }] };
  }

  const qqList = (field: string, required: boolean) => {
    if (cfg[field] === undefined && !required) return;
    const v = cfg[field];
    if (!Array.isArray(v)) { add(field, "必须是数组，例如 [\"123456\"]"); return; }
    v.forEach((x: any, i: number) => {
      if (typeof x !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(x.trim())) {
        add(`${field}[${i}]`, "QQ 号只能是字母/数字/下划线/连字符，长度 1-32");
      }
    });
  };
  qqList("whitelist", false);
  qqList("admins", false);

  if (cfg.maxSlots !== undefined) {
    const n = Number(cfg.maxSlots);
    if (!Number.isInteger(n) || n < 3 || n > 5) add("maxSlots", "档位数必须是 3 到 5 的整数");
  }
  if (cfg.rerollCost !== undefined) {
    const rc = cfg.rerollCost;
    if (!rc || typeof rc !== "object" || Array.isArray(rc)) add("rerollCost", "必须是对象，例如 {\"stamina\": 12}");
    else if (rc.stamina !== undefined && (!Number.isFinite(Number(rc.stamina)) || Number(rc.stamina) < 0 || Number(rc.stamina) > 100)) {
      add("rerollCost.stamina", "重掷代价体力必须是 0 到 100 的数字");
    }
  }
  const days = (field: string) => {
    if (cfg[field] === undefined) return;
    const n = Number(cfg[field]);
    if (!Number.isFinite(n) || n < 1 || n > 3650) add(field, "天数必须是 1 到 3650 的数字");
  };
  days("idleShelveDays");
  days("idlePurgeDays");
  if (Number.isFinite(Number(cfg.idleShelveDays)) && Number.isFinite(Number(cfg.idlePurgeDays)) &&
      Number(cfg.idlePurgeDays) <= Number(cfg.idleShelveDays)) {
    add("idlePurgeDays", "清理天数必须大于搁置天数，否则刚标搁置就会被清掉");
  }
  /* 朗读用本机 TTS：手填地址/音色可选；留空走自动探测。这里只校验格式，不写死任何地址或音色。 */
  if (cfg.tts !== undefined) {
    const t = cfg.tts;
    if (!t || typeof t !== "object" || Array.isArray(t)) {
      add("tts", "必须是对象，例如 {\"url\":\"\",\"voice\":\"\"}");
    } else {
      if (t.url !== undefined && typeof t.url !== "string") add("tts.url", "手填地址必须是字符串（留空走自动探测）");
      else if (typeof t.url === "string" && t.url.trim() && !/^(?:https?:\/\/)?[^\s/]+(?::\d+)?(?:\/[^\s]*)?$/i.test(t.url.trim())) {
        add("tts.url", "手填地址格式不对，应像 http://主机:端口 这样（留空走自动探测）");
      }
      if (t.voice !== undefined && typeof t.voice !== "string") add("tts.voice", "音色 id 必须是字符串（留空由服务决定）");
      if (t.outputDevice !== undefined) {
        if (typeof t.outputDevice !== "string") add("tts.outputDevice", "输出设备名必须是字符串（留空走系统默认）");
        else if (t.outputDevice.trim().length > 200) add("tts.outputDevice", "输出设备名太长了（最多 200 字）");
        else if (/[\r\n\t]/.test(t.outputDevice)) add("tts.outputDevice", "输出设备名不能带换行或制表符");
      }
    }
  }

  return { ok: problems.length === 0, problems };
}

/* 宿主命令行 --check 用：逐个剧本校验，错误带上剧本 id 和路径。 */
export function checkAllThemes(pluginDir: string, opts: { verify?: boolean; only?: string } = {}): string[] {
  const themesDir = path.join(pluginDir, "themes");
  const indexPath = path.join(themesDir, "index.json");
  const out: string[] = [];
  let indexText: string;
  let index: any;
  try {
    indexText = fs.readFileSync(indexPath, "utf8");
    index = JSON.parse(indexText);
  } catch (error: any) {
    return [formatProblem({ line: 1, field: "themes/index.json", message: String(error?.message || error) })];
  }
  const indexCheck = validateIndexText(indexText, { checkFiles: true, themesDir });
  for (const p of indexCheck.problems) out.push(`themes/index.json: ${formatProblem(p)}`);
  for (const group of index.categories || []) {
    for (const script of group.scripts || []) {
      const rel = normalizeRel(script.path);
      if (!rel) continue;
      if (opts.only && String(script.id || "") !== opts.only && rel !== normalizeRel(opts.only)) continue;
      const result = checkScriptBundle(themesDir, rel, String(script.id || ""), opts);
      for (const p of result.errors) out.push(`${p.file || rel}: ${formatProblem(p)}`);
      for (const p of result.warns) out.push(`提示 ${p.file || rel}: ${formatProblem(p)}`);
    }
  }
  return out;
}

/* ---------- 设定资料与极简清单 ---------- */

export type LoreOptions = { scriptId?: string; file?: string };

/* 设定资料不是剧情：写这些键就说明有人把节点或玩法抄进来了。 */
const GAMEPLAY_KEYS = ["nodes", "choices", "start", "ending", "items", "loot", "initial", "rerollCost", "draft", "text"];
const ENTRY_LIMIT = 400;

function loreFrame(text: string, opts: LoreOptions) {
  const problems: Problem[] = [];
  const lines = jsonLineMap(text);
  const normalize = (s: string) => s.replace(/\["([A-Za-z_$][A-Za-z0-9_$]*)"\]/g, ".$1");
  const lineOf = (field: string): number => {
    const key = normalize(field);
    if (lines.has(key)) return lines.get(key)!;
    const cut = key.lastIndexOf(".");
    const parent = cut >= 0 ? key.slice(0, cut) : "";
    return lines.has(parent) ? lines.get(parent)! : 1;
  };
  const add = (field: string, message: string) =>
    problems.push({ line: lineOf(field), field, message, scriptId: opts.scriptId });
  return { problems, add };
}

/* 一份设定文件：{ id, kind, entries: [{ id, name, oneLine, detail, tags, seeAlso }] }
 * 条目 id 稳定不变；story 只按 id 引用，名字只给人看。 */
export function validateLoreText(kind: string, text: string, opts: LoreOptions = {}): Validation {
  const k = String(kind || "");
  if (!(LORE_KINDS as readonly string[]).includes(k)) {
    return {
      ok: false,
      problems: [{
        line: 1, field: "(kind)", message: `设定资料只能是 ${LORE_KINDS.join("、")}，当前 ${kind}`, scriptId: opts.scriptId,
      }],
    };
  }
  let doc: any;
  try {
    doc = JSON.parse(text);
  } catch (error: any) {
    return {
      ok: false,
      problems: [{
        line: syntaxLine(text, String(error?.message || error)),
        field: "(JSON 语法)",
        message: String(error?.message || error),
        scriptId: opts.scriptId,
      }],
    };
  }
  if (!isObj(doc)) {
    return { ok: false, problems: [{ line: 1, field: "(根节点)", message: "设定资料根节点必须是对象", scriptId: opts.scriptId }] };
  }
  const { problems, add } = loreFrame(text, opts);

  for (const wrong of GAMEPLAY_KEYS) {
    if (doc[wrong] !== undefined) {
      add(wrong, `设定文件不写 ${wrong}：剧情和玩法字段只放在 story.json 里`);
    }
  }
  if (doc.kind !== undefined && String(doc.kind) !== k) {
    add("kind", `kind 应该写 ${k}（文件是 ${k}.json），当前 ${doc.kind}`);
  }
  if (typeof doc.id !== "string" || !doc.id.trim()) {
    add("id", "缺 id：和索引里的故事 id 保持一致");
  } else if (opts.scriptId && String(doc.id) !== opts.scriptId) {
    add("id", `设定文件里的 id（${doc.id}）和索引里的 id（${opts.scriptId}）不一致`);
  }

  if (!Array.isArray(doc.entries)) {
    add("entries", "缺 entries：设定条目都放这个数组里");
    return { ok: false, problems };
  }
  if (!doc.entries.length) add("entries", "至少要有一个条目；暂时没有就删掉这个文件");

  const ids = new Set<string>();
  doc.entries.forEach((e: any, i: number) => {
    const base = `entries[${i}]`;
    if (!isObj(e)) { add(base, "条目必须是对象"); return; }
    const id = String(e.id ?? "").trim();
    if (!id) add(`${base}.id`, "缺 id：story 要靠它引用，写死之后别再改");
    else if (!/^[a-z0-9-]+$/.test(id)) add(`${base}.id`, `id 只能用小写字母、数字、连字符，当前 ${id}`);
    else if (ids.has(id)) add(`${base}.id`, `条目 id 重复：${id}`);
    else ids.add(id);

    if (typeof e.name !== "string" || !e.name.trim()) add(`${base}.name`, "缺 name：给人看的名字 / 小标题");
    if (typeof e.oneLine !== "string" || !e.oneLine.trim()) {
      add(`${base}.oneLine`, "缺 oneLine：一句简介，会被写进极简清单");
    } else if (e.oneLine.length > 60) {
      add(`${base}.oneLine`, `oneLine 要短（60 字以内），清单每次都读它，当前 ${e.oneLine.length} 字`);
    }
    if (e.detail !== undefined && typeof e.detail !== "string") add(`${base}.detail`, "detail 必须是字符串");
    if (e.detail !== undefined && String(e.detail).length > ENTRY_LIMIT * 8) {
      add(`${base}.detail`, `detail 太长了（${String(e.detail).length} 字），拆成多条更好用`);
    }
    if (e.tags !== undefined) {
      if (!Array.isArray(e.tags)) add(`${base}.tags`, "tags 必须是字符串数组");
      else e.tags.forEach((t: any, ti: number) => {
        if (typeof t !== "string" || !t.trim()) add(`${base}.tags[${ti}]`, "标签必须是非空字符串");
      });
    }
    if (e.seeAlso !== undefined) {
      if (!Array.isArray(e.seeAlso)) add(`${base}.seeAlso`, "seeAlso 必须是数组，写 \"类别:id\"");
      else e.seeAlso.forEach((r: any, ri: number) => {
        if (!parseRef(r)) add(`${base}.seeAlso[${ri}]`, `要写 "类别:id"（类别是 ${LORE_KINDS.join(" / ")}），当前 ${JSON.stringify(r)}`);
      });
    }
  });

  return { ok: problems.length === 0, problems };
}

/* 极简清单：{ version, storyId, files: { characters: { file, entries: [{id,name,oneLine}] } } } */
export function validateManifestText(text: string, opts: { scriptId?: string } = {}): Validation {
  let doc: any;
  try {
    doc = JSON.parse(text);
  } catch (error: any) {
    return {
      ok: false,
      problems: [{ line: syntaxLine(text, String(error?.message || error)), field: "(JSON 语法)", message: String(error?.message || error), scriptId: opts.scriptId }],
    };
  }
  const { problems, add } = loreFrame(text, opts);
  if (!isObj(doc)) {
    return { ok: false, problems: [{ line: 1, field: "(根节点)", message: "清单根节点必须是对象", scriptId: opts.scriptId }] };
  }
  if (!isObj(doc.files)) add("files", "缺 files：每个设定文件一条");
  if (opts.scriptId && String(doc.storyId || "") !== opts.scriptId) {
    add("storyId", `清单的 storyId（${doc.storyId}）和故事 id（${opts.scriptId}）不一致`);
  }
  for (const kind of LORE_KINDS) {
    const box = isObj(doc.files) ? doc.files[kind] : null;
    if (!box) continue;
    if (!Array.isArray(box.entries)) { add(`files.${kind}.entries`, "entries 必须是数组"); continue; }
    const ids = new Set<string>();
    box.entries.forEach((e: any, i: number) => {
      const base = `files.${kind}.entries[${i}]`;
      if (!isObj(e)) { add(base, "条目必须是对象"); return; }
      if (typeof e.id !== "string" || !e.id.trim()) add(`${base}.id`, "缺 id");
      else if (ids.has(e.id)) add(`${base}.id`, `id 重复：${e.id}`);
      else ids.add(e.id);
      if (typeof e.name !== "string" || !e.name.trim()) add(`${base}.name`, "缺 name");
      if (typeof e.oneLine !== "string") add(`${base}.oneLine`, "缺 oneLine");
    });
  }
  return { ok: problems.length === 0, problems };
}

export type FileProblem = Problem & { file?: string };

/* 只校验某份故事的设定资料（面板「只校验」用）。 */
export function bundleProblems(themesDir: string, rel: string, scriptId: string): FileProblem[] {
  const out: FileProblem[] = [];
  const r = normalizeRel(rel);
  for (const kind of LORE_KINDS) {
    const abs = path.join(themesDir, loreRel(r, kind));
    if (!fs.existsSync(abs)) continue;
    const result = validateLoreText(kind, fs.readFileSync(abs, "utf8"), { scriptId });
    for (const p of result.problems) out.push({ ...p, file: loreRel(r, kind) });
  }
  return out;
}

/* 从设定文件里读出各文件的 id 集合，供 story 的 cast / lookup 做存在性校验。 */
export function loreIdIndex(themesDir: string, rel: string): Record<string, Set<string>> {
  const r = normalizeRel(rel);
  const out: Record<string, Set<string>> = {};
  for (const kind of LORE_KINDS) {
    const ids = new Set<string>();
    const abs = path.join(themesDir, loreRel(r, kind));
    try {
      const doc = JSON.parse(fs.readFileSync(abs, "utf8"));
      for (const e of Array.isArray(doc?.entries) ? doc.entries : []) {
        if (e && typeof e.id === "string") ids.add(e.id);
      }
    } catch { /* 文件不在或坏了：当作没有条目 */ }
    out[kind] = ids;
  }
  return out;
}

/* 设定正文被整段抄进 story：只要有一条超过 40 字、原样出现在 story 里就报。 */
export function inlineLoreProblems(
  themesDir: string, rel: string, storyText: string, scriptId: string,
): FileProblem[] {
  const out: FileProblem[] = [];
  const r = normalizeRel(rel);
  for (const kind of LORE_KINDS) {
    const loreFile = loreRel(r, kind);
    let doc: any = null;
    try { doc = JSON.parse(fs.readFileSync(path.join(themesDir, loreFile), "utf8")); } catch { continue; }
    for (const e of Array.isArray(doc?.entries) ? doc.entries : []) {
      const detail = String(isObj(e) ? e.detail || "" : "").trim();
      if (detail.length < 40) continue;
      if (!storyText.includes(detail)) continue;
      out.push({
        line: 1, field: "(story.json)",
        message: `${loreFile} 里 ${e.name || e.id} 的正文被整段抄进了 story.json；story 只写 cast / lookup 引用，原文留在设定里`,
        scriptId, file: storyRel(r),
      });
    }
  }
  return out;
}

/* 整包校验：剧情 + 设定 + 清单 + 跨文件引用。
 * errors 让 --check 失败；warns 只提示（比如设定里的人物还没进剧情）。 */
export function checkScriptBundle(
  themesDir: string, rel: string, scriptId: string, opts: { verify?: boolean } = {},
): { errors: FileProblem[]; warns: FileProblem[] } {
  const errors: FileProblem[] = [];
  const warns: FileProblem[] = [];
  const r = normalizeRel(rel);
  const storyFile = storyRel(r);
  let storyText = "";
  try { storyText = fs.readFileSync(path.join(themesDir, storyFile), "utf8"); } catch { /* 下面报 */ }
  if (!storyText) {
    errors.push({ line: 1, field: "(文件)", message: `读不到剧情文件 ${storyFile}`, scriptId, file: storyFile });
    return { errors, warns };
  }

  const ids = loreIdIndex(themesDir, r);
  for (const p of validateThemeText(storyText, { scriptId, loreIds: ids, verify: opts.verify, rel: r }).problems) {
    errors.push({ ...p, file: storyFile });
  }

  /* 设定文件按自身格式校验，并检查 seeAlso 指向。 */
  const details: { kind: string; entries: any[] }[] = [];
  for (const kind of LORE_KINDS) {
    const loreFile = loreRel(r, kind);
    const abs = path.join(themesDir, loreFile);
    if (!fs.existsSync(abs)) continue;
    const text = fs.readFileSync(abs, "utf8");
    const result = validateLoreText(kind, text, { scriptId });
    for (const p of result.problems) errors.push({ ...p, file: loreFile });
    try {
      const doc = JSON.parse(text);
      details.push({ kind, entries: Array.isArray(doc?.entries) ? doc.entries : [] });
    } catch { /* 语法错误已报 */ }
  }
  for (const { kind, entries } of details) {
    entries.forEach((e: any, i: number) => {
      if (!isObj(e) || !Array.isArray(e.seeAlso)) return;
      e.seeAlso.forEach((ref: any, ri: number) => {
        const parsed = parseRef(ref);
        if (!parsed) return; // 格式错误上面已报
        if (!ids[parsed.kind]?.has(parsed.id)) {
          errors.push({
            line: 1, field: `entries[${i}].seeAlso[${ri}]`,
            message: `${e.name || e.id} 关联的 ${ref} 在 ${parsed.kind}.json 里没有`,
            scriptId, file: loreRel(r, kind),
          });
        }
      });
    });
  }

  /* 清单与设定是否一致。 */
  const drift = manifestDrift(themesDir, r, readManifest(themesDir, r));
  for (const d of drift) {
    errors.push({ line: 1, field: "(manifest.json)", message: d, scriptId, file: manifestRel(r) });
  }

  /* 节点里夹设定原文：整段抄进 story 说明该改成引用。 */
  for (const p of inlineLoreProblems(themesDir, r, storyText, scriptId)) errors.push(p);

  /* 设定里写了、却还没被任何节点引用的人物：只提示，不算错。 */
  const storyRefs = new Set<string>();
  try {
    const doc = JSON.parse(storyText);
    const collect = (box: any) => {
      if (!isObj(box)) return;
      for (const v of Array.isArray(box.cast) ? box.cast : []) storyRefs.add(`characters:${v}`);
      for (const v of Array.isArray(box.lookup) ? box.lookup : []) storyRefs.add(String(v));
      if (typeof box.place === "string" && box.place) storyRefs.add(`locations:${box.place}`);
    };
    for (const node of Object.values(isObj(doc?.nodes) ? doc.nodes : {}) as any[]) collect(node);
    // 半开放剧本：人物多半写在事件里，不写在节点上。
    const worldEvents = isObj(doc?.world?.events) ? doc.world.events : {};
    for (const ev of Object.values(worldEvents) as any[]) collect(ev);
  } catch { /* 已报语法错 */ }
  /* 掉落正文和掉落物对不对得上：正文说「一板止痛片」、实际给「绷带」这种，玩家一眼就看出来。只提示。 */
  try {
    const doc = JSON.parse(storyText);
    const items = isObj(doc?.items) ? doc.items : {};
    const loot = isObj(doc?.loot) ? doc.loot : {};
    for (const [tableId, table] of Object.entries(loot)) {
      const bands = Array.isArray((table as any)?.bands) ? (table as any).bands : [];
      bands.forEach((band: any, bi: number) => {
        if (!isObj(band) || typeof band.text !== "string") return;
        const text = String(band.text);
        for (const id of Array.isArray(band.items) ? band.items : []) {
          const name = String(items[String(id)]?.name || "");
          if (!name) continue;
          const tail = name.length >= 3 ? name.slice(-2) : name;
          if (text.includes(name) || text.includes(tail)) continue;
          warns.push({
            line: 1, field: `loot["${tableId}"].bands[${bi}].text`,
            message: `这一段掉「${name}」，正文里却没提到，玩家会觉得对不上`,
            scriptId, file: storyFile,
          });
        }
      });
    }
  } catch { /* 已报语法错 */ }

  for (const { kind, entries } of details) {
    if (kind !== "characters") continue;
    entries.forEach((e: any, i: number) => {
      if (!isObj(e) || !e.id) return;
      if (storyRefs.has(`characters:${e.id}`)) return;
      warns.push({
        line: 1, field: `entries[${i}]`,
        message: `人物 ${e.name || e.id}（${e.id}）还没被任何节点 cast 引用；写进剧情或从档案里删掉`,
        scriptId, file: loreRel(r, kind),
      });
    });
  }

  return { errors, warns };
}

/* 重建一份故事的清单，返回写入路径。 */
export function rebuildManifest(themesDir: string, rel: string, storyId: string): string {
  return writeManifest(themesDir, rel, buildManifest(themesDir, rel, storyId));
}

export { bundleVersion, bundleSig } from "./manifest.ts";
