import { describe, expect, it } from "vitest";
import { connectClient, FAKE_MEDIA } from "./apps/test-support.js";
import { EXTRACT_IDEAS_GUIDE, SERVER_INSTRUCTIONS, type SilgoriServerOptions } from "./server.js";
import { memoryStore } from "./store.js";

const connect = (server: SilgoriServerOptions = {}) =>
  connectClient(memoryStore(), { server: { offerVocabulary: true, ...server } });

/** Signos y palabras frecuentes en español que no existen en inglés. */
const SPANISH = /[áéíóúüñ¿¡«»]|\b(?:el|la|los|las|una|de|del|que|para|con|por|esta|cada|tarjeta|cuaderno)\b/i;

describe("idioma del servidor MCP", () => {
  it("todo lo que lee la IA al conectarse está en inglés", async () => {
    const { client } = await connect({ media: FAKE_MEDIA });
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
