import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { type ProjectRecord, Store } from "../db/index.js";
import { FakeAgent } from "../src/agent.js";
import { Live } from "../src/conversations.js";
import { runImplement } from "../src/implement.js";
import { discardConversation, recover } from "../src/lifecycle.js";
import { stopPreview } from "../src/preview.js";
import { pushBranch, removeWorktree } from "../src/worktree.js";

const previewId = "12121212-3456-7890-abcd-ef1234567890";
const quietId = "12121213-3456-7890-abcd-ef1234567890";
const runningId = "12121214-3456-7890-abcd-ef1234567890";
const finishedId = "12121215-3456-7890-abcd-ef1234567890";
const discardId = "13131313-3456-7890-abcd-ef1234567890";

test("重新启动后，分配过预览端口的对话再次出现预览地址，未结束的实现 Agent 被接回", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "fe-m12-recover-"));
  const repo = path.join(root, "repo");
  const dataDir = path.join(root, "data");
  const stub = path.join(root, "preview-stub.js");
  mkdirSync(repo);
  git(repo, ["init", "-b", "main"]);
  writeFileSync(path.join(repo, "readme.txt"), "v1\n");
  git(repo, ["add", "readme.txt"]);
  git(repo, ["commit", "-m", "init"]);
  writeFileSync(
    stub,
    [
      "const net = require('net');",
      "const server = net.createServer();",
      "server.listen(0, '127.0.0.1', () => {",
      "  const port = server.address().port;",
      "  console.log('http://127.0.0.1:' + port + '/');",
      "});",
      "",
    ].join("\n"),
  );

  const store = new Store(dataDir);
  const live = new Live();
  const agent = new FakeAgent();
  store.saveProject({ ...project(repo), devCommand: `node "${stub}"` });
  store.insertConversation({ id: previewId, projectId: "p1", status: "开发中" });
  const { createWorktree } = await import("../src/worktree.js");
  const place = await createWorktree(store, dataDir, previewId);
  store.patchConversation(previewId, { previewPort: 1, implementAgentId: null });
  store.insertConversation({ id: quietId, projectId: "p1", status: "澄清中" });
  store.patchConversation(quietId, { previewPort: 1 });
  store.insertConversation({ id: runningId, projectId: "p1", status: "开发中" });
  store.patchConversation(runningId, { implementAgentId: "agent-old", worktreePath: place.worktreePath });
  store.insertRun({
    id: "run-old",
    conversationId: runningId,
    agentId: "agent-old",
    phase: "implement",
    status: "running",
    errorClass: null,
    createdAt: Date.now(),
  });
  store.insertConversation({ id: finishedId, projectId: "p1", status: "开发中" });
  store.patchConversation(finishedId, { implementAgentId: "agent-done", worktreePath: place.worktreePath });
  store.insertRun({
    id: "run-done",
    conversationId: finishedId,
    agentId: "agent-done",
    phase: "implement",
    status: "finished",
    errorClass: null,
    createdAt: Date.now(),
  });

  try {
    await recover(store, live, agent);
    const restored = store.conversation(previewId);
    assert.equal(restored?.status, "开发中");
    assert.equal(restored?.previewStatus, "ready");
    assert.match(restored?.previewUrl ?? "", /^http:\/\/127\.0\.0\.1:\d+\/$/);
    assert.ok(store.messages(previewId).some((item) => item.body.startsWith("预览地址：")));
    assert.equal(await portOpen(portOf(restored?.previewUrl ?? "")), true);
    assert.equal(store.conversation(quietId)?.previewUrl, null);
    assert.equal(store.conversation(quietId)?.previewStatus, null);
    assert.deepEqual(agent.resumed, ["agent-old"]);
  } finally {
    await stopPreview(previewId);
    await removeWorktree(store, dataDir, previewId).catch(() => undefined);
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("删除对话后本机工作副本和预览进程消失，远端分支还在", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "fe-m12-discard-"));
  const repo = path.join(root, "repo");
  const bare = path.join(root, "bare.git");
  const dataDir = path.join(root, "data");
  const stub = path.join(root, "preview-stub.js");
  mkdirSync(repo);
  git(repo, ["init", "-b", "main"]);
  writeFileSync(path.join(repo, "readme.txt"), "v1\n");
  git(repo, ["add", "readme.txt"]);
  git(repo, ["commit", "-m", "init"]);
  mkdirSync(bare);
  git(bare, ["init", "--bare"]);
  writeFileSync(
    stub,
    [
      "const net = require('net');",
      "const server = net.createServer();",
      "server.listen(0, '127.0.0.1', () => {",
      "  const port = server.address().port;",
      "  console.log('http://127.0.0.1:' + port + '/');",
      "});",
      "",
    ].join("\n"),
  );

  const store = new Store(dataDir);
  const live = new Live();
  const agent = new FakeAgent();
  agent.hold = true;
  agent.replies.push("改好了。");
  store.saveProject({ ...project(repo), devCommand: `node "${stub}"`, repoUrl: bare.replaceAll("\\", "/") });
  store.insertConversation({ id: discardId, projectId: "p1", status: "待确认" });
  store.patchConversation(discardId, {
    changeCard: {
      goal: "把首页标题改一下",
      pages: "首页",
      acceptance: ["打开首页能看到新标题"],
      outOfScope: [],
      summary: "只改首页标题",
      frozen: true,
    },
    mrUrl: "https://github.com/acme/web/pull/1",
  });
  const pending = runImplement(store, live, agent, dataDir, discardId);
  let previewPort = 0;
  try {
    await waitFor(() => store.conversation(discardId)?.status === "开发中");
    const worktree = store.conversation(discardId)?.worktreePath ?? "";
    const branch = store.conversation(discardId)?.branch ?? "";
    await pushBranch(worktree, branch, bare.replaceAll("\\", "/"));
    const { ensurePreview } = await import("../src/preview.js");
    const preview = await ensurePreview({
      conversationId: discardId,
      cwd: worktree,
      devCommand: `node "${stub}"`,
      host: "127.0.0.1",
    });
    previewPort = portOf(preview.url ?? "");
    assert.equal(await portOpen(previewPort), true);

    await discardConversation(store, live, discardId, dataDir);
    await pending;
    assert.equal(store.conversation(discardId), undefined);
    assert.equal(existsSync(worktree), false);
    assert.equal(await portOpen(previewPort), false);
    git(bare, ["rev-parse", "--verify", `refs/heads/${branch}`]);
    assert.equal(agent.createdCwd.length, 1);
  } finally {
    agent.release();
    await pending.catch(() => undefined);
    await stopPreview(discardId);
    if (store.conversation(discardId)?.worktreePath) {
      await removeWorktree(store, dataDir, discardId).catch(() => undefined);
    }
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

function project(localPath: string): ProjectRecord {
  return {
    id: "p1",
    name: "示例",
    repoUrl: "https://github.com/acme/web.git",
    localPath,
    provider: "github",
    startingRef: "main",
    testCommand: "npm test",
    devCommand: "npm run dev",
  };
}

function portOf(url: string): number {
  const match = /:(\d+)\//.exec(url);
  if (!match) throw new Error("预览地址里没有端口");
  return Number(match[1]);
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (open: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(open);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function waitFor(ready: () => boolean): Promise<void> {
  const start = Date.now();
  while (!ready()) {
    if (Date.now() - start > 3000) throw new Error("超时");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    windowsHide: true,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "fe",
      GIT_AUTHOR_EMAIL: "fe@example.com",
      GIT_COMMITTER_NAME: "fe",
      GIT_COMMITTER_EMAIL: "fe@example.com",
    },
  }).trim();
}
