import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// ── 工具清单元数据 ────────────────────────────────

export interface CdpToolMeta {
  name: string;
  label: string;
  summary: string;
}

export const CDP_TOOLS_META: readonly CdpToolMeta[] = [
  { name: "browser_navigate", label: "页面导航", summary: "打开指定 URL（支持本机内网地址映射）" },
  { name: "browser_snapshot", label: "页面快照", summary: "获取可交互元素 ref 编号、选择器与正文摘要" },
  { name: "browser_click", label: "点击元素", summary: "通过 ref、选择器或坐标点击页面元素" },
  { name: "browser_fill", label: "填写输入", summary: "向输入框填写或逐字键入文本" },
  { name: "browser_press_key", label: "键盘按键", summary: "发送 Enter、Tab、组合键等键盘操作" },
  { name: "browser_select_option", label: "下拉选择", summary: "在 <select> 下拉框中选择选项" },
  { name: "browser_hover", label: "鼠标悬停", summary: "悬停元素以触发悬浮提示或菜单" },
  { name: "browser_scroll", label: "页面滚动", summary: "滚动页面或将目标元素滚入视口" },
  { name: "browser_wait", label: "条件等待", summary: "等待元素、文本、URL 匹配或固定时长" },
  { name: "browser_screenshot", label: "页面截图", summary: "截取网页或元素截图并返回图片" },
  { name: "browser_evaluate", label: "执行脚本", summary: "在页面上下文执行 JavaScript" },
  { name: "browser_tabs", label: "标签页管理", summary: "管理插件自建标签页及后退/前进/刷新" },
  { name: "browser_logs", label: "浏览器日志", summary: "查看控制台日志与失败的网络请求" },
] as const;

export const CDP_TOOL_NAMES = CDP_TOOLS_META.map((t) => t.name);
export const CDP_TOOL_NAME_SET = new Set<string>(CDP_TOOL_NAMES);

// ── 配置类型与默认值 ──────────────────────────────

export interface CdpBrowserConfig {
  /** 是否启用插件；停用后不会向模型注入浏览器工具与提示词 */
  enabled: boolean;
  /** 浏览器 CDP 地址（例如 http://127.0.0.1:9222 或 http://192.168.1.50:9222） */
  cdpUrl: string;
  /** 本机内网地址（浏览器 CDP 与本机不在同一台电脑时配置，例如 192.168.1.100） */
  localLanHost: string;
  /** 浏览器实时预览 VNC 地址（例如 http://192.168.1.50:6080/vnc.html） */
  vncUrl: string;
  /** 默认操作超时（秒） */
  actionTimeout: number;
  /** 单独停用的工具名称列表；为空表示全部启用 */
  disabledTools: string[];
}

export const DEFAULT_CONFIG: CdpBrowserConfig = {
  enabled: false,
  cdpUrl: "http://127.0.0.1:9222",
  localLanHost: "",
  vncUrl: "",
  actionTimeout: 30,
  disabledTools: [],
};

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"]);

// ── 路径与持久化 ──────────────────────────────────

function agentDir(): string {
  const override = process.env.PI_CODING_AGENT_DIR;
  return override && override.trim() ? override : join(homedir(), ".pi", "agent");
}

export function configFilePath(): string {
  return join(agentDir(), "cdp-browser-config.json");
}

export function normalizeCdpUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (/^(https?|wss?):\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

export function normalizeLanHost(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const withScheme = /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
    const parsed = new URL(withScheme);
    return parsed.hostname;
  } catch {
    return trimmed.replace(/^https?:\/\//i, "").split(/[/:]/)[0]?.trim() ?? "";
  }
}

export function normalizeVncUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

function normalizeTimeout(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_CONFIG.actionTimeout;
  return Math.min(Math.max(Math.round(n), 3), 300);
}

function normalizeDisabledTools(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item === "string" && CDP_TOOL_NAME_SET.has(item)) {
      seen.add(item);
    }
  }
  return CDP_TOOL_NAMES.filter((name) => seen.has(name));
}

function normalizeConfig(raw: unknown): CdpBrowserConfig {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_CONFIG, disabledTools: [] };
  }
  const obj = raw as Record<string, unknown>;
  const cdpUrl = typeof obj.cdpUrl === "string" ? normalizeCdpUrl(obj.cdpUrl) : DEFAULT_CONFIG.cdpUrl;
  return {
    enabled: obj.enabled === true,
    cdpUrl: cdpUrl || DEFAULT_CONFIG.cdpUrl,
    localLanHost: typeof obj.localLanHost === "string" ? normalizeLanHost(obj.localLanHost) : "",
    vncUrl: typeof obj.vncUrl === "string" ? normalizeVncUrl(obj.vncUrl) : "",
    actionTimeout: normalizeTimeout(obj.actionTimeout),
    disabledTools: normalizeDisabledTools(obj.disabledTools),
  };
}

export function loadConfig(): CdpBrowserConfig {
  const file = configFilePath();
  if (!existsSync(file)) return { ...DEFAULT_CONFIG, disabledTools: [] };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8"));
    return normalizeConfig(parsed);
  } catch {
    return { ...DEFAULT_CONFIG, disabledTools: [] };
  }
}

export function saveConfig(config: CdpBrowserConfig): CdpBrowserConfig {
  const normalized = normalizeConfig(config);
  const file = configFilePath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(normalized, null, 2), "utf-8");
  return normalized;
}

export function resetConfig(): CdpBrowserConfig {
  return saveConfig({ ...DEFAULT_CONFIG, disabledTools: [] });
}

export function isToolEnabled(cfg: CdpBrowserConfig, toolName: string): boolean {
  return cfg.enabled && !cfg.disabledTools.includes(toolName);
}

export function getEnabledToolNames(cfg: CdpBrowserConfig): string[] {
  if (!cfg.enabled) return [];
  const disabled = new Set(cfg.disabledTools);
  return CDP_TOOL_NAMES.filter((name) => !disabled.has(name));
}

// ── URL 重写（本机内网映射） ──────────────────────

export interface RewriteResult {
  url: string;
  rewritten: boolean;
  originalUrl: string;
}

/**
 * 当浏览器 CDP 与本机不在同一台电脑且配置了本机内网地址时，
 * 将目标 URL 中的 localhost / 127.0.0.1 / 0.0.0.0 / [::1] 替换为本机内网地址，
 * 使远程浏览器可以正常访问本机启动的 Web 服务。
 */
export function rewriteLocalUrlIfNeeded(
  rawUrl: string,
  cfg: CdpBrowserConfig,
  keepRemoteLocalhost = false,
): RewriteResult {
  const trimmed = rawUrl.trim();
  const normalizedUrl = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `http://${trimmed}`;

  if (keepRemoteLocalhost || !cfg.localLanHost) {
    return { url: normalizedUrl, rewritten: false, originalUrl: rawUrl };
  }

  try {
    const parsed = new URL(normalizedUrl);
    const hostLower = parsed.hostname.toLowerCase();
    if (LOOPBACK_HOSTS.has(hostLower)) {
      parsed.hostname = cfg.localLanHost;
      return {
        url: parsed.toString(),
        rewritten: true,
        originalUrl: normalizedUrl,
      };
    }
    return { url: normalizedUrl, rewritten: false, originalUrl: rawUrl };
  } catch {
    return { url: normalizedUrl, rewritten: false, originalUrl: rawUrl };
  }
}

export function formatConfigSummary(cfg: CdpBrowserConfig): string {
  const enabledCount = CDP_TOOL_NAMES.length - cfg.disabledTools.length;
  const toolSummary =
    cfg.disabledTools.length === 0
      ? `全部启用 (${enabledCount}/${CDP_TOOL_NAMES.length})`
      : `${enabledCount}/${CDP_TOOL_NAMES.length}（已停用: ${cfg.disabledTools.join(", ")}）`;

  return [
    `插件状态: ${cfg.enabled ? "已启用" : "已停用"}`,
    `工具配置: ${toolSummary}`,
    `浏览器 CDP 地址: ${cfg.cdpUrl || "未配置"}`,
    `本机内网地址: ${cfg.localLanHost || "未配置"}`,
    `实时预览 VNC 地址: ${cfg.vncUrl || "未配置"}`,
    `默认操作超时: ${cfg.actionTimeout} 秒`,
    `配置文件: ${configFilePath()}`,
  ].join("\n");
}
