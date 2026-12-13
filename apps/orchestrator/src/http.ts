import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Store } from "../db/index.js";
import type { AgentAdapter } from "./agent.js";
import { confirmCard, runClarify } from "./clarify.js";
import {
  addMessage,
  ConversationError,
  createConversation,
  listConversations,
  Live,
  presentConversation,
  readConversation,
} from "./conversations.js";
import { cancelCoding, passPreview, runImplement, runRevise } from "./implement.js";
import { discardConversation, recover } from "./lifecycle.js";
import { isFrozenCard } from "./card.js";
import type { MergeGateway } from "./publish.js";
import { RegisterError, registerProject, updateProject } from "./registry.js";

/** 在本机启动登记和对话接口。传入 agent 时，使用人的消息会走澄清。端口为 0 时由系统分配。 */
export function startServer(
  store: Store,
  port: number,
  options?: { agent?: AgentAdapter; dataDir?: string; previewHost?: string; merge?: MergeGateway },
): Promise<{ server: Server; port: number }> {
  const live = new Live();
  const agent = options?.agent;
  const dataDir = options?.dataDir;
  const previewHost = options?.previewHost || "127.0.0.1";
  const merge = options?.merge;
  const server = createServer((req, res) => {
    void handle(req, res, store, live, agent, dataDir, previewHost, merge).catch((err: unknown) => {
      if (err instanceof RegisterError || err instanceof ConversationError) {
        send(res, err.status, { error: err.message });
        return;
      }
      console.error(err);
      send(res, 500, { error: "请求失败" });
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      if (agent) void recover(store, live, agent, previewHost).catch((err: unknown) => console.error(err));
      const address = server.address();
      const actual = typeof address === "object" && address ? address.port : port;
      resolve({ server, port: actual });
    });
  });
}

/** 分发登记和对话接口。对话的实时推送在命中后直接占用这条连接。 */
async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  store: Store,
  live: Live,
  agent: AgentAdapter | undefined,
  dataDir: string | undefined,
  previewHost: string,
  merge: MergeGateway | undefined,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const pathname = decodeURIComponent(url.pathname);
  const method = req.method ?? "GET";

  if (await handleConversation(req, res, store, live, agent, dataDir, previewHost, merge, method, pathname, url)) return;

  /** GET /api/projects/list：列出已登记的仓库。 */
  if (method === "GET" && pathname === "/api/projects/list") {
    send(res, 200, { projects: store.listProjects() });
    return;
  }

  /** POST /api/projects/add：登记仓库。本机目录不合法时不写入。 */
  if (method === "POST" && pathname === "/api/projects/add") {
    const project = await registerProject(store, await readJson(req));
    send(res, 201, { project });
    return;
  }

  /** PATCH /api/projects/update/:id：修改已有仓库。仓库不存在或目录不合法时不写入。 */
  const match = /^\/api\/projects\/update\/([^/]+)$/.exec(pathname);
  if (match && method === "PATCH") {
    const project = await updateProject(store, match[1], await readJson(req));
    send(res, 200, { project });
    return;
  }

  send(res, 404, { error: "没有这个接口" });
}

/** 处理对话接口。路径不属于对话时返回 false。 */
async function handleConversation(
  req: IncomingMessage,
  res: ServerResponse,
  store: Store,
  live: Live,
  agent: AgentAdapter | undefined,
  dataDir: string | undefined,
  previewHost: string,
  merge: MergeGateway | undefined,
  method: string,
  pathname: string,
  url: URL,
): Promise<boolean> {
  /** GET /api/conversations：列出对话。带 projectId 时只返回该仓库下的。 */
  if (method === "GET" && pathname === "/api/conversations") {
    const projectId = url.searchParams.get("projectId")?.trim() || undefined;
    send(res, 200, { conversations: listConversations(store, projectId) });
    return true;
  }
  /** POST /api/conversations：在已登记的仓库下新建对话，状态为澄清中。 */
  if (method === "POST" && pathname === "/api/conversations") {
    send(res, 201, { conversation: createConversation(store, await readJson(req)) });
    return true;
  }

  /** GET /api/conversations/:id/events：用 SSE 推送这条对话的新消息、状态和删除。 */
  const events = /^\/api\/conversations\/([^/]+)\/events$/.exec(pathname);
  if (events && method === "GET") {
    streamEvents(req, res, store, live, events[1]);
    return true;
  }

  /** POST /api/conversations/:id/confirm：确认变更卡并冻结，然后在工作副本里开始开发。 */
  const confirm = /^\/api\/conversations\/([^/]+)\/confirm$/.exec(pathname);
  if (confirm && method === "POST") {
    await readJson(req);
    const frozen = confirmCard(store, live, confirm[1]);
    if (agent && dataDir) {
      try {
        await runImplement(store, live, agent, dataDir, confirm[1], previewHost, merge);
      } catch (err) {
        console.error(err);
      }
    }
    const latest = store.conversation(confirm[1]);
    send(res, 200, { conversation: latest ? presentConversation(store, latest) : frozen });
    return true;
  }

  /** POST /api/conversations/:id/accept：使用人看过预览后通过。还没有合并请求时先推送并创建，成功后进入待合并。 */
  const accepted = /^\/api\/conversations\/([^/]+)\/accept$/.exec(pathname);
  if (accepted && method === "POST") {
    await readJson(req);
    await passPreview(store, live, accepted[1], merge);
    const latest = store.conversation(accepted[1]);
    if (!latest) throw new ConversationError("对话不存在", 404);
    send(res, 200, { conversation: presentConversation(store, latest) });
    return true;
  }

  /** POST /api/conversations/:id/cancel：取消正在进行的实现或返工。 */
  const cancel = /^\/api\/conversations\/([^/]+)\/cancel$/.exec(pathname);
  if (cancel && method === "POST") {
    await readJson(req);
    await cancelCoding(store, live, cancel[1]);
    const latest = store.conversation(cancel[1]);
    if (!latest) throw new ConversationError("对话不存在", 404);
    send(res, 200, { conversation: presentConversation(store, latest) });
    return true;
  }

  /** POST /api/conversations/:id/messages：写入一条消息。开发开始后的使用人消息走返工，否则走澄清。 */
  const messages = /^\/api\/conversations\/([^/]+)\/messages$/.exec(pathname);
  if (messages && method === "POST") {
    const message = addMessage(store, live, messages[1], await readJson(req));
    const current = store.conversation(messages[1]);
    if (
      message.role === "user" &&
      agent &&
      dataDir &&
      current &&
      isFrozenCard(current.changeCard) &&
      current.implementAgentId
    ) {
      await runRevise(store, live, agent, dataDir, messages[1], message.body, previewHost, merge);
    } else if (message.role === "user" && agent) {
      await runClarify(store, live, agent, messages[1]);
    }
    send(res, 201, { message });
    return true;
  }

  /** GET /api/conversations/:id：读取一条对话和它的全部消息。DELETE：停掉本机进程和工作副本，再删本地记录。 */
  const one = /^\/api\/conversations\/([^/]+)\/?$/.exec(pathname);
  if (one && method === "GET") {
    send(res, 200, readConversation(store, one[1]));
    return true;
  }
  if (one && method === "DELETE") {
    await discardConversation(store, live, one[1], dataDir);
    res.writeHead(204);
    res.end();
    return true;
  }
  if (pathname.startsWith("/api/conversations")) {
    send(res, 404, { error: "没有这个接口" });
    return true;
  }
  return false;
}

/** 把这条对话的后续变更以 SSE 推给当前连接。 */
function streamEvents(req: IncomingMessage, res: ServerResponse, store: Store, live: Live, id: string): void {
  if (!store.conversation(id)) {
    send(res, 404, { error: "对话不存在" });
    return;
  }
  const unsubscribe = live.subscribe(id, (event) => {
    if (res.writableEnded) return;
    res.write(`data: ${JSON.stringify(event)}\n\n`);
    if (event.type === "deleted") res.end();
  });
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
  });
  res.write(": ok\n\n");
  const ping = setInterval(() => {
    res.write(": ping\n\n");
  }, 15000);
  ping.unref();
  req.on("close", () => {
    clearInterval(ping);
    unsubscribe();
  });
}

/** 以 JSON 写回状态码和响应体。 */
function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/** 读出请求体并解析成 JSON。空正文、无法解析或超过 1MB 时抛错。 */
function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      if (chunks.reduce((sum, item) => sum + item.length, 0) > 1_000_000) {
        reject(new RegisterError("请求内容过大", 400));
        req.destroy();
      }
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        reject(new RegisterError("请求内容必须是对象", 400));
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new RegisterError("请求内容无法解析", 400));
      }
    });
    req.on("error", reject);
  });
}
