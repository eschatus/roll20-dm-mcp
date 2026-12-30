import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpHandler } from "../src/http-mcp.js";

// #300: a client that went away without a DELETE left its session, and a ~5 MB McpServer, in memory
// for the life of the process. Real SDK client and transport over a real socket: what decides
// eviction is when Node closes a response, which a mock would only assume.
const IDLE_MS = 150;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

let server: http.Server;
let closed = 0;

async function start(idleMs = IDLE_MS) {
  closed = 0;
  const mcp = createMcpHandler({
    idleMs,
    buildServer: () => {
      const s = new McpServer({ name: "t", version: "1" });
      s.registerTool("slow", {}, async () => {
        await wait(IDLE_MS * 3);
        return { content: [{ type: "text", text: "done" }] };
      });
      s.server.onclose = () => { closed++; };
      return s;
    },
  });
  server = http.createServer((req, res) => void mcp.handle(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
  const connect = async () => {
    const transport = new StreamableHTTPClientTransport(url);
    const client = new Client({ name: "c", version: "1" });
    await client.connect(transport);
    return { client, transport };
  };
  return { mcp, url, connect };
}

const post = (url: URL, sessionId?: string) =>
  fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

afterEach(() => {
  server.closeAllConnections();
  server.close();
});

describe("/mcp session lifetime (#300)", () => {
  it("evicts sessions whose clients left without a DELETE, and closes their servers", async () => {
    const { mcp, connect } = await start();
    for (let i = 0; i < 10; i++) await (await connect()).client.close();
    expect(mcp.sessionCount()).toBeGreaterThan(0); // close() alone does not end a session
    await expect.poll(() => mcp.sessionCount(), { timeout: 3000 }).toBe(0);
    expect(closed).toBe(10);
  });

  it("keeps a quiet client that still holds its stream open", async () => {
    const { mcp, connect } = await start();
    const { client } = await connect();
    await wait(IDLE_MS * 4);
    expect(mcp.sessionCount()).toBe(1);
    expect((await client.listTools()).tools).toHaveLength(1);
    await client.close();
  });

  it("does not evict during a call that outlasts the idle window", async () => {
    const { connect, url, mcp } = await start();
    // A raw initialize opens no GET stream, so the call's own response is all that holds the session.
    const init = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 0, method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "raw", version: "1" } },
      }),
    });
    await init.text();
    const sid = init.headers.get("mcp-session-id")!;
    const call = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "mcp-session-id": sid },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "slow", arguments: {} } }),
    });
    expect(await call.text()).toContain("done");
    expect(mcp.sessionCount()).toBe(1);
    await expect.poll(() => mcp.sessionCount(), { timeout: 3000 }).toBe(0);
    await (await connect()).client.close();
  });

  it("still ends a session at once on DELETE", async () => {
    const { mcp, connect } = await start(60_000);
    const { client, transport } = await connect();
    await transport.terminateSession();
    expect(mcp.sessionCount()).toBe(0);
    await client.close();
  });

  it("answers an expired session id with 404, and a missing one with 400", async () => {
    const { url } = await start();
    expect((await post(url, "gone")).status).toBe(404);
    expect((await fetch(url, { headers: { "mcp-session-id": "gone" } })).status).toBe(404);
    expect((await post(url)).status).toBe(400);
  });
});
