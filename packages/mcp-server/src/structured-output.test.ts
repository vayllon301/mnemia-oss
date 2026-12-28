import { describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";
import { handleMcpRequest } from "./http.js";
import { AFTER_ADD_GUIDANCE, SAVING_GUIDANCE } from "./pedagogy.js";
import { memoryStore, type Store } from "./store.js";
import { outputSchemaFor, STRUCTURED_TOOLS } from "./structured-output.js";

let clock = new Date("2026-12-07T09:00:00.000Z");
const URL_MCP = "http://test.local/mcp";
const fetchFor = (store: Store) => (url: string | URL | Request, init?: RequestInit) =>
  handleMcpRequest(new Request(url, init), store, { now: () => clock });

type Seen = { tool: string; structured: unknown; text: string };

/**
 * Cliente de prueba: `modern` negocia 2026-07-28 y `legacy` 2025 con la cabecera de versión. Lista las
 * herramientas al conectar para que el propio cliente del SDK valide cada `structuredContent` contra su
 * `outputSchema`, y apunta todo lo que recibe para validarlo también aparte.
 */
async function connect(store: Store, mode: "modern" | "legacy", seen: Seen[], decline = false) {
  const client = new Client(
    { name: "test", version: "0.0.0" },
    {
      ...(mode === "modern" ? { versionNegotiation: { mode: "auto" as const } } : {}),
      ...(decline ? { capabilities: { elicitation: { form: {} } } } : {}),
    },
  );
  if (decline) client.setRequestHandler("elicitation/create", async () => ({ action: "decline" }) as never);
  await client.connect(new StreamableHTTPClientTransport(new URL(URL_MCP), { fetch: fetchFor(store) }));
  const { tools } = await client.listTools();
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { type: string; text: string }[])[0]!.text;
    if (!r.isError && STRUCTURED_TOOLS.includes(name)) {
      expect(r.structuredContent, name).toBeDefined();
      seen.push({ tool: name, structured: r.structuredContent, text });
    }
    return { isError: r.isError === true, data: r.isError ? text : JSON.parse(text) };
  };
  return { client, tools, tool };
}

const idea = (title: string, prompt: string, answer: string, topic: string) => ({
  title,
  rubric: [`Criterio de ${title}`],
  topics: [topic],
  cards: [
    { prompt, answer },
    { form: "explain", prompt: `¿Por qué ${title.toLowerCase()}?` },
  ],
});

describe("salida estructurada", () => {
  it("cada resultado de cada herramienta cumple el esquema que anuncia, con datos reales", async () => {
    clock = new Date("2026-12-07T09:00:00.000Z");
    const store = memoryStore();
    const seen: Seen[] = [];
    const { tool, tools } = await connect(store, "modern", seen);
    for (const name of STRUCTURED_TOOLS) {
      expect(tools.find((t) => t.name === name)?.outputSchema, name).toEqual(outputSchemaFor(name));
    }
    expect(tools.find((t) => t.name === "add_ideas")?.outputSchema).toBeUndefined();

    // Sin nada: cuadernos, estadísticas sin zona horaria y repaso vacío.
    await tool("list_notebooks");
    await tool("get_stats");
    await tool("start_review");
    await tool("resume_review");

    const notebook = (await tool("create_notebook", { title: "Biología", language: "es", description: "Célula" })).data;
    await tool("create_notebook", { title: "Física", language: "es" });
    const { ids } = (
      await tool("add_ideas", {
        notebookId: notebook.id,
        provider: "claude",
        conversationTitle: "Orgánulos",
        ideas: [
          idea("La mitocondria produce ATP", "¿Qué produce la mitocondria?", "ATP", "célula"),
          idea("El cloroplasto hace la fotosíntesis", "¿Qué orgánulo hace la fotosíntesis?", "El cloroplasto", "planta"),
          idea("El ribosoma fabrica proteínas", "¿Dónde se traducen las proteínas?", "En el ribosoma", "proteína"),
          idea("El núcleo guarda el ADN", "¿Dónde está el ADN?", "En el núcleo", "célula"),
        ],
      })
    ).data;
    await tool("list_inbox");
    await tool("list_inbox", { query: "ribosoma", limit: 1 });
    await tool("accept_ideas", { ideaIds: ids.slice(0, 3) });
    await tool("archive_ideas", { ideaIds: [ids[3]] });
    await tool("update_settings", { timeZone: "Europe/Madrid" });
    await tool("list_notebooks");
    await tool("list_ideas");
    await tool("list_ideas", { status: "archived" });
    await tool("get_ideas", { ideaIds: [ids[0], "00000000-0000-4000-8000-000000000000"] });

    clock = new Date("2026-12-08T09:00:00.000Z");
    // Repaso con totales; una idea se archiva antes de revelar y otra después.
    let step = (await tool("start_review", { minutes: 5 })).data;
    const revealed = (await tool("reveal_answer", { session: step.session })).data;
    const graded = (await tool("submit_grade", { session: revealed.session, grade: "again", confidence: 0.8 })).data;
    await tool("submit_grade", { session: revealed.session, grade: "again" }); // paso ya calificado
    await tool("reveal_answer", { session: step.session }); // paso ya dado: sin respuesta
    step = graded;
    await tool("resume_review");
    const second = (await tool("reveal_answer", { session: step.session })).data;
    const secondId = (await store.listIdeas()).find((i) => i.idea.cards.some((c) => c.prompt === second.prompt))!.idea.id;
    await tool("archive_ideas", { ideaIds: [secondId] });
    step = (await tool("submit_grade", { session: second.session, grade: "good" })).data;
    expect(step.recorded).toBe(false);
    while (step.session) {
      const r = (await tool("reveal_answer", { session: step.session })).data;
      step = (await tool("submit_grade", { session: r.session, grade: "good" })).data;
    }

    // Ritmo profundo (con rúbrica) y una pregunta que se salta al revelar porque su idea se archivó.
    const ideaOf = async (prompt: string) => (await store.listIdeas()).find((i) => i.idea.cards.some((c) => c.prompt === prompt))!.idea.id;
    clock = new Date("2026-12-20T09:00:00.000Z");
    await tool("restore_ideas", { ideaIds: ids });
    step = (await tool("start_review", { pace: "deep" })).data;
    expect(step.progress.remaining).toBeGreaterThan(1);
    await tool("archive_ideas", { ideaIds: [await ideaOf(step.question.prompt)] });
    const skipped = (await tool("reveal_answer", { session: step.session })).data;
    expect(skipped).toMatchObject({ skipped: true });
    const deep = (await tool("reveal_answer", { session: skipped.session })).data;
    expect(deep.rubric).toBeDefined();
    await tool("submit_grade", { session: deep.session, grade: "good" });

    // La persona cierra el formulario de calificación.
    const declining = await connect(store, "modern", seen, true);
    await tool("restore_ideas", { ideaIds: ids });
    clock = new Date("2027-01-20T09:00:00.000Z");
    const formStep = (await declining.tool("start_review")).data;
    const formReveal = (await declining.tool("reveal_answer", { session: formStep.session })).data;
    expect((await declining.tool("submit_grade", { session: formReveal.session })).data).toMatchObject({ reason: "person_did_not_grade" });
    await tool("get_stats");

    // Cada herramienta salió al menos una vez, y todo cumple su esquema y coincide con el texto.
    expect(new Set(seen.map((s) => s.tool))).toEqual(new Set(STRUCTURED_TOOLS));
    const validator = new AjvJsonSchemaValidator();
    for (const { tool: name, structured, text } of seen) {
      const check = validator.getValidator(outputSchemaFor(name) as never)(structured);
      expect(check.valid, `${name}: ${"errorMessage" in check ? check.errorMessage : ""} ${text.slice(0, 200)}`).toBe(true);
      const parsed = JSON.parse(text) as unknown;
      if (name === "list_notebooks") expect(structured).toEqual({ notebooks: parsed, guidance: SAVING_GUIDANCE });
      else expect(structured).toEqual(Array.isArray(parsed) ? { ideas: parsed } : parsed);
    }
    // Variantes que tienen que haber salido.
    const variants = (name: string) => seen.filter((s) => s.tool === name).map((s) => s.structured as Record<string, unknown>);
    expect(variants("reveal_answer").some((v) => v.reason === "step_already_done")).toBe(true);
    expect(variants("reveal_answer").some((v) => v.skipped === true && v.reason === undefined)).toBe(true);
    expect(variants("submit_grade").some((v) => v.duplicate === true)).toBe(true);
    expect(variants("submit_grade").some((v) => v.sessionFinished === true)).toBe(true);
    expect(variants("get_stats").some((v) => v.streak !== null && v.calibration !== null)).toBe(true);
    expect(variants("get_stats").some((v) => v.streak === null)).toBe(true);
    expect(variants("start_review").some((v) => v.empty !== undefined)).toBe(true);
    expect(variants("start_review").some((v) => v.totalDue !== undefined)).toBe(true);
    expect(variants("resume_review").some((v) => v.resumed === true)).toBe(true);
    expect(variants("resume_review").some((v) => v.empty !== undefined)).toBe(true);
  });

  it("también en 2025 con la cabecera de versión, y nada nuevo para los clientes anteriores a 2025-06-18", async () => {
    clock = new Date("2026-12-07T09:00:00.000Z");
    const store = memoryStore();
    const seen: Seen[] = [];
    const legacy = await connect(store, "legacy", seen);
    expect(legacy.client.getProtocolEra()).toBe("legacy");
    expect(legacy.tools.find((t) => t.name === "list_notebooks")?.outputSchema).toEqual(outputSchemaFor("list_notebooks"));
    await legacy.tool("create_notebook", { title: "Historia", language: "es" });
    await legacy.tool("list_notebooks");
    expect(seen.at(-1)!.structured).toMatchObject({ notebooks: [{ title: "Historia" }] });

    // Sin cabecera, la especificación manda suponer 2025-03-26: ni esquemas ni `structuredContent`.
    const raw = async (method: string, params: Record<string, unknown>) => {
      const response = await handleMcpRequest(
        new Request(URL_MCP, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }),
        store,
      );
      const body = await response.text();
      // Los clientes 2025 aceptan SSE: el resultado va en la línea `data:`.
      const data = body.startsWith("{") ? body : body.split("\n").find((l) => l.startsWith("data: "))!.slice(6);
      return JSON.parse(data) as { result: Record<string, unknown> };
    };
    const listed = (await raw("tools/list", {})).result.tools as Record<string, unknown>[];
    expect(listed.length).toBeGreaterThan(20);
    expect(listed.some((t) => "outputSchema" in t)).toBe(false);
    expect(listed.some((t) => String(t.name).startsWith("app_"))).toBe(false);
    expect(listed.find((t) => t.name === "start_review")?._meta).toBeUndefined();
    const called = (await raw("tools/call", { name: "list_notebooks", arguments: {} })).result;
    expect(called).not.toHaveProperty("structuredContent");
    const texts = (called.content as { text: string }[]).map((c) => c.text);
    expect(JSON.parse(texts[0]!)).toMatchObject([{ title: "Historia" }]);
    // Los avisos para guardar llegan también a quien solo lee el texto, sin tocar la lista.
    expect(texts.slice(1)).toEqual([SAVING_GUIDANCE]);
    const nb = JSON.parse(texts[0]!)[0] as { id: string };
    const addedRaw = (
      await raw("tools/call", {
        name: "add_ideas",
        arguments: {
          notebookId: nb.id,
          ideas: [idea("La imprenta abarató los libros", "¿Por qué la imprenta aceleró la difusión?", "Porque abarató cada copia.", "historia")],
        },
      })
    ).result;
    const addedTexts = (addedRaw.content as { text: string }[]).map((c) => c.text);
    expect(JSON.parse(addedTexts[0]!)).toMatchObject({ added: 1, status: "inbox" });
    expect(addedTexts.slice(1)).toEqual([AFTER_ADD_GUIDANCE]);
    const startedLegacy = (await raw("tools/call", { name: "start_review", arguments: {} })).result;
    expect(startedLegacy).not.toHaveProperty("structuredContent");
    expect(startedLegacy.content as unknown[]).toHaveLength(1);
    // Y las respuestas de 2025 no llevan los campos de caché de 2026.
    expect(await raw("tools/list", {})).not.toHaveProperty("result.ttlMs");
  });

  it("list_ideas promete solo lo que sirve para buscar duplicados, pero sigue enviando lo que exigía antes", async () => {
    const seen: Seen[] = [];
    const { tool } = await connect(memoryStore(), "modern", seen);
    const notebook = (await tool("create_notebook", { title: "Biología", language: "es" })).data;
    await tool("add_ideas", {
      notebookId: notebook.id,
      provider: "claude",
      ideas: [idea("La mitocondria produce ATP", "¿Qué produce la mitocondria?", "ATP", "célula")],
    });
    const row = ((await tool("list_ideas")).data as Record<string, unknown>[])[0]!;

    const validate = new AjvJsonSchemaValidator().getValidator(outputSchemaFor("list_ideas") as never);
    const { id, title, topics, status } = row;
    expect(validate({ ideas: [{ id, title, topics, status }] }).valid).toBe(true);
    expect(validate({ ideas: [{ id, topics, status }] }).valid).toBe(false);

    // Los clientes con la lista de herramientas anterior rechazan un resultado al que le falte alguno.
    for (const field of ["id", "notebookId", "title", "topics", "forms", "links", "status", "phase", "due"]) {
      expect(row, field).toHaveProperty(field);
    }
  });

  it("los listados se pueden guardar una hora solo en el cliente", async () => {
    const seen: Seen[] = [];
    const { client } = await connect(memoryStore(), "modern", seen);
    for (let i = 0; i < 2; i += 1) {
      // La segunda sale de la caché del propio servidor y tiene que llevar las mismas pistas.
      expect(await client.listTools()).toMatchObject({ ttlMs: 3_600_000, cacheScope: "private" });
    }
    expect(await client.listPrompts()).toMatchObject({ ttlMs: 3_600_000, cacheScope: "private" });
  });
});
