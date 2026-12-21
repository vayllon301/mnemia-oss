import { describe, expect, it } from "vitest";
import { createMcpFetchHandler, loopbackHosts } from "./http.js";
import { aiCatalog, SERVER_CARD_SCHEMA, serverCard } from "./server-card.js";
import { SERVER_VERSION } from "./server.js";
import { memoryStore } from "./store.js";

const CARD = "http://127.0.0.1:3333/mcp/server-card";

describe("tarjeta del servidor (MCP Server Card)", () => {
  it("cumple las reglas del esquema de la tarjeta", () => {
    const card = serverCard([{ url: "https://api.mnemia.app/mcp" }]);
    expect(card).toMatchObject({
      $schema: SERVER_CARD_SCHEMA,
      name: "app.mnemia/mnemia",
      title: "Mnemia",
      version: SERVER_VERSION,
      websiteUrl: "https://mnemia.app",
      remotes: [{ type: "streamable-http", url: "https://api.mnemia.app/mcp" }],
    });
    expect(card.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    expect((card.description as string).length).toBeLessThanOrEqual(100);
    expect(card.version).toMatch(/^\d+\.\d+\.\d+$/);
    const [remote] = card.remotes as { url: string; supportedProtocolVersions: string[]; headers?: unknown }[];
    expect(remote!.url).toMatch(/^https?:\/\/[^\s]+$/);
    expect(remote!.supportedProtocolVersions).toEqual(expect.arrayContaining(["2026-07-28", "2025-11-25", "2025-06-18"]));
    // OAuth se descubre al conectar: sin cabecera fija.
    expect(remote).not.toHaveProperty("headers");
    for (const icon of card.icons as { src: string; sizes?: string[] }[]) {
      expect(icon.src).toMatch(/^https:\/\//);
      for (const size of icon.sizes ?? []) expect(size).toMatch(/^(\d+x\d+|any)$/);
    }
    // Sin herramientas, capacidades ni instalación: eso lo da el servidor al conectar.
    for (const key of ["tools", "capabilities", "packages", "prompts"]) expect(card).not.toHaveProperty(key);
    expect(aiCatalog("https://api.mnemia.app/mcp/server-card")).toEqual({
      specVersion: "0.9",
      host: { displayName: "Mnemia" },
      entries: [
        {
          identifier: "urn:air:mnemia.app:mnemia:mcp",
          displayName: "Mnemia",
          description: card.description,
          type: "application/mcp-server-card+json",
          url: "https://api.mnemia.app/mcp/server-card",
        },
      ],
    });
  });

  it("el servidor autoalojado la sirve en <endpoint>/server-card, pública y con caché", async () => {
    const handler = createMcpFetchHandler({ store: memoryStore(), allowedHosts: loopbackHosts(3333), token: "secreto" });
    const get = (headers: Record<string, string> = {}, method = "GET") =>
      handler(new Request(CARD, { method, headers: { host: "127.0.0.1:3333", ...headers } }));

    // Sin token y desde cualquier origen: no tiene datos de nadie.
    const ok = await get({ origin: "https://otro.example" });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("application/mcp-server-card+json; charset=utf-8");
    expect(ok.headers.get("access-control-allow-origin")).toBe("*");
    expect(ok.headers.get("access-control-expose-headers")).toBe("ETag");
    expect(ok.headers.get("cache-control")).toBe("public, max-age=3600");
    const card = (await ok.json()) as { remotes: { url: string; headers: { name: string; isSecret: boolean }[] }[] };
    expect(card.remotes[0]).toMatchObject({ url: "http://127.0.0.1:3333/mcp", headers: [{ name: "Authorization", isSecret: true }] });
    expect(JSON.stringify(card)).not.toContain("secreto");

    const etag = ok.headers.get("etag")!;
    expect(etag).toMatch(/^"[\w-]+"$/);
    expect((await get({ "if-none-match": etag })).status).toBe(304);
    expect((await get({ "if-none-match": `W/${etag}` })).status).toBe(304);
    expect((await get({ "if-none-match": "*" })).status).toBe(304);
    expect((await get({ "if-none-match": '"otro"' })).status).toBe(200);
    expect((await get({}, "OPTIONS")).status).toBe(204);
    expect(await (await get({}, "HEAD")).text()).toBe("");
    expect((await get({}, "POST")).status).toBe(405);
    // La protección frente a DNS rebinding sigue valiendo.
    expect((await get({ host: "evil.example:3333" })).status).toBe(403);
    // El endpoint MCP sigue pidiendo el token.
    const mcp = await handler(new Request("http://127.0.0.1:3333/mcp", { method: "POST", headers: { host: "127.0.0.1:3333" }, body: "{}" }));
    expect(mcp.status).toBe(401);
    expect((await handler(new Request("http://127.0.0.1:3333/mcp/otra", { headers: { host: "127.0.0.1:3333" } }))).status).toBe(404);
  });
});
