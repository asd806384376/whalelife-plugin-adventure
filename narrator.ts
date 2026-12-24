/* 文字冒险 · 朗读
 *
 * 每回合只念叙事正文：选项列表（1. … 2. …）、状态行、掷骰提示一律不念。
 * 正文按句/段切成小块，逐块走启动时探到的本机 TTS 接口（OpenAI 兼容 /v1/audio/speech）合成，
 * 再依次在本机扬声器播放。不写死任何引擎、地址或音色 id；目标地址由 tts-probe.ts 探测或手填配置给出。
 * 任何一步不可用（没探到 TTS、合成失败、播放失败）都静默跳过，绝不影响游戏回合。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import type { TtsTarget } from "./tts-probe.ts";
import { AudioOut } from "./audio-out.ts";
import type { AudioPlayer } from "./audio-out.ts";

export const HORROR_DIRECTION = "声音压低，语速放慢，低沉而克制，带一点阴森和压迫感。";
/* 后台「试听一句」用的固定短句（不含任何本机地址/音色信息）。 */
export const PREVIEW_SENTENCE = "这是一句朗读试听。能听见，就说明本机的朗读能出声。";

export type VoiceService = {
  /** 语音模块配置（只用来读播放器设置，如 player / playerPath）。 */
  config?: () => Promise<any>;
};

export type NarratorOptions = {
  /** 启动探测一次后缓存的目标地址；手填配置变化时会在下一次取时覆盖。 */
  getTarget?: () => TtsTarget | null | undefined | Promise<TtsTarget | null | undefined>;
  getVoice?: () => VoiceService | null | undefined;
  /** 本插件 config.json 的 tts 配置（只读用 outputDevice，选电脑上的哪个扬声器；留空=系统默认）。 */
  getConfig?: () => any;
  /** 测试用：替换指定设备播放实现（默认走 audio-out.ts 的 WinMM 播放器）。 */
  audio?: AudioPlayer;
  logger?: { warn?: (message: string, meta?: any) => void; info?: (...args: any[]) => void };
  /** 测试用：替换合成实现；返回 WAV 字节，返回 null 表示不可用。 */
  synth?: (text: string, direction: string, signal: AbortSignal) => Promise<Buffer | null>;
  /** 测试用：替换播放实现；返回是否播完。 */
  play?: (wavPath: string, signal: AbortSignal) => Promise<boolean>;
  fetchImpl?: any;
  tmpDir?: string;
  maxChunkChars?: number;
};

/* ---------- 正文清理：只留叙事，选项列表一条都不念 ---------- */

const OPTION_LINE = /^\d+\s*[.、．)）]\s*/;
const DICE_HEAD = /^(?:【[^】]{1,10}】)?掷 D100 = \d+[^。]*。\s*/;
const META_LINE = [
  /^回「我选/, /^回「听」/, /^回数字/, /^说「/, /^这一局收尾了/,
  /^【体力\s/, /^【第\s*\d+\s*天/,
  /^【(?:判定|搏一把|骰子救援|提示|还没有能收尾的经历|开局选档|剧本特性)/,
  /^〔/, // 设定资料块（〔人物·…〕〔地点·…〕等）
  /^状态变化：/, /^世界变化：/,
  /^（[^）]*(?:已经翻空了|刚翻过一遍|无血条档|骰子救援没触发|难度档|这段没有选项|搜刮|判定|经历|档位)[^）]*）?$/,
  /^（[^）]*档[：:][^）]*）?$/, // 档位惩罚说明（简单档：失败惩罚减半）
  /^（\+/, // 计数提示（+ 救人 1、进过 地界 X）
  /^【搜刮】$/,
];

export function cleanNarration(raw: string): string {
  const lines = String(raw || "").replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    let t = line.trim();
    if (!t) continue;
    if (OPTION_LINE.test(t)) continue;
    // 掷骰头去掉，留下后面的叙事正文（例如「【搜刮】掷 D100 = 42。你翻到…」）。
    t = t.replace(DICE_HEAD, "");
    // 结局行末尾的操作提示不念；把「【结局：X】」读成「结局：X。」
    t = t.replace(/说「重开一局」[^。]*。?$/, "").replace(/^【结局：([^】]+)】$/, "结局：$1。");
    t = t.trim();
    if (!t) continue;
    if (OPTION_LINE.test(t)) continue;
    if (META_LINE.some((re) => re.test(t))) continue;
    out.push(t);
  }
  return out.join("\n").trim();
}

/* ---------- 分块：按段/句切，每块不超过 maxChars，避免一发太长卡住 ---------- */

function charLen(s: string): number {
  return Array.from(s).length;
}

function hardSplit(s: string, maxChars: number): string[] {
  const chars = Array.from(s);
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += maxChars) out.push(chars.slice(i, i + maxChars).join(""));
  return out;
}

function splitLongSentence(sentence: string, maxChars: number): string[] {
  if (charLen(sentence) <= maxChars) return [sentence];
  const pieces = sentence.split(/(?<=[，,、：:；;—\-])/).filter(Boolean);
  const out: string[] = [];
  let cur = "";
  for (const piece of pieces) {
    if (charLen(cur + piece) <= maxChars) cur += piece;
    else {
      if (cur) out.push(cur);
      if (charLen(piece) > maxChars) {
        for (const part of hardSplit(piece, maxChars)) out.push(part);
        cur = "";
      } else cur = piece;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function splitNarration(text: string, maxChars = 72): string[] {
  const chunks: string[] = [];
  const paragraphs = String(text || "").split(/\n+/).map((s) => s.trim()).filter(Boolean);
  for (const para of paragraphs) {
    const sentences = para.match(/[^。！？!?…；;]+[。！？!?…；;]*|[。！？!?…；;]+/g) || [para];
    let cur = "";
    const flush = () => {
      const t = cur.trim();
      if (t) chunks.push(t);
      cur = "";
    };
    for (const rawSent of sentences) {
      const sent = rawSent.trim();
      if (!sent) continue;
      const pieces = charLen(sent) > maxChars ? splitLongSentence(sent, maxChars) : [sent];
      for (const piece of pieces) {
        if (charLen(cur + piece) <= maxChars) cur += piece;
        else {
          flush();
          cur = piece;
        }
      }
    }
    flush();
  }
  return chunks;
}

function normChunk(s: string): string {
  return String(s || "").replace(/\s+/g, "").replace(/[，,。.！!？?；;：:、…—\-「」“”"'（）()【】\[\]]/g, "");
}

/* ---------- 合成：直接请求本机 TTS 的 OpenAI 兼容接口 ---------- */

export function speechUrl(base: string): string {
  const root = String(base || "").trim().replace(/\/+$/, "");
  return /\/v1$/i.test(root) ? `${root}/audio/speech` : `${root}/v1/audio/speech`;
}

/* 流式 WAV（边合成边吐）常把 RIFF 与 data 的长度写成 0xFFFFFFFF（或 0）：
 * SoundPlayer / WinMM 按声明长度读会当成空文件/坏文件。这里按实际收到的字节把长度改对，统一成标准 PCM WAV。 */
export function normalizeWav(buf: Buffer): Buffer | null {
  if (!buf || buf.length < 12) return null;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return null;
  let pos = 12;
  let dataOff = -1, dataLen = 0, fmtOk = false;
  let needFix = buf.readUInt32LE(4) !== buf.length - 8;
  while (pos + 8 <= buf.length) {
    const id = buf.toString("ascii", pos, pos + 4);
    const rawSize = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    const avail = buf.length - body;
    if (id === "data") {
      dataOff = body;
      if (rawSize === 0xffffffff || rawSize === 0 || rawSize > avail) {
        dataLen = avail;
        if (rawSize !== avail) needFix = true;
      } else {
        dataLen = rawSize;
        if (rawSize !== avail) needFix = true; // 尾部多余字节按声明长度截掉
      }
      break;
    }
    let size = rawSize;
    if (rawSize === 0xffffffff || rawSize > avail) { size = avail; needFix = true; }
    if (id === "fmt " && size >= 16) fmtOk = true;
    if (size <= 0) break;
    pos = body + size + (size & 1);
  }
  if (dataOff < 0 || dataLen <= 0 || !fmtOk) return null;
  if (!needFix) return buf;
  const padded = dataLen + (dataLen & 1); // RIFF 块按偶数字节对齐
  const out = Buffer.alloc(dataOff + padded);
  buf.copy(out, 0, 0, dataOff); // 保留 RIFF 头与 fmt 等前面的块（data 块头在 dataOff-8）
  buf.copy(out, dataOff, dataOff, dataOff + dataLen);
  out.writeUInt32LE(dataLen, dataOff - 4);
  out.writeUInt32LE(out.length - 8, 4);
  return out;
}

/* 有的服务返回流式 WAV（头里长度写满 / 写 0xFFFFFFFF）、有的返回裸 PCM 加 X-Sample-Rate；统一成可播放的 WAV。 */
export function ensureWav(buf: Buffer, headers?: any): Buffer | null {
  if (!buf || buf.length < 2) return null;
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF") return normalizeWav(buf);
  const type = String(headers?.get?.("content-type") || "").toLowerCase();
  const rateRaw = Number(headers?.get?.("x-sample-rate") || 0);
  const rate = Number.isFinite(rateRaw) && rateRaw >= 8000 && rateRaw <= 192000 ? Math.round(rateRaw) : 0;
  if (rate && (type.includes("pcm") || type.includes("octet-stream") || type.includes("audio/"))) {
    return pcmToWav(buf, rate);
  }
  if (type.includes("wav")) return buf;
  return null;
}

function pcmToWav(pcm: Buffer, rate: number): Buffer {
  const channels = 1;
  const bits = 16;
  const header = Buffer.alloc(44);
  const byteRate = rate * channels * (bits / 8);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(channels * (bits / 8), 32);
  header.writeUInt16LE(bits, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/* ---------- 朗读器 ---------- */

type ActiveTurn = { qq: string; horror: boolean };

export class Narrator {
  private getTarget: () => TtsTarget | null | undefined | Promise<TtsTarget | null | undefined>;
  private getVoice: () => VoiceService | null | undefined;
  private getConfig: () => any;
  private audio: AudioPlayer;
  private logger: NarratorOptions["logger"];
  private synthImpl?: NarratorOptions["synth"];
  private playImpl?: NarratorOptions["play"];
  private fetchImpl: any;
  private tmpDir: string;
  private maxChunkChars: number;

  private lastByQq = new Map<string, Set<string>>();
  private queue: string[] = [];
  private active: ActiveTurn | null = null;
  private token = 0;
  private abort: AbortController | null = null;
  private player: ReturnType<typeof spawn> | null = null;
  private disposed = false;

  constructor(opts: NarratorOptions = {}) {
    this.getTarget = opts.getTarget || (() => null);
    this.getVoice = opts.getVoice || (() => null);
    this.getConfig = opts.getConfig || (() => null);
    this.audio = opts.audio || new AudioOut();
    this.logger = opts.logger;
    this.synthImpl = opts.synth;
    this.playImpl = opts.play;
    this.fetchImpl = opts.fetchImpl || fetch;
    this.tmpDir = opts.tmpDir || path.join(os.tmpdir(), "whalelife-adventure-tts");
    this.maxChunkChars = Math.max(20, Number(opts.maxChunkChars) || 72);
  }

  /* 新回合来了：先打断旧的（停播放器、丢弃还没念的块），再念新回合。
   * 同一段（上一回合念过的块）不再念。 */
  speak(qqRaw: string, rawText: string, opts: { horror?: boolean } = {}): void {
    if (this.disposed) return;
    try {
      const qq = String(qqRaw || "").trim() || "?";
      const cleaned = cleanNarration(rawText);
      if (!cleaned) return;
      const chunks = splitNarration(cleaned, this.maxChunkChars);
      if (!chunks.length) return;
      const prev = this.lastByQq.get(qq) || new Set<string>();
      const fresh = chunks.filter((c) => {
        const n = normChunk(c);
        return !!n && !prev.has(n);
      });
      this.lastByQq.set(qq, new Set(chunks.map(normChunk).filter(Boolean)));
      if (!fresh.length) return;
      this.interrupt();
      this.queue = fresh.slice();
      this.active = { qq, horror: opts.horror === true };
      const token = this.token;
      void this.pump(token);
    } catch (e: any) {
      this.warn("朗读排入失败", e);
    }
  }

  /* 关掉朗读或插件卸载时调用：停掉正在念的和排队中的。 */
  stop(): void {
    this.interrupt();
    this.active = null;
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    try { this.audio.dispose?.(); } catch { /* ignore */ }
  }

  private interrupt(): void {
    this.token++;
    this.queue = [];
    try { this.abort?.abort(); } catch { /* ignore */ }
    this.abort = null;
    this.killPlayer();
  }

  /* 后台「试听一句」：不走回合去重，直接合成并播放一小段；返回第一块是否合成出音频。
   * 播放不阻塞返回（试听音在后台播，新回合/再点一次会先打断）。 */
  async preview(text?: string): Promise<{ ok: boolean; reason?: string }> {
    if (this.disposed) return { ok: false, reason: "朗读器已停用" };
    const cleaned = cleanNarration(String(text || "").trim() || PREVIEW_SENTENCE) || PREVIEW_SENTENCE;
    const chunks = splitNarration(cleaned, this.maxChunkChars);
    if (!chunks.length) return { ok: false, reason: "没有可念的正文" };
    this.stop();
    this.queue = chunks.slice();
    this.active = { qq: "__preview__", horror: false };
    const token = this.token;
    const synthOk = await new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(ok);
      };
      timer = setTimeout(() => done(false), 36_000);
      void this.pump(token, done);
    });
    if (!synthOk) return { ok: false, reason: "本机 TTS 没合成出音频（没探到、没开，或地址不对）" };
    return { ok: true };
  }

  private async pump(token: number, onFirstSynth?: (ok: boolean) => void): Promise<void> {
    let pendingFirst = !!onFirstSynth;
    const settleFirst = (ok: boolean) => {
      if (!pendingFirst) return;
      pendingFirst = false;
      try { onFirstSynth?.(ok); } catch { /* ignore */ }
    };
    try {
      while (token === this.token && !this.disposed) {
        const text = this.queue.shift();
        if (!text) break;
        const turn = this.active;
        if (!turn) break;
        const ac = new AbortController();
        this.abort = ac;
        let wav: Buffer | null = null;
        try {
          wav = await this.synthChunk(text, turn.horror, ac.signal);
        } catch {
          wav = null;
        }
        const usable = !!wav && wav.length >= 44 && token === this.token && !this.disposed;
        settleFirst(usable);
        if (token !== this.token || this.disposed) return;
        if (!usable) break; // 这一回合的语音不可用：剩下的块也不念了
        const ok = await this.playWav(wav!, ac.signal);
        if (token !== this.token || this.disposed) return;
        if (!ok) break; // 播放失败（没声卡/播放器被关）也别反复试
      }
    } catch (e: any) {
      this.warn("朗读播放失败", e);
    } finally {
      settleFirst(false);
      if (token === this.token) {
        this.abort = null;
        this.player = null;
      }
    }
  }

  private warn(message: string, error: any): void {
    try {
      this.logger?.warn?.(message, { error: String(error?.message || error) });
    } catch { /* ignore */ }
  }

  /* ---------- 合成 ---------- */

  private async synthChunk(text: string, horror: boolean, signal: AbortSignal): Promise<Buffer | null> {
    if (this.synthImpl) return await this.synthImpl(text, horror ? HORROR_DIRECTION : "", signal);
    let target: TtsTarget | null = null;
    try { target = (await this.getTarget()) || null; } catch { target = null; }
    if (!target?.url) return null;
    return await this.synthHttp(target, text, horror ? HORROR_DIRECTION : "", signal);
  }

  private async synthHttp(target: TtsTarget, text: string, direction: string, signal: AbortSignal): Promise<Buffer | null> {
    const url = speechUrl(target.url);
    const send = async (withDirection: boolean, withVoice: boolean) => {
      try {
        const body: any = { model: target.model || "tts-1", input: text, response_format: "wav" };
        if (withVoice && target.voice) body.voice = target.voice;
        if (withDirection && direction) body.instructions = direction;
        const timeout = AbortSignal.timeout(30_000);
        const res = await this.fetchImpl(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.any([signal, timeout]),
        });
        if (!res.ok) {
          try { await res.body?.cancel(); } catch { /* ignore */ }
          return { ok: false as const, status: res.status };
        }
        const buf = Buffer.from(await res.arrayBuffer());
        return { ok: true as const, buf, headers: res.headers };
      } catch {
        return { ok: false as const, status: 0 };
      }
    };
    let r = await send(!!direction, true);
    // 有的服务不认 instructions（400/404/422）：去掉 direction 再试一次。
    if (!r.ok && direction && [400, 404, 422].includes(r.status)) r = await send(false, true);
    // 音色 id 服务不认（404）：交给服务默认音色再试一次。
    if (!r.ok && r.status === 404 && target.voice) r = await send(false, false);
    if (!r.ok) return null;
    const wav = ensureWav(r.buf, r.headers);
    return wav && wav.length >= 44 ? wav : null;
  }

  /* ---------- 播放 ---------- */

  private async playWav(wav: Buffer, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    let file = "";
    try {
      fs.mkdirSync(this.tmpDir, { recursive: true });
      file = path.join(this.tmpDir, `turn-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.wav`);
      fs.writeFileSync(file, wav);
      if (this.playImpl) return await this.playImpl(file, signal);
      let cfg: any = null;
      const voice = this.getVoice?.();
      try { cfg = voice && typeof voice.config === "function" ? await voice.config() : null; } catch { cfg = null; }
      // 后台/配置里选了指定扬声器（tts.outputDevice）就先往那个设备播；不可用/没这台设备就回退语音模块默认播放器。
      let device = "";
      try {
        const tts = this.getConfig?.() || null;
        device = String(tts?.outputDevice ?? tts?.tts?.outputDevice ?? "").trim();
      } catch { device = ""; }
      if (device) {
        try {
          const r = await this.audio.play(file, device, signal);
          if (r.ok) return true;
          if (signal.aborted) return false;
        } catch { /* ignore: 回退默认播放 */ }
      }
      return await this.playFile(file, cfg, signal);
    } catch {
      return false;
    } finally {
      if (file) { try { fs.unlinkSync(file); } catch { /* ignore */ } }
    }
  }

  private playerCommand(cfg: any): { exe: string; mode: string } | null {
    const mode = String(cfg?.player || (process.platform === "win32" ? "powershell" : "auto"));
    if (mode === "none") return null;
    if (cfg?.playerPath) return { exe: String(cfg.playerPath), mode };
    if (mode === "powershell" || (mode === "auto" && process.platform === "win32")) {
      const ps = path.join(
        process.env.SystemRoot || process.env.windir || "C:\\Windows",
        "System32", "WindowsPowerShell", "v1.0", "powershell.exe",
      );
      return { exe: fs.existsSync(ps) ? ps : "powershell.exe", mode: "powershell" };
    }
    if (mode === "afplay" || (mode === "auto" && process.platform === "darwin")) return { exe: "afplay", mode: "afplay" };
    if (mode === "aplay") return { exe: "aplay", mode: "aplay" };
    return { exe: "ffplay", mode: "ffplay" };
  }

  private playFile(file: string, cfg: any, signal: AbortSignal): Promise<boolean> {
    const command = this.playerCommand(cfg);
    if (!command) return Promise.resolve(false);
    const escaped = file.replace(/'/g, "''");
    const args = command.mode === "powershell"
      ? ["-NoProfile", "-NonInteractive", "-Command", `$p = New-Object Media.SoundPlayer '${escaped}'; $p.PlaySync()`]
      : command.mode === "ffplay"
        ? ["-nodisp", "-autoexit", "-loglevel", "error", file]
        : [file];
    return new Promise<boolean>((resolve) => {
      let child: ReturnType<typeof spawn>;
      try {
        // 不 detached：留在当前会话里，声音才真的从默认设备出来（语音模块实测过）。
        child = spawn(command.exe, args, { windowsHide: true, stdio: ["ignore", "ignore", "ignore"] });
      } catch {
        resolve(false);
        return;
      }
      this.player = child;
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const onAbort = () => { this.killChild(child); finish(false); };
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        try { signal.removeEventListener("abort", onAbort); } catch { /* ignore */ }
        if (this.player === child) this.player = null;
        resolve(ok);
      };
      timer = setTimeout(() => { this.killChild(child); finish(false); }, 60_000);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) { onAbort(); return; }
      child.on("error", () => finish(false));
      child.on("exit", (code) => finish(code === 0));
    });
  }

  private killChild(child: ReturnType<typeof spawn>): void {
    if (!child || child.killed) return;
    try { child.kill(); } catch { /* ignore */ }
    if (process.platform === "win32" && child.pid) {
      try {
        spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      } catch { /* ignore */ }
    }
  }

  private killPlayer(): void {
    const child = this.player;
    this.player = null;
    if (child) this.killChild(child);
  }
}
