import { describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpFetchHandler, isLoopback, loopbackHosts } from "./http.js";
import { memoryStore } from "./store.js";

const BASE = "http://127.0.0.1:3333/mcp";

function setup(opts: { token?: string; allowedOrigins?: string[] } = {}) {
  const handler = createMcpFetchHandler({ store: memoryStore(), allowedHosts: loopbackHosts(3333), ...opts });
  // El cliente del SDK llama a este fetch en lugar de abrir un puerto.
  const fetch = (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    request.headers.set("host", "127.0.0.1:3333");
    return handler(request);
  };
  return { handler, fetch };
}

async function connect(fetch: ReturnType<typeof setup>["fetch"], headers: Record<string, string> = {}) {
  const transport = new StreamableHTTPClientTransport(new URL(BASE), { fetch, requestInit: { headers } });
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
};
const post = (headers: Record<string, string> = {}) =>
  new Request(BASE, {
    method: "POST",
    headers: {
      host: "127.0.0.1:3333",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(initialize),
  });

describe("MCP por HTTP", () => {
  it("un cliente MCP crea un cuaderno y lo ve en otra petición (2025 y 2026-07-28)", async () => {
    const { fetch } = setup();
    const legacy = await connect(fetch);
    expect(legacy.getProtocolEra()).toBe("legacy");
    await legacy.callTool({ name: "create_notebook", arguments: { title: "Historia", language: "es" } });
    await legacy.close();

    const modern = new Client({ name: "test", version: "0.0.0" }, { versionNegotiation: { mode: "auto" } });
    await modern.connect(new StreamableHTTPClientTransport(new URL(BASE), { fetch }));
    expect(modern.getProtocolEra()).toBe("modern");
    const r = await modern.callTool({ name: "list_notebooks", arguments: {} });
    const notebooks = JSON.parse((r.content as { text: string }[])[0]!.text);
    expect(notebooks).toMatchObject([{ title: "Historia", ideas: 0 }]);
    await modern.close();
  });

  it("exige el token si está configurado", async () => {
    const { handler, fetch } = setup({ token: "secreto" });
    const denied = await handler(post());
    expect(denied.status).toBe(401);
    expect(denied.headers.get("www-authenticate")).toContain("Bearer");
    expect((await handler(post({ authorization: "Bearer otro" }))).status).toBe(401);
    const client = await connect(fetch, { authorization: "Bearer secreto" });
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    await client.close();
  });

  it("rechaza hosts y orígenes ajenos", async () => {
    const { handler } = setup({ allowedOrigins: ["https://app.mnemia.app"] });
    expect((await handler(post({ host: "evil.example:3333" }))).status).toBe(403);
    expect((await handler(new Request(BASE, { method: "POST" }))).status).toBe(403);
    expect((await handler(post({ origin: "https://evil.example" }))).status).toBe(403);
    expect((await handler(post({ origin: "https://app.mnemia.app" }))).status).toBe(200);
    expect((await handler(post({ host: "LOCALHOST:3333" }))).status).toBe(200);
  });

  it("responde 405 a GET y 404 fuera de /mcp", async () => {
    const { handler } = setup();
    const headers = { host: "127.0.0.1:3333" };
    expect((await handler(new Request(BASE, { method: "GET", headers }))).status).toBe(405);
    expect((await handler(new Request("http://127.0.0.1:3333/otra", { method: "POST", headers }))).status).toBe(404);
  });

  it("solo trata como locales las direcciones literales", () => {
    expect(["localhost", "127.0.0.1", "127.1.2.3", "::1"].every(isLoopback)).toBe(true);
    expect(["127.example.com", "0.0.0.0", "192.168.1.2"].some(isLoopback)).toBe(false);
  });
});
