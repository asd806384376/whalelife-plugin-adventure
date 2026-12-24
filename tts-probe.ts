/* 文字冒险 · 本机 TTS 自动探测
 *
 * 插件启动时只探一次：按候选地址挨个做短超时检查，哪个通就用哪个，结果写进 config.json 的 tts.detected。
 * 候选顺序：手填 tts.url（有就直接用，覆盖自动探测）→ 语音模块当前配置的本机地址（运行时读，不写死）
 *           → 常见本地 TTS 默认端口（127.0.0.1）。
 * 代码里不写死任何具体机器地址、音色 id；探不到就返回 null，朗读静默跳过，不影响游戏。
 */
import fs from "node:fs";
import path from "node:path";

export type TtsTarget = {
  url: string;
  voice?: string;
  model?: string;
  source: "manual" | "probe";
  via?: string;
};

export type TtsDetected = {
  ok: boolean;
  url?: string;
  voice?: string;
  model?: string;
  via?: string;
  checkedAt?: string;
};

export type TtsConfig = {
  url: string;
  voice: string;
  model: string;
  /** 选电脑上的哪个扬声器/耳机输出（设备名；留空=系统默认）。 */
  outputDevice: string;
  probeUrls: string[];
  detected: TtsDetected | null;
};

export const DEFAULT_PROBE_TIMEOUT_MS = 450;
/* 常见本地 TTS 服务的默认端口（GPT-SoVITS / Kokoro 系 / openedai-speech / 通用 OpenAI 兼容 / ChatTTS 等）。 */
export const COMMON_LOCAL_TTS_PORTS = [9880, 8880, 8000, 8080, 5000];

const TTS_HINT_KEYS = ["sample_rate", "ws_port", "voices", "voice", "engine", "tts", "speech"];
const TTS_WORD = /tts|speech|voice|audio|kokoro|sovits|chattts|cosy|fish|piper/i;

export function parseTtsConfig(raw: any): TtsConfig {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const det = obj.detected && typeof obj.detected === "object" && !Array.isArray(obj.detected)
    ? obj.detected as TtsDetected : null;
  return {
    url: String(obj.url ?? "").trim(),
    voice: String(obj.voice ?? "").trim(),
    model: String(obj.model ?? "").trim(),
    outputDevice: String(obj.outputDevice ?? "").trim(),
    probeUrls: Array.isArray(obj.probeUrls)
      ? obj.probeUrls.map((x: any) => String(x ?? "").trim()).filter(Boolean) : [],
    detected: det,
  };
}

/* 归一化地址：补 http://、去掉末尾斜杠和 /v1，只认 http/https。 */
export function normalizeBaseUrl(raw: any): string {
  let s = String(raw ?? "").trim();
  if (!s) return "";
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = "http://" + s;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    u.hash = "";
    u.search = "";
    let p = u.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "");
    u.pathname = p || "/";
    return u.toString().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function looksLikeTtsHealth(json: any): boolean {
  if (!json || typeof json !== "object" || Array.isArray(json)) return false;
  if (TTS_HINT_KEYS.some((k) => json[k] !== undefined && json[k] !== null)) return true;
  const model = String(json.model || "").toLowerCase();
  return !!model && TTS_WORD.test(model);
}

type GetResult = { status: number; ok: boolean; text: string; json: any };

async function httpGet(url: string, timeoutMs: number, fetchImpl: any): Promise<GetResult | null> {
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    let text = "";
    try { text = await res.text(); } catch { text = ""; }
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, ok: !!res.ok, text, json };
  } catch {
    return null;
  }
}

/* 探一个候选地址：先 /health，再 /v1/models，最后用空请求探 /v1/audio/speech（不真正合成）。
 * 返回怎么探到的；连不上或不像 TTS 就返回 null。 */
export async function checkTtsEndpoint(
  base: string,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  fetchImpl: any = fetch,
): Promise<{ via: string; model?: string } | null> {
  const health = await httpGet(`${base}/health`, timeoutMs, fetchImpl);
  if (!health) return null; // 连不上/超时：这个地址没有服务
  if (health.ok && looksLikeTtsHealth(health.json)) return { via: "/health" };

  const models = await httpGet(`${base}/v1/models`, timeoutMs, fetchImpl);
  if (models && models.ok && Array.isArray(models.json?.data)) {
    const ids = models.json.data.map((m: any) => String(m?.id || "")).filter(Boolean);
    const ttsId = ids.find((id: string) => TTS_WORD.test(id));
    if (ttsId) return { via: "/v1/models", model: ttsId };
  }

  try {
    const res = await fetchImpl(`${base}/v1/audio/speech`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(timeoutMs),
    });
    try { await res.body?.cancel(); } catch { /* ignore */ }
    // 缺 input / 校验失败 / 忙：都说明这个接口在；404/405 才是没有。
    if ([400, 409, 415, 422].includes(res.status)) return { via: "/v1/audio/speech" };
  } catch { /* ignore */ }
  return null;
}

async function discoverVoice(base: string, timeoutMs: number, fetchImpl: any): Promise<string> {
  const res = await httpGet(`${base}/v1/voices`, timeoutMs, fetchImpl);
  const list = res?.ok ? res.json : null;
  if (!Array.isArray(list)) return "";
  const ids = list
    .map((v: any) => (typeof v === "string" ? v : String(v?.id || v?.voice_id || v?.name || "")))
    .filter(Boolean);
  return ids[0] || "";
}

export type TtsLocatorOptions = {
  pluginDir: string;
  /** 返回当前冒险插件的 tts 配置（含手填 url/voice 与上次探测结果）。 */
  getConfig?: () => TtsConfig | null | undefined;
  /** 可选：语音模块服务，只用来读它当前的本机地址/音色/模型（运行时配置，不写死）。 */
  getVoice?: () => any;
  logger?: { info?: (...args: any[]) => void; warn?: (...args: any[]) => void };
  timeoutMs?: number;
  ports?: number[];
  fetchImpl?: any;
  /** 测试用：不写 config.json。 */
  persist?: boolean;
  now?: () => Date;
};

export class TtsLocator {
  private opts: TtsLocatorOptions;
  private timeoutMs: number;
  private ports: number[];
  private fetchImpl: any;
  private probing: Promise<TtsTarget | null> | null = null;
  private probed: TtsTarget | null = null;
  private done = false;
  private hintCache: Promise<{ url: string; voice: string; model: string }> | null = null;

  constructor(opts: TtsLocatorOptions) {
    this.opts = opts;
    this.timeoutMs = Math.max(50, Number(opts.timeoutMs) || DEFAULT_PROBE_TIMEOUT_MS);
    this.ports = Array.isArray(opts.ports) ? opts.ports : COMMON_LOCAL_TTS_PORTS;
    this.fetchImpl = opts.fetchImpl || fetch;
  }

  private ttsConfig(): TtsConfig {
    try {
      return parseTtsConfig(this.opts.getConfig?.());
    } catch {
      return parseTtsConfig(null);
    }
  }

  private async readVoiceHint(): Promise<{ url: string; voice: string; model: string }> {
    if (!this.hintCache) {
      const task = (async () => {
        try {
          const voice = this.opts.getVoice?.();
          if (!voice || typeof voice.config !== "function") return { url: "", voice: "", model: "" };
          const cfg = await voice.config();
          if (!cfg || cfg.engine !== "local") return { url: "", voice: "", model: "" };
          return {
            url: normalizeBaseUrl(cfg.baseUrl),
            voice: String(cfg.voice || "").trim(),
            model: String(cfg.localModel || "").trim(),
          };
        } catch {
          return { url: "", voice: "", model: "" };
        }
      })();
      this.hintCache = task;
      const hint = await task;
      // 没读到就（或拿到空值）别缓存：语音模块晚点就绪时还能再读。
      if (!hint.url && !hint.voice && this.hintCache === task) this.hintCache = null;
      return hint;
    }
    return this.hintCache;
  }

  /** 启动时调一次：手填地址优先；否则挨个探候选地址，把结果写进 config.json 的 tts.detected。 */
  locate(force = false): Promise<TtsTarget | null> {
    if (this.probing && !force) return this.probing;
    if (this.done && !force) return Promise.resolve(this.probed);
    if (force) this.hintCache = null;
    this.done = false;
    this.probing = this.runProbe();
    return this.probing;
  }

  private async runProbe(): Promise<TtsTarget | null> {
    const cfg = this.ttsConfig();
    const manual = normalizeBaseUrl(cfg.url);
    if (manual) {
      // 手填地址覆盖自动探测：不再扫端口。
      this.probed = null;
      this.done = true;
      this.log("info", "朗读使用手填的 TTS 地址", { url: manual });
      return null;
    }

    const hint = await this.readVoiceHint();
    const candidates: string[] = [];
    if (hint.url) candidates.push(hint.url);
    for (const port of this.ports) candidates.push(`http://127.0.0.1:${port}`);
    for (const extra of cfg.probeUrls) candidates.push(extra);

    const seen = new Set<string>();
    let found: TtsTarget | null = null;
    let tried = 0;
    for (const raw of candidates) {
      const base = normalizeBaseUrl(raw);
      if (!base || seen.has(base)) continue;
      seen.add(base);
      tried++;
      let hit: { via: string; model?: string } | null = null;
      try {
        hit = await checkTtsEndpoint(base, this.timeoutMs, this.fetchImpl);
      } catch {
        hit = null;
      }
      if (!hit) continue;
      let voice = cfg.voice;
      if (!voice && hint.url === base && hint.voice) voice = hint.voice;
      if (!voice) {
        try { voice = await discoverVoice(base, this.timeoutMs, this.fetchImpl); } catch { voice = ""; }
      }
      let model = cfg.model || (hint.url === base ? hint.model : "") || hit.model || "";
      found = {
        url: base,
        voice: voice || undefined,
        model: model || undefined,
        source: "probe",
        via: hit.via,
      };
      break;
    }
    this.probed = found;
    this.done = true;
    this.persistDetected(found);
    if (found) {
      this.log("info", "朗读已找到本机 TTS", { url: found.url, voice: found.voice, via: found.via });
    } else {
      this.log("info", "没探到本机 TTS，朗读将静默跳过", { tried });
    }
    return found;
  }

  /** 启动探测是否已经跑完。 */
  isSettled(): boolean {
    return this.done;
  }

  /** 当前有没有可用目标（手填地址或探测到的地址）。 */
  hasEndpoint(): boolean {
    return !!this.probed || !!normalizeBaseUrl(this.ttsConfig().url);
  }

  /** 每回合合成前取当前目标：只读内存里的探测结果和配置里的手填地址，不重新探测。 */
  async resolve(): Promise<TtsTarget | null> {
    const cfg = this.ttsConfig();
    const manual = normalizeBaseUrl(cfg.url);
    if (manual) {
      let voice = cfg.voice;
      if (!voice) {
        const hint = await this.readVoiceHint();
        if (hint.url === manual && hint.voice) voice = hint.voice;
        else if (this.probed?.url === manual && this.probed.voice) voice = this.probed.voice || "";
      }
      const model = cfg.model || (this.probed?.url === manual ? this.probed.model || "" : "") || "";
      return {
        url: manual,
        voice: voice || undefined,
        model: model || undefined,
        source: "manual",
        via: "manual",
      };
    }
    if (!this.done) {
      try { await this.locate(); } catch { /* ignore */ }
    }
    if (!this.probed) return null;
    return {
      ...this.probed,
      voice: cfg.voice || this.probed.voice,
      model: cfg.model || this.probed.model,
    };
  }

  private persistDetected(found: TtsTarget | null): void {
    if (this.opts.persist === false) return;
    try {
      const file = path.join(this.opts.pluginDir, "config.json");
      let doc: any = {};
      try { doc = JSON.parse(fs.readFileSync(file, "utf8")) || {}; } catch { doc = {}; }
      if (!doc || typeof doc !== "object" || Array.isArray(doc)) doc = {};
      const prev = doc.tts && typeof doc.tts === "object" && !Array.isArray(doc.tts) ? doc.tts : {};
      const prevDet = prev.detected && typeof prev.detected === "object" ? prev.detected : null;
      const next: TtsDetected = {
        ok: !!found,
        ...(found?.url ? { url: found.url } : {}),
        ...(found?.voice ? { voice: found.voice } : {}),
        ...(found?.model ? { model: found.model } : {}),
        ...(found?.via ? { via: found.via } : {}),
        checkedAt: (this.opts.now ? this.opts.now() : new Date()).toISOString(),
      };
      const same = prevDet && !!prevDet.ok === next.ok && prevDet.url === next.url &&
        prevDet.voice === next.voice && prevDet.model === next.model && prevDet.via === next.via;
      if (same) return; // 结果没变就不动文件
      const nextTts = { ...prev, detected: next };
      if (nextTts.url === undefined) nextTts.url = "";
      if (nextTts.voice === undefined) nextTts.voice = "";
      doc.tts = nextTts;
      const tmp = `${file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", "utf8");
      fs.renameSync(tmp, file);
    } catch (e: any) {
      this.log("warn", "朗读 TTS 探测结果写入配置失败", { error: String(e?.message || e) });
    }
  }

  private log(level: "info" | "warn", message: string, meta?: any): void {
    try {
      const fn = level === "warn" ? this.opts.logger?.warn : this.opts.logger?.info;
      fn?.(message, meta);
    } catch { /* ignore */ }
  }
}
