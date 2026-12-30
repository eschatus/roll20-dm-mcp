import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";

// The /mcp endpoint: one session (transport + its own McpServer) per client. Kept out of
// index-http.ts, which listens on import, so it is testable.
//
// Sessions are EVICTED once abandoned (#300). A transport closes itself only on a DELETE, and
// clients rarely send one: the SDK's Client.close() doesn't, nor does a process that just exits.
// Each session holds a full McpServer with every tool's schema, about 5 MB, so keeping them all
// ran the server out of heap in six days.
//
// Abandoned means NO OPEN RESPONSE for idleMs, not "no recent request". An SDK client holds its GET
// stream open for as long as it lives, and the gem connects once and cannot recover from a lost
// session, so a gem sitting quiet for a day must keep its session. The wait covers a client whose
// stream dropped, or that never opened one.
export const SESSION_IDLE_MS = 4 * 60 * 60_000;

const MAX_BODY_BYTES = 8 * 1024 * 1024;

interface Session {
  transport: StreamableHTTPServerTransport;
  openResponses: number;
  idleTimer?: NodeJS.Timeout;
}

export interface McpHandlerOptions {
  buildServer: () => McpServer;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  idleMs?: number;
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let data = "";
    let aborted = false;
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > MAX_BODY_BYTES) {
        aborted = true;
        reject(new Error("Request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (aborted) return;
      if (!data) return resolve(undefined);
      try {
        resolve(JSON.parse(data));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function sendRpcError(res: ServerResponse, status: number, code: number, message: string): void {
  res
    .writeHead(status, { "Content-Type": "application/json" })
    .end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

// No id is a malformed request (400). An id we don't hold is an expired session, and the MCP spec
// makes that 404: it is the client's cue to initialize again.
function rejectSession(res: ServerResponse, sessionId: string | undefined): void {
  if (sessionId) sendRpcError(res, 404, -32001, "Session not found");
  else sendRpcError(res, 400, -32000, "Bad Request: no valid session ID provided");
}

export function createMcpHandler(opts: McpHandlerOptions) {
  const idleMs = opts.idleMs ?? SESSION_IDLE_MS;
  const sessions = new Map<string, Session>();

  function armIdleTimer(session: Session): void {
    clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      // close() runs the transport's onclose, which is what drops the map entry.
      session.transport.close().catch((e) => console.error("[roll20-dm http] closing an idle session failed:", e));
    }, idleMs);
    session.idleTimer.unref();
  }

  // Hold the session for as long as this response is open.
  function hold(session: Session, res: ServerResponse): void {
    // The client can hang up while its body is being read; 'close' has then already fired.
    if (res.destroyed) return;
    clearTimeout(session.idleTimer);
    session.openResponses++;
    res.once("close", () => {
      session.openResponses--;
      if (session.openResponses === 0 && sessions.get(session.transport.sessionId!) === session) armIdleTimer(session);
    });
  }

  async function openSession(res: ServerResponse): Promise<StreamableHTTPServerTransport> {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableDnsRebindingProtection: true,
      allowedHosts: opts.allowedHosts,
      allowedOrigins: opts.allowedOrigins,
      onsessioninitialized: (sid) => {
        const session: Session = { transport, openResponses: 0 };
        sessions.set(sid, session);
        armIdleTimer(session);
        hold(session, res);
      },
    });
    transport.onclose = () => {
      const sid = transport.sessionId;
      if (!sid) return;
      clearTimeout(sessions.get(sid)?.idleTimer);
      sessions.delete(sid);
    };
    await opts.buildServer().connect(transport);
    return transport;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    try {
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        const session = sessionId ? sessions.get(sessionId) : undefined;
        if (session) {
          hold(session, res);
          await session.transport.handleRequest(req, res, body);
        } else if (isInitializeRequest(body)) {
          const transport = await openSession(res);
          await transport.handleRequest(req, res, body);
        } else {
          rejectSession(res, sessionId);
        }
      } else if (req.method === "GET" || req.method === "DELETE") {
        // GET = open the server→client SSE stream; DELETE = terminate session.
        const session = sessionId ? sessions.get(sessionId) : undefined;
        if (!session) return rejectSession(res, sessionId);
        hold(session, res);
        await session.transport.handleRequest(req, res);
      } else {
        res.writeHead(405).end("Method not allowed");
      }
    } catch (err) {
      console.error("[roll20-dm http] request error:", err);
      if (!res.headersSent) sendRpcError(res, 500, -32603, "Internal server error");
    }
  }

  return { handle, sessionCount: () => sessions.size };
}
