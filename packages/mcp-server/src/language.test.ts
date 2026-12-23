import { describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createMnemiaServer, EXTRACT_IDEAS_GUIDE, SERVER_INSTRUCTIONS } from "./server.js";
import { memoryStore } from "./store.js";

async function connect(opts: Parameters<typeof createMnemiaServer>[1] = {}) {
  const store = memoryStore();
  const handler = createMcpHandler(
    () => createMnemiaServer(store, { now: () => new Date("2026-12-07T09:00:00.000Z"), offerVocabulary: true, ...opts }),
    { responseMode: "auto" },
  );
  const transport = new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  const client = new Client({ name: "test", version: "0.0.0" }, { versionNegotiation: { mode: "auto" } });
  await client.connect(transport);
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { type: string; text: string }[])[0]!.text;
    return { isError: r.isError === true, data: r.isError ? text : JSON.parse(text) };
  };
  return { client, tool };
}

/** Signos y palabras frecuentes en español que no existen en inglés. */
const SPANISH = /[áéíóúüñ¿¡«»]|\b(?:el|la|los|las|una|de|del|que|para|con|por|esta|cada|tarjeta|cuaderno)\b/i;

describe("idioma del servidor MCP", () => {
  it("todo lo que lee la IA al conectarse está en inglés", async () => {
    const { client } = await connect({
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
    const { tools } = await client.listTools();
    const { prompts } = await client.listPrompts();
    const texts: string[] = [client.getInstructions()!];
    // Títulos, descripciones y esquemas: se recorren todas las cadenas, también las anidadas.
    const walk = (value: unknown): void => {
      if (typeof value === "string") texts.push(value);
      else if (Array.isArray(value)) value.forEach(walk);
      else if (value !== null && typeof value === "object") Object.values(value).forEach(walk);
    };
    walk(tools);
    walk(prompts);
    for (const { name } of prompts) walk((await client.getPrompt({ name })).messages);
    expect(texts.length).toBeGreaterThan(100);
    // "de" es también el código del alemán.
    expect(texts.filter((text) => SPANISH.test(text.replaceAll('"de"', "")))).toEqual([]);
  });

  it("las instrucciones y la guía dicen en qué idioma hablar y en cuál escribir las ideas", async () => {
    const guide = EXTRACT_IDEAS_GUIDE.replace(/\s+/g, " ");
    expect(guide).toMatch(/does not set the language you use/);
    expect(guide).toMatch(/talk to the person in their own language/i);
    expect(guide).toMatch(/in the language of the notebook/);
    expect(guide).toMatch(/new notebook, use the language of the conversation/);
    expect(SERVER_INSTRUCTIONS).toMatch(/Sound like a person: their language/);
    expect(SERVER_INSTRUCTIONS).toMatch(/in the notebook's language \(its existing ideas over its metadata\).*If you create the notebook, use the conversation's/);
  });

  it("create_notebook exige el idioma, y list_notebooks lo devuelve", async () => {
    const { client, tool } = await connect();
    const { tools } = await client.listTools();
    const schema = tools.find((t) => t.name === "create_notebook")!.inputSchema as {
      required: string[];
      properties: Record<string, { default?: unknown; description?: string }>;
    };
    expect([...schema.required].sort()).toEqual(["language", "title"]);
    expect(schema.properties.language).not.toHaveProperty("default");
    expect(schema.properties.language!.description).toContain("BCP 47");

    const missing = await tool("create_notebook", { title: "Biologie" });
    expect(missing.isError).toBe(true);
    expect(missing.data).toContain("language");
    expect((await tool("list_notebooks")).data).toEqual([]);

    await tool("create_notebook", { title: "Biologie", language: "de", description: "Cell biology principles" });
    await tool("create_notebook", { title: "Biologia", language: "pt-BR" });
    const listed = (await tool("list_notebooks")).data as { title: string; language: string; description?: string }[];
    expect(listed).toMatchObject([
      { title: "Biologie", language: "de", description: "Cell biology principles" },
      { title: "Biologia", language: "pt-BR" },
    ]);
    expect(listed[1]).not.toHaveProperty("description");
  });
});
