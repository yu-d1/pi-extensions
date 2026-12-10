import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Type } from "typebox";
import type {
  AgentToolResult,
  AgentToolUpdateCallback,
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  captureSnapshot,
  closeTab,
  ensurePage,
  getPagesInfo,
  openNewTab,
  readLogs,
  resolveTargetLocator,
  switchTab,
  type PageSnapshot,
} from "./browser.js";
import {
  CDP_TOOL_NAMES,
  CDP_TOOL_NAME_SET,
  isToolEnabled,
  loadConfig,
  rewriteLocalUrlIfNeeded,
  type CdpBrowserConfig,
} from "./config.js";

export { CDP_TOOL_NAMES, CDP_TOOL_NAME_SET };

function textResult(value: string, details?: Record<string, unknown>): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text: value }],
    ...(details ? { details } : {}),
  };
}

function logVncAndStatus(
  actionLabel: string,
  cfg: CdpBrowserConfig,
  ctx: ExtensionToolContext,
  onUpdate?: AgentToolUpdateCallback<unknown>,
) {
  const vnc = cfg.vncUrl.trim();
  const progressText = vnc ? `${actionLabel} | 实时预览(VNC): ${vnc}` : actionLabel;

  if (ctx.hasUI) {
    ctx.ui.setStatus("cdp-browser", "🌐 CDP");
    if (vnc) {
      ctx.ui.notify(`📺 [CDP 浏览器] ${actionLabel} | 实时预览(VNC): ${vnc}`, "info");
    }
  } else if (vnc) {
    process.stderr.write(`[CDP 浏览器] ${actionLabel} | 实时预览(VNC): ${vnc}\n`);
  }

  onUpdate?.({
    content: [{ type: "text", text: progressText }],
    details: vnc ? { vncUrl: vnc } : undefined,
  });
}

async function runBrowserAction(
  actionLabel: string,
  signal: AbortSignal | undefined,
  onUpdate: AgentToolUpdateCallback<unknown> | undefined,
  ctx: ExtensionToolContext,
  runner: (cfg: CdpBrowserConfig) => Promise<AgentToolResult<unknown>>,
): Promise<AgentToolResult<unknown>> {
  const cfg = loadConfig();
  if (!cfg.enabled) {
    return textResult("CDP 浏览器插件当前未启用，请先让用户执行 /cdp 启用插件。");
  }
  if (signal?.aborted) {
    return textResult("已取消浏览器操作。");
  }

  logVncAndStatus(actionLabel, cfg, ctx, onUpdate);

  try {
    return await runner(cfg);
  } catch (err: any) {
    const message = err?.message ?? String(err);
    return textResult(
      `浏览器操作失败: ${message}\n当前 CDP 地址: ${cfg.cdpUrl}（可通过 /cdp 检查连接与配置）`,
    );
  }
}

function formatSnapshot(snapshot: PageSnapshot): string {
  const lines: string[] = [
    `页面标题: ${snapshot.title}`,
    `当前 URL: ${snapshot.url}`,
    snapshot.viewport ? `视口尺寸: ${snapshot.viewport.width}x${snapshot.viewport.height}` : "",
    "",
    `可交互元素 (${snapshot.elements.length}):`,
  ].filter((line) => line !== "");

  if (snapshot.elements.length === 0) {
    lines.push("  (未检测到可见可交互元素)");
  } else {
    for (const el of snapshot.elements) {
      const meta: string[] = [];
      if (el.type) meta.push(`type=${el.type}`);
      if (el.value !== undefined && el.value !== "") meta.push(`value=${JSON.stringify(el.value)}`);
      if (el.href) meta.push(`href=${el.href}`);
      if (el.disabled) meta.push("disabled");
      const metaStr = meta.length > 0 ? ` (${meta.join(", ")})` : "";
      const labelStr = el.label ? ` "${el.label}"` : "";
      lines.push(`  [${el.ref}] <${el.role}>${labelStr}${metaStr}  selector=${el.selector}`);
    }
  }

  if (snapshot.ariaTree) {
    lines.push("", "ARIA 结构:", snapshot.ariaTree);
  }

  if (snapshot.text) {
    lines.push("", "页面文本摘要:", snapshot.text);
  }

  return lines.join("\n");
}

// ── 工具定义集合 ──────────────────────────────────

function createBrowserTools(): ToolDefinition<any, any, any>[] {
  const commonOpts = {
    executionMode: "sequential" as const,
  };

  return [
    // 1. 页面导航
    {
      ...commonOpts,
      name: "browser_navigate",
      label: "浏览器导航",
      description:
        "通过 Playwright CDP 控制浏览器打开指定 URL。若配置了本机内网地址且传入 localhost/127.0.0.1，会自动映射为内网地址以便远程浏览器访问本机服务。",
      promptSnippet: "打开指定网页 URL，支持等待页面加载完成或在新标签页打开。",
      parameters: Type.Object({
        url: Type.String({ description: "目标网页 URL（支持 http/https）", minLength: 1 }),
        waitUntil: Type.Optional(
          Type.Union(
            [
              Type.Literal("domcontentloaded"),
              Type.Literal("load"),
              Type.Literal("networkidle"),
              Type.Literal("commit"),
            ],
            { description: "等待策略，默认 domcontentloaded" },
          ),
        ),
        newTab: Type.Optional(Type.Boolean({ description: "是否新建标签页打开，默认 false" })),
        keepRemoteLocalhost: Type.Optional(
          Type.Boolean({
            description: "为 true 时不将 localhost/127.0.0.1 替换为本机内网地址，直接访问浏览器所在机器本地",
          }),
        ),
      }),
      async execute(_id, params, signal, onUpdate, ctx) {
        const previewCfg = loadConfig();
        const mapped = rewriteLocalUrlIfNeeded(params.url, previewCfg, params.keepRemoteLocalhost === true);
        return runBrowserAction(`导航到 ${mapped.url}`, signal, onUpdate, ctx, async (cfg) => {
          const timeoutMs = cfg.actionTimeout * 1000;
          const waitUntil = params.waitUntil ?? "domcontentloaded";
          const page = params.newTab ? await openNewTab() : await ensurePage(cfg);
          await page.goto(mapped.url, { waitUntil, timeout: timeoutMs });
          const title = await page.title().catch(() => "(无标题)");
          const finalUrl = page.url();
          const lines = [
            mapped.rewritten ? `[内网地址映射] ${mapped.originalUrl} → ${mapped.url}` : "",
            `已打开页面: ${title}`,
            `当前 URL: ${finalUrl}`,
          ].filter(Boolean);
          return textResult(lines.join("\n"));
        });
      },
    },

    // 2. 页面快照
    {
      ...commonOpts,
      name: "browser_snapshot",
      label: "获取页面快照",
      description:
        "获取当前页面的标题、URL、可见可交互元素列表（含 ref 编号与选择器）以及页面文本摘要，用于定位后续点击或输入目标。",
      promptSnippet: "读取当前页面可交互元素（ref 编号与选择器）和文本内容。",
      parameters: Type.Object({
        includeAria: Type.Optional(Type.Boolean({ description: "是否附带 ARIA 无障碍结构树，默认 false" })),
        maxElements: Type.Optional(Type.Number({ description: "最多返回元素数量（10-200），默认 80" })),
        maxTextChars: Type.Optional(Type.Number({ description: "正文最大字符数（500-20000），默认 4000" })),
      }),
      async execute(_id, params, signal, onUpdate, ctx) {
        return runBrowserAction("获取页面快照", signal, onUpdate, ctx, async (cfg) => {
          const page = await ensurePage(cfg);
          const snapshot = await captureSnapshot(page, {
            includeAria: params.includeAria === true,
            maxElements: params.maxElements,
            maxTextChars: params.maxTextChars,
          });
          return textResult(formatSnapshot(snapshot));
        });
      },
    },

    // 3. 点击元素或坐标
    {
      ...commonOpts,
      name: "browser_click",
      label: "点击页面元素",
      description: "点击页面元素（优先使用 browser_snapshot 返回的 ref，也支持 Playwright selector 或坐标 x/y）。",
      promptSnippet: "点击网页元素或指定坐标（支持单击、双击、右键）。",
      parameters: Type.Object({
        ref: Type.Optional(Type.String({ description: "元素引用编号（来自 browser_snapshot，如 e1）" })),
        selector: Type.Optional(
          Type.String({ description: "Playwright 选择器（如 CSS、text=登录、role=button[name=\"提交\"]）" }),
        ),
        x: Type.Optional(Type.Number({ description: "视口 X 坐标（未传 ref/selector 时使用）" })),
        y: Type.Optional(Type.Number({ description: "视口 Y 坐标（未传 ref/selector 时使用）" })),
        button: Type.Optional(
          Type.Union([Type.Literal("left"), Type.Literal("right"), Type.Literal("middle")], {
            description: "鼠标按键，默认 left",
          }),
        ),
        clickCount: Type.Optional(Type.Number({ description: "点击次数，2 表示双击，默认 1" })),
      }),
      async execute(_id, params, signal, onUpdate, ctx) {
        const desc = params.ref
          ? `点击 [${params.ref}]`
          : params.selector
            ? `点击 ${params.selector}`
            : `点击坐标 (${params.x ?? "?"}, ${params.y ?? "?"})`;
        return runBrowserAction(desc, signal, onUpdate, ctx, async (cfg) => {
          const page = await ensurePage(cfg);
          const timeoutMs = cfg.actionTimeout * 1000;
          const button = params.button ?? "left";
          const clickCount = params.clickCount ?? 1;

          if (params.ref || params.selector) {
            const locator = await resolveTargetLocator(page, { ref: params.ref, selector: params.selector });
            await locator.click({ button, clickCount, timeout: timeoutMs });
          } else if (typeof params.x === "number" && typeof params.y === "number") {
            await page.mouse.click(params.x, params.y, { button, clickCount });
          } else {
            return textResult("参数不足：请提供 ref、selector 或同时提供 x 与 y 坐标。");
          }

          await page.waitForLoadState("domcontentloaded", { timeout: 2000 }).catch(() => {});
          const title = await page.title().catch(() => "");
          return textResult(`已完成${desc}\n当前页面: ${title || "(无标题)"} (${page.url()})`);
        });
      },
    },

    // 4. 填写/输入文本
    {
      ...commonOpts,
      name: "browser_fill",
      label: "填写输入框",
      description: "向输入框或可编辑区域填写文本，支持通过 ref 或 selector 定位，可选清空、逐字键入及填完回车提交。",
      promptSnippet: "在网页输入框中填写文本，支持清空与回车提交。",
      parameters: Type.Object({
        text: Type.String({ description: "要填入的文本内容" }),
        ref: Type.Optional(Type.String({ description: "元素引用编号（来自 browser_snapshot，如 e2）" })),
        selector: Type.Optional(Type.String({ description: "Playwright 选择器" })),
        clear: Type.Optional(Type.Boolean({ description: "填写前是否清空原内容，默认 true" })),
        typeSlowly: Type.Optional(Type.Boolean({ description: "是否模拟逐字符键入（适合带联想/监听输入的框），默认 false" })),
        submit: Type.Optional(Type.Boolean({ description: "填写完成后是否按下 Enter 键，默认 false" })),
      }),
      async execute(_id, params, signal, onUpdate, ctx) {
        const targetDesc = params.ref ? `[${params.ref}]` : params.selector ?? "未知目标";
        return runBrowserAction(`在 ${targetDesc} 输入文本`, signal, onUpdate, ctx, async (cfg) => {
          const page = await ensurePage(cfg);
          const timeoutMs = cfg.actionTimeout * 1000;
          const locator = await resolveTargetLocator(page, { ref: params.ref, selector: params.selector });

          if (params.typeSlowly) {
            await locator.click({ timeout: timeoutMs });
            if (params.clear !== false) {
              await locator.fill("", { timeout: timeoutMs }).catch(async () => {
                await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
                await page.keyboard.press("Backspace");
              });
            }
            await locator.pressSequentially(params.text, { delay: 30, timeout: timeoutMs });
          } else {
            if (params.clear === false) {
              await locator.click({ timeout: timeoutMs });
              await locator.pressSequentially(params.text, { timeout: timeoutMs });
            } else {
              await locator.fill(params.text, { timeout: timeoutMs });
            }
          }

          if (params.submit) {
            await locator.press("Enter", { timeout: timeoutMs });
          }

          return textResult(
            `已向 ${targetDesc} 填入内容（长度 ${params.text.length}）${params.submit ? " 并按下 Enter" : ""}`,
          );
        });
      },
    },

    // 5. 按键
    {
      ...commonOpts,
      name: "browser_press_key",
      label: "按下键盘按键",
      description: "发送键盘按键或组合键（如 Enter、Escape、Tab、ArrowDown、Control+a），可选先聚焦指定元素。",
      promptSnippet: "在当前页面或指定元素上发送键盘按键/组合键。",
      parameters: Type.Object({
        key: Type.String({ description: "按键名称（Playwright 格式，如 Enter、Tab、Escape、Control+a）", minLength: 1 }),
        ref: Type.Optional(Type.String({ description: "可选：先聚焦的元素引用编号" })),
        selector: Type.Optional(Type.String({ description: "可选：先聚焦的 Playwright 选择器" })),
      }),
      async execute(_id, params, signal, onUpdate, ctx) {
        return runBrowserAction(`按键 ${params.key}`, signal, onUpdate, ctx, async (cfg) => {
          const page = await ensurePage(cfg);
          const timeoutMs = cfg.actionTimeout * 1000;
          if (params.ref || params.selector) {
            const locator = await resolveTargetLocator(page, { ref: params.ref, selector: params.selector });
            await locator.press(params.key, { timeout: timeoutMs });
          } else {
            await page.keyboard.press(params.key);
          }
          return textResult(`已发送按键: ${params.key}`);
        });
      },
    },

    // 6. 下拉框选择
    {
      ...commonOpts,
      name: "browser_select_option",
      label: "选择下拉选项",
      description: "在原生 <select> 下拉框中选择指定值、文本标签或索引。",
      promptSnippet: "在网页下拉框中按 value、label 或 index 选择选项。",
      parameters: Type.Object({
        ref: Type.Optional(Type.String({ description: "下拉框元素引用编号" })),
        selector: Type.Optional(Type.String({ description: "下拉框 Playwright 选择器" })),
        value: Type.Optional(Type.String({ description: "选项的 value 属性值" })),
        label: Type.Optional(Type.String({ description: "选项的显示文本" })),
        index: Type.Optional(Type.Number({ description: "选项从 0 开始的索引" })),
      }),
      async execute(_id, params, signal, onUpdate, ctx) {
        const targetDesc = params.ref ? `[${params.ref}]` : params.selector ?? "下拉框";
        return runBrowserAction(`选择下拉选项 ${targetDesc}`, signal, onUpdate, ctx, async (cfg) => {
          const page = await ensurePage(cfg);
          const timeoutMs = cfg.actionTimeout * 1000;
          const locator = await resolveTargetLocator(page, { ref: params.ref, selector: params.selector });

          let chosen: string[];
          if (params.value !== undefined) {
            chosen = await locator.selectOption({ value: params.value }, { timeout: timeoutMs });
          } else if (params.label !== undefined) {
            chosen = await locator.selectOption({ label: params.label }, { timeout: timeoutMs });
          } else if (typeof params.index === "number") {
            chosen = await locator.selectOption({ index: params.index }, { timeout: timeoutMs });
          } else {
            return textResult("请提供 value、label 或 index 参数之一。");
          }
          return textResult(`已选择选项: ${chosen.join(", ") || "(空)"}`);
        });
      },
    },

    // 7. 悬停
    {
      ...commonOpts,
      name: "browser_hover",
      label: "悬停页面元素",
      description: "将鼠标悬停在指定元素上，常用于触发展开菜单或悬浮提示。",
      promptSnippet: "将鼠标悬停在指定网页元素上。",
      parameters: Type.Object({
        ref: Type.Optional(Type.String({ description: "元素引用编号" })),
        selector: Type.Optional(Type.String({ description: "Playwright 选择器" })),
      }),
      async execute(_id, params, signal, onUpdate, ctx) {
        const targetDesc = params.ref ? `[${params.ref}]` : params.selector ?? "元素";
        return runBrowserAction(`悬停在 ${targetDesc}`, signal, onUpdate, ctx, async (cfg) => {
          const page = await ensurePage(cfg);
          const locator = await resolveTargetLocator(page, { ref: params.ref, selector: params.selector });
          await locator.hover({ timeout: cfg.actionTimeout * 1000 });
          return textResult(`已悬停在 ${targetDesc}`);
        });
      },
    },

    // 8. 滚动
    {
      ...commonOpts,
      name: "browser_scroll",
      label: "滚动页面",
      description: "向上/向下/到底/到顶滚动页面，或滚动至指定元素进入视口。",
      promptSnippet: "滚动当前网页或将指定元素滚动到可视区域。",
      parameters: Type.Object({
        direction: Type.Optional(
          Type.Union([Type.Literal("down"), Type.Literal("up"), Type.Literal("top"), Type.Literal("bottom")], {
            description: "滚动方向，默认 down",
          }),
        ),
        amount: Type.Optional(Type.Number({ description: "滚动像素数（direction 为 up/down 时生效），默认 600" })),
        ref: Type.Optional(Type.String({ description: "若提供，则直接将该元素滚动到视口内" })),
        selector: Type.Optional(Type.String({ description: "若提供，则直接将该选择器元素滚动到视口内" })),
      }),
      async execute(_id, params, signal, onUpdate, ctx) {
        return runBrowserAction("滚动页面", signal, onUpdate, ctx, async (cfg) => {
          const page = await ensurePage(cfg);
          if (params.ref || params.selector) {
            const locator = await resolveTargetLocator(page, { ref: params.ref, selector: params.selector });
            await locator.scrollIntoViewIfNeeded({ timeout: cfg.actionTimeout * 1000 });
            return textResult("已将目标元素滚动至可视区域。");
          }
          const dir = params.direction ?? "down";
          const amount = Math.abs(params.amount ?? 600);
          const pos = await page.evaluate(
            ({ d, px }) => {
              if (d === "top") window.scrollTo({ top: 0, behavior: "instant" });
              else if (d === "bottom") window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
              else if (d === "up") window.scrollBy({ top: -px, behavior: "instant" });
              else window.scrollBy({ top: px, behavior: "instant" });
              return {
                scrollY: Math.round(window.scrollY),
                scrollHeight: document.documentElement.scrollHeight,
                clientHeight: window.innerHeight,
              };
            },
            { d: dir, px: amount },
          );
          return textResult(
            `已执行滚动 (${dir})，当前纵向位置: ${pos.scrollY} / ${pos.scrollHeight}（视口高度 ${pos.clientHeight}）`,
          );
        });
      },
    },

    // 9. 等待条件
    {
      ...commonOpts,
      name: "browser_wait",
      label: "等待页面状态",
      description: "等待指定元素出现/消失、页面包含某段文本、URL 匹配，或固定等待指定毫秒。",
      promptSnippet: "等待元素状态、文本出现、URL 变化或等待固定时间。",
      parameters: Type.Object({
        selector: Type.Optional(Type.String({ description: "等待出现或消失的 Playwright 选择器" })),
        state: Type.Optional(
          Type.Union([Type.Literal("visible"), Type.Literal("hidden"), Type.Literal("attached"), Type.Literal("detached")], {
            description: "配合 selector 使用的目标状态，默认 visible",
          }),
        ),
        text: Type.Optional(Type.String({ description: "等待页面中出现的文本" })),
        urlContains: Type.Optional(Type.String({ description: "等待当前 URL 包含指定子串" })),
        ms: Type.Optional(Type.Number({ description: "固定等待毫秒数（100-30000）" })),
        timeoutMs: Type.Optional(Type.Number({ description: "超时毫秒数，默认读取插件超时配置" })),
      }),
      async execute(_id, params, signal, onUpdate, ctx) {
        return runBrowserAction("等待页面条件", signal, onUpdate, ctx, async (cfg) => {
          const page = await ensurePage(cfg);
          const timeout = params.timeoutMs ?? cfg.actionTimeout * 1000;

          if (params.selector) {
            const state = params.state ?? "visible";
            await page.locator(params.selector).first().waitFor({ state, timeout });
            return textResult(`等待成功：选择器 "${params.selector}" 已满足状态 ${state}`);
          }
          if (params.text) {
            await page.getByText(params.text).first().waitFor({ state: "visible", timeout });
            return textResult(`等待成功：页面已出现文本 "${params.text}"`);
          }
          if (params.urlContains) {
            await page.waitForURL((u) => u.toString().includes(params.urlContains!), { timeout });
            return textResult(`等待成功：当前 URL 已匹配 "${params.urlContains}" → ${page.url()}`);
          }
          if (typeof params.ms === "number") {
            const clamped = Math.min(Math.max(params.ms, 50), 30000);
            await page.waitForTimeout(clamped);
            return textResult(`已等待 ${clamped} 毫秒`);
          }
          return textResult("请提供 selector、text、urlContains 或 ms 参数之一。");
        });
      },
    },

    // 10. 截图
    {
      ...commonOpts,
      name: "browser_screenshot",
      label: "页面截图",
      description: "截取当前页面、整页长图或指定元素的截图，并返回图片内容供直接查看，也可保存到本地路径。",
      promptSnippet: "截取网页或元素截图并返回图像（可选保存本地文件）。",
      parameters: Type.Object({
        fullPage: Type.Optional(Type.Boolean({ description: "是否截取整页长图，默认 false" })),
        ref: Type.Optional(Type.String({ description: "可选：仅截取该 ref 元素" })),
        selector: Type.Optional(Type.String({ description: "可选：仅截取该选择器元素" })),
        format: Type.Optional(
          Type.Union([Type.Literal("png"), Type.Literal("jpeg")], { description: "图片格式，默认 png" }),
        ),
        savePath: Type.Optional(Type.String({ description: "可选：同时将截图保存到指定本地路径" })),
      }),
      async execute(_id, params, signal, onUpdate, ctx) {
        return runBrowserAction("截取页面截图", signal, onUpdate, ctx, async (cfg) => {
          const page = await ensurePage(cfg);
          const type = params.format === "jpeg" ? "jpeg" : "png";
          const timeout = cfg.actionTimeout * 1000;
          let buffer: Buffer;

          if (params.ref || params.selector) {
            const locator = await resolveTargetLocator(page, { ref: params.ref, selector: params.selector });
            buffer = await locator.screenshot({ type, timeout });
          } else {
            buffer = await page.screenshot({ type, fullPage: params.fullPage === true, timeout });
          }

          let savedNote = "";
          if (params.savePath?.trim()) {
            const absPath = resolve(ctx.cwd, params.savePath.trim());
            mkdirSync(dirname(absPath), { recursive: true });
            writeFileSync(absPath, buffer);
            savedNote = `\n已保存至: ${absPath}`;
          }

          const title = await page.title().catch(() => "(无标题)");
          return {
            content: [
              {
                type: "text",
                text: `截图成功 (${type}, ${Math.round(buffer.byteLength / 1024)} KB)\n页面: ${title} (${page.url()})${savedNote}`,
              },
              {
                type: "image",
                data: buffer.toString("base64"),
                mimeType: type === "jpeg" ? "image/jpeg" : "image/png",
              },
            ],
          };
        });
      },
    },

    // 11. 执行 JS
    {
      ...commonOpts,
      name: "browser_evaluate",
      label: "执行页面脚本",
      description: "在当前页面上下文执行一段 JavaScript 代码或函数表达式，并返回 JSON 序列化结果。",
      promptSnippet: "在当前网页上下文执行 JavaScript 表达式并返回结果。",
      parameters: Type.Object({
        script: Type.String({
          description: "JavaScript 表达式或函数体，例如 document.title 或 (() => window.innerWidth)()",
          minLength: 1,
        }),
      }),
      async execute(_id, params, signal, onUpdate, ctx) {
        return runBrowserAction("执行页面脚本", signal, onUpdate, ctx, async (cfg) => {
          const page = await ensurePage(cfg);
          let result: unknown;
          try {
            result = await page.evaluate(params.script);
          } catch (firstErr: any) {
            // 若传入的是多条语句或带 return 的函数体，包装为自执行函数再通过 CDP Runtime.evaluate 执行
            const msg = String(firstErr?.message ?? "");
            if (msg.includes("SyntaxError") || msg.includes("Illegal return")) {
              result = await page.evaluate(`(() => {\n${params.script}\n})()`);
            } else {
              throw firstErr;
            }
          }

          const text =
            result === undefined
              ? "(undefined)"
              : typeof result === "string"
                ? result
                : JSON.stringify(result, null, 2);
          const truncated = text.length > 12000 ? `${text.slice(0, 12000)}\n...[结果已截断]` : text;
          return textResult(`脚本返回值:\n${truncated}`);
        });
      },
    },

    // 12. 标签页与历史导航
    {
      ...commonOpts,
      name: "browser_tabs",
      label: "管理标签页与导航",
      description:
        "仅管理本次会话中由本插件新建（及从中弹出）的标签页：列出、新建、切换、关闭，以及对当前标签页执行后退(back)、前进(forward)或刷新(reload)，不会修改或关闭用户原有的标签页。",
      promptSnippet: "管理插件自建的标签页（list/new/switch/close）及当前页后退/前进/刷新。",
      parameters: Type.Object({
        action: Type.Union(
          [
            Type.Literal("list"),
            Type.Literal("new"),
            Type.Literal("switch"),
            Type.Literal("close"),
            Type.Literal("back"),
            Type.Literal("forward"),
            Type.Literal("reload"),
          ],
          { description: "操作类型" },
        ),
        index: Type.Optional(Type.Number({ description: "标签页索引（用于 switch / close）" })),
        url: Type.Optional(Type.String({ description: "新建标签页时可选打开的 URL（用于 new）" })),
      }),
      async execute(_id, params, signal, onUpdate, ctx) {
        return runBrowserAction(`标签页操作 (${params.action})`, signal, onUpdate, ctx, async (cfg) => {
          const timeout = cfg.actionTimeout * 1000;
          if (params.action === "list") {
            const info = await getPagesInfo();
            if (info.pages.length === 0) return textResult("当前没有由插件新建的标签页（仅管理自建标签页，不修改用户原有标签页）。");
            const lines = info.pages.map(
              (p) => `${p.active ? "→" : " "} [${p.index}] ${p.title} - ${p.url}`,
            );
            return textResult([`当前插件管理的标签页 (${info.pages.length}):`, ...lines].join("\n"));
          }

          if (params.action === "new") {
            const mapped = params.url ? rewriteLocalUrlIfNeeded(params.url, cfg) : undefined;
            const page = await openNewTab(mapped?.url);
            const title = await page.title().catch(() => "(无标题)");
            return textResult(
              [
                mapped?.rewritten ? `[内网地址映射] ${mapped.originalUrl} → ${mapped.url}` : "",
                `已新建并切换到标签页: ${title} (${page.url()})`,
              ]
                .filter(Boolean)
                .join("\n"),
            );
          }

          if (params.action === "switch") {
            if (typeof params.index !== "number") {
              return textResult("切换标签页必须提供 index 参数。");
            }
            const page = await switchTab(params.index);
            const title = await page.title().catch(() => "(无标题)");
            return textResult(`已切换到标签页 [${params.index}]: ${title} (${page.url()})`);
          }

          if (params.action === "close") {
            const res = await closeTab(params.index);
            return textResult(`已关闭标签页 (${res.closedUrl})，剩余标签页数: ${res.remaining}`);
          }

          const page = await ensurePage(cfg);
          if (params.action === "back") {
            await page.goBack({ waitUntil: "domcontentloaded", timeout });
          } else if (params.action === "forward") {
            await page.goForward({ waitUntil: "domcontentloaded", timeout });
          } else if (params.action === "reload") {
            await page.reload({ waitUntil: "domcontentloaded", timeout });
          }
          const title = await page.title().catch(() => "(无标题)");
          return textResult(`已执行 ${params.action}，当前页面: ${title} (${page.url()})`);
        });
      },
    },

    // 13. 控制台与网络错误日志
    {
      ...commonOpts,
      name: "browser_logs",
      label: "查看浏览器日志",
      description: "查看连接后捕获的页面控制台日志（console/pageerror）与失败的网络请求记录，辅助排查前端异常。",
      promptSnippet: "查看浏览器控制台消息与失败的网络请求日志。",
      parameters: Type.Object({
        kind: Type.Optional(
          Type.Union([Type.Literal("all"), Type.Literal("console"), Type.Literal("network")], {
            description: "日志类别，默认 all",
          }),
        ),
        limit: Type.Optional(Type.Number({ description: "最多返回条数，默认 30" })),
        clear: Type.Optional(Type.Boolean({ description: "读取后是否清空缓存，默认 false" })),
      }),
      async execute(_id, params, signal, onUpdate, ctx) {
        return runBrowserAction("读取浏览器日志", signal, onUpdate, ctx, async () => {
          const data = readLogs({
            kind: params.kind,
            limit: params.limit,
            clear: params.clear === true,
          });
          const parts: string[] = [];
          if (params.kind !== "network") {
            parts.push(`控制台日志 (${data.consoleLogs.length}):`);
            if (data.consoleLogs.length === 0) {
              parts.push("  (无)");
            } else {
              for (const item of data.consoleLogs) {
                parts.push(`  [${item.time}] [${item.type}] ${item.text}`);
              }
            }
          }
          if (params.kind !== "console") {
            parts.push("", `失败网络请求 (${data.networkFailures.length}):`);
            if (data.networkFailures.length === 0) {
              parts.push("  (无)");
            } else {
              for (const req of data.networkFailures) {
                parts.push(`  [${req.time}] ${req.method} ${req.url} (${req.resourceType}) → ${req.failureText}`);
              }
            }
          }
          return textResult(parts.join("\n"));
        });
      },
    },
  ];
}

export function registerBrowserTools(pi: ExtensionAPI, initialConfig: CdpBrowserConfig) {
  for (const tool of createBrowserTools()) {
    const rawExecute = tool.execute;
    pi.registerTool({
      ...tool,
      defaultActive: isToolEnabled(initialConfig, tool.name),
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        const cfg = loadConfig();
        if (!cfg.enabled) {
          return textResult("CDP 浏览器插件当前未启用，请先让用户执行 /cdp 启用插件。");
        }
        if (!isToolEnabled(cfg, tool.name)) {
          return textResult(`工具 ${tool.name} 当前已在插件配置中停用，请先在 /cdp 配置中启用。`);
        }
        return rawExecute(toolCallId, params, signal, onUpdate, ctx);
      },
    });
  }
}
