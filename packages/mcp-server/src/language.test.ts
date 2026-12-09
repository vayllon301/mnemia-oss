import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMnemiaServer, EXTRACT_IDEAS_GUIDE, SERVER_INSTRUCTIONS } from "./server.js";
import { memoryStore } from "./store.js";

async function connect() {
  const server = createMnemiaServer(memoryStore(), { now: () => new Date("2026-12-07T09:00:00.000Z") });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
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
    const { client } = await connect();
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
    for (const text of [SERVER_INSTRUCTIONS, EXTRACT_IDEAS_GUIDE]) {
      const flat = text.replace(/\s+/g, " ");
      expect(flat).toMatch(/does not set the language you use/);
      expect(flat).toMatch(/talk to the person in their own language/i);
      expect(flat).toMatch(/in the language of the notebook/);
      expect(flat).toMatch(/new notebook, (?:in|use) the language of the conversation/);
    }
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

    await tool("create_notebook", { title: "Biologie", language: "de" });
    await tool("create_notebook", { title: "Biologia", language: "pt-BR" });
    expect((await tool("list_notebooks")).data).toMatchObject([
      { title: "Biologie", language: "de" },
      { title: "Biologia", language: "pt-BR" },
    ]);
  });
});
