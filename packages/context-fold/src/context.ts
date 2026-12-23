import type { ContextEvent, MessageEndEvent } from "@earendil-works/pi-coding-agent";
import { recordLabel, type FoldRecord } from "./state.js";

type Assistant = Extract<MessageEndEvent["message"], { role: "assistant" }>;

/** 仅用于本次请求。不能继承被替换的助手角色、工具调用信息或推理签名。 */
export function memoryMessage(record: FoldRecord, timestamp: number): ContextEvent["messages"][number] {
  const body = [record.topic, record.summary].filter(Boolean).join("\n")
    .replace(/<(\/?)context-fold\b/gi, "&lt;$1context-fold");
  return {
    role: "custom", customType: "context-fold", display: false, timestamp,
    content: `<context-fold id="${record.blockId}" type="${recordLabel(record)}">\n${body}\n</context-fold>`,
  };
}

const MEMORY_START = /^<context-fold id="b\d+" type="(?:工作记忆|过程归档|历史摘要)">/;
const LEGACY_START = /^\[(?:工作记忆|过程归档) b\d+ · \d+ 条\](?=\s|$)/;

/** 只识别正文开头有明确边界的回显。普通引用、代码示例和边界之后的回答保留。 */
export function stripMemoryEcho(text: string, streaming = false): string {
  let rest = text;
  while (rest) {
    const start = rest.trimStart();
    if (MEMORY_START.test(start)) {
      const end = start.indexOf("</context-fold>");
      if (end < 0) return streaming ? "" : rest;
      rest = start.slice(end + "</context-fold>".length).trimStart()
        .replace(/^\[\/tool result\]\s*<\/think>\s*/i, "");
    } else if (LEGACY_START.test(start)) {
      // 旧格式无结束标记。不能仅凭块号删掉助手正常讨论折叠功能的文字。
      const end = /\[\/tool result\]\s*<\/think>/i.exec(start);
      if (!end) return streaming ? "" : rest;
      rest = start.slice(end.index + end[0].length).trimStart();
    } else {
      if (streaming && ["<context-fold ", "[工作记忆 b", "[过程归档 b"].some((p) =>
        p.startsWith(start) || (start.startsWith(p) && !/[\]>\n]/.test(start)))) return "";
      break;
    }
  }
  return rest;
}

/** 不合并文本块，不改动工具调用、思考及用量。旧会话仅清理读取副本。 */
export function cleanAssistant(message: Assistant): Assistant {
  if (!message.content.some((p) => p.type === "text" && /^\s*(?:<context-fold |\[(?:工作记忆|过程归档) b)/.test(p.text))) {
    return message;
  }
  let changed = false;
  const content: Assistant["content"] = [];
  for (const part of message.content) {
    if (part.type !== "text") {
      content.push(part);
      continue;
    }
    const text = stripMemoryEcho(part.text);
    if (text === part.text) content.push(part);
    else {
      changed = true;
      if (text) content.push({ ...part, text });
    }
  }
  if (!changed) return message;
  if (!content.some((p) => p.type === "toolCall" || (p.type === "text" && p.text.trim()))) {
    content.push({ type: "text", text: "本次响应只包含异常的折叠回显，请重试。" });
  }
  return { ...message, content };
}
