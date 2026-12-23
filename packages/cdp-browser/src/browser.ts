import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright-core";
import { loadConfig, normalizeCdpUrl, type CdpBrowserConfig } from "./config.js";

// ── 日志缓存结构 ──────────────────────────────────

export interface ConsoleEntry {
  time: string;
  type: string;
  text: string;
  url: string;
}

export interface NetworkFailureEntry {
  time: string;
  method: string;
  url: string;
  resourceType: string;
  failureText: string;
}

export interface SnapshotElement {
  ref: string;
  tag: string;
  role: string;
  label: string;
  type?: string;
  value?: string;
  href?: string;
  disabled?: boolean;
  selector: string;
}

export interface PageSnapshot {
  url: string;
  title: string;
  viewport: { width: number; height: number } | null;
  text: string;
  elements: SnapshotElement[];
  ariaTree?: string;
}

// ── 状态管理 ──────────────────────────────────────

const MAX_LOG_ITEMS = 100;

let activeBrowser: Browser | null = null;
let connectedUrl: string | null = null;
let activePage: Page | null = null;
let managedPages: Page[] = [];
let connectingPromise: Promise<Browser> | null = null;

const attachedPages = new WeakSet<Page>();
const consoleLogs: ConsoleEntry[] = [];
const networkFailures: NetworkFailureEntry[] = [];
const pageRefSelectors = new WeakMap<Page, Map<string, string>>();

function nowTime(): string {
  return new Date().toISOString().slice(11, 19);
}

function pushLimited<T>(arr: T[], item: T) {
  arr.push(item);
  if (arr.length > MAX_LOG_ITEMS) {
    arr.splice(0, arr.length - MAX_LOG_ITEMS);
  }
}

function attachPageListeners(page: Page) {
  if (attachedPages.has(page)) return;
  attachedPages.add(page);

  page.on("console", (msg) => {
    pushLimited(consoleLogs, {
      time: nowTime(),
      type: msg.type(),
      text: msg.text().slice(0, 600),
      url: page.url(),
    });
  });

  page.on("pageerror", (err) => {
    pushLimited(consoleLogs, {
      time: nowTime(),
      type: "pageerror",
      text: (err?.message ?? String(err)).slice(0, 600),
      url: page.url(),
    });
  });

  page.on("requestfailed", (req) => {
    pushLimited(networkFailures, {
      time: nowTime(),
      method: req.method(),
      url: req.url(),
      resourceType: req.resourceType(),
      failureText: req.failure()?.errorText ?? "请求失败",
    });
  });

  page.on("popup", (popup) => {
    registerManagedPage(popup);
    activePage = popup;
  });

  page.on("close", () => {
    managedPages = managedPages.filter((p) => p !== page);
    if (activePage === page) {
      activePage = null;
    }
  });
}

function registerManagedPage(page: Page) {
  attachPageListeners(page);
  if (!managedPages.includes(page)) {
    managedPages.push(page);
  }
}

function pruneManagedPages(): Page[] {
  managedPages = managedPages.filter((p) => !p.isClosed());
  return managedPages;
}

// ── CDP 端点解析与远程 WS 兼容 ────────────────────

export interface CdpProbeResult {
  endpoint: string;
  browserVersion?: string;
  protocolVersion?: string;
  wsUrl?: string;
}

/**
 * 读取 HTTP CDP 端点的 /json/version，并将返回中的本地回环 WebSocket 地址
 * 重写为实际配置的远程主机和端口（解决 Docker / 跨机 / 端口转发场景下连到 127.0.0.1 的问题）。
 */
export async function probeCdpEndpoint(rawCdpUrl: string, timeoutMs = 5000): Promise<CdpProbeResult> {
  const cdpUrl = normalizeCdpUrl(rawCdpUrl);
  if (!cdpUrl) {
    throw new Error("未配置浏览器 CDP 地址");
  }

  if (/^wss?:\/\//i.test(cdpUrl)) {
    return { endpoint: cdpUrl, wsUrl: cdpUrl };
  }

  const parsedTarget = new URL(cdpUrl);
  const versionUrl = `${parsedTarget.origin}/json/version`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(versionUrl, { signal: controller.signal });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
    }
    const info = (await resp.json()) as Record<string, unknown>;
    const rawWs = typeof info.webSocketDebuggerUrl === "string" ? info.webSocketDebuggerUrl : "";
    let resolvedWs = cdpUrl;

    if (rawWs) {
      try {
        const wsParsed = new URL(rawWs);
        const wsScheme = parsedTarget.protocol === "https:" ? "wss:" : "ws:";
        // 无论远程返回的是 127.0.0.1、0.0.0.0 还是内网容器地址，都统一映射回配置的 host:port
        wsParsed.protocol = wsScheme;
        wsParsed.host = parsedTarget.host;
        resolvedWs = wsParsed.toString();
      } catch {
        resolvedWs = cdpUrl;
      }
    }

    return {
      endpoint: resolvedWs,
      browserVersion: typeof info.Browser === "string" ? info.Browser : undefined,
      protocolVersion: typeof info["Protocol-Version"] === "string" ? info["Protocol-Version"] : undefined,
      wsUrl: resolvedWs,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function resolveConnectEndpoint(cdpUrl: string, timeoutMs: number): Promise<string> {
  const normalized = normalizeCdpUrl(cdpUrl);
  if (!normalized) throw new Error("未配置浏览器 CDP 地址，请先执行 /cdp 配置。");
  if (/^wss?:\/\//i.test(normalized)) return normalized;

  try {
    const probe = await probeCdpEndpoint(normalized, Math.min(timeoutMs, 5000));
    return probe.endpoint;
  } catch {
    // 探测失败时回退由 Playwright 直接处理，可输出更直观的 Playwright 连接错误
    return normalized;
  }
}

// ── 连接生命周期 ──────────────────────────────────

function countAlivePages(browser: Browser): number {
  let total = 0;
  for (const ctx of browser.contexts()) {
    for (const p of ctx.pages()) {
      if (!p.isClosed()) total++;
    }
  }
  return total;
}

const FALLBACK_IDLE_URL = "https://www.baidu.com";

async function resetPageToFallback(page: Page): Promise<void> {
  if (page.isClosed()) return;
  try {
    if (!page.url().startsWith(FALLBACK_IDLE_URL)) {
      await page.goto(FALLBACK_IDLE_URL, { waitUntil: "domcontentloaded", timeout: 5000 });
    }
  } catch {
    // 忽略保活页重置异常
  }
}

async function closeManagedPages(browser: Browser): Promise<void> {
  const toClose = pruneManagedPages();
  if (toClose.length === 0 || !browser.isConnected()) {
    managedPages = [];
    activePage = null;
    return;
  }

  const totalAlive = countAlivePages(browser);

  // 若浏览器只剩本插件打开的页面，保留最后一个重置为默认待机页，避免关闭最后标签页导致整个浏览器进程退出
  const keepOne = totalAlive <= toClose.length;
  const closeTargets = keepOne ? toClose.slice(0, -1) : toClose;
  const keepPage = keepOne ? toClose[toClose.length - 1] : undefined;

  for (const page of closeTargets) {
    try {
      if (!page.isClosed()) await page.close();
    } catch {
      // 忽略关闭单个页面时的异常
    }
  }

  if (keepPage) {
    await resetPageToFallback(keepPage);
  }

  managedPages = [];
  activePage = null;
}

export async function disconnectBrowser(): Promise<void> {
  const browser = activeBrowser;
  if (browser) {
    await closeManagedPages(browser).catch(() => {});
  }
  activeBrowser = null;
  connectedUrl = null;
  activePage = null;
  managedPages = [];
  connectingPromise = null;
  if (browser) {
    try {
      await browser.close();
    } catch {
      // 忽略断开连接时的清理异常
    }
  }
}

export async function ensureBrowser(cfgOverride?: CdpBrowserConfig): Promise<Browser> {
  const cfg = cfgOverride ?? loadConfig();
  if (!cfg.enabled) {
    throw new Error("CDP 浏览器插件当前未启用，请先执行 /cdp 启用插件。");
  }

  const targetUrl = normalizeCdpUrl(cfg.cdpUrl);
  if (!targetUrl) {
    throw new Error("未配置浏览器 CDP 地址，请先执行 /cdp 配置 CDP 地址。");
  }

  if (activeBrowser && activeBrowser.isConnected() && connectedUrl === targetUrl) {
    return activeBrowser;
  }

  if (activeBrowser && connectedUrl !== targetUrl) {
    await disconnectBrowser();
  }

  if (connectingPromise) {
    return connectingPromise;
  }

  const timeoutMs = cfg.actionTimeout * 1000;
  connectingPromise = (async () => {
    const endpoint = await resolveConnectEndpoint(targetUrl, timeoutMs);
    const browser = await chromium.connectOverCDP(endpoint, { timeout: timeoutMs });
    browser.on("disconnected", () => {
      if (activeBrowser === browser) {
        activeBrowser = null;
        connectedUrl = null;
        activePage = null;
        managedPages = [];
      }
    });
    activeBrowser = browser;
    connectedUrl = targetUrl;
    return browser;
  })();

  try {
    return await connectingPromise;
  } finally {
    connectingPromise = null;
  }
}

export async function ensureContext(cfgOverride?: CdpBrowserConfig): Promise<BrowserContext> {
  const browser = await ensureBrowser(cfgOverride);
  const existing = browser.contexts()[0];
  return existing ?? (await browser.newContext());
}

/**
 * 仅使用并管理插件自身新建的标签页，绝不接管或修改浏览器中原有的标签页。
 * 当当前没有可用的自建标签页时，自动新建一个。
 */
export async function ensurePage(cfgOverride?: CdpBrowserConfig): Promise<Page> {
  const cfg = cfgOverride ?? loadConfig();
  await ensureBrowser(cfg);
  const pages = pruneManagedPages();

  if (activePage && !activePage.isClosed() && pages.includes(activePage)) {
    activePage.setDefaultTimeout(cfg.actionTimeout * 1000);
    return activePage;
  }

  const picked = pages[pages.length - 1];
  if (picked) {
    activePage = picked;
    activePage.setDefaultTimeout(cfg.actionTimeout * 1000);
    return activePage;
  }

  const ctx = await ensureContext(cfg);
  const page = await ctx.newPage();
  registerManagedPage(page);
  activePage = page;
  activePage.setDefaultTimeout(cfg.actionTimeout * 1000);
  return page;
}

export async function getPagesInfo(): Promise<{
  connected: boolean;
  cdpUrl: string;
  pages: Array<{ index: number; title: string; url: string; active: boolean }>;
}> {
  const cfg = loadConfig();
  await ensureBrowser(cfg);
  const pages = pruneManagedPages();
  if (!activePage || activePage.isClosed() || !pages.includes(activePage)) {
    activePage = pages[pages.length - 1] ?? null;
  }

  const result: Array<{ index: number; title: string; url: string; active: boolean }> = [];
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    let title = "";
    try {
      title = await p.title();
    } catch {
      title = "";
    }
    result.push({
      index: i,
      title: title || "(无标题)",
      url: p.url(),
      active: p === activePage,
    });
  }

  return {
    connected: true,
    cdpUrl: cfg.cdpUrl,
    pages: result,
  };
}

export async function openNewTab(url?: string): Promise<Page> {
  if (url) {
    return navigateToUrl(url, { waitUntil: "domcontentloaded", newTab: true });
  }
  const ctx = await ensureContext();
  const cfg = loadConfig();
  const page = await ctx.newPage();
  registerManagedPage(page);
  page.setDefaultTimeout(cfg.actionTimeout * 1000);
  activePage = page;
  return page;
}

/** 导航到指定 URL；若本次新开了空白标签页但导航失败，自动关闭避免残留空白页 */
export async function navigateToUrl(
  url: string,
  options: {
    waitUntil?: "domcontentloaded" | "load" | "networkidle" | "commit";
    newTab?: boolean;
  } = {},
): Promise<Page> {
  const cfg = loadConfig();
  const timeout = cfg.actionTimeout * 1000;
  const waitUntil = options.waitUntil ?? "domcontentloaded";

  let page: Page;
  let createdFresh = false;
  const prevActive = activePage;

  if (options.newTab) {
    const ctx = await ensureContext(cfg);
    page = await ctx.newPage();
    registerManagedPage(page);
    page.setDefaultTimeout(timeout);
    activePage = page;
    createdFresh = true;
  } else {
    const hadManaged = pruneManagedPages().length > 0;
    page = await ensurePage(cfg);
    createdFresh = !hadManaged;
  }

  try {
    await page.goto(url, { waitUntil, timeout });
    return page;
  } catch (err) {
    if (createdFresh && !page.isClosed() && page.url() === "about:blank") {
      await page.close().catch(() => {});
      managedPages = managedPages.filter((p) => p !== page);
      activePage = prevActive && !prevActive.isClosed() ? prevActive : null;
    }
    throw err;
  }
}

export async function switchTab(index: number): Promise<Page> {
  await ensureBrowser();
  const pages = pruneManagedPages();
  if (index < 0 || index >= pages.length) {
    throw new Error(
      pages.length === 0
        ? "当前没有由插件新建的标签页。"
        : `标签页索引 ${index} 超出范围（当前共 ${pages.length} 个自建标签页，索引 0-${pages.length - 1}）`,
    );
  }
  activePage = pages[index];
  await activePage.bringToFront().catch(() => {});
  return activePage;
}

export async function closeTab(index?: number): Promise<{ closedUrl: string; remaining: number }> {
  const browser = await ensureBrowser();
  const pages = pruneManagedPages();
  if (pages.length === 0) {
    throw new Error("当前没有由插件新建的可关闭标签页。");
  }
  const target =
    typeof index === "number"
      ? pages[index]
      : activePage && pages.includes(activePage)
        ? activePage
        : pages[pages.length - 1];
  if (!target) {
    throw new Error(`自建标签页索引 ${index} 不存在。`);
  }
  const closedUrl = target.url();
  if (countAlivePages(browser) <= 1) {
    // 仅剩最后一个浏览器页面时重置为默认待机页并取消托管，防止浏览器进程退出
    await resetPageToFallback(target);
    managedPages = managedPages.filter((p) => p !== target);
  } else {
    await target.close();
  }
  const after = pruneManagedPages();
  if (activePage === target) {
    activePage = after[after.length - 1] ?? null;
  }
  return { closedUrl, remaining: after.length };
}

export function getConnectionStatus(): { connected: boolean; cdpUrl: string | null; activeUrl: string | null } {
  const connected = !!activeBrowser && activeBrowser.isConnected();
  const activeUrl = connected && activePage && !activePage.isClosed() ? activePage.url() : null;
  return {
    connected,
    cdpUrl: connected ? connectedUrl : null,
    activeUrl,
  };
}

// ── 测试连接 ──────────────────────────────────────

export async function testCdpConnection(
  cdpUrlInput?: string,
): Promise<{ ok: boolean; message: string }> {
  const cfg = loadConfig();
  const target = normalizeCdpUrl(cdpUrlInput ?? cfg.cdpUrl);
  if (!target) {
    return { ok: false, message: "CDP 地址为空，请先配置。" };
  }

  try {
    let probeInfo: CdpProbeResult | undefined;
    if (/^https?:\/\//i.test(target)) {
      probeInfo = await probeCdpEndpoint(target, 5000);
    }
    const endpoint = probeInfo?.endpoint ?? target;
    const browser = await chromium.connectOverCDP(endpoint, { timeout: 8000 });
    const ctxCount = browser.contexts().length;
    const pageCount = browser.contexts().reduce((sum, c) => sum + c.pages().length, 0);
    const version = browser.version();
    await browser.close();

    const lines = [
      "CDP 连接成功",
      `配置地址: ${target}`,
      `实际连接端点: ${endpoint}`,
      `浏览器版本: ${probeInfo?.browserVersion ?? version}`,
      `当前上下文/页面数: ${ctxCount} / ${pageCount}`,
    ];
    return { ok: true, message: lines.join("\n") };
  } catch (err: any) {
    return {
      ok: false,
      message: `CDP 连接失败 (${target}): ${err?.message ?? String(err)}`,
    };
  }
}

// ── 元素定位解析 ──────────────────────────────────

export async function resolveTargetLocator(
  page: Page,
  opts: { ref?: string; selector?: string },
): Promise<Locator> {
  const ref = opts.ref?.trim();
  const selector = opts.selector?.trim();

  if (ref) {
    const refLocator = page.locator(`[data-pi-cdp-ref="${ref.replace(/"/g, '\\"')}"]`);
    const count = await refLocator.count().catch(() => 0);
    if (count > 0) {
      return refLocator.first();
    }
    const cachedSelector = pageRefSelectors.get(page)?.get(ref);
    if (cachedSelector) {
      return page.locator(cachedSelector).first();
    }
    throw new Error(`未找到引用编号 "${ref}"，请先调用 browser_snapshot 获取最新页面元素索引。`);
  }

  if (selector) {
    return page.locator(selector).first();
  }

  throw new Error("必须提供 ref（来自 browser_snapshot）或 selector 参数之一。");
}

// ── 页面结构化快照 ────────────────────────────────

export async function captureSnapshot(
  page: Page,
  options: { maxElements?: number; maxTextChars?: number; includeAria?: boolean } = {},
): Promise<PageSnapshot> {
  const maxElements = Math.min(Math.max(options.maxElements ?? 80, 10), 200);
  const maxTextChars = Math.min(Math.max(options.maxTextChars ?? 4000, 500), 20000);

  const raw = await page.evaluate(
    ({ limitElements, limitText }) => {
      const INTERACTIVE_SELECTOR = [
        "a[href]",
        "button",
        "input",
        "textarea",
        "select",
        "[role='button']",
        "[role='link']",
        "[role='textbox']",
        "[role='checkbox']",
        "[role='radio']",
        "[role='combobox']",
        "[role='tab']",
        "[role='menuitem']",
        "[role='switch']",
        "[contenteditable='true']",
      ].join(",");

      // 清理旧的 ref 标记，重新分配本次快照编号
      document.querySelectorAll("[data-pi-cdp-ref]").forEach((el) => {
        el.removeAttribute("data-pi-cdp-ref");
      });

      const isVisible = (el: Element): boolean => {
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const cssEscape = (val: string): string => {
        if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
          return CSS.escape(val);
        }
        return val.replace(/([^\w-])/g, "\\$1");
      };

      const buildFallbackSelector = (el: Element): string => {
        if (el.id) return `#${cssEscape(el.id)}`;
        const tag = el.tagName.toLowerCase();
        const name = el.getAttribute("name");
        if (name) return `${tag}[name="${name.replace(/"/g, '\\"')}"]`;
        const ariaLabel = el.getAttribute("aria-label");
        if (ariaLabel) return `${tag}[aria-label="${ariaLabel.replace(/"/g, '\\"')}"]`;
        const placeholder = el.getAttribute("placeholder");
        if (placeholder) return `${tag}[placeholder="${placeholder.replace(/"/g, '\\"')}"]`;

        // 回退生成最短唯一层级路径
        const parts: string[] = [];
        let cur: Element | null = el;
        while (cur && cur.nodeType === Node.ELEMENT_NODE && cur.tagName !== "HTML") {
          const curTag = cur.tagName.toLowerCase();
          if (cur.id) {
            parts.unshift(`#${cssEscape(cur.id)}`);
            break;
          }
          const parent = cur.parentElement;
          if (!parent) {
            parts.unshift(curTag);
            break;
          }
          const siblings = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName);
          if (siblings.length > 1) {
            const idx = siblings.indexOf(cur) + 1;
            parts.unshift(`${curTag}:nth-of-type(${idx})`);
          } else {
            parts.unshift(curTag);
          }
          cur = parent;
        }
        return parts.join(" > ");
      };

      const getLabel = (el: Element): string => {
        const aria = el.getAttribute("aria-label") || el.getAttribute("title") || "";
        if (aria.trim()) return aria.trim();
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
          const id = el.id;
          if (id) {
            const labelEl = document.querySelector(`label[for="${cssEscape(id)}"]`);
            if (labelEl?.textContent?.trim()) return labelEl.textContent.trim();
          }
          const placeholder = el.getAttribute("placeholder");
          if (placeholder?.trim()) return placeholder.trim();
          if (el instanceof HTMLInputElement && (el.type === "submit" || el.type === "button") && el.value) {
            return el.value.trim();
          }
        }
        const text = (el.textContent || "").replace(/\s+/g, " ").trim();
        return text.slice(0, 100);
      };

      const candidates = Array.from(document.querySelectorAll(INTERACTIVE_SELECTOR));
      const elements: Array<{
        ref: string;
        tag: string;
        role: string;
        label: string;
        type?: string;
        value?: string;
        href?: string;
        disabled?: boolean;
        selector: string;
      }> = [];

      let seq = 1;
      for (const el of candidates) {
        if (elements.length >= limitElements) break;
        if (!isVisible(el)) continue;

        const ref = `e${seq++}`;
        el.setAttribute("data-pi-cdp-ref", ref);

        const tag = el.tagName.toLowerCase();
        const role = el.getAttribute("role") || tag;
        const label = getLabel(el);
        const type = el instanceof HTMLInputElement ? el.type : undefined;
        let value: string | undefined;
        if (el instanceof HTMLInputElement) {
          value = el.type === "password" ? (el.value ? "[已填写]" : "") : el.value;
        } else if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
          value = el.value;
        }
        const href = el instanceof HTMLAnchorElement ? el.getAttribute("href") || undefined : undefined;
        const disabled =
          (el as HTMLButtonElement).disabled === true || el.getAttribute("aria-disabled") === "true";

        elements.push({
          ref,
          tag,
          role,
          label,
          type,
          value: value ? value.slice(0, 80) : undefined,
          href: href ? href.slice(0, 120) : undefined,
          disabled: disabled || undefined,
          selector: buildFallbackSelector(el),
        });
      }

      const bodyText = (document.body?.innerText || "")
        .replace(/\r/g, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

      return {
        url: location.href,
        title: document.title || "(无标题)",
        viewport: { width: window.innerWidth, height: window.innerHeight },
        text: bodyText.length > limitText ? `${bodyText.slice(0, limitText)}\n...[正文已截断]` : bodyText,
        elements,
      };
    },
    { limitElements: maxElements, limitText: maxTextChars },
  );

  const map = new Map<string, string>();
  for (const el of raw.elements) {
    map.set(el.ref, el.selector);
  }
  pageRefSelectors.set(page, map);

  let ariaTree: string | undefined;
  if (options.includeAria) {
    try {
      const tree = await page.locator("body").ariaSnapshot({ timeout: 3000 });
      ariaTree = tree.length > 6000 ? `${tree.slice(0, 6000)}\n...[ARIA 树已截断]` : tree;
    } catch {
      ariaTree = undefined;
    }
  }

  return {
    ...raw,
    ariaTree,
  };
}

// ── 日志读取与清理 ────────────────────────────────

export function readLogs(options: { kind?: "all" | "console" | "network"; clear?: boolean; limit?: number }) {
  const kind = options.kind ?? "all";
  const limit = Math.min(Math.max(options.limit ?? 30, 1), MAX_LOG_ITEMS);

  const cons = kind === "network" ? [] : consoleLogs.slice(-limit);
  const net = kind === "console" ? [] : networkFailures.slice(-limit);

  if (options.clear) {
    if (kind !== "network") consoleLogs.length = 0;
    if (kind !== "console") networkFailures.length = 0;
  }

  return { consoleLogs: cons, networkFailures: net };
}
