import { describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { InMemoryTransport, type AuthInfo } from "@modelcontextprotocol/server";
import { handleMcpRequest } from "./http.js";
import { createSilgoriServer } from "./server.js";
import { memoryStore, type Store } from "./store.js";
import type { ToolScopeChallenge } from "./tool-scopes.js";

const URL_MCP = "https://mcp.example/mcp";
const METADATA = "https://mcp.example/.well-known/oauth-protected-resource/mcp";

/** Read-only tools need `read`; everything else, and unknown names, needs `write` too. */
const READ_TOOLS = new Set(["list_notebooks", "get_settings"]);
const check: ToolScopeChallenge = ({ toolName, authInfo }) => {
  const scopes = new Set(authInfo?.scopes ?? []);
  if (READ_TOOLS.has(toolName)) return scopes.has("read") ? undefined : { scopes: ["read"] };
  return scopes.has("read") && scopes.has("write") ? undefined : { scopes: ["read", "write"], errorDescription: "Needs write" };
};

const authInfo = (scopes: string[]): AuthInfo => ({
  token: "test-token",
  clientId: "client",
  scopes,
  resourceMetadataUrl: METADATA,
});

function connectOverHttp(store: Store, scopes: string[], opts: { withCheck?: boolean } = {}) {
  const fetch = (input: string | URL | Request, init?: RequestInit) =>
    handleMcpRequest(new Request(input, init), store, {
      authInfo: authInfo(scopes),
      ...(opts.withCheck === false ? {} : { toolScopeChallenge: check }),
    });
  return fetch;
}

async function client(fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>, modern: boolean) {
  const c = modern
    ? new Client({ name: "t", version: "0" }, { versionNegotiation: { mode: "auto" } })
    : new Client({ name: "t", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(URL_MCP), { fetch }));
  return c;
}

/** A raw 2025-era `tools/call` after an `initialize`, to read the HTTP answer. */
async function rawCall(fetch: ReturnType<typeof connectOverHttp>, name: string) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  const init = await fetch(URL_MCP, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
    }),
  });
  expect(init.status).toBe(200);
  return fetch(URL_MCP, {
    method: "POST",
    headers: { ...headers, "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: {} } }),
  });
}

describe("toolScopeChallenge", () => {
  it("answers a tool the token cannot use with 403 insufficient_scope and the scopes to ask for", async () => {
    const fetch = connectOverHttp(memoryStore(), ["read"]);
    const denied = await rawCall(fetch, "create_notebook");
    expect(denied.status).toBe(403);
    const header = denied.headers.get("www-authenticate") ?? "";
    expect(header).toMatch(/^Bearer /);
    expect(header).toContain('error="insufficient_scope"');
    expect(header).toContain('scope="read write"');
    expect(header).toContain(`resource_metadata="${METADATA}"`);
    expect(header).toContain('error_description="Needs write"');

    const allowed = await rawCall(fetch, "list_notebooks");
    expect(allowed.status).toBe(200);
  });

  it("also covers names that no tool has, so a new tool cannot skip the check", async () => {
    const fetch = connectOverHttp(memoryStore(), ["read"]);
    expect((await rawCall(fetch, "a_tool_added_later")).status).toBe(403);
  });

  it("works for 2025-era and 2026-07-28 clients alike, and leaves tools/list unchanged", async () => {
    const store = memoryStore();
    for (const modern of [false, true]) {
      const limited = await client(connectOverHttp(store, ["read"]), modern);
      const full = await client(connectOverHttp(store, ["read"], { withCheck: false }), modern);
      // Every tool stays listed: a client learns it may ask for a scope by calling the tool.
      expect((await limited.listTools()).tools.map((t) => t.name)).toEqual((await full.listTools()).tools.map((t) => t.name));
      await expect(limited.callTool({ name: "create_notebook", arguments: { title: "A", language: "en" } })).rejects.toThrow(/Insufficient scope: required "read write"/);
      const listed = await limited.callTool({ name: "list_notebooks", arguments: {} });
      expect(listed.isError).not.toBe(true);
      await limited.close();
      await full.close();
    }
    expect(await store.listNotebooks()).toEqual([]);
  });

  it("allows every tool when the token has the scopes, and without the option nothing changes", async () => {
    const store = memoryStore();
    const writer = await client(connectOverHttp(store, ["read", "write"]), true);
    const created = await writer.callTool({ name: "create_notebook", arguments: { title: "A", language: "en" } });
    expect(created.isError).not.toBe(true);
    await writer.close();

    const open = await client(connectOverHttp(store, [], { withCheck: false }), true);
    const again = await open.callTool({ name: "create_notebook", arguments: { title: "B", language: "en" } });
    expect(again.isError).not.toBe(true);
    await open.close();
    expect((await store.listNotebooks()).map((n) => n.title)).toEqual(["A", "B"]);
  });

  it("refuses the call inside the protocol too when a transport skips the HTTP challenge", async () => {
    const store = memoryStore();
    const server = createSilgoriServer(store, { toolScopeChallenge: check });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const c = new Client({ name: "t", version: "0" });
    await c.connect(clientSide);
    // No HTTP here and no token: the check sees no scopes and refuses everything.
    const r = await c.callTool({ name: "create_notebook", arguments: { title: "A", language: "en" } });
    expect(r.isError).toBe(true);
    expect((r.content as { text: string }[])[0]!.text).toContain("not allowed to use create_notebook");
    expect(await store.listNotebooks()).toEqual([]);
    await c.close();
  });
});
