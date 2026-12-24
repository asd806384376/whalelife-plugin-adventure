/* 网页版（web 对话）玩家身份：web 会话没有 QQ 号，存档键改用玩家 id。
 * - 第一次在网页会话里玩时先问名字，存成 `web-<名字>`；说「随便」时按会话 id 派生。
 * - 绑定关系记在 data/web-players.json（会话 id → 玩家键），重启宿主后同一会话还能接上。
 * - `web-` 前缀和 QQ 数字号天然分开：QQ 那边不认 web- 键，网页这边也不认 qq 参数，互不覆盖。
 * - 这里不写死任何 QQ 号、名字、本机地址或音色；名字只做路径安全清理，文件写失败也不卡游戏。
 */
import fs from "node:fs";
import path from "node:path";

export const WEB_PREFIX = "web-";
export const WEB_NAME_MAX = 16;

/* 判断这次工具调用是不是网页版会话：渠道是 web，或会话 id 是宿主生成的 web_<uuid>。 */
export function isWebSession(session: any): boolean {
  if (!session || typeof session !== "object") return false;
  const ch = String(session.channel || session.origin?.channel || "").trim().toLowerCase();
  if (ch === "web") return true;
  const id = String(session.id || "");
  return /^web_/i.test(id);
}

export function isWebKey(key: any): boolean {
  return /^web-/i.test(String(key ?? "").trim());
}

export type NameParse = { kind: "name"; name: string } | { kind: "derive" } | { kind: "invalid" };

const DERIVE_WORDS = /^(?:随便|你起|你定|你看着办|随你|跳过|不想起|不起|算了|不要|不用|无名|匿名|guest)$/i;
const NOT_NAME = /^(?:开一局|开一把|开始|继续|换个题材|换题材|换个剧本|换剧本|帮助|存个档|读档|看看档|状态|世界状态|朗读(?:\s*(?:开|关|打开|关闭))?|重开一局|换档|备份|我选\s*\d+|1|2|3|4)$/;

/* 把玩家回的话解析成名字：
 *   "小明" / "我叫小明" / "我是 阿岑 吧" → { kind: "name", name }
 *   "随便" / "你起" / "跳过"        → { kind: "derive" }（按会话 id 派生）
 *   空、太长、只有符号、像游戏指令     → { kind: "invalid" } */
export function parsePlayerName(raw: string): NameParse {
  let t = String(raw ?? "").trim();
  if (!t) return { kind: "invalid" };
  t = t.replace(/^[「“"'‘【\[（(]+|[」”"'’】\]）)]+$/g, "").trim();
  if (DERIVE_WORDS.test(t)) return { kind: "derive" };
  t = t.replace(/^(?:我叫|我的名字(?:是|叫)?|名字(?:是|叫)?|叫我|我是|就叫|叫)\s*/, "").trim();
  t = t.replace(/(?:吧|呀|啊|哦|啦|就行|就好|好了|可以吗|行吗)+$/g, "").trim();
  t = t.replace(/^[「“"'‘【\[（(]+|[」”"'’】\]）)]+$/g, "").trim();
  if (!t || NOT_NAME.test(t)) return { kind: "invalid" };
  const key = webPlayerKey(t);
  if (!key) return { kind: "invalid" };
  return { kind: "name", name: key.slice(WEB_PREFIX.length) };
}

/* 名字 → 存档键 `web-<名字>`：只留字母/数字/汉字/下划线/连字符，空白并成下划线；
 * 去掉首尾符号；1–16 个字；只含符号、为空或过长都返回 null。 */
export function webPlayerKey(name: string): string | null {
  const raw = String(name ?? "").trim().replace(/^web[-_]\s*/i, "");
  const cleaned = raw
    .replace(/\s+/g, "_")
    .replace(/[^\p{L}\p{N}\p{M}_-]/gu, "")
    .replace(/^[-_]+|[-_]+$/g, "");
  const chars = Array.from(cleaned);
  if (!chars.length || chars.length > WEB_NAME_MAX) return null;
  if (!chars.some((c) => /[\p{L}\p{N}]/u.test(c))) return null;
  return WEB_PREFIX + chars.join("");
}

/* 不想起名字时按会话 id 派生：web_<uuid> → web-s<末 8 位>，同一个会话固定同一个键。 */
export function deriveWebKey(sessionId: string): string {
  const id = String(sessionId || "").replace(/[^A-Za-z0-9]/g, "");
  const tail = id.slice(-8).toLowerCase();
  return WEB_PREFIX + "s" + (tail || "guest");
}

/* 会话 id → 玩家键 的绑定表，存在 data/web-players.json。坏文件/写失败都静默跳过。 */
export class WebPlayers {
  readonly file: string;
  private map: Record<string, string> = {};

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "web-players.json");
    this.load();
  }

  private load(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      const src = raw && typeof raw === "object" && raw.players && typeof raw.players === "object" ? raw.players : raw;
      if (!src || typeof src !== "object" || Array.isArray(src)) return;
      for (const [sid, key] of Object.entries(src)) {
        if (typeof key === "string" && isWebKey(key) && !/[/\\]|\.\./.test(key)) this.map[sid] = key;
      }
    } catch { /* 第一次用或文件坏了：当作还没有绑定 */ }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp-${process.pid}`;
      const text = JSON.stringify({ version: 1, players: this.map }, null, 2);
      fs.writeFileSync(tmp, text, "utf8");
      try { fs.renameSync(tmp, this.file); }
      catch { fs.writeFileSync(this.file, text, "utf8"); try { fs.unlinkSync(tmp); } catch { /* ignore */ } }
    } catch { /* 绑定写盘失败不卡游戏：内存里仍能用 */ }
  }

  keyOf(sessionId: string): string | null {
    return this.map[String(sessionId ?? "")] || null;
  }

  bind(sessionId: string, key: string): void {
    const sid = String(sessionId ?? "");
    if (!sid || !isWebKey(key) || /[/\\]|\.\./.test(key)) return;
    this.map[sid] = key;
    this.save();
  }

  nameOf(key: string): string {
    return String(key ?? "").replace(/^web-/i, "");
  }

  all(): Record<string, string> { return { ...this.map }; }
}

export type AdventureLike = { handle(key: string, text: string): string };

/* 网页会话的入口层：未绑定时先问名字，拿到名字后绑定并接着处理刚才那句话；
 * 已绑定就直接按 `web-<名字>` 交给引擎，开局流程（选档 → 要不要听朗读）完全照旧。 */
export class WebGate {
  private pending = new Map<string, string>();
  private engine: AdventureLike;
  private players: WebPlayers;

  constructor(engine: AdventureLike, players: WebPlayers) {
    this.engine = engine;
    this.players = players;
  }

  keyFor(sessionId: string): string | null {
    return this.players.keyOf(String(sessionId ?? "").trim() || "web_unknown");
  }

  handle(sessionId: string, text: string): string {
    const sid = String(sessionId ?? "").trim() || "web_unknown";
    const bound = this.players.keyOf(sid);
    if (bound) return this.engine.handle(bound, text);
    const pending = this.pending.get(sid);
    if (pending === undefined) {
      this.pending.set(sid, text);
      return [
        "这是网页版，没有 QQ 号：网页版存档单独起个名字，记成 web-<名字>，和 QQ 玩家分开、不互通。",
        "先告诉我你叫什么？回一个 1–16 个字的名字就行；懒得想就说「随便」，我按会话号给你起一个。",
      ].join("\n");
    }
    const parsed = parsePlayerName(text);
    let key: string | null = null;
    if (parsed.kind === "name") key = webPlayerKey(parsed.name);
    else if (parsed.kind === "derive") key = deriveWebKey(sid);
    if (!key) {
      return "这个名字用不了（1–16 个字，中文、字母、数字都行，不能是游戏指令）。再回一个吧；说「随便」也行。";
    }
    this.players.bind(sid, key);
    this.pending.delete(sid);
    return `好，记下了：${key}（网页版存档，和 QQ 不互通）。\n\n` + this.engine.handle(key, pending);
  }

  status(sessionId: string): string {
    const sid = String(sessionId ?? "").trim() || "web_unknown";
    const key = this.players.keyOf(sid);
    if (!key) return "这个网页会话还没起名字，也没开局。说「开一局」或「换个题材」，第一次会先问名字。";
    return this.engine.handle(key, "我这局玩到哪了");
  }
}
