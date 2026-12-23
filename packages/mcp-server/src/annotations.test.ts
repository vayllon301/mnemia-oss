import { describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createMnemiaServer } from "./server.js";
import { memoryStore } from "./store.js";

/** Un cliente que declara MCP Apps (`io.modelcontextprotocol/ui`): ve también las herramientas solo para la app. */
const WITH_APPS = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } };

async function listToolsFor(opts: Parameters<typeof createMnemiaServer>[1] = {}, capabilities: Record<string, unknown> = {}) {
  const store = memoryStore();
  // Con el vocabulario a la vista: estas reglas valen también para lo que se enseña solo si está encendido.
  const handler = createMcpHandler(() => createMnemiaServer(store, { offerVocabulary: true, ...opts }), { responseMode: "auto" });
  const transport = new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  const client = new Client({ name: "test", version: "0.0.0" }, { capabilities, versionNegotiation: { mode: "auto" } });
  await client.connect(transport);
  const { tools } = await client.listTools();
  await client.close();
  await handler.close();
  return tools;
}

const byNameOf = (tools: Awaited<ReturnType<typeof listToolsFor>>) => new Map(tools.map((t) => [t.name, t.annotations]));

describe("anotaciones de herramientas MCP", () => {
  it("da un tipo a cada parámetro: el directorio de Claude rechaza los que no lo tienen", async () => {
    const untyped: string[] = [];
    const walk = (schema: unknown, path: string) => {
      if (!schema || typeof schema !== "object") return;
      const s = schema as Record<string, unknown>;
      for (const [key, value] of Object.entries((s.properties ?? {}) as Record<string, Record<string, unknown>>)) {
        // `not: {}` es un campo prohibido en esa variante: no necesita tipo.
        if (!["type", "anyOf", "oneOf", "enum", "const", "$ref", "not"].some((k) => k in value)) untyped.push(`${path}.${key}`);
        walk(value, `${path}.${key}`);
      }
      if (s.items) walk(s.items, `${path}[]`);
      if (s.additionalProperties) walk(s.additionalProperties, `${path}{}`);
      for (const k of ["anyOf", "oneOf", "allOf"]) for (const sub of (s[k] ?? []) as unknown[]) walk(sub, path);
    };
    for (const tool of await listToolsFor({}, WITH_APPS)) walk(tool.inputSchema, tool.name);
    expect(untyped).toEqual([]);
  });

  it("describe qué hace cada herramienta sin decirle a la IA cómo comportarse: eso va en las instrucciones", async () => {
    // El directorio de Claude rechaza descripciones con instrucciones de comportamiento o sobre otras herramientas.
    const imperative = /\b(you|your|call (it|this)|show|tell|talk|ask the person|follow|read it|never show|always|do not|don't)\b/i;
    const tools = await listToolsFor({}, WITH_APPS);
    const offending = tools.filter((t) => imperative.test(t.description ?? "")).map((t) => `${t.name}: ${t.description?.match(imperative)?.[0]}`);
    expect(offending).toEqual([]);
    const mentions = tools.flatMap((t) => tools.filter((o) => o.name !== t.name && (t.description ?? "").includes(o.name)).map((o) => `${t.name} → ${o.name}`));
    expect(mentions).toEqual([]);
  });

  it("expone anotaciones completas y coherentes en cada herramienta", async () => {
    const tools = await listToolsFor();
    expect(tools).toHaveLength(29);
    // Con MCP Apps, además, las tres herramientas que solo llama la vista.
    const withApps = await listToolsFor({}, WITH_APPS);
    expect(withApps).toHaveLength(32);
    const appTools = byNameOf(withApps);
    expect(appTools.get("app_submit_grade")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(appTools.get("app_accept_ideas")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(appTools.get("app_archive_ideas")).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(byNameOf(tools).get("reveal_answer")).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
    expect(byNameOf(tools).get("submit_grade")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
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

    for (const readOnly of ["list_notebooks", "list_ideas", "get_ideas", "get_learning_context", "list_inbox", "get_settings", "get_review_session", "get_stats", "resume_review"]) {
      expect(byName.get(readOnly), readOnly).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }

    // Cambian datos, pero repetirlas deja lo mismo y ninguna quita ni sustituye nada.
    for (const idempotent of ["accept_ideas", "restore_ideas"]) {
      expect(byName.get(idempotent), idempotent).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }

    // Quitan ideas de los repasos o sustituyen ajustes o enlaces: aunque se pueda deshacer, el cliente debe pedir confirmación.
    for (const reversible of ["archive_ideas", "update_settings", "link_ideas"]) {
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
    expect(tools).toHaveLength(32);
    const byName = new Map(tools.map((t) => [t.name, t.annotations]));
    expect(byName.get("save_diagram")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(byName.get("create_image_upload_link")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(byName.get("upload_image")).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
  });
});
