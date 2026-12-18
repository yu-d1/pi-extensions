import { isDeepStrictEqual } from "node:util";
import type {
  AgentBeforeSettleEvent, ExtensionAPI, ExtensionContext, ProjectedSessionEntry, SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { loadConfig, tokenLabel } from "./src/config.js";
import { buildDrafts, summaryContent } from "./src/fold.js";
import { registerMenu } from "./src/menu.js";
import { MAX_FAILURES, shouldFold, startSummarize } from "./src/run.js";
import {
  cancelWork, createState, recallRecords, rebuildFromBranch, resetState, sortedRecords, type FoldState,
} from "./src/state.js";
import { computeTokenScale } from "./src/tokens.js";
import { registerTools } from "./src/tools.js";

function updateStatus(ctx: ExtensionContext, state: FoldState): void {
  const progress = state.batchTotal > 1 ? " " + state.batchDone + "/" + state.batchTotal : "";
  try {
    ctx.ui.setStatus("context-fold", state.task ? "折叠中..." + progress : state.pending ? "待生效" : undefined);
  } catch {
    // 后台任务可能晚于会话界面关闭。
  }
}

/** 只在目标仍然可见、没有被别的扩展编辑时应用。合并只需校验旧摘要头。 */
function pendingEdits(state: FoldState, projection: ProjectedSessionEntry[]) {
  const records = state.pending;
  if (!records) return;
  const visible = new Set<string>();
  const edited = new Set<string>();
  for (const { sourceEntry, messages } of projection) {
    if (messages.length) visible.add(sourceEntry.id);
    if (sourceEntry.type === "context_edit") edited.add(sourceEntry.targetId);
  }
  const old = sortedRecords(state);
  for (const record of records) {
    if (record.merged) {
      if (old[0]?.headEntryId !== record.headEntryId || old.some((r) => !visible.has(r.headEntryId))) return;
    } else if (record.entryIds.some((id) => !visible.has(id) || edited.has(id))) {
      return;
    }
  }
  return buildDrafts(records, old);
}

export default function contextFold(pi: ExtensionAPI): void {
  const state = createState();
  let revision: string | undefined;

  // 只从已提交的投影恢复状态，不能提前把边界草稿当成已经写入的记录。
  const refresh = (ctx: ExtensionContext, branch: SessionEntry[], cancelPending = true): void => {
    let latest = "";
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry.type === "context_edit" || entry.type === "compaction" ||
          (entry.type === "custom" && entry.customType === "fold-record")) {
        latest = entry.id;
        break;
      }
    }
    if (latest === revision) return;
    if (revision !== undefined) {
      if (cancelPending) cancelWork(state);
      else {
        const task = state.task;
        state.task = undefined;
        state.batchTotal = state.batchDone = 0;
        task?.abort();
      }
    }
    revision = latest;
    rebuildFromBranch(state, branch, ctx.sessionManager.buildSessionProjection().entries);
  };

  function resync(ctx: ExtensionContext): void {
    resetState(state);
    revision = undefined;
    const branch = ctx.sessionManager.getBranch();
    refresh(ctx, branch);
    const nextScale = computeTokenScale(ctx.sessionManager.buildSessionProjection().entries, branch);
    if (nextScale !== undefined) state.tokenScale = nextScale;
    // 已有折叠记录的会话恢复时同步基线，避免一发消息立刻误触重复折叠。
    if (state.records.size) state.lastFoldTokens = ctx.getContextUsage()?.tokens ?? 0;
    updateStatus(ctx, state);
  }

  pi.on("session_start", (_event, ctx) => resync(ctx));
  pi.on("session_tree", (_event, ctx) => resync(ctx));
  pi.on("session_compact", (_event, ctx) => resync(ctx));
  // 摘要已生成时先让请求使用折叠后的上下文；手动压缩和溢出恢复仍交给原生处理。
  pi.on("session_before_compact", (event, ctx) => {
    refresh(ctx, ctx.sessionManager.getBranch());
    if (event.reason === "threshold" && state.pending && !state.task && loadConfig().enabled) {
      return { cancel: true };
    }
  });
  pi.on("session_shutdown", (_event, ctx) => {
    resetState(state);
    updateStatus(ctx, state);
  });

  const trigger = (ctx: ExtensionContext, manual = false): boolean => {
    const config = loadConfig();
    if (!config.enabled) {
      cancelWork(state);
      updateStatus(ctx, state);
      return false;
    }
    refresh(ctx, ctx.sessionManager.getBranch());
    if (!manual && !shouldFold(ctx, state, config)) return false;
    const started = startSummarize(ctx, state, config, () => updateStatus(ctx, state), pi.getThinkingLevel());
    updateStatus(ctx, state);
    return started;
  };

  // 空闲期间只能生成摘要，不能追加 context_edit。先让下一次请求使用同一份草稿，
  // 再在第一个可写边界持久化。其他扩展已改变历史前缀时不猜测消息对应关系。
  pi.on("context", (event, ctx) => {
    if (state.baselinePending) refresh(ctx, ctx.sessionManager.getBranch());
    if (!state.pending) return;
    if (!loadConfig().enabled) {
      cancelWork(state);
      updateStatus(ctx, state);
      return;
    }
    refresh(ctx, ctx.sessionManager.getBranch());
    const projection = ctx.sessionManager.buildSessionProjection().entries;
    const drafts = pendingEdits(state, projection);
    if (!drafts) return;
    const edits = new Map<string, ReturnType<typeof summaryContent> | null>();
    for (const draft of drafts) {
      if (draft.type === "context_edit") {
        edits.set(draft.targetId, draft.replacement === null ? null : draft.replacement.content as ReturnType<typeof summaryContent>);
      }
    }
    const messages: typeof event.messages = [];
    let index = 0;
    for (const { sourceEntry, messages: projected } of projection) {
      for (const original of projected) {
        if (original.role === "system") continue;
        const current = event.messages[index++];
        if (!isDeepStrictEqual(current, original)) return;
        const content = edits.get(sourceEntry.id);
        if (content === undefined) messages.push(current);
        else if (content && (current.role === "user" || current.role === "assistant" || current.role === "toolResult")) messages.push({ ...current, content });
        else if (content) return;
      }
      edits.delete(sourceEntry.id);
      if (!edits.size) return { messages: messages.concat(event.messages.slice(index)) };
    }
  });

  const commit = (event: Pick<AgentBeforeSettleEvent, "entries" | "context">, ctx: ExtensionContext) => {
    if (!state.pending && !state.task) return;
    if (!loadConfig().enabled || event.entries.some((e) => e.type === "compaction" || e.type === "context_edit")) {
      cancelWork(state);
      updateStatus(ctx, state);
      return;
    }
    if (!state.pending) return;
    refresh(ctx, ctx.sessionManager.getBranch(), false);
    const drafts = pendingEdits(state, event.context.contextEntries);
    state.pending = undefined;
    updateStatus(ctx, state);
    if (!drafts?.length) return;
    state.baselinePending = true;
    return { entries: [...event.entries, ...drafts] };
  };
  pi.on("turn_end", (event, ctx) => {
    const result = commit(event, ctx);
    // 多轮工具循环期间也可能越过阈值，未刚提交草稿时顺手检查触发后台折叠。
    if (!result) trigger(ctx);
    return result;
  });
  pi.on("agent_before_settle", commit);

  pi.on("agent_settled", (_event, ctx) => {
    const branch = ctx.sessionManager.getBranch();
    refresh(ctx, branch);
    if (state.baselinePending) {
      state.lastFoldTokens = ctx.getContextUsage()?.tokens ?? 0;
      state.baselinePending = false;
    }
    // 投影被改写后，之前的 usage 与新文本不再对应。
    const next = computeTokenScale(ctx.sessionManager.buildSessionProjection().entries, branch);
    if (next !== undefined) {
      state.tokenScale = state.tokenScale === 0 ? next : state.tokenScale * 0.7 + next * 0.3;
    }
    trigger(ctx);
  });

  pi.on("before_agent_start", (event, ctx) => {
    trigger(ctx);
    const lines: string[] = [];
    const activeBlocks = state.pending && pendingEdits(state, ctx.sessionManager.buildSessionProjection().entries)
      ? recallRecords(state)
      : sortedRecords(state);
    if (activeBlocks.length) {
      const blocks = activeBlocks.map((r) =>
        r.blockId + " 覆盖 " + r.entryIds.length + " 条（" + tokenLabel(r.tokensBefore) + " → " + tokenLabel(r.tokensAfter) + "）",
      );
      lines.push("历史摘要块以 [历史摘要 bN] 开头，以实际消息中的编号为准。",
        "当前可见的块：" + blocks.join("；") + "。",
        "需要原始报错、代码、数值时，调用 recall(blockId) 核查原文。");
    }
    if (state.failures >= MAX_FAILURES) lines.push("自动折叠已暂停，可提示用户执行 /fold f 手动重试。");
    if (lines.length) event.systemPromptOptions.sections["context-fold"] = lines.join("\n");
  });

  registerTools(pi, state);
  registerMenu(pi, state, (ctx) => trigger(ctx, true));
}
