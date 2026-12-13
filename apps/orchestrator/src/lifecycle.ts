// 启动时接回预览和未结束的实现，删除时清掉本机进程和工作副本。
// 远端分支和合并请求留在代码托管上。
import { existsSync } from "node:fs";
import type { Store } from "../db/index.js";
import type { AgentAdapter } from "./agent.js";
import { addMessage, ConversationError, type Live, presentConversation, removeConversation } from "./conversations.js";
import { cancelCoding } from "./implement.js";
import { ensurePreview, stopAllPreviews, stopPreview } from "./preview.js";
import { roundOf } from "./rounds.js";
import { removeWorktree } from "./worktree.js";

const RESTORE_PREVIEW = new Set(["开发中", "返工中", "待验收", "未通过", "待合并"]);

/** 进程退出时停掉预览，并放开仍留在本进程里的 Agent。 */
export async function release(agent: AgentAdapter & { close?: () => Promise<void> }): Promise<void> {
  await stopAllPreviews();
  await agent.close?.();
}

/**
 * 编排器启动后扫一遍已有对话。
 * 分配过预览端口、且仍处在开发或验收相关状态的，重新拉起开发命令。
 * 有未结束的实现或返工时，用保存的实现 Agent id 接回。
 */
export async function recover(store: Store, live: Live, agent: AgentAdapter, previewHost = "127.0.0.1"): Promise<void> {
  for (const conversation of store.listConversations()) {
    await recoverOne(store, live, agent, conversation.id, previewHost).catch((err: unknown) => {
      console.error(err);
    });
  }
}

/**
 * 删掉一条对话在本机上的东西：正在跑的一轮、预览进程、工作副本，以及对话、消息、运行记录。
 * 不删除远端分支，也不关闭合并请求。
 */
export async function discardConversation(store: Store, live: Live, conversationId: string, dataDir?: string): Promise<void> {
  const current = store.conversation(conversationId);
  if (!current) throw new ConversationError("对话不存在", 404);
  const round = roundOf(conversationId);
  if (round && !round.cancelled) await cancelCoding(store, live, conversationId);
  await stopPreview(conversationId);
  if (dataDir && store.conversation(conversationId)?.worktreePath) {
    await removeWorktree(store, dataDir, conversationId);
  }
  if (store.conversation(conversationId)) removeConversation(store, live, conversationId);
}

async function recoverOne(
  store: Store,
  live: Live,
  agent: AgentAdapter,
  conversationId: string,
  previewHost: string,
): Promise<void> {
  const conversation = store.conversation(conversationId);
  if (!conversation) return;
  await resumeUnfinished(store, agent, conversation.id);
  if (!RESTORE_PREVIEW.has(conversation.status) || conversation.previewPort == null) return;
  if (!conversation.worktreePath || !existsSync(conversation.worktreePath)) return;
  const project = store.project(conversation.projectId);
  if (!project) return;
  const preview = await ensurePreview({
    conversationId,
    cwd: conversation.worktreePath,
    devCommand: project.devCommand,
    host: previewHost,
    onDown: () => notePreviewDown(store, live, conversationId),
  });
  if (!store.conversation(conversationId)) return;
  store.patchConversation(conversationId, {
    previewStatus: preview.status,
    previewUrl: preview.url,
    previewPort: preview.port ?? conversation.previewPort,
  });
  say(store, live, conversationId, preview.url ? `预览地址：${preview.url}` : "预览没有起来。");
  publish(store, live, conversationId);
}

/** 数据库里还有进行中的实现或返工时，按保存的实现 Agent id 恢复会话。本进程里已经在跑的不重复接。 */
async function resumeUnfinished(store: Store, agent: AgentAdapter, conversationId: string): Promise<void> {
  if (roundOf(conversationId)) return;
  const conversation = store.conversation(conversationId);
  if (!conversation?.implementAgentId || !conversation.worktreePath) return;
  const unfinished = store
    .runs(conversationId)
    .some((run) => run.status === "running" && (run.phase === "implement" || run.phase === "revise"));
  if (!unfinished) return;
  const project = store.project(conversation.projectId);
  await agent.resume(conversation.implementAgentId, {
    cwd: conversation.worktreePath,
    testCommand: project?.testCommand,
  });
}

function notePreviewDown(store: Store, live: Live, conversationId: string): void {
  const current = store.conversation(conversationId);
  if (!current || current.previewStatus !== "ready") return;
  store.patchConversation(conversationId, { previewStatus: "missing" });
  say(store, live, conversationId, "预览没有起来或已停止。");
  publish(store, live, conversationId);
}

function publish(store: Store, live: Live, conversationId: string): void {
  const conversation = store.conversation(conversationId);
  if (!conversation) return;
  live.publish(conversationId, { type: "conversation", conversation: presentConversation(store, conversation) });
}

function say(store: Store, live: Live, conversationId: string, body: string): void {
  if (!body.trim() || !store.conversation(conversationId)) return;
  addMessage(store, live, conversationId, { role: "system", body });
}
