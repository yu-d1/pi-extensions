import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { disconnectBrowser } from "./src/browser.js";
import {
  CDP_TOOL_NAME_SET,
  loadConfig,
  type CdpBrowserConfig,
} from "./src/config.js";
import {
  enforceToolConfig,
  getCdpArgumentCompletions,
  handleCdpCommand,
  syncStatusBar,
} from "./src/menu.js";
import { registerBrowserTools } from "./src/tools.js";

function buildPromptSection(cfg: CdpBrowserConfig): string {
  const lines: string[] = [
    "[CDP Playwright 浏览器]",
    `当前通过 Playwright 连接 CDP 浏览器：${cfg.cdpUrl}，默认操作超时 ${cfg.actionTimeout} 秒。`,
  ];

  if (cfg.localLanHost) {
    lines.push(
      `跨机网络提示：浏览器与本机不在同一台电脑，本机内网地址为 ${cfg.localLanHost}。`,
      `访问本机服务时请使用本机内网地址 + 端口（例如 http://${cfg.localLanHost}:<端口>），不要直接用 localhost 或 127.0.0.1（页面内请求的本机接口地址同样需使用该内网地址，且本机服务需监听 0.0.0.0）。`,
      `若向 browser_navigate 或 browser_tabs(new) 传入 localhost / 127.0.0.1，插件也会自动替换为主机 ${cfg.localLanHost}。`,
    );
  }

  if (cfg.vncUrl) {
    lines.push(`已配置实时预览 VNC 地址：${cfg.vncUrl}（执行操作时会在命令行日志中输出此地址供用户观看）。`);
  }

  lines.push(
    "标签页隔离：仅操作和关闭本插件新建（及从中弹出）的标签页，首次操作会自动新建标签页，不会修改用户原有的标签页。",
    "资源清理：任务全部完成且无需继续查看时，请调用 browser_tabs(action=\"close\") 关闭本次打开的标签页；会话退出或停用插件时也会自动清理。",
    "操作建议：交互前优先调用 browser_snapshot 获取最新页面元素 ref 编号与选择器；必要时使用 browser_screenshot 检查页面渲染。",
  );

  return lines.join("\n");
}

export default function cdpBrowserExtension(pi: ExtensionAPI) {
  const initialConfig = loadConfig();

  // 注册浏览器工具；未启用或单独停用的工具 defaultActive=false，不会注入给模型
  registerBrowserTools(pi, initialConfig);

  pi.on("session_start", async (_event, ctx) => {
    const cfg = loadConfig();
    enforceToolConfig(pi, cfg);
    syncStatusBar(ctx, cfg);
  });

  pi.on("before_agent_start", async (event) => {
    const cfg = loadConfig();
    enforceToolConfig(pi, cfg);
    if (!cfg.enabled) {
      delete event.systemPromptOptions.sections["cdp-browser"];
      return;
    }

    const activeTools = pi.getActiveTools();
    const hasActiveBrowserTool = activeTools.some((name) => CDP_TOOL_NAME_SET.has(name));
    if (!hasActiveBrowserTool) {
      delete event.systemPromptOptions.sections["cdp-browser"];
      return;
    }

    event.systemPromptOptions.sections["cdp-browser"] = buildPromptSection(cfg);
  });

  pi.on("session_shutdown", async () => {
    await disconnectBrowser();
  });

  pi.registerCommand("cdp", {
    description: "配置 Playwright CDP 浏览器插件（启用开关、CDP/内网/VNC 地址）",
    getArgumentCompletions: getCdpArgumentCompletions,
    handler: async (args, ctx) => {
      await handleCdpCommand(pi, args, ctx);
    },
  });
}
