import http, { IncomingMessage } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import "dotenv/config";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

import { buildCombatServer } from "./server-combat.js";
import { onRtdbEvent, startRtdbSubscriptions } from "./bridge/roll20-rt.js";
import { startWatchdog } from "./bridge/sandbox-watchdog.js";
import { handleHealth } from "./http-health.js";
import { createMcpHandler } from "./http-mcp.js";

// Long-running HTTP MCP server. One process owns the shared RT connection (the
// src/bridge/roll20-rt.ts singletons) and serves multiple clients — the gem and
// Claude Code both connect here, so there's a single relay queue and one RTDB
// listener. There is no browser to own: src/bridge/browser.ts is deleted and
// `playwright` is not a dependency (#175/#179), so the only thing a client can
// contend over is the relay.
//
// Stateful sessions: each client's `initialize` mints a session + its own McpServer
// instance. All instances share the same relay module singletons, so the tools
// behave identically regardless of which session calls them.

const PORT = Number(process.env.ROLL20_HTTP_PORT) || 39200;
const HOST = process.env.ROLL20_HTTP_HOST || "127.0.0.1";

// Shared-secret bearer token. Auto-generated on first run if not set.
function bootstrapToken(): string {
  const token = randomUUID();
  // Write to .env
  const envPath = resolve(ROOT, ".env");
  let envContent = "";
  try { envContent = readFileSync(envPath, "utf-8"); } catch {}
  if (!/^ROLL20_MCP_TOKEN=.+/m.test(envContent)) {
    if (envContent && !envContent.endsWith("\n")) envContent += "\n";
    writeFileSync(envPath, envContent + `ROLL20_MCP_TOKEN=${token}\n`, "utf-8");
  }
  // Create (or update) .mcp.json so Claude Code picks up the bearer header on next restart.
  // .mcp.json is gitignored (it ends up carrying this per-machine token), so a fresh clone has
  // none — this used to only ever PATCH an existing file, silently no-op'ing when it was
  // missing, which left first-time users with a running server, a first-run message claiming
  // success, and no registered tools (#180). Write the documented default template
  // (docs/setup-guide.md, docs/mcp-setup-for-dms.md) when the file — or just the roll20-dm /
  // roll20-dm-maps entry — is missing, instead of silently doing nothing.
  const mcpJsonPath = resolve(ROOT, ".mcp.json");
  let mcpJson: { mcpServers?: Record<string, Record<string, unknown>> } = {};
  if (existsSync(mcpJsonPath)) {
    try {
      mcpJson = JSON.parse(readFileSync(mcpJsonPath, "utf-8"));
    } catch (e) {
      // A malformed existing file is a real problem the old code hid inside a blanket
      // try/catch — surface it instead of silently leaving the token uninjected.
      throw new Error(
        `${mcpJsonPath} exists but is not valid JSON — fix or delete it, then restart: ${(e as Error).message}`,
      );
    }
  }
  mcpJson.mcpServers ??= {};
  mcpJson.mcpServers["roll20-dm"] ??= { type: "http", url: `http://${HOST}:${PORT}/mcp` };
  mcpJson.mcpServers["roll20-dm-maps"] ??= {
    type: "stdio",
    command: "node",
    args: [resolve(ROOT, "dist", "index-maps.js")],
    cwd: ROOT,
  };
  mcpJson.mcpServers["roll20-dm"].headers = { Authorization: `Bearer ${token}` };
  writeFileSync(mcpJsonPath, JSON.stringify(mcpJson, null, 2) + "\n", "utf-8");
  console.error(
    "\n[roll20-dm] First-time setup: ROLL20_MCP_TOKEN generated and saved to .env and .mcp.json.\n" +
    "[roll20-dm] Restart Claude Code to pick up the new header.\n",
  );
  process.env.ROLL20_MCP_TOKEN = token;
  return token;
}

const AUTH_TOKEN = process.env.ROLL20_MCP_TOKEN || bootstrapToken();
const AUTH_TOKEN_BUF = Buffer.from(AUTH_TOKEN, "utf8");

// DNS-rebinding protection allowlists. A malicious web page could otherwise point
// a victim's browser at http://127.0.0.1:39200 via a rebound DNS name; the MCP
// transport rejects requests whose Host/Origin aren't on these lists.
const ALLOWED_HOSTS = [
  `${HOST}:${PORT}`,
  `localhost:${PORT}`,
  `127.0.0.1:${PORT}`,
];
const ALLOWED_ORIGINS = [
  `http://${HOST}:${PORT}`,
  `http://localhost:${PORT}`,
  `http://127.0.0.1:${PORT}`,
];

// Constant-time bearer-token check. Guards the length mismatch up front because
// timingSafeEqual throws on unequal-length buffers.
function isAuthorized(req: IncomingMessage): boolean {
  const header = req.headers["authorization"];
  if (!header || Array.isArray(header)) return false;
  const m = /^Bearer (.+)$/.exec(header);
  if (!m) return false;
  const presented = Buffer.from(m[1], "utf8");
  if (presented.length !== AUTH_TOKEN_BUF.length) return false;
  return timingSafeEqual(presented, AUTH_TOKEN_BUF);
}

const mcp = createMcpHandler({
  buildServer: buildCombatServer,
  allowedHosts: ALLOWED_HOSTS,
  allowedOrigins: ALLOWED_ORIGINS,
});

const httpServer = http.createServer(async (req, res) => {
  if (!req.url) { res.writeHead(404).end("Not found"); return; }

  // Data-dir/version probe for clients reusing this server (#247). Bearer-gated.
  if (handleHealth(req, res, isAuthorized)) return;

  // SSE event stream for the gem HUD (RTDB push events for turn order, plans, inbox)
  if (req.url === "/events") {
    if (!isAuthorized(req)) { res.writeHead(401).end("Unauthorized"); return; }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
    });
    res.write(":\n\n"); // handshake comment

    const sendEvent = (name: string, data: unknown) => {
      try { res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* client gone */ }
    };
    const unsub = onRtdbEvent((e) => sendEvent(e.type, e));
    const keepaliveInterval = setInterval(() => {
      try { res.write(":keepalive\n\n"); } catch { /* client gone */ }
    }, 30_000);
    req.on("close", () => {
      unsub();
      clearInterval(keepaliveInterval);
    });

    // Start RTDB subscriptions unconditionally — RT is the only transport (#122/#179).
    startRtdbSubscriptions().catch((e) =>
      sendEvent("error", { message: (e as Error).message })
    );
    return;
  }

  if (!req.url.startsWith("/mcp")) {
    res.writeHead(404).end("Not found");
    return;
  }

  // Bearer-token gate in front of all MCP handling.
  if (!isAuthorized(req)) {
    res
      .writeHead(401, {
        "Content-Type": "application/json",
        "WWW-Authenticate": "Bearer",
      })
      .end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32001, message: "Unauthorized" },
          id: null,
        }),
      );
    return;
  }

  await mcp.handle(req, res);
});

httpServer.listen(PORT, HOST, () => {
  // stderr so it never pollutes any stdio JSON-RPC consumer.
  console.error(`[roll20-dm http] MCP server listening on http://${HOST}:${PORT}/mcp`);
  startWatchdog();
  // Player chat commands (!tactics, !recall, …) are ANSWERED BY THE GEM now (#171): this
  // server forwards every live table message as a `chat-message` SSE event and the gem's
  // player-command handling subscribes to it. The RTDB chat subscription is what produces
  // those events, so it still starts at boot rather than waiting for the first /events client.
  startRtdbSubscriptions().catch((e) =>
    console.error("[roll20-dm http] rtdb subscriptions failed at boot (will retry on HUD connect):", (e as Error).message),
  );
});
