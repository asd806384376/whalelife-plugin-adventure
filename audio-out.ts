/* 文字冒险 · 本机扬声器选择
 *
 * Windows 用系统自带的 WinMM waveOut 枚举/播放到指定输出设备（扬声器、耳机、HDMI）。
 * 不写死任何设备名、编号：设备列表每次从本机现查；配置里只存用户选中的设备名。
 * 其他平台或 PowerShell/WinMM 不可用时一律返回失败，由调用方回退系统默认或静默跳过。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";

export type AudioDevice = { id: number; name: string };
export type AudioListResult = { ok: boolean; devices: AudioDevice[]; message?: string };
export type AudioPlayResult = { ok: boolean; code?: number; message?: string };

/* C# 帮助类：WinMM waveOut 枚举设备 + 把 PCM WAV 写到指定设备（空设备名 = 系统默认 WAVE_MAPPER）。
 * 只用 Windows 自带 winmm.dll，不依赖任何第三方组件。 */
const CSHARP = String.raw`
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class WhaleAudioOut {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct WAVEOUTCAPS {
    public ushort wMid;
    public ushort wPid;
    public uint vDriverVersion;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
    public string szPname;
    public uint dwFormats;
    public ushort wChannels;
    public ushort wReserved1;
    public uint dwSupport;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct WAVEFORMATEX {
    public ushort wFormatTag;
    public ushort nChannels;
    public uint nSamplesPerSec;
    public uint nAvgBytesPerSec;
    public ushort nBlockAlign;
    public ushort wBitsPerSample;
    public ushort cbSize;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct WAVEHDR {
    public IntPtr lpData;
    public uint dwBufferLength;
    public uint dwBytesRecorded;
    public IntPtr dwUser;
    public uint dwFlags;
    public uint dwLoops;
    public IntPtr lpNext;
    public IntPtr reserved;
  }

  [DllImport("winmm.dll")]
  public static extern uint waveOutGetNumDevs();
  [DllImport("winmm.dll", CharSet = CharSet.Unicode)]
  public static extern uint waveOutGetDevCapsW(UIntPtr uDeviceID, out WAVEOUTCAPS pwic, uint cbwic);
  [DllImport("winmm.dll")]
  public static extern int waveOutOpen(out IntPtr hwo, UIntPtr uDeviceID, ref WAVEFORMATEX pwfx, IntPtr dwCallback, IntPtr dwInstance, uint fdwOpen);
  [DllImport("winmm.dll")]
  public static extern int waveOutPrepareHeader(IntPtr hwo, IntPtr pwh, uint cbwh);
  [DllImport("winmm.dll")]
  public static extern int waveOutWrite(IntPtr hwo, IntPtr pwh, uint cbwh);
  [DllImport("winmm.dll")]
  public static extern int waveOutUnprepareHeader(IntPtr hwo, IntPtr pwh, uint cbwh);
  [DllImport("winmm.dll")]
  public static extern int waveOutReset(IntPtr hwo);
  [DllImport("winmm.dll")]
  public static extern int waveOutClose(IntPtr hwo);

  private static string[] DeviceNames() {
    uint n = waveOutGetNumDevs();
    string[] names = new string[n];
    for (uint i = 0; i < n; i++) {
      WAVEOUTCAPS caps;
      uint rc = waveOutGetDevCapsW(new UIntPtr(i), out caps, (uint)Marshal.SizeOf(typeof(WAVEOUTCAPS)));
      names[i] = rc == 0 ? (caps.szPname ?? "") : "";
    }
    return names;
  }

  /* 每行：设备编号<TAB>设备名（UTF-8）。 */
  public static string ListRaw() {
    string[] names = DeviceNames();
    StringBuilder sb = new StringBuilder();
    for (int i = 0; i < names.Length; i++) {
      if (names[i].Length == 0) continue;
      sb.Append(i.ToString());
      sb.Append('\t');
      sb.Append(names[i]);
      sb.Append('\n');
    }
    return sb.ToString();
  }

  private static int FindDevice(string deviceName) {
    if (string.IsNullOrEmpty(deviceName)) return -1; // 默认设备
    string[] names = DeviceNames();
    for (int i = 0; i < names.Length; i++) {
      if (names[i] == deviceName) return i;
    }
    return -2; // 找不到
  }

  private static int ReadInt16(byte[] b, int off) {
    return (int)(short)(b[off] | (b[off + 1] << 8));
  }

  private static int ReadInt32(byte[] b, int off) {
    return b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24);
  }

  /* 返回码：0 成功；2 文件太短；3 没有可用音频数据；4 非 PCM；5 设备找不到；
   * 10+rc waveOutOpen 失败；20+rc 准备缓冲失败；30+rc 写入失败。 */
  public static int Play(string file, string deviceName) {
    byte[] all;
    try { all = File.ReadAllBytes(file); } catch { return 2; }
    if (all.Length < 44) return 2;
    int pos = 12;
    int fmtTag = 0, channels = 0, bits = 0, sampleRate = 0, blockAlign = 0;
    int dataOff = -1, dataLen = 0;
    while (pos + 8 <= all.Length) {
      string id = Encoding.ASCII.GetString(all, pos, 4);
      int rawSize = ReadInt32(all, pos + 4);
      int body = pos + 8;
      int avail = all.Length - body;
      // 流式 WAV 的长度字段可能写成 0xFFFFFFFF（读成 -1）或 0：按剩下的实际字节算，别当坏文件。
      int size = (rawSize < 0 || rawSize > avail) ? avail : rawSize;
      if (id == "fmt " && size >= 16 && body + 16 <= all.Length) {
        fmtTag = ReadInt16(all, body);
        channels = ReadInt16(all, body + 2);
        sampleRate = ReadInt32(all, body + 4);
        blockAlign = ReadInt16(all, body + 12);
        bits = ReadInt16(all, body + 14);
      } else if (id == "data") {
        dataOff = body;
        dataLen = (rawSize <= 0) ? avail : size;
        break;
      }
      if (size == 0) break;
      pos = body + size + (size & 1);
    }
    if (dataOff < 0 || dataLen <= 0 || channels <= 0 || sampleRate <= 0 || bits <= 0) return 3;
    if (fmtTag != 1) return 4; // 只认 PCM（本机 TTS 返回的 WAV 通常是 16-bit PCM）

    int devIndex = FindDevice(deviceName ?? "");
    if (devIndex == -2) return 5;
    uint devId = devIndex < 0 ? 0xFFFFFFFFu : (uint)devIndex;

    WAVEFORMATEX wfx = new WAVEFORMATEX();
    wfx.wFormatTag = (ushort)fmtTag;
    wfx.nChannels = (ushort)channels;
    wfx.nSamplesPerSec = (uint)sampleRate;
    wfx.nBlockAlign = (ushort)blockAlign;
    wfx.wBitsPerSample = (ushort)bits;
    wfx.nAvgBytesPerSec = (uint)(sampleRate * blockAlign);
    wfx.cbSize = 0;

    IntPtr hwo;
    int rc = waveOutOpen(out hwo, new UIntPtr(devId), ref wfx, IntPtr.Zero, IntPtr.Zero, 0);
    if (rc != 0) return 10 + Math.Abs(rc);

    byte[] data = new byte[dataLen];
    Buffer.BlockCopy(all, dataOff, data, 0, dataLen);
    GCHandle pin = GCHandle.Alloc(data, GCHandleType.Pinned);
    int hdrSize = Marshal.SizeOf(typeof(WAVEHDR));
    IntPtr phdr = Marshal.AllocHGlobal(hdrSize);
    try {
      WAVEHDR hdr = new WAVEHDR();
      hdr.lpData = pin.AddrOfPinnedObject();
      hdr.dwBufferLength = (uint)data.Length;
      Marshal.StructureToPtr(hdr, phdr, false);
      rc = waveOutPrepareHeader(hwo, phdr, (uint)hdrSize);
      if (rc != 0) return 20 + Math.Abs(rc);
      rc = waveOutWrite(hwo, phdr, (uint)hdrSize);
      if (rc != 0) {
        waveOutUnprepareHeader(hwo, phdr, (uint)hdrSize);
        return 30 + Math.Abs(rc);
      }
      long durationMs = (long)dataLen * 1000L / Math.Max(1L, (long)sampleRate * Math.Max(1, blockAlign));
      long maxMs = Math.Max(5000L, durationMs + 5000L);
      long waited = 0;
      while (waited < maxMs) {
        WAVEHDR cur = (WAVEHDR)Marshal.PtrToStructure(phdr, typeof(WAVEHDR));
        if ((cur.dwFlags & 1u) != 0u) break; // WHDR_DONE
        Thread.Sleep(20);
        waited += 20;
      }
      waveOutReset(hwo);
      waveOutUnprepareHeader(hwo, phdr, (uint)hdrSize);
    } finally {
      Marshal.FreeHGlobal(phdr);
      if (pin.IsAllocated) pin.Free();
      waveOutClose(hwo);
    }
    return 0;
  }
}
`;

function psCommand(script: string): string[] {
  return ["-NoProfile", "-NonInteractive", "-Command", script];
}

function powershellExe(): string {
  const ps = path.join(
    process.env.SystemRoot || process.env.windir || "C:\\Windows",
    "System32", "WindowsPowerShell", "v1.0", "powershell.exe",
  );
  return fs.existsSync(ps) ? ps : "powershell.exe";
}

function runOneShot(script: string, timeoutMs: number): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(powershellExe(), psCommand(script), { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e: any) {
      resolve({ code: null, out: "", err: String(e?.message || e) });
      return;
    }
    let out = "", err = "";
    let done = false;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, out, err });
    };
    const timer = setTimeout(() => { killProcess(child); finish(null); }, timeoutMs);
    child.stdout?.on("data", (d) => { out += String(d); });
    child.stderr?.on("data", (d) => { err += String(d); });
    child.on("error", (e: any) => { err += String(e?.message || e); finish(null); });
    child.on("exit", (code) => finish(code));
  });
}

function killProcess(child: ChildProcess | null | undefined): void {
  if (!child || child.killed) return;
  try { child.kill(); } catch { /* ignore */ }
  if (process.platform === "win32" && child.pid) {
    try { spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }); } catch { /* ignore */ }
  }
}

/** 解析 `编号<TAB>设备名` 行（忽略空行；名字去掉首尾空白但不改写内部字符）。 */
export function parseDeviceList(raw: string): AudioDevice[] {
  const out: AudioDevice[] = [];
  for (const line of String(raw || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const at = line.indexOf("\t");
    if (at <= 0) continue;
    const id = Number(line.slice(0, at));
    const name = line.slice(at + 1).trim();
    if (!Number.isFinite(id) || !name) continue;
    if (out.some((d) => d.name === name)) continue;
    out.push({ id, name });
  }
  return out;
}

/** 枚举本机输出设备。失败（非 Windows / PowerShell 不可用 / 超时）返回 ok:false 和空列表。 */
export async function listOutputDevices(opts: { timeoutMs?: number } = {}): Promise<AudioListResult> {
  if (process.platform !== "win32") return { ok: false, devices: [], message: "只有 Windows 支持直接选择输出设备，其他系统走系统默认" };
  const script = [
    "$ErrorActionPreference='Stop'",
    "$code = @'",
    CSHARP,
    "'@",
    "Add-Type -TypeDefinition $code",
    "$raw = [WhaleAudioOut]::ListRaw()",
    "[Console]::Out.WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($raw)))",
  ].join("\n");
  const r = await runOneShot(script, opts.timeoutMs ?? 12_000);
  if (r.code !== 0) {
    const msg = String(r.err || "").trim().split(/\r?\n/)[0] || "本机音频设备枚举失败";
    return { ok: false, devices: [], message: msg.slice(0, 200) };
  }
  try {
    const line = r.out.trim().split(/\r?\n/).pop() || "";
    const raw = Buffer.from(line, "base64").toString("utf8");
    return { ok: true, devices: parseDeviceList(raw) };
  } catch (e: any) {
    return { ok: false, devices: [], message: String(e?.message || "设备列表解析失败") };
  }
}

type Pending = {
  kind: "play";
  resolve: (r: AudioPlayResult) => void;
  timer: ReturnType<typeof setTimeout> | null;
  cleanup: () => void;
};

/** 常驻 PowerShell 播放器：启动时编译一次，之后每块语音直接把 WAV 写到指定设备（减少每回合的启动延迟）。
 * 失败/超时/打断会杀掉子进程，下一块再懒启动；不为任何具体设备名做特殊处理。 */
export class AudioOut {
  private worker: ChildProcess | null = null;
  private ready: Promise<void> | null = null;
  private pending: Pending | null = null;
  private disposed = false;
  private readonly timeoutMs: number;
  private readonly spawnImpl: typeof spawn;

  constructor(opts: { timeoutMs?: number; spawnImpl?: typeof spawn } = {}) {
    this.timeoutMs = opts.timeoutMs ?? 45_000;
    this.spawnImpl = opts.spawnImpl || spawn;
  }

  private workerScript(): string {
    return [
      "$ErrorActionPreference='Stop'",
      "$code = @'",
      CSHARP,
      "'@",
      "Add-Type -TypeDefinition $code",
      "[Console]::Out.WriteLine('READY')",
      "[Console]::Out.Flush()",
      "while ($true) {",
      "  $line = [Console]::In.ReadLine()",
      "  if ($line -eq $null) { break }",
      "  if ([string]::IsNullOrWhiteSpace($line)) { continue }",
      "  try {",
      "    $req = $line | ConvertFrom-Json",
      "    if ($req.op -eq 'play') {",
      "      $p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$req.path))",
      "      $d = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$req.device))",
      "      $rc = [WhaleAudioOut]::Play($p, $d)",
      "      [Console]::Out.WriteLine('D:' + $rc)",
      "    }",
      "  } catch {",
      "    $msg = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$_.Exception.Message))",
      "    [Console]::Out.WriteLine('E:' + $msg)",
      "  }",
      "  [Console]::Out.Flush()",
      "}",
    ].join("\n");
  }

  private failPending(code = -1, message = "播放被打断或辅助进程退出"): void {
    const p = this.pending;
    this.pending = null;
    if (!p) return;
    if (p.timer) clearTimeout(p.timer);
    try { p.cleanup(); } catch { /* ignore */ }
    p.resolve({ ok: false, code, message });
  }

  private killWorker(): void {
    const w = this.worker;
    this.worker = null;
    this.ready = null;
    killProcess(w);
  }

  private ensureWorker(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("已关闭"));
    if (this.worker && this.ready) return this.ready;
    let child: ChildProcess;
    try {
      child = this.spawnImpl(powershellExe(), psCommand(this.workerScript()), { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e: any) {
      return Promise.reject(e);
    }
    this.worker = child;
    let buf = "";
    let resolveReady!: () => void;
    let rejectReady!: (e: Error) => void;
    const ready = new Promise<void>((res, rej) => { resolveReady = res; rejectReady = rej; });
    this.ready = ready;
    let readyDone = false;
    const failReady = (msg: string) => {
      if (readyDone) return;
      readyDone = true;
      rejectReady(new Error(msg));
    };
    const markReady = () => {
      if (readyDone) return;
      readyDone = true;
      resolveReady();
    };
    let stderr = "";
    child.stderr?.on("data", (d) => { stderr += String(d); });
    child.stdout?.on("data", (d) => {
      buf += String(d);
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        if (line === "READY") { markReady(); continue; }
        if (line.startsWith("D:")) {
          const p = this.pending;
          this.pending = null;
          if (p) {
            if (p.timer) clearTimeout(p.timer);
            try { p.cleanup(); } catch { /* ignore */ }
            const code = Number(line.slice(2));
            p.resolve({ ok: code === 0, code, ...(code === 0 ? {} : { message: playFailureText(code) }) });
          }
          continue;
        }
        if (line.startsWith("E:")) {
          let msg = "辅助进程报错";
          try { msg = Buffer.from(line.slice(2), "base64").toString("utf8"); } catch { /* ignore */ }
          this.failPending(-2, msg);
          continue;
        }
      }
    });
    child.on("error", (e: any) => {
      const msg = String(e?.message || e);
      failReady(msg);
      this.failPending(-1, msg);
      if (this.worker === child) { this.worker = null; this.ready = null; }
    });
    child.on("exit", (code) => {
      const msg = `播放辅助进程退出（${code ?? "?"}）${stderr ? "：" + stderr.trim().split(/\r?\n/)[0] : ""}`;
      failReady(msg);
      this.failPending(-1, msg);
      if (this.worker === child) { this.worker = null; this.ready = null; }
    });
    return ready;
  }

  /** 把 WAV 播到指定输出设备（deviceName 为空 = 系统默认）。signal 打断时终止辅助进程并返回 ok:false。 */
  async play(wavPath: string, deviceName: string, signal?: AbortSignal): Promise<AudioPlayResult> {
    if (signal?.aborted) return { ok: false, code: -1, message: "已打断" };
    if (process.platform !== "win32") return { ok: false, code: -3, message: "非 Windows 不支持指定设备" };
    if (this.disposed) return { ok: false, code: -3, message: "已关闭" };
    if (this.pending) return { ok: false, code: -4, message: "正在播放上一段" };
    try {
      await this.ensureWorker();
    } catch (e: any) {
      return { ok: false, code: -1, message: String(e?.message || e) };
    }
    if (signal?.aborted) return { ok: false, code: -1, message: "已打断" };
    const child = this.worker;
    if (!child || !child.stdin) return { ok: false, code: -1, message: "播放辅助进程未就绪" };
    return await new Promise<AudioPlayResult>((resolve) => {
      const onAbort = () => {
        this.killWorker();
        this.failPending(-1, "已打断");
      };
      const timer = setTimeout(() => {
        this.killWorker();
        this.failPending(-5, "播放超时");
      }, this.timeoutMs);
      const cleanup = () => { try { signal?.removeEventListener("abort", onAbort); } catch { /* ignore */ } };
      this.pending = { kind: "play", resolve, timer, cleanup };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      try {
        const req = {
          op: "play",
          path: Buffer.from(wavPath, "utf8").toString("base64"),
          device: Buffer.from(String(deviceName || ""), "utf8").toString("base64"),
        };
        child.stdin!.write(JSON.stringify(req) + "\n");
      } catch (e: any) {
        this.killWorker();
        this.failPending(-1, String(e?.message || e));
      }
    });
  }

  dispose(): void {
    this.disposed = true;
    this.killWorker();
    this.failPending(-1, "已关闭");
  }
}

export function playFailureText(code: number): string {
  if (code === 0) return "";
  if (code === 2) return "音频文件不可读";
  if (code === 3) return "WAV 里没有可用音频数据";
  if (code === 4) return "只支持 PCM WAV，当前音频格式不能直接播到指定设备";
  if (code === 5) return "配置的扬声器不在本机（可能拔掉了），回退系统默认";
  if (code >= 10 && code < 20) return `打开输出设备失败（WinMM ${code - 10}）`;
  if (code >= 20 && code < 30) return `准备音频缓冲失败（WinMM ${code - 20}）`;
  if (code >= 30 && code < 40) return `写入输出设备失败（WinMM ${code - 30}）`;
  return `播放失败（${code}）`;
}

/** 供测试/调试：返回辅助脚本（不含任何具体机器信息）。 */
export function audioHelperScripts(): { list: string; worker: string } {
  return {
    list: "$code = @'\n" + CSHARP + "\n'@",
    worker: new AudioOut({ timeoutMs: 1 }).workerScript(),
  };
}

/** 测试用临时 WAV 生成：短促 PCM 正弦波（只用于验证设备播放链路，不写死任何设备名）。 */
export function makeTestToneWav(ms = 300, sampleRate = 16000): Buffer {
  const samples = Math.max(1, Math.floor((sampleRate * ms) / 1000));
  const dataLen = samples * 2;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataLen, 40);
  for (let i = 0; i < samples; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 2500);
    buf.writeInt16LE(v, 44 + i * 2);
  }
  return buf;
}

/* 暴露给 Narrator 的轻量接口（便于替换/单测）。 */
export type AudioPlayer = {
  play: (wavPath: string, deviceName: string, signal?: AbortSignal) => Promise<AudioPlayResult>;
  dispose?: () => void;
};

export function tmpAudioDir(): string {
  return path.join(os.tmpdir(), "whalelife-adventure-audio");
}
