import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { disconnectBrowser, getConnectionStatus, testCdpConnection } from "./browser.js";
import {
  CDP_TOOLS_META,
  CDP_TOOL_NAMES,
  CDP_TOOL_NAME_SET,
  DEFAULT_CONFIG,
  configFilePath,
  formatConfigSummary,
  getEnabledToolNames,
  loadConfig,
  normalizeCdpUrl,
  normalizeLanHost,
  normalizeVncUrl,
  resetConfig,
  saveConfig,
  type CdpBrowserConfig,
} from "./config.js";
import { pickEnabledTools } from "./toggle-selector.js";

// ── 工具激活与状态栏同步 ──────────────────────────

/** 主动应用当前插件与单个工具的启用状态（在用户修改启用配置后调用） */
export function applyPluginToolState(pi: ExtensionAPI, cfg: CdpBrowserConfig): void {
  const current = pi.getActiveTools();
  const base = current.filter((name) => !CDP_TOOL_NAME_SET.has(name));
  const next = cfg.enabled ? [...base, ...getEnabledToolNames(cfg)] : base;

  const unchanged =
    next.length === current.length && next.every((name, idx) => name === current[idx]);
  if (!unchanged) {
    pi.setActiveTools(next);
  }
}

/** 仅剔除未启用插件或已单独停用的工具，不强行重新开启已被其他方式停用的工具 */
export function enforceToolConfig(pi: ExtensionAPI, cfg: CdpBrowserConfig): void {
  const current = pi.getActiveTools();
  const allowed = new Set(getEnabledToolNames(cfg));
  const filtered = current.filter(
    (name) => !CDP_TOOL_NAME_SET.has(name) || allowed.has(name),
  );
  if (filtered.length !== current.length) {
    pi.setActiveTools(filtered);
  }
}

export function syncStatusBar(ctx: ExtensionContext, cfg: CdpBrowserConfig): void {
  if (!ctx.hasUI) return;
  if (!cfg.enabled) {
    ctx.ui.setStatus("cdp-browser", undefined);
    return;
  }
  ctx.ui.setStatus("cdp-browser", "🌐 CDP");
}

async function applyEnabledChange(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  nextEnabled: boolean,
): Promise<CdpBrowserConfig> {
  const current = loadConfig();
  const saved = saveConfig({ ...current, enabled: nextEnabled });
  applyPluginToolState(pi, saved);
  if (!saved.enabled) {
    await disconnectBrowser();
  }
  syncStatusBar(ctx, saved);
  return saved;
}

// ── 输入辅助 ──────────────────────────────────────

async function readOptionalField(
  ctx: ExtensionContext,
  title: string,
  currentValue: string,
  placeholder: string,
): Promise<string | null | undefined> {
  const raw = await ctx.ui.input(
    `${title}（当前: ${currentValue || "未配置"}；回车保持原值，输入 - 清空）`,
    placeholder,
  );
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return currentValue;
  if (trimmed === "-") return null;
  return trimmed;
}

// ── 交互式配置菜单 ────────────────────────────────

const MENU_BACK = "返回";
const TIMEOUT_CHOICES = ["10", "15", "30", "60", "120", "自定义"];

function showStatusSummary(pi: ExtensionAPI, ctx: ExtensionContext): void {
  const cfg = loadConfig();
  const conn = getConnectionStatus();
  const activeCount = pi.getActiveTools().filter((t) => CDP_TOOL_NAME_SET.has(t)).length;
  ctx.ui.notify(
    [
      formatConfigSummary(cfg),
      `当前连接状态: ${conn.connected ? `已连接 (${conn.activeUrl ?? "无活跃页"})` : "未连接"}`,
      `已激活工具数: ${activeCount}/${CDP_TOOL_NAMES.length}`,
    ].join("\n"),
    "info",
  );
}

async function enableMenu(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  const cfg = loadConfig();
  const pick = await ctx.ui.select(
    `插件启用状态（当前: ${cfg.enabled ? "已开启" : "已停用"}）`,
    ["启用", "停用"],
  );
  if (!pick) return;

  const nextEnabled = pick === "启用";
  const updated = await applyEnabledChange(pi, ctx, nextEnabled);
  const count = getEnabledToolNames(updated).length;
  ctx.ui.notify(
    updated.enabled
      ? `已启用 CDP 浏览器插件（已注入 ${count} 个工具）`
      : "已停用 CDP 浏览器插件（已移除工具并断开连接）",
    "info",
  );
}

function saveDisabledToolsFromSelection(
  pi: ExtensionAPI,
  selectedIds: string[],
): CdpBrowserConfig {
  const selectedSet = new Set(selectedIds);
  const disabledTools = CDP_TOOL_NAMES.filter((name) => !selectedSet.has(name));
  const saved = saveConfig({ ...loadConfig(), disabledTools });
  applyPluginToolState(pi, saved);
  return saved;
}

async function toolsMenuFallback(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  while (true) {
    const cfg = loadConfig();
    const disabled = new Set(cfg.disabledTools);
    const options = [
      ...CDP_TOOLS_META.map(
        (t) => `${disabled.has(t.name) ? "已停用" : "已启用"} ${t.name} (${t.label})`,
      ),
      "完成",
    ];
    const choice = await ctx.ui.select("CDP 浏览器 - 工具启用", options);
    if (!choice || choice === "完成") break;

    const target = CDP_TOOLS_META.find((t) => choice.includes(`${t.name} `));
    if (!target) continue;

    if (disabled.has(target.name)) disabled.delete(target.name);
    else disabled.add(target.name);

    const saved = saveConfig({
      ...cfg,
      disabledTools: CDP_TOOL_NAMES.filter((n) => disabled.has(n)),
    });
    applyPluginToolState(pi, saved);
  }
}

async function toolsMenu(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  const cfg = loadConfig();
  const disabledSet = new Set(cfg.disabledTools);
  const initialMarked = CDP_TOOL_NAMES.filter((name) => !disabledSet.has(name));

  if (ctx.mode !== "tui" || typeof ctx.ui?.custom !== "function") {
    await toolsMenuFallback(pi, ctx);
    const latest = loadConfig();
    ctx.ui.notify(
      `当前已启用工具: ${CDP_TOOL_NAMES.length - latest.disabledTools.length}/${CDP_TOOL_NAMES.length}`,
      "info",
    );
    return;
  }

  const result = await pickEnabledTools(ctx, {
    title: "CDP 浏览器 - 工具启用",
    subtitle: "勾选的工具会在插件启用时注入给模型",
    countLabel: "已启用",
    items: CDP_TOOLS_META.map((t) => ({
      id: t.name,
      label: t.name,
      badge: t.label,
      detail: t.summary,
    })),
    initialMarked,
    onSave: async (selected) => {
      saveDisabledToolsFromSelection(pi, selected);
    },
  });

  if (result) {
    const saved = saveDisabledToolsFromSelection(pi, result);
    const count = CDP_TOOL_NAMES.length - saved.disabledTools.length;
    ctx.ui.notify(
      `工具配置已保存: ${count}/${CDP_TOOL_NAMES.length} 个已启用${saved.enabled ? "" : "（插件总开关当前为停用）"}`,
      "info",
    );
  }
}

async function configMenu(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  while (true) {
    const cfg = loadConfig();
    const enabledToolCount = CDP_TOOL_NAMES.length - cfg.disabledTools.length;
    const options = [
      "CDP 地址",
      "本机内网地址",
      "VNC 预览地址",
      `操作超时（${cfg.actionTimeout}s）`,
      `工具启用（${enabledToolCount}/${CDP_TOOL_NAMES.length}）`,
      "恢复默认",
      MENU_BACK,
    ];

    const choice = await ctx.ui.select("CDP 浏览器 - 配置", options);
    if (!choice || choice === MENU_BACK) break;

    if (choice === "CDP 地址") {
      const input = await ctx.ui.input(
        `浏览器 CDP 地址（当前: ${cfg.cdpUrl || "未配置"}）`,
        cfg.cdpUrl || "http://127.0.0.1:9222",
      );
      if (input === undefined) continue;
      const normalized = normalizeCdpUrl(input);
      if (!normalized) {
        ctx.ui.notify("CDP 地址不能为空", "warning");
        continue;
      }
      const changed = normalized !== cfg.cdpUrl;
      const saved = saveConfig({ ...cfg, cdpUrl: normalized });
      if (changed) await disconnectBrowser();
      ctx.ui.notify(`已保存 CDP 地址: ${saved.cdpUrl}`, "info");
      continue;
    }

    if (choice === "本机内网地址") {
      const input = await readOptionalField(
        ctx,
        "本机内网地址（跨电脑时填写）",
        cfg.localLanHost,
        "192.168.1.100",
      );
      if (input === undefined) continue;
      const nextHost = input === null ? "" : normalizeLanHost(input);
      const saved = saveConfig({ ...cfg, localLanHost: nextHost });
      ctx.ui.notify(
        saved.localLanHost ? `已保存本机内网地址: ${saved.localLanHost}` : "已清空本机内网地址",
        "info",
      );
      continue;
    }

    if (choice === "VNC 预览地址") {
      const input = await readOptionalField(
        ctx,
        "实时预览 VNC 地址",
        cfg.vncUrl,
        "http://192.168.1.50:6080/vnc.html",
      );
      if (input === undefined) continue;
      const nextVnc = input === null ? "" : normalizeVncUrl(input);
      const saved = saveConfig({ ...cfg, vncUrl: nextVnc });
      syncStatusBar(ctx, saved);
      ctx.ui.notify(
        saved.vncUrl ? `已保存 VNC 预览地址: ${saved.vncUrl}` : "已清空 VNC 预览地址",
        "info",
      );
      continue;
    }

    if (choice.startsWith("操作超时")) {
      const pick = await ctx.ui.select("操作超时（秒）", TIMEOUT_CHOICES);
      if (!pick) continue;
      let nextSeconds = cfg.actionTimeout;
      if (pick === "自定义") {
        const raw = await ctx.ui.input("超时秒数（3-300）", String(cfg.actionTimeout));
        if (raw === undefined) continue;
        const n = Number(raw.trim());
        if (!Number.isFinite(n) || n < 3 || n > 300) {
          ctx.ui.notify("请输入 3 到 300 之间的数字", "error");
          continue;
        }
        nextSeconds = Math.round(n);
      } else {
        nextSeconds = Number(pick);
      }
      const saved = saveConfig({ ...cfg, actionTimeout: nextSeconds });
      ctx.ui.notify(`已保存操作超时: ${saved.actionTimeout} 秒`, "info");
      continue;
    }

    if (choice.startsWith("工具启用")) {
      await toolsMenu(pi, ctx);
      continue;
    }

    if (choice === "恢复默认") {
      const ok = await ctx.ui.confirm("恢复默认", "确定将配置恢复为默认值？");
      if (!ok) continue;
      const saved = resetConfig();
      applyPluginToolState(pi, saved);
      await disconnectBrowser();
      syncStatusBar(ctx, saved);
      ctx.ui.notify("已恢复默认配置", "info");
    }
  }
}

async function runInteractiveMenu(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  const cfg = loadConfig();
  const choice = await ctx.ui.select("CDP 浏览器", [
    `启用（${cfg.enabled ? "已开启" : "已停用"}）`,
    "配置",
    "查看",
    "测试连接",
  ]);
  if (!choice) return;

  if (choice.startsWith("启用")) {
    await enableMenu(pi, ctx);
  } else if (choice === "配置") {
    await configMenu(pi, ctx);
  } else if (choice === "查看") {
    showStatusSummary(pi, ctx);
  } else if (choice === "测试连接") {
    ctx.ui.notify(`正在测试连接: ${cfg.cdpUrl} ...`, "info");
    const result = await testCdpConnection(cfg.cdpUrl);
    ctx.ui.notify(result.message, result.ok ? "info" : "error");
  }
}

// ── 命令参数与补全 ────────────────────────────────

const SUBCOMMANDS = [
  { value: "on", label: "on", description: "启用插件并注入浏览器工具" },
  { value: "off", label: "off", description: "停用插件并从模型移除工具" },
  { value: "cdp", label: "cdp <url>", description: "设置浏览器 CDP 地址" },
  { value: "lan", label: "lan <host|->", description: "设置或清空本机内网地址" },
  { value: "vnc", label: "vnc <url|->", description: "设置或清空实时预览 VNC 地址" },
  { value: "tools", label: "tools", description: "配置单个工具的启用与停用" },
  { value: "test", label: "test", description: "测试当前 CDP 地址连通性" },
  { value: "status", label: "status", description: "查看当前配置与连接状态" },
  { value: "reset", label: "reset", description: "恢复默认配置" },
  { value: "help", label: "help", description: "查看命令帮助" },
];

export function getCdpArgumentCompletions(prefix: string) {
  const trimmed = prefix.trimStart().toLowerCase();
  if (trimmed.includes(" ")) return null;
  const matched = SUBCOMMANDS.filter((item) => item.value.startsWith(trimmed));
  return matched.length > 0 ? matched : null;
}

function showHelp(ctx: ExtensionContext) {
  ctx.ui.notify(
    [
      "用法: /cdp [子命令]",
      "  (无参数)        打开交互式配置菜单",
      "  on | enable     启用插件（向模型注入工具）",
      "  off | disable   停用插件（从模型移除工具）",
      "  cdp <url>       设置浏览器 CDP 地址",
      "  lan <host|->    设置本机内网地址（跨电脑时用），- 表示清空",
      "  vnc <url|->     设置实时预览 VNC 地址，- 表示清空",
      "  tools           配置各个浏览器工具的启用状态",
      "  test [url]      测试 CDP 连接",
      "  status | view   查看配置与当前连接状态",
      "  reset           恢复默认配置",
      `配置文件: ${configFilePath()}`,
    ].join("\n"),
    "info",
  );
}

export async function handleCdpCommand(
  pi: ExtensionAPI,
  args: string,
  ctx: ExtensionContext,
): Promise<void> {
  const trimmed = (args ?? "").trim();
  if (!trimmed) {
    if (!ctx.hasUI) {
      ctx.ui.notify(formatConfigSummary(loadConfig()), "info");
      return;
    }
    await runInteractiveMenu(pi, ctx);
    return;
  }

  const parts = trimmed.split(/\s+/);
  const sub = parts[0].toLowerCase();
  const rest = trimmed.slice(parts[0].length).trim();

  if (sub === "on" || sub === "enable") {
    const updated = await applyEnabledChange(pi, ctx, true);
    ctx.ui.notify(`已启用 CDP 浏览器插件，已注入 ${getEnabledToolNames(updated).length} 个工具。`, "info");
    return;
  }

  if (sub === "off" || sub === "disable") {
    await applyEnabledChange(pi, ctx, false);
    ctx.ui.notify("已停用 CDP 浏览器插件，相关工具不会注入给模型。", "info");
    return;
  }

  if (sub === "tools" || sub === "tool") {
    if (!ctx.hasUI) {
      showStatusSummary(pi, ctx);
      return;
    }
    await toolsMenu(pi, ctx);
    return;
  }

  if (sub === "cdp") {
    if (!rest) {
      ctx.ui.notify(`当前 CDP 地址: ${loadConfig().cdpUrl}\n用法: /cdp cdp http://127.0.0.1:9222`, "info");
      return;
    }
    const normalized = normalizeCdpUrl(rest);
    if (!normalized) {
      ctx.ui.notify("CDP 地址无效。", "error");
      return;
    }
    const cfg = loadConfig();
    const saved = saveConfig({ ...cfg, cdpUrl: normalized });
    if (normalized !== cfg.cdpUrl) await disconnectBrowser();
    ctx.ui.notify(`已更新浏览器 CDP 地址: ${saved.cdpUrl}`, "info");
    return;
  }

  if (sub === "lan") {
    const cfg = loadConfig();
    if (!rest) {
      ctx.ui.notify(`当前本机内网地址: ${cfg.localLanHost || "未配置"}\n用法: /cdp lan 192.168.1.100 或 /cdp lan -`, "info");
      return;
    }
    const nextHost = rest === "-" ? "" : normalizeLanHost(rest);
    const saved = saveConfig({ ...cfg, localLanHost: nextHost });
    ctx.ui.notify(
      saved.localLanHost ? `已更新本机内网地址: ${saved.localLanHost}` : "已清空本机内网地址。",
      "info",
    );
    return;
  }

  if (sub === "vnc") {
    const cfg = loadConfig();
    if (!rest) {
      ctx.ui.notify(`当前 VNC 地址: ${cfg.vncUrl || "未配置"}\n用法: /cdp vnc http://192.168.1.50:6080/vnc.html 或 /cdp vnc -`, "info");
      return;
    }
    const nextVnc = rest === "-" ? "" : normalizeVncUrl(rest);
    const saved = saveConfig({ ...cfg, vncUrl: nextVnc });
    syncStatusBar(ctx, saved);
    ctx.ui.notify(saved.vncUrl ? `已更新实时预览 VNC 地址: ${saved.vncUrl}` : "已清空实时预览 VNC 地址。", "info");
    return;
  }

  if (sub === "test") {
    const target = rest || loadConfig().cdpUrl;
    ctx.ui.notify(`正在测试 CDP 连接: ${target} ...`, "info");
    const res = await testCdpConnection(target);
    ctx.ui.notify(res.message, res.ok ? "info" : "error");
    return;
  }

  if (sub === "status" || sub === "view" || sub === "ls" || sub === "show") {
    showStatusSummary(pi, ctx);
    return;
  }

  if (sub === "reset") {
    const saved = resetConfig();
    applyPluginToolState(pi, saved);
    await disconnectBrowser();
    syncStatusBar(ctx, saved);
    ctx.ui.notify(`已恢复默认配置（默认停用）：\n${formatConfigSummary(saved)}`, "info");
    return;
  }

  showHelp(ctx);
}

export { DEFAULT_CONFIG };
