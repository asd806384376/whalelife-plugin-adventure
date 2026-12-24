/* 本地自测，不参与宿主运行。
 * node --experimental-strip-types cli.ts --selftest
 * node --experimental-strip-types cli.ts --check
 * node --experimental-strip-types cli.ts --verify     交稿前用：重建清单 + 整包校验
 * node --experimental-strip-types cli.ts 12345 "换个题材 丧尸"
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { AdventureEngine } from "./engine.ts";
import { checkAllThemes, rebuildManifest } from "./validate.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const engine = new AdventureEngine(here);

function pathToEnding(engine: AdventureEngine, s: any): number[] | null {
  const theme = engine.registry.load(s.theme);
  const nodes = theme?.nodes || {};
  const visited = new Set<string>();

  const targets = (c: any): string[] => {
    const out: string[] = [];
    if (c.to) out.push(c.to);
    for (const spec of [c.check, c.gamble]) {
      if (!spec) continue;
      for (const value of Object.values(spec.outcomes || {}) as any[]) if (value?.to) out.push(value.to);
      for (const key of ["to", "failTo"]) if (spec[key]) out.push(spec[key]);
      for (const side of ["good", "bad"]) {
        const t = (spec[side] || {}).to;
        if (t) out.push(t);
      }
    }
    return out;
  };

  const walk = (id: string, acc: number[]): number[] | null => {
    if (visited.has(id) || !nodes[id]) return null;
    visited.add(id);
    const node = nodes[id];
    if (node.ending) return acc;
    /* 先走不用掷骰的普通选项（必到），再试要判定的选项——免得自测被连续掷骰失败绕回原地。 */
    const options: { i: number; c: any; risky: boolean }[] = [];
    for (let i = 0; i < (node.choices || []).length; i++) {
      const c = node.choices[i];
      const req = c.require || {};
      if (req.flag && !(s.flags || []).includes(req.flag)) continue;
      if (req.notFlag && (s.flags || []).includes(req.notFlag)) continue;
      options.push({ i, c, risky: !!(c.check || c.gamble) });
    }
    options.sort((a, b) => Number(a.risky) - Number(b.risky));
    for (const { i, c } of options) {
      for (const t of targets(c)) {
        const found = walk(t, acc.concat(i + 1));
        if (found) return found;
      }
    }
    visited.delete(id); // 只挡当前路径上的环，别的分支还能再走到这里
    return null;
  };

  return walk(s.node, []);
}

function selftest(): boolean {
  /* 自测在临时目录里跑，不往真实 data/ 里塞假玩家；跑完连目录一起删。 */
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "adventure-selftest-"));
  const engine = new AdventureEngine(here, {
    dataDir: path.join(sandbox, "data"),
    archiveDir: path.join(sandbox, "archive"),
    backupDir: path.join(sandbox, "backups"),
  });
  try {
    return runSelftest(engine);
  } finally {
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* 删不掉就留着 */ }
  }
}

function runSelftest(engine: AdventureEngine): boolean {
  const qq = "node-selftest";
  const steps = [
    "开始", "换个题材", "换个题材 丧尸", "普通", "不听", "我选 1", "存个档",
    "我选 3", "重掷", "读档", "看看档", "我这局玩到哪了", "/save",
    "继续", "换个题材", "算了", "重开一局", "不玩了",
  ];
  const failures: string[] = [];
  const rolls: Record<string, number> = {};
  for (const step of steps) {
    const reply = engine.handle(qq, step);
    console.log(`\n>>> ${step}\n${reply}`);
    if (!reply || typeof reply !== "string") failures.push(step);
    const m = reply.match(/掷 D100 = (\d+)/);
    if (m && (step === "我选 3" || step === "重掷")) rolls[step] = Number(m[1]);
    if (step === "重掷" && !reply.includes("重掷（代价")) failures.push("重掷");
    if (step === "/save" && !reply.includes("普通文字")) failures.push("斜杠当普通字");
  }
  if (rolls["我选 3"] !== undefined && rolls["我选 3"] === rolls["重掷"]) {
    failures.push("重掷没有换骰点");
  }

  const qq2 = "node-selftest-ending";
  engine.handle(qq2, "换个题材 丧尸");
  engine.handle(qq2, "普通");
  engine.handle(qq2, "不听");
  let last = "";
  for (let i = 0; i < 20; i++) {
    const s = (engine as any).getSession(qq2);
    const p = pathToEnding(engine, s);
    if (!p) break;
    last = engine.handle(qq2, `我选 ${p[0]}`);
    if (last.includes("【结局：")) break;
  }
  console.log(`\n>>> 结局路径\n${last}`);
  if (!last.includes("【结局：")) failures.push("结局路径");

  console.log("\n自测结果：" + (failures.length ? "失败：" + failures.join(", ") : "全部通过"));
  return failures.length === 0;
}

const args = process.argv.slice(2);
if (args.includes("--check")) {
  const problems = checkAllThemes(here);
  const errors = problems.filter((p) => !p.startsWith("提示 "));
  console.log(problems.length ? problems.join("\n") : "全部剧本校验通过");
  if (!errors.length && problems.length) console.log("\n只有提示，没有错误。");
  process.exit(errors.length ? 1 : 0);
} else if (args.includes("--verify")) {
  /* 写本子时交稿前跑这一条：先按设定文件重建清单（清单不手写），再整包校验。 */
  const themesDir = path.join(here, "themes");
  try {
    const index = JSON.parse(fs.readFileSync(path.join(themesDir, "index.json"), "utf8"));
    for (const group of index.categories || []) {
      for (const script of group.scripts || []) {
        const rel = String(script.path || "").replace(/\/+$/, "");
        if (!rel) continue;
        if (!fs.existsSync(path.join(themesDir, rel, "story.json"))) continue;
        try { rebuildManifest(themesDir, rel, String(script.id || "")); } catch { /* 清单重建失败交给下面的校验报 */ }
      }
    }
  } catch { /* 索引坏了交给 checkAllThemes 报 */ }
  const onlyArg = args[args.indexOf("--verify") + 1];
  const only = onlyArg && !onlyArg.startsWith("--") ? onlyArg : undefined;
  const problems = checkAllThemes(here, { verify: true, only });
  const errors = problems.filter((p) => !p.startsWith("提示 "));
  console.log(problems.length ? problems.join("\n") : "全部剧本校验通过");
  if (!errors.length && problems.length) console.log("\n只有提示，没有错误。");
  process.exit(errors.length ? 1 : 0);
} else if (args.includes("--selftest")) {
  process.exit(selftest() ? 0 : 1);
} else if (args.includes("--manifest")) {
  /* 重建全部故事的极简清单：设定文件加完条目后跑一次。 */
  const themesDir = path.join(here, "themes");
  const index = JSON.parse(fs.readFileSync(path.join(themesDir, "index.json"), "utf8"));
  let n = 0;
  for (const group of index.categories || []) {
    for (const script of group.scripts || []) {
      const rel = String(script.path || "").replace(/\/+$/, "");
      if (!rel) continue;
      const abs = rebuildManifest(themesDir, rel, String(script.id || ""));
      console.log(`清单已重建：${path.relative(here, abs).replace(/\\/g, "/")}`);
      n++;
    }
  }
  console.log(`共 ${n} 份故事。`);
} else if (args.includes("--world")) {
  /* 半开放剧本的结构速览：阶段表、每个阶段三个池子各有几条、结局条件差什么。 */
  const want = args[args.indexOf("--world") + 1];
  const { worldOf, stagesOf, stageLabel, endingsOf, meterValue, POOL_CLASSES, POOL_LABEL, COUNTERS } = await import("./world.ts");
  const themesDir = path.join(here, "themes");
  const index = JSON.parse(fs.readFileSync(path.join(themesDir, "index.json"), "utf8"));
  let shown = 0;
  for (const group of index.categories || []) {
    for (const script of group.scripts || []) {
      if (want && String(script.id) !== want && String(script.path) !== want) continue;
      const file = path.join(themesDir, String(script.path || ""), "story.json");
      let theme: any = null;
      try { theme = JSON.parse(fs.readFileSync(file, "utf8")); } catch { continue; }
      const world = worldOf(theme);
      if (!world) continue;
      shown++;
      console.log(`\n${script.title || script.id}（${script.id}）`);
      const meters = Object.entries(world.meters || {})
        .map(([k, d]: [string, any]) => `${d?.label || k} ${meterValue(world, k, d?.start ?? 0)}`).join(" · ");
      console.log(`  世界状态：${meters}`);
      for (const stage of stagesOf(world)) {
        const pools = stage.pools || {};
        const counts = POOL_CLASSES
          .map((c: string) => `${POOL_LABEL[c] || c} ${(pools[c] || []).length}`).join(" / ");
        const tick = stage.tick ? `每 ${stage.tick.everyHours} 小时变一次` : "不变";
        console.log(`  第 ${stage.fromDay} 天起 · ${stageLabel(stage)}｜${tick}｜池子 ${counts}｜世界事件 ${(stage.beats || []).length} 条` +
          (stage.pressure ? `\n      压力：${stage.pressure}` : ""));
      }
      for (const ending of endingsOf(world)) {
        const req = Object.entries(ending.require || {}).map(([k, v]: [string, any]) => {
          if (k === "zones" || k === "flags") return `进过/达成 ${v?.has ?? v}`;
          return `${COUNTERS[k] || k} ≥ ${v?.gte ?? v}`;
        }).join("、");
        console.log(`  结局「${ending.name}」第 ${ending.afterDay ?? world.endAfterDay ?? 3} 天起可收尾，条件：${req || "（无）"}`);
      }
    }
  }
  console.log(shown ? `\n共 ${shown} 份半开放剧本。` : "\n没有写 world 段的剧本（都是节点式）。");
} else if (args[0] && args[1]) {
  console.log(engine.handle(args[0], args.slice(1).join(" ")));
} else {
  console.log("用法：cli.ts <qq> <消息> | --check | --verify | --selftest");
}
