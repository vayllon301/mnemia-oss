import { describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createMnemiaServer } from "./server.js";
import { memoryStore } from "./store.js";

async function listToolsFor(opts: Parameters<typeof createMnemiaServer>[1] = {}) {
  const store = memoryStore();
  const handler = createMcpHandler(() => createMnemiaServer(store, opts), { responseMode: "auto" });
  const transport = new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  const client = new Client({ name: "test", version: "0.0.0" }, { versionNegotiation: { mode: "auto" } });
  await client.connect(transport);
  const { tools } = await client.listTools();
  await client.close();
  await handler.close();
  return tools;
}

describe("anotaciones de herramientas MCP", () => {
  it("expone anotaciones completas y coherentes en cada herramienta", async () => {
    const tools = await listToolsFor();
    expect(tools).toHaveLength(18);
    const byName = new Map(tools.map((t) => [t.name, t.annotations]));

    for (const tool of tools) {
      expect(tool.annotations, tool.name).toBeDefined();
      expect(typeof tool.annotations?.title).toBe("string");
      expect(tool.annotations?.title?.length).toBeGreaterThan(0);
      expect(typeof tool.annotations?.readOnlyHint).toBe("boolean");
      expect(typeof tool.annotations?.destructiveHint).toBe("boolean");
      expect(typeof tool.annotations?.idempotentHint).toBe("boolean");
      expect(tool.annotations?.openWorldHint).toBe(false);
    }

    for (const readOnly of ["list_notebooks", "list_ideas", "get_ideas", "list_inbox", "get_settings", "get_review_session", "get_stats"]) {
      expect(byName.get(readOnly), readOnly).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }

    // Cambian datos, pero repetirlas deja lo mismo y ninguna quita ni sustituye nada.
    for (const idempotent of ["link_ideas", "accept_ideas", "restore_ideas"]) {
      expect(byName.get(idempotent), idempotent).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }

    // Quitan ideas de los repasos o sustituyen ajustes: aunque se pueda deshacer, el cliente debe pedir confirmación.
    for (const reversible of ["archive_ideas", "update_settings"]) {
      expect(byName.get(reversible), reversible).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    }

    // Sustituyen o quitan contenido que no se recupera con otra herramienta.
    expect(byName.get("update_idea")).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false });
    expect(byName.get("unlink_ideas")).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });

    for (const additive of ["create_notebook", "add_ideas", "add_cards", "record_review"]) {
      expect(byName.get(additive), additive).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      });
    }
  });

  it("expone anotaciones válidas en las herramientas de medios cuando hay almacén multimedia", async () => {
    const tools = await listToolsFor({
      media: {
        saveSvg: async () => ({ url: "https://media.mnemia.test/m/a", mimeType: "image/svg+xml" }),
        importFromUrl: async () => ({ url: "https://media.mnemia.test/m/b", mimeType: "image/png" }),
        createUploadLink: async () => ({
          uploadUrl: "https://api.mnemia.test/v1/media/drop/t",
          mediaUrl: "https://media.mnemia.test/m/c",
          expiresAt: "2026-12-09T12:00:00.000Z",
        }),
        fileUpload: {
          maxSizeBytes: 5 * 1024 * 1024,
          prepareUpload: async () => ({
            ok: true,
            target: { fileId: "f1", url: "https://api.mnemia.test/v1/media/upload/t", credentials: "omit" },
            requestState: "state-1",
          }),
          completeUpload: async () => ({ ok: true, media: { url: "https://media.mnemia.test/m/d", mimeType: "image/png" } }),
        },
      },
    });
    expect(tools).toHaveLength(24);
    const byName = new Map(tools.map((t) => [t.name, t.annotations]));
    expect(byName.get("search_reference_images")).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
    expect(byName.get("save_diagram")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(byName.get("import_image_url")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
    expect(byName.get("import_chat_image")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
    expect(byName.get("create_image_upload_link")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(byName.get("upload_image")).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
  });
});
