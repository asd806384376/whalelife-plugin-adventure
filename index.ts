/* WhaleLife 插件入口。
 * 宿主没有公开私聊消息接收器，故通过工具把玩家原话交给引擎。
 * 引擎行为与题材格式和 Python 版完全一致。
 */
import type { Context } from "whalelife";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AdventureEngine } from "./engine.ts";
import { Narrator } from "./narrator.ts";
import { TtsLocator, normalizeBaseUrl } from "./tts-probe.ts";
import { WebGate, WebPlayers, isWebSession, isWebKey } from "./web-player.ts";
import { createPanelHandler } from "./admin/server.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB_BASE = "/plugins/adventure";

export async function apply(ctx: Context): Promise<void> {
  const engine = new AdventureEngine(here);
  const senderBySession = new Map<string, string>();
  // 网页版（web 对话）没有 QQ 号：存档键用 web-<名字>，第一次先问名字；和 QQ 玩家分开、不互通。
  const webPlayers = new WebPlayers(engine.store.dataDir);
  const webGate = new WebGate(engine, webPlayers);

  // 语音模块是可选服务：只用来读它当前配置的本机 TTS 地址/音色/播放器设置（运行时读，不写死）。
  let voice: any = null;
  try { voice = (ctx as any).get("voice", false) || null; } catch { voice = null; }
  const tts = new TtsLocator({
    pluginDir: here,
    getConfig: () => engine.config.tts,
    getVoice: () => voice,
    logger: ctx.logger,
  });
  if (typeof (ctx as any).optional === "function") {
    (ctx as any).optional("voice", (binding: any) => {
      voice = binding?.service || null;
      // 语音模块比本插件晚就绪时，若启动那次没探到，再探一次（仍只在启动期，不是每回合查）。
      if (voice && tts.isSettled() && !tts.hasEndpoint()) void tts.locate(true).catch(() => null);
    });
  }
  const narrator = new Narrator({
    getTarget: () => tts.resolve(),
    getVoice: () => voice,
    getConfig: () => { engine.config.refresh(); return engine.config.tts; },
    logger: ctx.logger,
  });
  engine.setNarrator(narrator);
  // 启动时探一次本机 TTS（稍等可选服务绑定落定），结果记进 config.json 的 tts.detected；探不到就静默跳过。
  const probeTimer = setTimeout(() => { void tts.locate().catch(() => null); }, 80);
  ctx.effect(() => () => { clearTimeout(probeTimer); narrator.dispose(); });

  // 宿主后台的「设置」入口：与独立面板共用同一套处理逻辑，同源 iframe 无需令牌。
  // 宿主的 web.page 只接 GET、web.api 只接 POST，且都是精确路径匹配，故逐个注册。
  const panel = createPanelHandler({
    base: WEB_BASE, hostCheck: false,
    // 后台改完某号的存档，让引擎丢掉内存里的旧会话；否则玩家下一句话会把旧进度重新落盘。
    onPlayerChanged: (qq: string) => engine.dropSession(qq),
    // 后台「重新探测」：用启动时那份定位器强制重探，结果照旧写回 config.json 的 tts.detected。
    onTtsProbe: async () => {
      engine.config.refresh();
      const target = await tts.locate(true);
      engine.config.refresh();
      return { target, detected: engine.config.tts.detected, manual: normalizeBaseUrl(engine.config.tts.url) };
    },
    // 后台「试听一句」：走和回合朗读同一条合成/播放链路（新回合会先打断它）。
    onTtsPreview: async (text?: string) => {
      engine.config.refresh();
      return await narrator.preview(text);
    },
  });
  ctx.web.page(WEB_BASE + "/settings", (req, res) => panel(req, res), {
    title: "文字冒险 · 设置", settings: true, navigation: true,
  });
  for (const p of ["/api/state", "/api/players", "/api/config", "/api/reference", "/api/theme", "/api/lore",
    "/api/lore/entries"]) {
    ctx.web.page(WEB_BASE + p, (req, res) => panel(req, res));
  }
  for (const p of ["/api/validate", "/api/config/save", "/api/save", "/api/create", "/api/notes",
    "/api/toggle", "/api/manifest", "/api/player/restart", "/api/player/abandon", "/api/player/delete",
    "/api/player/readaloud", "/api/tts/probe", "/api/tts/preview", "/api/tts/devices"]) {
    ctx.web.api(WEB_BASE + p, (req, res) => panel(req, res));
  }

  const off = ctx.on("channel/message", (message: any) => {
    const sessionId = message?.session || message?.sessionId;
    const sender = message?.sender || message?.senderId || message?.from;
    if (sessionId && sender) senderBySession.set(String(sessionId), String(sender));
  });
  ctx.effect(() => off);

  ctx.tools.register({
    name: "adventure_handle",
    description: "文字冒险引擎：把白名单好友的原话原样交给引擎，处理选项、搜刮、骰子、存档和指令（含「我选 1」「继续」「存个档」「换个剧本」「我玩医院那条」「这条玩腻了换一个」「朗读 开」「朗读 关」等大白话）。开新局只认「开一局」「我玩XX那条」「换个题材」这类明确说法，引擎会先回「【选分类】」列出分类（甜品级 / 恐怖 / 怪谈，回数字或分类名），只有一本的分类会直接进入，否则回「【分类名】选一本」列出该分类下的剧本（回数字或本名）；把对方回的每一句原样交给引擎，别替她选。选完剧本后甜品级会回「开局选档」让对方选 无血条 / 简单 / 普通 / 困难（回 1-4 或档名都行），选完档还会问一句「要不要听朗读」，把对方回的档位、以及回的「听」或「不听」都原样交给引擎，别替她跳过这两步；怪谈类不弹选档，直接进第一回合正文后再问一句「要不要听朗读」，同样把「听 / 不听」原样传进来、别替她答；在选分类或选剧本时对方说「算了」，第二层会退回分类、第一层会取消并回到原来的局，也把原话传进来即可；好友没在局里却只说「1」「继续」「我选2」，引擎会先回「要开一局吗？」等对方说「开」，别替她当成开了局。朗读开着时每回合只念叙事正文（选项列表不念），用启动时探到的本机 TTS 直接播，不归模型管，也别再调别的语音工具去念。好友在局里说短句时必须调本工具，别当闲聊自己答。text 填原话，qq 填对方 QQ 号，省略时取当前会话最近发信人；网页版（web 对话）会话没有 QQ 号：不要填 qq，也别自己编一个，本工具会先问玩家名字并存成 web-<名字>（和 QQ 玩家分开、不互通），把玩家回的名字原样传进来就行，之后照常传每句话；细则查 tool_guide。",
    schema: {
      text: { type: "string" },
      qq: { type: "string" },
    },
    danger: "safe",
    async run(args: any, session: any) {
      const web = isWebSession(session);
      const sid = String(session?.id || (web ? session?.peer : "") || "");
      const text = String(args?.text || "");
      if (!text.trim()) return "没收到玩家说的话。";
      try {
        if (web) return webGate.handle(sid, text);
        const qq = String(args?.qq || (sid && senderBySession.get(sid)) || "");
        if (!qq) return "不知道是哪个号——把 qq 参数（对方 QQ 号）填上再来一次。";
        if (isWebKey(qq)) return "web- 开头的是网页版玩家，只能在网页会话里玩，QQ 这边不通。";
        return engine.handle(qq, text);
      } catch (error: any) {
        ctx.logger.error("文字冒险处理失败", { message: String(error?.message || error) });
        return "这局卡住了，换个说法再试一次。";
      }
    },
  });

  ctx.tools.register({
    name: "adventure_status",
    description: "查某个 QQ 是否在文字冒险局里、玩到哪；拿不准好友那句「我选 1」是不是游戏指令时先调它确认。管理员传 backup:true 跑备份与闲置清理。网页版（web 对话）会话不用填 qq，会自动查当前网页会话绑定的 web-<名字>。细则查 tool_guide。",
    schema: {
      qq: { type: "string" },
      backup: { type: "boolean" },
    },
    danger: "safe",
    async run(args: any, session: any) {
      const web = isWebSession(session);
      const sid = String(session?.id || (web ? session?.peer : "") || "");
      if (web) return webGate.status(sid);
      /* 解析不到人问号就别猜：猜成 "unknown" 会把新局写进一个不属于任何人的目录。 */
      const qq = String(args?.qq || (sid && senderBySession.get(sid)) || "");
      if (!qq) return "要知道是哪个 QQ 才能查——把 qq 参数填上（好友的 QQ 号）。";
      if (isWebKey(qq)) return "web- 开头的是网页版玩家，只能在网页会话里查。";
      if (args?.backup === true) return engine.handle(qq, "备份");
      return engine.handle(qq, "我这局玩到哪了");
    },
  });

  ctx.logger.info("文字冒险已加载", { themes: engine.registry.list().length });
}
