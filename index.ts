/* WhaleLife 插件入口。
 * 宿主没有公开私聊消息接收器，故通过工具把玩家原话交给引擎。
 * 引擎行为与题材格式和 Python 版完全一致。
 */
import type { Context } from "whalelife";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AdventureEngine } from "./engine.ts";
import { createPanelHandler } from "./admin/server.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB_BASE = "/plugins/adventure";

export async function apply(ctx: Context): Promise<void> {
  const engine = new AdventureEngine(here);
  const senderBySession = new Map<string, string>();

  // 宿主后台的「设置」入口：与独立面板共用同一套处理逻辑，同源 iframe 无需令牌。
  // 宿主的 web.page 只接 GET、web.api 只接 POST，且都是精确路径匹配，故逐个注册。
  const panel = createPanelHandler({
    base: WEB_BASE, hostCheck: false,
    // 后台改完某号的存档，让引擎丢掉内存里的旧会话；否则玩家下一句话会把旧进度重新落盘。
    onPlayerChanged: (qq: string) => engine.dropSession(qq),
  });
  ctx.web.page(WEB_BASE + "/settings", (req, res) => panel(req, res), {
    title: "文字冒险 · 设置", settings: true, navigation: true,
  });
  for (const p of ["/api/state", "/api/players", "/api/config", "/api/reference", "/api/theme", "/api/lore",
    "/api/lore/entries"]) {
    ctx.web.page(WEB_BASE + p, (req, res) => panel(req, res));
  }
  for (const p of ["/api/validate", "/api/config/save", "/api/save", "/api/create", "/api/notes",
    "/api/toggle", "/api/manifest", "/api/player/restart", "/api/player/abandon", "/api/player/delete"]) {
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
    description: "文字冒险引擎：把白名单好友的原话原样交给引擎，处理选项、搜刮、骰子、存档和指令（含「我选 1」「继续」「存个档」「换个剧本」「我玩医院那条」「这条玩腻了换一个」等大白话）。开新局只认「开一局」「我玩XX那条」「换个题材」这类明确说法；好友没在局里却只说「1」「继续」「我选2」，引擎会先回「要开一局吗？」等对方说「开」，别替她当成开了局。好友在局里说短句时必须调本工具，别当闲聊自己答。text 填原话，qq 填对方 QQ 号，省略时取当前会话最近发信人；细则查 tool_guide。",
    schema: {
      text: { type: "string" },
      qq: { type: "string" },
    },
    danger: "safe",
    async run(args: any, session: any) {
      const sid = session?.id ? String(session.id) : "";
      const qq = String(args?.qq || (sid && senderBySession.get(sid)) || "");
      if (!qq) return "不知道是哪个号——把 qq 参数（对方 QQ 号）填上再来一次。";
      const text = String(args?.text || "");
      if (!text.trim()) return "没收到玩家说的话。";
      try {
        return engine.handle(qq, text);
      } catch (error: any) {
        ctx.logger.error("文字冒险处理失败", { message: String(error?.message || error) });
        return "这局卡住了，换个说法再试一次。";
      }
    },
  });

  ctx.tools.register({
    name: "adventure_status",
    description: "查某个 QQ 是否在文字冒险局里、玩到哪；拿不准好友那句「我选 1」是不是游戏指令时先调它确认。管理员传 backup:true 跑备份与闲置清理。细则查 tool_guide。",
    schema: {
      qq: { type: "string" },
      backup: { type: "boolean" },
    },
    danger: "safe",
    async run(args: any, session: any) {
      const sid = session?.id ? String(session.id) : "";
      /* 解析不到人问号就别猜：猜成 "unknown" 会把新局写进一个不属于任何人的目录。 */
      const qq = String(args?.qq || (sid && senderBySession.get(sid)) || "");
      if (!qq) return "要知道是哪个 QQ 才能查——把 qq 参数填上（好友的 QQ 号）。";
      if (args?.backup === true) return engine.handle(qq, "备份");
      return engine.handle(qq, "我这局玩到哪了");
    },
  });

  ctx.logger.info("文字冒险已加载", { themes: engine.registry.list().length });
}
