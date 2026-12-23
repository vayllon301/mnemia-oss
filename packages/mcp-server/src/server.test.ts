import { describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createScheduler, newSchedulingState, replayReviews } from "@mnemia/scheduler";
import { createMnemiaServer, SERVER_VERSION } from "./server.js";
import { handleMcpRequest } from "./http.js";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_CARDS_PER_IDEA, MAX_ID_LENGTH } from "@mnemia/format";
import {
  jsonFileStore,
  linkLockFile,
  memoryStore,
  nextUpdatedAt,
  reapLock,
  STORE_VERSION,
  type Store,
} from "./store.js";

let clock = new Date("2026-12-07T09:00:00.000Z");

async function connect(store: Store = memoryStore()) {
  clock = new Date("2026-12-07T09:00:00.000Z");
  const handler = createMcpHandler(() => createMnemiaServer(store, { now: () => clock }), { responseMode: "auto" });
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
  return { client, tool, store };
}

const mitocondria = {
  title: "La mitocondria produce ATP",
  rubric: ["Produce ATP", "Por respiración celular"],
  topics: ["célula"],
  cards: [
    { prompt: "¿Qué produce la mitocondria?", answer: "ATP" },
    { form: "explain", prompt: "¿Por qué una célula muscular tiene muchas mitocondrias?" },
  ],
};
const cloroplasto = {
  title: "El cloroplasto hace la fotosíntesis",
  rubric: ["Convierte luz en glucosa"],
  topics: ["fotosíntesis"],
  cards: [{ prompt: "¿Qué orgánulo hace la fotosíntesis?", answer: "El cloroplasto" }],
};

/** Siembra un cuaderno, acepta las ideas de la bandeja y avanza al día siguiente para poder repasarlas. */
async function seeded(timeZone: string | null = "Europe/Madrid") {
  const store = memoryStore();
  if (timeZone) await store.updateSettings({ timeZone });
  const ctx = await connect(store);
  const notebook = (await ctx.tool("create_notebook", { title: "Biología", language: "es" })).data;
  const { ids } = (await ctx.tool("add_ideas", { notebookId: notebook.id, provider: "claude", ideas: [mitocondria, cloroplasto] })).data;
  await ctx.tool("accept_ideas", { ideaIds: ids });
  // Regla 5: primer repaso al día siguiente.
  clock = new Date("2026-12-08T09:00:00.000Z");
  return { ...ctx, notebook, ids: ids as string[] };
}

describe("servidor MCP", () => {
  it("conecta temas dentro y fuera de un cuaderno sin calificar ni exponer tarjetas", async () => {
    const { client, tool, notebook, ids, store } = await seeded();
    const context = async (goal: string, args = {}) => (await tool("get_learning_context", { goal, ...args })).data;
    const prompts = (await client.listPrompts()).prompts.map(p => p.name);
    for (const goal of ["teach", "study", "connect", "analogy", "tension", "health"]) {
      expect(prompts).toContain("learning_" + goal);
      const prompt = await client.getPrompt({ name: "learning_" + goal });
      expect(JSON.stringify(prompt.messages)).toContain("get_learning_context");
    }
    const emptyConnect = await context("connect");
    expect(emptyConnect).toMatchObject({ enoughSettled: false, settled: [] });
    expect(emptyConnect).not.toHaveProperty("focus");
    expect(emptyConnect.guide).toBeDefined();
    expect((await tool("get_learning_context", { goal: "connect", focusId: ids[1] })).isError).toBe(true);
    await tool("record_review", { ideaId: ids[0], form: "recall", grade: "easy" });
    const analogy = await context("analogy", { focusId: ids[1] });
    expect(analogy).toMatchObject({ enoughSettled: true, focus: { id: ids[1], phase: "new" }, settled: [{ id: ids[0] }] });
    expect(analogy.settled[0]).not.toHaveProperty("cards");
    expect(analogy.settled[0]).not.toHaveProperty("excerpt");
    await tool("record_review", { ideaId: ids[1], form: "recall", grade: "easy" });
    const other = (await tool("create_notebook", { title: "Energía", language: "es" })).data;
    const source = (await store.listIdeas(notebook.id))[0]!;
    await store.addIdeas([{
      idea: {
        ...source.idea,
        id: "solar", notebookId: other.id, topics: ["energía"],
        title: "Un panel transforma luz en electricidad",
        rubric: ["Energía luminosa de entrada", "Energía eléctrica de salida"],
        cards: [{ id: "panel", form: "recall", prompt: "¿Qué transforma un panel solar fotovoltaico?", media: [] }],
      },
      state: source.state,
    }]);
    const before = await store.listIdeas();
    const teachRaw = await client.callTool({ name: "get_learning_context", arguments: { goal: "teach", topic: "energia", terms: ["mitocondria"] } });
    expect(teachRaw.structuredContent).toBeUndefined();
    const teach = JSON.parse((teachRaw.content as { type: string; text: string }[])[0]!.text);
    expect(teach.ideas.map((i: { id: string }) => i.id)).toEqual(["solar", ids[0]]);
    expect(teach.ideas[1].lastAttempt.grade).toBe("easy");
    expect((await context("teach", { topic: "energia", notebookId: notebook.id })).ideas).toEqual([]);
    const scoped = await context("connect", { notebookId: notebook.id, focusId: ids[0] });
    expect(scoped).toMatchObject({ enoughSettled: true, settled: [{ id: ids[1] }] });
    expect((await context("tension", { focusId: ids[0] })).settled.map((i: { id: string }) => i.id)).toEqual([ids[1], "solar"]);
    const paged = await context("connect", { limit: 2, offset: 2 });
    expect(paged.settled).toHaveLength(1);
    expect(paged).not.toHaveProperty("guide");
    expect((await tool("get_learning_context", { goal: "analogy", notebookId: notebook.id, focusId: "solar" })).isError).toBe(true);
    expect((await tool("get_learning_context", { notebookId: "unknown" })).isError).toBe(true);
    expect(await store.listIdeas()).toEqual(before);
    expect(await store.listReviews()).toHaveLength(2);
    await client.close();
  });

  it("explica sin abrir otros cuadernos a mano, acota la evidencia y respeta la desactivación", async () => {
    const { client, tool, ids, store } = await seeded();
    const teach = async (topic: string) => (await tool("get_learning_context", { goal: "teach", topic })).data;
    await tool("link_ideas", { links: [{ from: ids[0], to: ids[1], type: "contrast" }] });
    await tool("record_review", { ideaId: ids[0], form: "recall", grade: "again" });
    const result = await teach("celula");
    expect(result.ideas).toMatchObject([
      { id: ids[0], missesLast30Days: 1, lastAttempt: { grade: "again" }, links: [{ type: "contrast", ideaId: ids[1] }] },
      { id: ids[1], links: [{ type: "contrast", ideaId: ids[0] }] },
    ]);
    expect(result.ideas[1]).not.toHaveProperty("missesLast30Days");
    expect(result.ideas[1]).not.toHaveProperty("lastAttempt");
    expect(Object.keys(result.ideas[0]).sort()).toEqual(["forms", "id", "lastAttempt", "links", "missesLast30Days", "phase", "rubric", "title"]);
    expect((await teach("cel")).ideas).toEqual([]);
    await tool("archive_ideas", { ideaIds: [ids[1]] });
    const afterArchive = await teach("célula");
    expect(afterArchive.ideas).toMatchObject([{ id: ids[0] }]);
    expect(afterArchive.ideas[0]).not.toHaveProperty("links");
    await store.updateSettings({ personalizedExplanations: false });
    expect(await teach("célula")).toMatchObject({ enabled: false, ideas: [] });
    expect(await store.listReviews()).toHaveLength(1);
    await client.close();
  });

  it("separa fallos recientes de la fase actual y limita la salud a ideas activas", async () => {
    const { client, tool, ids, notebook } = await seeded();
    const extra = (await tool("add_ideas", { notebookId: notebook.id, ideas: [cloroplasto], warningsReviewed: true })).data;
    await tool("record_review", { ideaId: ids[1], form: "recall", grade: "again" });
    await tool("record_review", { ideaId: ids[1], form: "recall", grade: "again" });
    const study = (await tool("get_learning_context")).data;
    expect(study).toMatchObject({ active: 2, weak: [{ id: ids[1], recentMisses: { count: 2 } }], recentFailures: [] });
    const health = async () => (await tool("get_learning_context", { goal: "health" })).data;
    expect((await health()).candidates[0]).toMatchObject({ id: ids[1], signals: ["repeated-miss", "recall-only"] });
    await tool("accept_ideas", { ideaIds: extra.ids });
    expect((await health()).candidates[0].sameTitleIds).toEqual(extra.ids);
    clock = new Date("2027-01-10T09:00:00.000Z");
    expect((await tool("get_learning_context")).data.recentFailures).toEqual([]);
    await tool("archive_ideas", { ideaIds: [ids[1]] });
    const afterArchiveHealth = await health();
    expect(afterArchiveHealth.candidates).toMatchObject([{ id: extra.ids[0] }]);
    expect(afterArchiveHealth.candidates[0]).not.toHaveProperty("sameTitleIds");
    expect((await tool("get_learning_context", { goal: "analogy", focusId: ids[1] })).isError).toBe(true);
    await client.close();
  });

  it("intercala por cuaderno antes que por tema, expone títulos/enlaces y señala prerrequisitos débiles", async () => {
    const { client, tool, notebook, ids, store } = await seeded();
    // Añadir dos ideas más en el primer cuaderno con temas distintos y asentarlas todas.
    const extra = (
      await tool("add_ideas", {
        notebookId: notebook.id,
        ideas: [
          {
            title: "La ósmosis mueve agua hacia mayor soluto",
            rubric: ["Membrana semipermeable", "Gradiente de concentración"],
            topics: ["membrana"],
            cards: [{ form: "recall", prompt: "¿Hacia dónde se desplaza el agua por ósmosis?", answer: "Hacia el lado con mayor concentración de soluto." }],
          },
          {
            title: "El ATP libera energía al romper un fosfato",
            rubric: ["Hidrólisis del fosfato terminal", "Pasa a ADP"],
            topics: ["metabolismo"],
            cards: [{ form: "recall", prompt: "¿Cómo libera energía el ATP en la célula?", answer: "Por hidrólisis de su grupo fosfato terminal a ADP." }],
          },
        ],
      })
    ).data;
    await tool("accept_ideas", { ideaIds: extra.ids });
    clock = new Date("2026-12-09T09:00:00.000Z");
    for (const id of [...ids, ...extra.ids]) {
      await tool("record_review", { ideaId: id, form: "recall", grade: "easy" });
    }
    const other = (await tool("create_notebook", { title: "Economía", language: "es" })).data;
    const sample = (await store.listIdeas(notebook.id))[0]!;
    await store.addIdeas([
      {
        idea: {
          ...sample.idea,
          id: "coste-oportunidad",
          notebookId: other.id,
          topics: ["decisiones"],
          title: "Elegir una opción cuesta la mejor alternativa descartada",
          rubric: ["Alternativa renunciada", "No solo gasto monetario"],
          cards: [{ id: "co-1", form: "recall", prompt: "¿Qué mide el coste de oportunidad?", media: [] }],
        },
        state: sample.state,
      },
    ]);

    // Con limit=2, el segundo cuaderno aparece en la primera página aunque el primero tenga más temas.
    const connectPage = (await tool("get_learning_context", { goal: "connect", limit: 2 })).data;
    expect(connectPage.settled.map((i: { notebookTitle: string }) => i.notebookTitle)).toEqual(["Biología", "Economía"]);
    expect(connectPage.settled[0]).not.toHaveProperty("links");
    expect(connectPage.settled[0]).not.toHaveProperty("recentMisses");

    // Prerrequisito aún nuevo de una idea que se falla repetidamente -> sale en weakPrerequisites y en health.
    const base = (
      await tool("add_ideas", {
        notebookId: notebook.id,
        ideas: [
          {
            title: "Un gradiente es una diferencia entre dos regiones",
            rubric: ["Diferencia espacial", "Impulsa flujo"],
            topics: ["física"],
            cards: [{ form: "recall", prompt: "¿Qué es un gradiente físico?", answer: "Una diferencia de magnitud entre dos regiones." }],
          },
        ],
      })
    ).data;
    await tool("accept_ideas", { ideaIds: base.ids });
    await tool("link_ideas", { links: [{ from: ids[1], to: base.ids[0], type: "prerequisite" }] });
    clock = new Date("2026-12-10T09:00:00.000Z");
    await tool("record_review", { ideaId: ids[1], form: "recall", grade: "again" });
    await tool("record_review", { ideaId: ids[1], form: "recall", grade: "again" });

    const study = (await tool("get_learning_context", { goal: "study" })).data;
    expect(study.weak.find((i: { id: string }) => i.id === ids[1])?.links).toEqual([{ type: "prerequisite", ideaId: base.ids[0] }]);
    expect(study.weakPrerequisites).toEqual([
      expect.objectContaining({
        ideaId: ids[1],
        prerequisite: expect.objectContaining({ id: base.ids[0], phase: "new" }),
      }),
    ]);
    const health = (await tool("get_learning_context", { goal: "health" })).data;
    const flagged = health.candidates.find((c: { id: string }) => c.id === ids[1]);
    expect(flagged.signals).toContain("unmastered-prerequisite");
    await client.close();
  });

  it("add_ideas admite enlaces al capturar, valida destinos y crea el inverso en contrast/related", async () => {
    const { client, tool, notebook, ids, store } = await seeded();
    // Si un destino no existe, falla sin guardar nada.
    const bad = await tool("add_ideas", {
      notebookId: notebook.id,
      ideas: [
        {
          title: "La respiración celular produce ATP con oxígeno",
          rubric: ["Usa oxígeno", "Produce ATP"],
          topics: ["célula"],
          links: [{ type: "prerequisite", ideaId: "no-existe" }],
          cards: [{ form: "recall", prompt: "¿Qué requiere la respiración aerobia para producir ATP?", answer: "Oxígeno." }],
        },
      ],
    });
    expect(bad.isError).toBe(true);
    expect(await store.listIdeas(notebook.id)).toHaveLength(2);

    // Enlaces válidos: prerrequisito (solo en la nueva) y contraste (en ambas ideas).
    const added = await tool("add_ideas", {
      notebookId: notebook.id,
      ideas: [
        {
          title: "La fermentación produce ATP sin oxígeno",
          rubric: ["Sin oxígeno", "Menor rendimiento de ATP"],
          topics: ["célula"],
          links: [
            { type: "prerequisite", ideaId: ids[0] },
            { type: "contrast", ideaId: ids[1] },
            { type: "related", ideaId: ids[1] },
          ],
          cards: [{ form: "recall", prompt: "¿En qué condición produce ATP la fermentación?", answer: "En ausencia de oxígeno." }],
        },
      ],
    });
    expect(added.isError).toBeFalsy();
    const newId = added.data.ids[0] as string;
    const savedNew = (await store.getIdea(newId))!.idea;
    // `contrast` desplaza a `related` sobre el mismo destino.
    expect(savedNew.links).toEqual([
      { type: "prerequisite", ideaId: ids[0] },
      { type: "contrast", ideaId: ids[1] },
    ]);
    // El destino del contraste recibe el enlace inverso; el del prerrequisito no.
    expect((await store.getIdea(ids[1]!))!.idea.links).toEqual([{ type: "contrast", ideaId: newId }]);
    expect((await store.getIdea(ids[0]!))!.idea.links).toEqual([]);
    await client.close();
  });

  it("se presenta con nombre, web e icono, para que el cliente no ponga el icono genérico", async () => {
    const { client } = await connect();
    const info = client.getServerVersion();
    expect(info).toMatchObject({ name: "mnemia", title: "Mnemia", version: SERVER_VERSION, websiteUrl: "https://mnemia.app" });
    expect(info?.icons?.map((i) => i.mimeType)).toEqual(["image/png", "image/png", "image/svg+xml"]);
    for (const icon of info?.icons ?? []) {
      expect(icon.src).toMatch(/^https:\/\/mnemia\.app\//);
      expect(icon).not.toHaveProperty("sizes");
    }
  });

  it("también da el icono en el initialize de 2025-11-25", async () => {
    const res = await handleMcpRequest(
      new Request("http://test.local/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "gemini", version: "1" } },
        }),
      }),
      memoryStore(),
    );
    // La respuesta puede venir como un evento SSE: el JSON va en la línea `data:`.
    const raw = await res.text();
    const json = raw.startsWith("{") ? raw : raw.split("\n").find((l) => l.startsWith("data:"))!.slice(5);
    const body = JSON.parse(json) as { result: { serverInfo: { title: string; icons: { src: string }[] } } };
    expect(body.result.serverInfo.title).toBe("Mnemia");
    expect(body.result.serverInfo.icons[0]!.src).toBe("https://mnemia.app/icon-512.png");
  });

  it("expone las herramientas, la versión actualizada, confirmación al archivar y anotaciones en las nuevas", async () => {
    const { client } = await connect();
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(SERVER_VERSION).toBe(manifest.version);
    // Los tres paquetes comparten versión.
    for (const pkg of ["format", "scheduler"]) {
      const other = JSON.parse(readFileSync(new URL(`../../${pkg}/package.json`, import.meta.url), "utf8"));
      expect(other.version, `@mnemia/${pkg}`).toBe(SERVER_VERSION);
    }
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "accept_ideas",
      "add_cards",
      "add_ideas",
      "archive_ideas",
      "create_notebook",
      "get_ideas",
      "get_learning_context",
      "get_review_session",
      "get_settings",
      "get_stats",
      "link_ideas",
      "list_ideas",
      "list_inbox",
      "list_notebooks",
      "record_review",
      "restore_ideas",
      "resume_review",
      "reveal_answer",
      "start_review",
      "submit_grade",
      "unlink_ideas",
      "update_idea",
      "update_settings",
    ]);
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("archive_ideas")?.description).toMatch(/the person asked to archive or confirmed/i);
    // El detalle de las anotaciones de todas las herramientas está en annotations.test.ts.
    expect(byName.get("get_settings")).toMatchObject({
      title: expect.any(String),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    });
    expect(byName.get("update_settings")).toMatchObject({
      title: expect.any(String),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    });
    expect(byName.get("restore_ideas")).toMatchObject({
      title: expect.any(String),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    });
  });

  it("add_ideas guarda el título de la conversación en el origen y list_inbox lo devuelve; vacío se quita", async () => {
    const { tool } = await connect();
    const notebook = (await tool("create_notebook", { title: "Biología", language: "es" })).data;
    const titled = (
      await tool("add_ideas", {
        notebookId: notebook.id,
        provider: "claude",
        conversationTitle: "  Orgánulos de la célula ",
        ideas: [mitocondria],
      })
    ).data;
    const blank = (
      await tool("add_ideas", { notebookId: notebook.id, provider: "claude", conversationTitle: "   ", ideas: [cloroplasto] })
    ).data;
    const inbox = (await tool("list_inbox")).data.ideas as { id: string; conversationTitle?: string }[];
    expect(inbox.find((i) => i.id === titled.ids[0])?.conversationTitle).toBe("Orgánulos de la célula");
    expect(inbox.find((i) => i.id === blank.ids[0])).not.toHaveProperty("conversationTitle");
  });

  it("las ideas de conversación entran en bandeja, no se repasan hasta aceptarlas y empiezan al día siguiente", async () => {
    const store = memoryStore();
    await store.updateSettings({ timeZone: "Europe/Madrid" });
    const { tool } = await connect(store);
    const notebook = (await tool("create_notebook", { title: "Biología", language: "es" })).data;
    const added = (await tool("add_ideas", { notebookId: notebook.id, provider: "claude", ideas: [mitocondria, cloroplasto] })).data;
    expect(added.status).toBe("inbox");
    // 09:00 UTC del 7 dic son las 10:00 en Madrid → siguiente día: 8 dic 00:00 CET = 7 dic 23:00 UTC.
    expect(added.firstReviewFrom).toBe("2026-12-07T23:00:00.000Z");

    // Mientras están en bandeja no entran en sesión ni aceptan repasos.
    expect((await tool("list_notebooks")).data).toEqual([{ id: notebook.id, title: "Biología", language: "es", ideas: 0, due: 0, new: 0, inbox: 2 }]);
    const beforeAccepting = (await tool("get_review_session")).data;
    expect(beforeAccepting.items).toEqual([]);
    expect(beforeAccepting.empty).toEqual({ scheduled: 0, nextDue: null, inbox: 2 });
    expect((await tool("record_review", { ideaId: added.ids[0], form: "recall", grade: "good" })).isError).toBe(true);

    const inbox = (await tool("list_inbox")).data;
    expect(inbox.ideas.map((i: { id: string }) => i.id)).toEqual(added.ids);

    // Aceptamos una el mismo día que se creó y archivamos la otra.
    expect((await tool("accept_ideas", { ideaIds: [added.ids[0]] })).data).toEqual({
      accepted: [added.ids[0]],
      stale: [],
    });
    expect((await tool("archive_ideas", { ideaIds: [added.ids[1]] })).data).toEqual({
      archived: [added.ids[1]],
      stale: [],
    });
    // El mismo día (22:59 UTC = 23:59 Madrid), la aceptada todavía no entra en sesión ni admite record_review.
    clock = new Date("2026-12-07T22:59:00.000Z");
    const sameDay = (await tool("get_review_session")).data;
    expect(sameDay.items).toEqual([]);
    expect(sameDay.empty).toEqual({ scheduled: 1, nextDue: "2026-12-07T23:00:00.000Z", inbox: 0 });
    expect((await tool("list_notebooks")).data).toEqual([{ id: notebook.id, title: "Biología", language: "es", ideas: 1, due: 0, new: 0, inbox: 0 }]);
    const tooEarly = await tool("record_review", { ideaId: added.ids[0], form: "recall", grade: "good" });
    expect(tooEarly.isError).toBe(true);
    expect(tooEarly.data).toMatch(/first review is from .* on: it is not time/i);

    // Un minuto después ya es día siguiente en Madrid (00:00 CET = 23:00 UTC): entra la aceptada, no la archivada.
    clock = new Date("2026-12-07T23:00:00.000Z");
    const session = (await tool("get_review_session")).data;
    expect(session.items.map((i: { ideaId: string }) => i.ideaId)).toEqual([added.ids[0]]);
    expect((await tool("record_review", { ideaId: added.ids[1], form: "recall", grade: "good" })).isError).toBe(true);
  });

  it("crea ideas, las repasa y programa la idea, no la tarjeta", async () => {
    const { tool, notebook } = await seeded();
    expect((await tool("list_notebooks")).data).toEqual([{ id: notebook.id, title: "Biología", language: "es", ideas: 2, due: 0, new: 2, inbox: 0 }]);

    const session = (await tool("get_review_session")).data;
    expect(session.pace).toBe("light");
    expect(session.items).toHaveLength(2);
    expect(session.queue.pending).toHaveLength(2);
    const first = session.items[0];
    expect(first).toMatchObject({ title: mitocondria.title, isNew: true, card: { form: "recall", answer: "ATP" } });

    expect(first).not.toHaveProperty("pace");
    expect(first).not.toHaveProperty("rubric");
    expect(first.card).not.toHaveProperty("media");
    expect(session.queue).not.toHaveProperty("completed");
    expect(session.queue).not.toHaveProperty("failures");
    const graded = (
      await tool("record_review", {
        ideaId: first.ideaId,
        cardId: first.card.id,
        pace: session.pace,
        grade: "good",
        confidence: 0.8,
        queue: session.queue,
      })
    ).data;
    expect(graded.phase).not.toBe("new");
    expect(graded.feedback).toEqual({ repeatInSession: false, askWhy: false });
    expect(graded.nextIdeaId).toBe(session.items[1].ideaId);
    expect(graded.sessionFinished).toBe(false);

    // Tras el repaso la idea ya no es nueva, se pregunte con la tarjeta que se pregunte.
    const ideas = (await tool("list_ideas", { topic: " Célula" })).data;
    expect(ideas).toMatchObject([{ id: first.ideaId, forms: ["recall", "explain"], status: "active", phase: graded.phase }]);
    expect((await tool("get_stats")).data).toMatchObject({
      notebooks: 1,
      ideas: 2,
      active: 2,
      inbox: 0,
      cards: 3,
      reviews: 1,
      progress: { byForm: [{ form: "recall", attempts: 1, again: 0 }], practiceIdeaId: null },
      // Un repaso basta para que hoy cuente.
      streak: { days: 1, todayDone: true, remainingToday: 0, freezes: 0 },
    });
  });

  it("record_review guía a la IA tras fallar y repetir en la sesión, y get_review_session ofrece tarjeta puente", async () => {
    const { tool, ids } = await seeded();
    const session = (await tool("get_review_session")).data;
    expect(session.bridge).toBeUndefined();
    const first = session.items[0];
    const second = session.items[1];

    // Primer fallo: repite en la sesión, aún sin preguntar el porqué.
    const fail1 = (
      await tool("record_review", { ideaId: first.ideaId, cardId: first.card.id, pace: "light", grade: "again", queue: session.queue })
    ).data;
    expect(fail1.feedback).toEqual({ repeatInSession: true, askWhy: false });
    expect(fail1.repeatGap).toBe(3);
    expect(fail1.queue.pending).toEqual([second.ideaId, first.ideaId]);

    // Acierto en la segunda idea.
    clock = new Date("2026-12-08T09:01:00.000Z");
    const ok2 = (
      await tool("record_review", { ideaId: second.ideaId, cardId: second.card.id, pace: "light", grade: "good", queue: fail1.queue })
    ).data;
    expect(ok2.nextIdeaId).toBe(first.ideaId);

    // Segundo fallo en la primera: ahora sí toca preguntar el porqué.
    clock = new Date("2026-12-08T09:02:00.000Z");
    const fail2 = (
      await tool("record_review", { ideaId: first.ideaId, cardId: first.card.id, pace: "light", grade: "again", queue: ok2.queue })
    ).data;
    expect(fail2.feedback).toEqual({ repeatInSession: true, askWhy: true });

    // Acierto con easy: la asienta en fase review y termina la cola.
    clock = new Date("2026-12-08T09:03:00.000Z");
    const ok1 = (
      await tool("record_review", { ideaId: first.ideaId, cardId: first.card.id, pace: "light", grade: "easy", queue: fail2.queue })
    ).data;
    expect(ok1.sessionFinished).toBe(true);
    expect(ok1.phase).toBe("review");

    // Cuando vuelve a vencer ya asentada en recordar, la sesión ligera reserva la puente FUERA de items y queue.
    clock = new Date("2027-01-15T09:00:00.000Z");
    const later = (await tool("get_review_session", { pace: "light" })).data;
    expect(later.bridge).toMatchObject({ ideaId: ids[0], pace: "deep", card: { form: "explain" } });
    expect(later.items.map((i: { ideaId: string }) => i.ideaId)).toEqual([ids[1]]);
    expect(later.queue.pending).toEqual([ids[1]]);
    // En profundo no hay tarjeta puente y entran las dos en items.
    const deepLater = (await tool("get_review_session", { pace: "deep" })).data;
    expect(deepLater.bridge).toBeUndefined();
    expect(deepLater.items.map((i: { ideaId: string }) => i.ideaId).sort()).toEqual([...ids].sort());
  });

  it("en ritmo profundo cambia la forma de un repaso a otro", async () => {
    const { tool, ids } = await seeded();
    const cardOf = async () => {
      const session = (await tool("get_review_session", { pace: "deep" })).data as {
        items: { ideaId: string; card: { id: string; form: string } }[];
      };
      return session.items.find((s) => s.ideaId === ids[0])!.card;
    };
    const before = await cardOf();
    expect(before.form).toBe("recall");
    // Si se falla, la idea no está asentada y se sigue preguntando en recordar.
    await tool("record_review", { ideaId: ids[0], cardId: before.id, pace: "deep", grade: "again" });
    clock = new Date("2026-12-09T09:00:00.000Z");
    const retry = await cardOf();
    expect(retry.form).toBe("recall");
    // Ya asentada, el ritmo profundo va rotando por todas las formas.
    await tool("record_review", { ideaId: ids[0], cardId: retry.id, pace: "deep", grade: "easy" });
    const forms: string[] = [];
    for (const year of [2027, 2028]) {
      clock = new Date(`${year}-12-08T09:00:00.000Z`);
      const card = await cardOf();
      forms.push(card.form);
      await tool("record_review", { ideaId: ids[0], cardId: card.id, pace: "deep", grade: "good" });
    }
    expect(forms.sort()).toEqual(["explain", "recall"]);
  });

  it("añade tarjetas a una idea sin tocar su progreso", async () => {
    const { tool, ids } = await seeded();
    await tool("record_review", { ideaId: ids[1], grade: "good", form: "tell" });
    const before = (await tool("list_ideas")).data.find((i: { id: string }) => i.id === ids[1]);
    const added = (await tool("add_cards", { ideaId: ids[1], cards: [{ form: "apply", prompt: "¿Qué pasa si falta luz?", answer: "R" }] })).data;
    expect(added).toMatchObject({ added: 1, cards: 2 });
    const after = (await tool("list_ideas")).data.find((i: { id: string }) => i.id === ids[1]);
    expect(after).toMatchObject({ forms: ["recall", "apply"], phase: before.phase, due: before.due });
    expect((await tool("add_cards", { ideaId: "x", cards: [{ prompt: "a", answer: "b" }] })).isError).toBe(true);
  });

  it("enlaza ideas sin repetir enlaces", async () => {
    const { tool, ids } = await seeded();
    const [a, b] = ids;
    expect((await tool("link_ideas", { links: [{ from: a, to: b, type: "contrast" }] })).data).toEqual({ linked: 1, alreadyLinked: 0 });
    // El contraste vale en los dos sentidos; el prerrequisito tiene dirección.
    const again = await tool("link_ideas", {
      links: [
        { from: b, to: a, type: "contrast" },
        { from: b, to: a, type: "prerequisite" },
      ],
    });
    expect(again.data).toEqual({ linked: 1, alreadyLinked: 1 });
    // ...y no puede ir en los dos sentidos.
    expect((await tool("link_ideas", { links: [{ from: a, to: b, type: "prerequisite" }] })).isError).toBe(true);
    // El contraste queda en las dos ideas; el prerrequisito, solo en la que lo necesita.
    const ideas = (await tool("list_ideas")).data as { id: string; links: unknown[] }[];
    expect(ideas.find((i) => i.id === a)?.links).toEqual([{ type: "contrast", ideaId: b }]);
    expect(ideas.find((i) => i.id === b)?.links).toEqual([
      { type: "contrast", ideaId: a },
      { type: "prerequisite", ideaId: a },
    ]);
    expect((await tool("link_ideas", { links: [{ from: a, to: "no-existe", type: "related" }] })).isError).toBe(true);
    expect((await tool("link_ideas", { links: [{ from: a, to: a, type: "related" }] })).isError).toBe(true);
  });

  it("falla con cuadernos, ideas o tarjetas que no existen", async () => {
    const { tool, ids } = await seeded();
    expect((await tool("add_ideas", { notebookId: "x", ideas: [mitocondria] })).isError).toBe(true);
    // Un cuaderno desconocido (por ejemplo, su título en vez de su id) es un error, no una lista vacía.
    expect((await tool("list_ideas", { notebookId: "Biología" })).isError).toBe(true);
    expect((await tool("get_review_session", { notebookId: "Biología" })).isError).toBe(true);
    expect((await tool("record_review", { ideaId: "x", form: "recall", grade: "good" })).isError).toBe(true);
    expect((await tool("record_review", { ideaId: ids[0], cardId: "de-otra", grade: "good" })).isError).toBe(true);
    // Sin tarjeta guardada hay que decir en qué forma se preguntó.
    expect((await tool("record_review", { ideaId: ids[0], grade: "good" })).isError).toBe(true);
    expect((await tool("get_stats")).data.reviews).toBe(0);
  });

  it("dos enlaces a la vez en sentidos opuestos no duplican un contraste", async () => {
    const { tool, ids } = await seeded();
    const [a, b] = ids;
    const results = await Promise.all([
      tool("link_ideas", { links: [{ from: a, to: b, type: "contrast" }] }),
      tool("link_ideas", { links: [{ from: b, to: a, type: "contrast" }] }),
    ]);
    expect(results.map((r) => r.data.linked).sort()).toEqual([0, 1]);
    // Un solo contraste, guardado una vez en cada idea.
    const ideas = (await tool("list_ideas")).data as { links: unknown[] }[];
    expect(ideas.map((i) => i.links.length)).toEqual([1, 1]);
  });

  it("guarda el repaso aunque el reloj retroceda respecto al anterior", async () => {
    const { tool, ids } = await seeded();
    clock = new Date("2026-12-08T00:02:00.000Z");
    await tool("record_review", { ideaId: ids[0], form: "recall", grade: "good" });
    clock = new Date("2026-12-07T23:58:00.000Z");
    const second = await tool("record_review", { ideaId: ids[0], form: "recall", grade: "easy" });
    expect(second.isError).toBe(false);
    expect((await tool("get_stats")).data.reviews).toBe(2);
    // El progreso es el de repetir los dos repasos por orden de fecha, no de llegada.
    const scheduler = createScheduler();
    const expected = replayReviews(scheduler, new Date("2026-12-07T09:00:00.000Z"), [
      { id: "1", grade: "easy", reviewedAt: "2026-12-07T23:58:00.000Z" },
      { id: "2", grade: "good", reviewedAt: "2026-12-08T00:02:00.000Z" },
    ]);
    const inArrivalOrder = scheduler.review(newSchedulingState(new Date("2026-12-07T09:00:00.000Z")), "good", new Date("2026-12-08T00:02:00.000Z"));
    expect(expected.due).not.toBe(inArrivalOrder.due);
    const idea = (await tool("list_ideas")).data.find((i: { id: string }) => i.id === ids[0]);
    expect(idea).toMatchObject({ phase: expected.phase, due: expected.due });
  });

  it("la sesión devuelve los medios de la tarjeta y respeta el tamaño de sesión de los ajustes", async () => {
    const at = "2026-12-07T09:00:00.000Z";
    const media = [{ kind: "image" as const, url: "https://ejemplo.org/celula.png", alt: "Una célula" }];
    const store = memoryStore();
    await store.updateSettings({ sessionSize: 1 });
    await store.createNotebook({ id: "n1", title: "Biología", language: "es", createdAt: at });
    await store.addIdeas([
      {
        idea: {
          id: "i1",
          notebookId: "n1",
          title: "Partes de la célula",
          rubric: ["Núcleo"],
          topics: [],
          links: [],
          cards: [{ id: "c1", form: "recall", prompt: "¿Qué señala la flecha?", media }],
          createdAt: at,
        },
        state: newSchedulingState(new Date(at)),
        status: "active",
      },
      {
        idea: {
          id: "i2",
          notebookId: "n1",
          title: "Segunda idea",
          rubric: ["R"],
          topics: [],
          links: [],
          cards: [{ id: "c2", form: "recall", prompt: "¿Dos?", media: [] }],
          createdAt: at,
        },
        state: newSchedulingState(new Date(at)),
        status: "active",
      },
    ]);
    const { tool } = await connect(store);
    const light = (await tool("get_review_session")).data;
    expect(light.items).toHaveLength(1);
    expect(light.items[0].card.media).toEqual(media);
    // Sin zona horaria en ajustes, get_stats devuelve streak null.
    expect((await tool("get_stats")).data.streak).toBeNull();
  });

  it("maneja bien ids raros como constructor y __proto__ en el almacén y en la cola", async () => {
    const at = "2026-12-07T09:00:00.000Z";
    const store = memoryStore();
    await store.createNotebook({ id: "n1", title: "Raros", language: "es", createdAt: at });
    for (const id of ["constructor", "__proto__"]) {
      await store.addIdeas([
        {
          idea: {
            id,
            notebookId: "n1",
            title: `Idea ${id}`,
            rubric: ["clave"],
            topics: [],
            links: [],
            cards: [{ id: `${id}-c`, form: "recall", prompt: `¿${id}?`, media: [] }],
            createdAt: at,
          },
          state: newSchedulingState(new Date(at)),
          status: "inbox",
        },
      ]);
    }
    const { tool } = await connect(store);
    expect((await tool("accept_ideas", { ideaIds: ["constructor", "__proto__"] })).data.accepted.sort()).toEqual([
      "__proto__",
      "constructor",
    ]);
    const session = (await tool("get_review_session")).data;
    expect(session.items.map((i: { ideaId: string }) => i.ideaId).sort()).toEqual(["__proto__", "constructor"]);
    // Fallar dos veces __proto__ con la cola debe activar askWhy sin corromper prototipos.
    const protoItem = session.items.find((i: { ideaId: string }) => i.ideaId === "__proto__");
    const ctorItem = session.items.find((i: { ideaId: string }) => i.ideaId === "constructor");
    let q = session.queue;
    if (q.pending[0] === "constructor") {
      q = (await tool("record_review", { ideaId: ctorItem.ideaId, cardId: ctorItem.card.id, grade: "good", queue: q })).data.queue;
      clock = new Date("2026-12-07T09:01:00.000Z");
    }
    const r1 = (await tool("record_review", { ideaId: protoItem.ideaId, cardId: protoItem.card.id, grade: "again", queue: q })).data;
    expect(r1.feedback.askWhy).toBe(false);
    expect(Object.entries(r1.queue.failures)).toEqual([["__proto__", 1]]);
    clock = new Date("2026-12-07T09:02:00.000Z");
    const r2 = (await tool("record_review", { ideaId: protoItem.ideaId, cardId: protoItem.card.id, grade: "again", queue: r1.queue })).data;
    expect(r2.feedback.askWhy).toBe(true);
    // La clave __proto__ no se pierde al deserializar la cola y el contador pasa de 1 a 2.
    expect(Object.entries(r2.queue.failures)).toEqual([["__proto__", 2]]);
  });

  it("no guarda preguntas en blanco ni acepta ids vacíos", async () => {
    const { tool, ids } = await seeded();
    expect((await tool("add_cards", { ideaId: ids[0], cards: [{ prompt: "   ", answer: "R" }] })).isError).toBe(true);
    expect((await tool("add_ideas", { notebookId: "x", ideas: [{ ...mitocondria, cards: [{ prompt: " ", answer: "R" }] }] })).isError).toBe(true);
    expect((await tool("create_notebook", { title: "   ", language: "es" })).isError).toBe(true);
    expect((await tool("create_notebook", { title: "Química", language: " " })).isError).toBe(true);
    expect((await tool("list_ideas", { notebookId: "" })).isError).toBe(true);
    expect((await tool("get_review_session", { notebookId: "" })).isError).toBe(true);
    expect((await tool("record_review", { ideaId: ids[0], cardId: "", form: "recall", grade: "good" })).isError).toBe(true);
    expect((await tool("get_stats")).data).toMatchObject({ cards: 3, reviews: 0 });
  });

  it("cambiar ideas solo guarda lo que se devuelve, sin cambiar de id ni de cuaderno ni pisar otra idea", async () => {
    const store = memoryStore();
    const at = "2026-12-07T09:00:00.000Z";
    const idea = (id: string) => ({
      idea: { id, notebookId: `n-${id}`, title: id, rubric: ["x"], topics: [], links: [], cards: [{ id: "c", form: "recall" as const, prompt: "¿?", media: [] }], createdAt: at },
      state: newSchedulingState(new Date(at)),
    });
    for (const id of ["a", "b"]) await store.createNotebook({ id: `n-${id}`, title: id, language: "es", createdAt: at });
    await store.addIdeas([idea("a"), idea("b")]);
    await store.updateIdeas(["a", "b"], (found) => {
      const a = found.get("a")!;
      // Ni cambiando el id por el de otra idea leída se escribe sobre ella: manda la clave.
      a.id = "b";
      a.notebookId = "otro";
      a.title = "cambiada";
      found.get("b")!.title = "no devuelta";
      return { save: new Map([["a", a], ["no-leída", a]]), result: undefined };
    });
    const saved = await store.listIdeas();
    expect(saved.map((s) => [s.idea.id, s.idea.notebookId, s.idea.title])).toEqual([
      ["a", "n-a", "cambiada"],
      ["b", "n-b", "b"],
    ]);
  });

  it("el archivo de datos guarda situación y ajustes, y rechaza los de otra versión", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mnemia-"));
    try {
      const file = join(dir, "sub", "store.json");
      const at = "2026-12-07T09:00:00.000Z";
      const store = jsonFileStore(file);
      expect(await store.listNotebooks()).toEqual([]); // el archivo aún no existe
      // Leer, o intentar cambiar algo que no existe, no crea el archivo.
      await store.updateIdeas(["x"], () => ({ save: new Map(), result: undefined }));
      expect(existsSync(file)).toBe(false);
      await store.createNotebook({ id: "n1", title: "Biología", language: "es", createdAt: at });
      await store.updateSettings({ timeZone: "Europe/Madrid", sessionSize: 10 });
      await store.addIdeas([
        {
          idea: {
            id: "i1",
            notebookId: "n1",
            title: "t",
            rubric: ["r"],
            topics: [],
            links: [],
            cards: [{ id: "c1", form: "recall", prompt: "¿?", media: [] }],
            createdAt: at,
          },
          state: newSchedulingState(new Date("2026-12-08T00:00:00.000Z")),
          status: "inbox",
        },
        {
          idea: {
            id: "__proto__",
            notebookId: "n1",
            title: "proto",
            rubric: ["r"],
            topics: [],
            links: [],
            cards: [{ id: "c2", form: "recall", prompt: "¿?", media: [] }],
            createdAt: at,
          },
          state: newSchedulingState(new Date(at)),
          status: "active",
        },
      ]);
      await store.setIdeaStatus(["__proto__"], "archived", { at: "2026-12-07T10:00:00.000Z" });
      // Otra instancia (otro arranque del servidor) lee cuadernos, situación y ajustes.
      const reloaded = jsonFileStore(file);
      expect(await reloaded.listNotebooks()).toMatchObject([{ id: "n1", title: "Biología" }]);
      expect(await reloaded.getSettings()).toEqual({ timeZone: "Europe/Madrid", sessionSize: 10, personalizedExplanations: true });
      expect((await reloaded.getIdea("i1"))?.status).toBe("inbox");
      expect(await reloaded.getIdea("__proto__")).toMatchObject({
        status: "archived",
        archivedFrom: "active",
        archivedAt: "2026-12-07T10:00:00.000Z",
      });
      // Al recuperarla desaparecen el origen y la fecha de archivado.
      expect(await reloaded.restoreIdeas(["__proto__"])).toEqual([{ id: "__proto__", status: "active" }]);
      const restored = await jsonFileStore(file).getIdea("__proto__");
      expect(restored?.status).toBe("active");
      expect(restored).not.toHaveProperty("archivedFrom");
      expect(restored).not.toHaveProperty("archivedAt");
      expect(JSON.parse(readFileSync(file, "utf8")).archived).toEqual({});

      // Un archivo versión 9 guardado antes de quitar `explanation` se sigue abriendo y la descarta al leer.
      const rawV9 = JSON.parse(readFileSync(file, "utf8")) as { ideas: Record<string, unknown>[] };
      rawV9.ideas[0]!.explanation = "texto heredado";
      writeFileSync(file, JSON.stringify(rawV9));
      const legacyIdeas = await jsonFileStore(file).listIdeas();
      expect(legacyIdeas.length).toBeGreaterThan(0);
      expect(legacyIdeas.every((item) => !("explanation" in item.idea))).toBe(true);

      const old = join(dir, "antiguo.json");
      writeFileSync(old, JSON.stringify({ version: STORE_VERSION - 1, notebooks: [], ideas: [], states: {}, reviews: [] }));
      await expect(jsonFileStore(old).listNotebooks()).rejects.toThrow(/another version/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("record_review valida la cabeza de la cola antes de escribir y es idempotente con reviewId", async () => {
    const { tool, store } = await seeded();
    const session = (await tool("get_review_session")).data;
    const [first, second] = session.items;

    // Cola desfasada (apunta a first, pero se intenta registrar second): rechaza SIN escribir ni programar.
    const mismatch = await tool("record_review", {
      ideaId: second.ideaId,
      cardId: second.card.id,
      pace: "light",
      grade: "good",
      queue: session.queue,
    });
    expect(mismatch.isError).toBe(true);
    expect(await store.listReviews()).toHaveLength(0);
    expect((await store.getIdea(second.ideaId))?.state.reps).toBe(0);

    // Con reviewId estable: repetir exactamente el mismo repaso devuelve éxito con duplicate: true y el reviewedAt original.
    const rev1 = await tool("record_review", {
      reviewId: "rev-estable-1",
      ideaId: first.ideaId,
      cardId: first.card.id,
      pace: "light",
      grade: "good",
      queue: session.queue,
    });
    expect(rev1.isError).toBe(false);
    expect(rev1.data.duplicate).toBeUndefined();
    expect(rev1.data.reviewedAt).toBe("2026-12-08T09:00:00.000Z");

    clock = new Date("2026-12-08T09:05:00.000Z");
    const retry = await tool("record_review", {
      reviewId: "rev-estable-1",
      ideaId: first.ideaId,
      cardId: first.card.id,
      pace: "light",
      grade: "good",
      queue: session.queue,
    });
    expect(retry.isError).toBe(false);
    expect(retry.data).toEqual({ ...rev1.data, duplicate: true });
    expect(retry.data.reviewedAt).toBe("2026-12-08T09:00:00.000Z");
    expect(await store.listReviews()).toHaveLength(1);
    expect((await store.getIdea(first.ideaId))?.state.reps).toBe(1);

    // 13 días después, reutilizar el mismo reviewId para la MISMA idea con otra calificación falla en vez de descartar en silencio.
    clock = new Date("2026-12-21T09:00:00.000Z");
    const wrongGrade = await tool("record_review", {
      reviewId: "rev-estable-1",
      ideaId: first.ideaId,
      cardId: first.card.id,
      pace: "light",
      grade: "again",
    });
    expect(wrongGrade.isError).toBe(true);
    expect(wrongGrade.data).toMatch(/was already used for another review/i);
    expect(wrongGrade.data).toMatch(/new, unique reviewId.*UUID/i);

    // Reutilizar el mismo reviewId con otra tarjeta o forma sobre la misma idea también falla.
    const wrongCard = await tool("record_review", {
      reviewId: "rev-estable-1",
      ideaId: first.ideaId,
      form: "explain",
      grade: "good",
    });
    expect(wrongCard.isError).toBe(true);
    expect(wrongCard.data).toMatch(/was already used for another review/i);

    // Reutilizar el mismo reviewId para otra idea se rechaza.
    const conflict = await tool("record_review", {
      reviewId: "rev-estable-1",
      ideaId: second.ideaId,
      cardId: second.card.id,
      grade: "good",
    });
    expect(conflict.isError).toBe(true);
    expect(conflict.data).toMatch(/was already used for another review/i);
    expect(await store.listReviews()).toHaveLength(1);
  });

  it("record_review pide un identificador único (UUID) en su descripción y get_review_session describe la regla real de la puente", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    const rec = byName.get("record_review");
    expect(rec?.description).toMatch(/UUID/i);
    expect(rec?.description).toMatch(/never a counter/i);
    expect(rec?.description).toMatch(/duplicate/i);
    const reviewIdSchema = (rec?.inputSchema as { properties?: Record<string, { description?: string }> })?.properties?.reviewId;
    expect(reviewIdSchema?.description).toMatch(/UUID/i);
    const sess = byName.get("get_review_session");
    expect(sess?.description).toMatch(/account's last review/i);
    expect(sess?.description).toMatch(/items/i);
  });

  it("get_review_session no atrapa la puente saltada cuando hay tres o más ideas vencidas", async () => {
    const { tool, store } = await seeded();
    const nb = (await store.listNotebooks())[0]!;
    // Añadimos una tercera idea con tarjeta profunda para tener 3 vencidas (2 con profunda).
    clock = new Date("2026-12-07T09:00:00.000Z");
    const extra = (
      await tool("add_ideas", {
        notebookId: nb.id,
        provider: "claude",
        ideas: [
          {
            title: "El ribosoma sintetiza proteínas",
            rubric: ["Traduce ARNm a proteínas"],
            topics: ["ribosoma"],
            cards: [
              { prompt: "¿Qué hace el ribosoma?", answer: "Sintetiza proteínas" },
              { form: "explain", prompt: "¿Cómo lee el ARNm el ribosoma?" },
            ],
          },
        ],
      })
    ).data;
    await tool("accept_ideas", { ideaIds: extra.ids });

    // Asentamos las 3 ideas el 8 dic con easy.
    clock = new Date("2026-12-08T09:00:00.000Z");
    const init = (await tool("get_review_session", { pace: "light" })).data;
    expect(init.items).toHaveLength(3);
    for (let i = 0; i < init.items.length; i += 1) {
      clock = new Date(`2026-12-08T09:0${i}:00.000Z`);
      await tool("record_review", { ideaId: init.items[i].ideaId, cardId: init.items[i].card.id, pace: "light", grade: "easy" });
    }

    // El 15 ene las 3 están vencidas (y vencieron tras el último repaso del 8 dic): una sale como puente y dos en items.
    clock = new Date("2027-01-15T09:00:00.000Z");
    const s1 = (await tool("get_review_session", { pace: "light" })).data;
    expect(s1.bridge).toBeDefined();
    expect(s1.items).toHaveLength(2);
    const skippedBridgeId = s1.bridge.ideaId;

    // Repasamos solo UNA idea de items y saltamos la puente: quedan 2 vencidas (la otra de items y la puente saltada).
    clock = new Date("2027-01-15T09:01:00.000Z");
    await tool("record_review", { ideaId: s1.items[0].ideaId, cardId: s1.items[0].card.id, pace: "light", grade: "good" });

    // En la siguiente sesión, aunque siguen quedando >= 2 ideas vencidas, la puente saltada venció ANTES del último repaso
    // y ya no puede volver a reservarse como puente: entra en items en forma recall.
    clock = new Date("2027-01-15T09:02:00.000Z");
    const s2 = (await tool("get_review_session", { pace: "light" })).data;
    expect(s2.bridge).toBeUndefined();
    expect(s2.items.map((x: { ideaId: string }) => x.ideaId)).toContain(skippedBridgeId);
    expect(s2.items.find((x: { ideaId: string }) => x.ideaId === skippedBridgeId).card.form).toBe("recall");
  });

  it("record_review rechaza cualquier repaso de una idea borrada y los ya guardados siguen contando para totales y racha", async () => {
    const store = memoryStore(undefined, { now: () => clock });
    const { tool } = await connect(store);
    await store.updateSettings({ timeZone: "Europe/Madrid" });
    const nb = (await tool("create_notebook", { title: "Historia", language: "es" })).data;
    const { ids } = (await tool("add_ideas", { notebookId: nb.id, provider: "claude", ideas: [mitocondria] })).data;
    await tool("accept_ideas", { ideaIds: ids });
    const cardId = (await store.getIdea(ids[0]))!.idea.cards[0]!.id;

    clock = new Date("2026-12-08T15:00:00.000Z");
    const saved = await tool("record_review", { reviewId: "rev-vivo", ideaId: ids[0], cardId, grade: "again" });
    expect(saved.data.feedback.repeatInSession).toBe(true);
    expect(saved.isError).toBe(false);
    const statsBefore = (await tool("get_stats")).data;
    expect(statsBefore).toMatchObject({ reviews: 1 });
    expect(statsBefore.streak).not.toBeNull();

    // Se borra la idea a las 16:00Z.
    expect(await store.deleteIdea(ids[0], { at: "2026-12-08T16:00:00.000Z" })).toBe(true);

    // Un repaso nuevo falla como idea inexistente aunque su fecha sea anterior al borrado.
    clock = new Date("2026-12-08T15:30:00.000Z");
    const beforeDel = await tool("record_review", { reviewId: "rev-antes", ideaId: ids[0], cardId, grade: "good" });
    expect(beforeDel).toEqual({ isError: true, data: `Idea ${ids[0]} does not exist.` });
    clock = new Date("2026-12-08T17:00:00.000Z");
    const afterDel = await tool("record_review", { reviewId: "rev-despues", ideaId: ids[0], cardId, grade: "good" });
    expect(afterDel).toEqual({ isError: true, data: `Idea ${ids[0]} does not exist.` });
    expect(await store.review({ id: "rev-store", ideaId: ids[0], cardId, grade: "good", reviewedAt: "2026-12-08T15:45:00.000Z" })).toEqual({
      ok: false,
      reason: "not_found",
    });

    // El reintento del repaso ya guardado no guarda nada y devuelve el original, sin progreso.
    const retry = await tool("record_review", { reviewId: "rev-vivo", ideaId: ids[0], cardId, grade: "again" });
    expect(retry.isError).toBe(false);
    expect(retry.data).toMatchObject({ duplicate: true, reviewId: "rev-vivo", reviewedAt: "2026-12-08T15:00:00.000Z" });
    expect(retry.data.nextDue).toBeUndefined();
    // La idea ya no existe: aunque fue un fallo, no se pide repetirla en la sesión.
    expect(retry.data.feedback.repeatInSession).toBe(false);
    expect(retry.data.repeatGap).toBeUndefined();
    expect((await tool("record_review", { reviewId: "rev-vivo", ideaId: ids[0], cardId, grade: "good" })).isError).toBe(true);

    // El repaso guardado cuenta igual para totales y racha; no para retención.
    expect((await store.listReviews()).map((r) => r.id)).toEqual(["rev-vivo"]);
    const statsAfter = (await tool("get_stats")).data;
    expect(statsAfter).toMatchObject({ ideas: 0, reviews: 1, retention: null, streak: statsBefore.streak });
  });

  it("get_settings, update_settings y restore_ideas funcionan en autoalojado y no esconden ideas ya disponibles", async () => {
    const store = memoryStore(undefined, { now: () => clock });
    const { tool } = await connect(store);
    expect((await tool("get_settings")).data).toEqual({ timeZone: null, sessionSize: 15, personalizedExplanations: true });

    // Configura Madrid y crea una idea a las 23:30 de Madrid (22:30 UTC) → disponible a las 23:00 UTC.
    expect((await tool("update_settings", { timeZone: "Europe/Madrid", sessionSize: 8 })).data).toEqual({
      timeZone: "Europe/Madrid",
      sessionSize: 8,
      personalizedExplanations: true,
    });
    const nb = (await tool("create_notebook", { title: "Geografía", language: "es" })).data;
    clock = new Date("2026-12-07T22:30:00.000Z");
    const { ids } = (await tool("add_ideas", { notebookId: nb.id, provider: "claude", ideas: [mitocondria] })).data;
    await tool("accept_ideas", { ideaIds: ids });

    // A las 08:00 en Madrid (07:00 UTC) la idea ya está disponible.
    clock = new Date("2026-12-08T07:00:00.000Z");
    expect((await tool("get_review_session")).data.items).toHaveLength(1);

    // Al cambiar a Tokio no vuelve a esconderse 8 horas.
    await tool("update_settings", { timeZone: "Asia/Tokyo" });
    expect((await tool("get_review_session")).data.items).toHaveLength(1);

    // Archivar y restaurar con restore_ideas (sin afectar a ideas de la bandeja).
    const { ids: inboxIds } = (await tool("add_ideas", { notebookId: nb.id, provider: "claude", ideas: [cloroplasto] })).data;
    await tool("archive_ideas", { ideaIds: ids });
    expect((await tool("get_review_session")).data.items).toEqual([]);
    expect((await tool("restore_ideas", { ideaIds: [...ids, ...inboxIds] })).data).toEqual({
      restored: ids,
      status: { [ids[0]]: "active" },
    });
    expect((await tool("get_review_session")).data.items.map((i: { ideaId: string }) => i.ideaId)).toEqual(ids);
  });

  it("add_ideas calcula la primera fecha dentro de la operación atómica frente a un cambio concurrente de zona horaria", async () => {
    const store = memoryStore(undefined, { now: () => clock });
    const { tool } = await connect(store);
    const nb = (await tool("create_notebook", { title: "Historia", language: "es" })).data;
    clock = new Date("2026-12-07T15:00:00.000Z");
    const [added] = await Promise.all([
      tool("add_ideas", { notebookId: nb.id, provider: "claude", ideas: [mitocondria] }),
      store.updateSettings({ timeZone: "Europe/Madrid" }, { at: clock }),
    ]);
    // Sea cual sea el orden de ejecución en la cola atómica, la fecha guardada coincide con Europe/Madrid (23:00Z).
    const saved = await store.getIdea(added.data.ids[0]);
    expect(saved?.firstReviewFrom).toBe("2026-12-07T23:00:00.000Z");
    expect(saved?.state.due).toBe("2026-12-07T23:00:00.000Z");
  });

  it("get_review_session aplica min(limit, sessionSize) en ligero y tope por defecto en profundo", async () => {
    const store = memoryStore();
    const at = "2026-12-07T09:00:00.000Z";
    await store.updateSettings({ sessionSize: 3 });
    await store.createNotebook({ id: "n1", title: "Grande", language: "es", createdAt: at });
    const scheduler = createScheduler({ fuzz: false });
    const past = new Date("2026-11-01T09:00:00.000Z");
    const dueState = scheduler.review(newSchedulingState(past), "good", past);
    await store.addIdeas(
      Array.from({ length: 120 }, (_, i) => ({
        idea: {
          id: `i-${i}`,
          notebookId: "n1",
          title: `Idea ${i}`,
          rubric: ["r"],
          topics: [`t${i % 4}`],
          links: [],
          cards: [{ id: `c-${i}`, form: "recall" as const, prompt: `¿${i}?`, media: [] }],
          createdAt: past.toISOString(),
        },
        state: dueState,
        status: "active" as const,
      })),
    );
    const { tool } = await connect(store);
    // En ligero manda min(limit, sessionSize).
    expect((await tool("get_review_session", { pace: "light", limit: 20 })).data.items).toHaveLength(3);
    expect((await tool("get_review_session", { pace: "light", limit: 2 })).data.items).toHaveLength(2);
    // En profundo tiene tope por defecto (50) y nunca devuelve las 120.
    expect((await tool("get_review_session", { pace: "deep" })).data.items).toHaveLength(50);
    expect((await tool("get_review_session", { pace: "deep", limit: 80 })).data.items).toHaveLength(80);
  });

  it("paridad entre memoryStore y jsonFileStore: ids únicos, id borrado no reutilizable, tarjetas retiradas, archivado, borrado y orden de repasos", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mnemia-parity-"));
    try {
      const stores: [string, Store][] = [
        ["memory", memoryStore(undefined, { now: () => clock })],
        ["file", jsonFileStore(join(dir, "store.json"), { now: () => clock })],
      ];
      for (const [, store] of stores) {
        clock = new Date("2026-12-07T09:00:00.000Z");
        await store.updateSettings({ timeZone: "Europe/Madrid" }, { at: clock });
        await store.createNotebook({ id: "n1", title: "N1", language: "es", createdAt: clock.toISOString() });
        // Id de cuaderno único.
        await expect(
          store.createNotebook({ id: "n1", title: "Dup", language: "es", createdAt: clock.toISOString() }),
        ).rejects.toThrow();

        const mkIdea = (id: string, cards = [{ id: `${id}-c1`, form: "recall" as const, prompt: "¿?", media: [] }]) => ({
          id,
          notebookId: "n1",
          title: id,
          rubric: ["r"],
          topics: [],
          links: [],
          cards,
          createdAt: clock.toISOString(),
        });
        await store.addIdeas([{ idea: mkIdea("i1"), state: newSchedulingState(clock), status: "active" }]);
        // Id de idea único.
        await expect(
          store.addIdeas([{ idea: mkIdea("i1"), state: newSchedulingState(clock), status: "active" }]),
        ).rejects.toThrow();

        // La forma de una tarjeta nunca cambia; sustituirla retira la anterior con su forma.
        await expect(
          store.updateIdeas(["i1"], (found) => {
            const idea = found.get("i1")!;
            idea.cards = [{ id: "i1-c1", form: "explain", prompt: "¿?", media: [] }];
            return { save: new Map([["i1", idea]]), result: undefined };
          }),
        ).rejects.toThrow(/the form of card .* cannot change/i);
        await store.updateIdeas(["i1"], (found) => {
          const idea = found.get("i1")!;
          idea.cards = [{ id: "i1-c2", form: "explain", prompt: "¿Por qué?", media: [] }];
          return { save: new Map([["i1", idea]]), result: undefined };
        });
        // Repaso con la tarjeta retirada conserva su forma original (recall), aunque indique otra.
        const retiredRes = await store.review({
          id: "r-late",
          ideaId: "i1",
          cardId: "i1-c1",
          form: "tell",
          grade: "easy",
          reviewedAt: "2026-12-10T10:00:00.000Z",
        });
        expect(retiredRes).toMatchObject({ ok: true, duplicate: false, review: { id: "r-late", form: "recall" } });
        // Repetir con mismo reviewId y mismos datos es idempotente; cambiar calificación, tarjeta o idea devuelve duplicate_conflict.
        const dupRes = await store.review({
          id: "r-late",
          ideaId: "i1",
          cardId: "i1-c1",
          form: "recall",
          grade: "easy",
          reviewedAt: "2026-12-23T10:00:00.000Z",
        });
        expect(dupRes).toMatchObject({ ok: true, duplicate: true, review: { id: "r-late", reviewedAt: "2026-12-10T10:00:00.000Z" } });
        expect(
          await store.review({
            id: "r-late",
            ideaId: "i1",
            cardId: "i1-c1",
            form: "recall",
            grade: "again",
            reviewedAt: "2026-12-23T10:00:00.000Z",
          }),
        ).toMatchObject({ ok: false, reason: "duplicate_conflict", existingIdeaId: "i1", existingReviewedAt: "2026-12-10T10:00:00.000Z" });
        expect(
          await store.review({
            id: "r-late",
            ideaId: "i1",
            cardId: "i1-c2",
            form: "explain",
            grade: "easy",
            reviewedAt: "2026-12-23T10:00:00.000Z",
          }),
        ).toMatchObject({ ok: false, reason: "duplicate_conflict" });

        // listIdeas no devuelve retiredCards; getIdea sí, con fecha de retirada.
        expect((await store.listIdeas()).every((item) => item.retiredCards === undefined)).toBe(true);
        expect((await store.getIdea("i1"))?.retiredCards?.["i1-c1"]).toEqual({
          form: "recall",
          retiredAt: "2026-12-07T09:00:00.000Z",
        });

        // Archivar a las 12:00 acepta un repaso anterior (11:00) y rechaza uno posterior (13:00).
        await store.setIdeaStatus(["i1"], "archived", { at: "2026-12-12T12:00:00.000Z" });
        const beforeArch = await store.review({
          id: "r-before-arch",
          ideaId: "i1",
          cardId: "i1-c2",
          form: "explain",
          grade: "good",
          reviewedAt: "2026-12-12T11:00:00.000Z",
        });
        expect(beforeArch).toMatchObject({ ok: true, duplicate: false });
        const afterArch = await store.review({
          id: "r-after-arch",
          ideaId: "i1",
          cardId: "i1-c2",
          form: "explain",
          grade: "good",
          reviewedAt: "2026-12-12T13:00:00.000Z",
        });
        expect(afterArch).toMatchObject({ ok: false, reason: "not_active", status: "archived" });

        // listReviews siempre ordena por (reviewedAt, id).
        await store.addIdeas([{ idea: mkIdea("i2"), state: newSchedulingState(clock), status: "active" }]);
        await store.review({
          id: "r-early",
          ideaId: "i2",
          cardId: "i2-c1",
          form: "recall",
          grade: "good",
          reviewedAt: "2026-12-08T10:00:00.000Z",
        });
        expect((await store.listReviews()).map((r) => r.id)).toEqual(["r-early", "r-late", "r-before-arch"]);

        // Borrar i1 con fecha explícita conserva sus repasos, bloquea reutilizar el id
        // y rechaza cualquier repaso nuevo, sea cual sea su fecha.
        expect(await store.deleteIdea("i1", { at: "2026-12-12T18:00:00.000Z" })).toBe(true);
        expect((await store.listReviews()).map((r) => r.id)).toEqual(["r-early", "r-late", "r-before-arch"]);
        for (const [id, reviewedAt] of [
          ["r-before-del", "2026-12-12T11:30:00.000Z"],
          ["r-archived-before-del", "2026-12-12T17:00:00.000Z"],
          ["r-after-del", "2026-12-12T18:00:00.000Z"],
        ] as const) {
          expect(await store.review({ id, ideaId: "i1", cardId: "i1-c2", grade: "good", reviewedAt })).toEqual({
            ok: false,
            reason: "not_found",
          });
        }
        await expect(
          store.addIdeas([{ idea: mkIdea("i1"), state: newSchedulingState(clock), status: "active" }]),
        ).rejects.toThrow(/deleted idea/i);

        // En get_stats: los repasos guardados de i1 cuentan para reviews/racha, no para retención.
        const { tool } = await connect(store);
        clock = new Date("2026-12-13T10:00:00.000Z");
        const stats = (await tool("get_stats")).data;
        expect(stats.reviews).toBe(3);
        expect(stats.retention).toBeNull();

        // Idea aplazada (conversación): cambiar la zona hacia el oeste (Madrid → Los Ángeles) NO retrasa firstReviewFrom ni state.due.
        const [deferred] = await store.addIdeas([
          { idea: { ...mkIdea("i3"), createdAt: "2026-12-13T10:00:00.000Z" }, status: "active", deferFirstReview: true },
        ]);
        expect(deferred?.firstReviewFrom).toBe("2026-12-13T23:00:00.000Z");
        await store.updateSettings({ timeZone: "America/Los_Angeles" }, { at: new Date("2026-12-13T12:00:00.000Z") });
        const afterWest = await store.getIdea("i3");
        expect(afterWest?.firstReviewFrom).toBe("2026-12-13T23:00:00.000Z");
        expect(afterWest?.state.due).toBe("2026-12-13T23:00:00.000Z");
        // Repaso sin conexión a las 00:30Z se acepta (no recibe too_early).
        expect(
          await store.review({
            id: "r-def-ok",
            ideaId: "i3",
            cardId: "i3-c1",
            form: "recall",
            grade: "good",
            reviewedAt: "2026-12-14T00:30:00.000Z",
          }),
        ).toMatchObject({ ok: true, duplicate: false });
        // Un repaso tardío anterior a firstReviewFrom sigue rechazándose con too_early.
        expect(
          await store.review({
            id: "r-def-early-late",
            ideaId: "i3",
            cardId: "i3-c1",
            form: "recall",
            grade: "again",
            reviewedAt: "2026-12-13T22:00:00.000Z",
          }),
        ).toMatchObject({ ok: false, reason: "too_early", firstReviewFrom: "2026-12-13T23:00:00.000Z" });

        // Tarjetas retiradas: se purgan al volver a escribir la idea pasados más de 90 días.
        clock = new Date("2026-12-14T10:00:00.000Z");
        await store.updateIdeas(["i2"], (found) => {
          const idea = found.get("i2")!;
          idea.cards = [{ id: "i2-c2", form: "explain", prompt: "¿Dos?", media: [] }];
          return { save: new Map([["i2", idea]]), result: undefined };
        });
        // A los 90 días exactos todavía se conserva.
        clock = new Date("2027-03-14T10:00:00.000Z");
        await store.updateIdeas(["i2"], (found) => {
          const idea = found.get("i2")!;
          idea.title = "Editada al día 90";
          return { save: new Map([["i2", idea]]), result: undefined };
        });
        expect((await store.getIdea("i2"))?.retiredCards?.["i2-c1"]).toBeDefined();
        // Pasados más de 90 días (90 días + 1 segundo) al escribir la idea se purga y el repaso con ella falla.
        clock = new Date("2027-03-14T10:00:01.000Z");
        await store.updateIdeas(["i2"], (found) => {
          const idea = found.get("i2")!;
          idea.title = "Editada tras 90 días";
          return { save: new Map([["i2", idea]]), result: undefined };
        });
        expect((await store.getIdea("i2"))?.retiredCards).toBeUndefined();
        expect(
          await store.review({
            id: "r-purged",
            ideaId: "i2",
            cardId: "i2-c1",
            grade: "good",
            reviewedAt: "2027-03-14T10:00:01.000Z",
          }),
        ).toMatchObject({ ok: false, reason: "card_mismatch" });

        // Memoria y archivo rechazan ideas para un cuaderno inexistente o borrado en la misma inserción.
        await store.createNotebook({ id: "nb-temp", title: "Temp", language: "es", createdAt: clock.toISOString() });
        expect(await store.deleteNotebook("nb-temp", { at: clock.toISOString() })).toBe(true);
        await expect(
          store.addIdeas([
            { idea: mkIdea("i-ok-batch"), state: newSchedulingState(clock), status: "active" },
            {
              idea: { ...mkIdea("i-bad-nb"), notebookId: "nb-temp" },
              state: newSchedulingState(clock),
              status: "active",
            },
          ]),
        ).rejects.toThrow(/Notebook nb-temp does not exist/);
        // Al fallar el lote no queda insertada la primera idea.
        expect(await store.getIdea("i-ok-batch")).toBeUndefined();

        // listReviews desempata por punto de código Unicode (`Ｚ` antes que `💡`), igual que SQLite.
        const tieTs = "2027-04-01T10:00:00.000Z";
        expect(
          await store.review({
            id: "💡",
            ideaId: "i2",
            cardId: "i2-c2",
            grade: "good",
            reviewedAt: tieTs,
          }),
        ).toMatchObject({ ok: true });
        expect(
          await store.review({
            id: "Ｚ",
            ideaId: "i2",
            cardId: "i2-c2",
            grade: "good",
            reviewedAt: tieTs,
          }),
        ).toMatchObject({ ok: true });
        const tiedIds = (await store.listReviews()).filter((r) => r.reviewedAt === tieTs).map((r) => r.id);
        expect(tiedIds).toEqual(["Ｚ", "💡"]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("varias instancias en el mismo proceso sobre el mismo archivo JSON no pierden escrituras confirmadas, ven cambios ajenos y gestionan bloqueos abandonados y agotados", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mnemia-lock-"));
    try {
      const file = join(dir, "store.json");
      // Dos servidores MCP independientes sin memoria compartida sobre el mismo archivo.
      const storeA = jsonFileStore(file);
      const storeB = jsonFileStore(file);
      const reader = jsonFileStore(file);
      const ctxA = await connect(storeA);
      const ctxB = await connect(storeB);

      const totalPerClient = 20;
      const calls: Promise<{ isError: boolean; data: { id: string; title: string } }>[] = [];
      for (let i = 0; i < totalPerClient; i += 1) {
        calls.push(ctxA.tool("create_notebook", { title: `A-${i}`, language: "es" }));
        calls.push(ctxB.tool("create_notebook", { title: `B-${i}`, language: "es" }));
      }
      const results = await Promise.all(calls);
      expect(results.every((r) => !r.isError)).toBe(true);
      const confirmedIds = new Set(results.map((r) => r.data.id));
      expect(confirmedIds.size).toBe(totalPerClient * 2);

      // Las lecturas desde otra instancia ven todas las escrituras confirmadas sin caché vieja.
      const storedNotebooks = await reader.listNotebooks();
      expect(new Set(storedNotebooks.map((n) => n.id))).toEqual(confirmedIds);
      expect(existsSync(`${file}.lock`)).toBe(false);

      // Un bloqueo abandonado por un proceso muerto real se limpia y permite escribir.
      const shortChild = spawn(process.execPath, ["-e", "process.exit(0)"]);
      const deadPid = shortChild.pid!;
      await new Promise<void>((resolve) => shortChild.once("exit", () => resolve()));
      writeFileSync(
        `${file}.lock`,
        JSON.stringify({ pid: deadPid, token: "dead-token", createdAt: Date.now() }),
      );
      const afterDeadLock = await ctxA.tool("create_notebook", { title: "Tras proceso muerto", language: "es" });
      expect(afterDeadLock.isError).toBe(false);
      expect((await reader.listNotebooks()).some((n) => n.id === afterDeadLock.data.id)).toBe(true);

      // Un bloqueo mantenido por un proceso vivo hace fallar con mensaje claro tras el plazo sin escribir nada.
      const liveChild = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
      const livePid = liveChild.pid!;
      try {
        const beforeRaw = readFileSync(file, "utf8");
        writeFileSync(
          `${file}.lock`,
          JSON.stringify({ pid: livePid, token: "live-token", createdAt: Date.now() }),
        );
        const fastTimeoutStore = jsonFileStore(file, { lockTimeoutMs: 120, lockRetryMs: 10 });
        const ctxTimeout = await connect(fastTimeoutStore);
        const blocked = await ctxTimeout.tool("create_notebook", { title: "Bloqueado", language: "es" });
        expect(blocked.isError).toBe(true);
        // Un único mensaje con el archivo de bloqueo, el PID y la salida.
        expect(blocked.data).toContain(`${file}.lock`);
        expect(blocked.data).toContain(`PID ${livePid}`);
        expect(blocked.data).toMatch(/stop the Mnemia servers that use .* and delete/);
        expect(readFileSync(file, "utf8")).toBe(beforeRaw);
        expect(JSON.parse(readFileSync(`${file}.lock`, "utf8"))).toMatchObject({ pid: livePid, token: "live-token" });
        await ctxTimeout.client.close();
      } finally {
        liveChild.kill();
        await new Promise<void>((resolve) => liveChild.once("exit", () => resolve()));
      }

      await Promise.all([ctxA.client.close(), ctxB.client.close()]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("un repaso se admite por la situación actual: archivada solo si se archivó desde activa y es anterior al archivado; restore_ideas devuelve cada idea a su origen", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mnemia-status-"));
    try {
      for (const store of [
        memoryStore(undefined, { now: () => clock }),
        jsonFileStore(join(dir, "store.json"), { now: () => clock }),
      ]) {
        const { tool, client } = await connect(store);
        clock = new Date("2026-12-07T10:00:00.000Z");
        const nb = (await tool("create_notebook", { title: "Física", language: "es" })).data;
        const { ids } = (
          await tool("add_ideas", { notebookId: nb.id, provider: "claude", ideas: [mitocondria, cloroplasto] })
        ).data;
        const [ideaA, ideaB] = ids as [string, string];
        const at = (id: string, ideaId: string, reviewedAt: string) =>
          store.review({ id, ideaId, form: "recall", grade: "good", reviewedAt });

        // Aceptamos A a las 10:30; B sigue en bandeja y no admite repasos.
        clock = new Date("2026-12-07T10:30:00.000Z");
        await tool("accept_ideas", { ideaIds: [ideaA] });
        expect(await at("rev-b-bandeja", ideaB, "2026-12-09T10:00:00.000Z")).toEqual({ ok: false, reason: "not_active", status: "inbox" });

        // El 9 dic a las 11:00 archivamos A (desde active) y B (desde inbox).
        clock = new Date("2026-12-09T11:00:00.000Z");
        await tool("archive_ideas", { ideaIds: [ideaA, ideaB] });
        const listed = (await tool("list_ideas")).data as { id: string; status: string; archivedFrom?: string }[];
        expect(listed.find((i) => i.id === ideaA)).toMatchObject({ status: "archived", archivedFrom: "active" });
        expect(listed.find((i) => i.id === ideaB)).toMatchObject({ status: "archived", archivedFrom: "inbox" });
        expect(await store.getIdea(ideaA)).toMatchObject({ archivedFrom: "active", archivedAt: "2026-12-09T11:00:00.000Z" });

        // Archivada desde activa: entra un repaso anterior al archivado, no uno en el mismo instante ni posterior.
        expect(await at("rev-a-antes", ideaA, "2026-12-09T10:59:59.999Z")).toMatchObject({ ok: true, duplicate: false });
        expect(await at("rev-a-justo", ideaA, "2026-12-09T11:00:00.000Z")).toEqual({ ok: false, reason: "not_active", status: "archived" });
        expect(await at("rev-a-durante", ideaA, "2026-12-09T12:00:00.000Z")).toEqual({ ok: false, reason: "not_active", status: "archived" });
        // Archivada desde la bandeja: nunca, aunque el repaso sea anterior al archivado.
        expect(await at("rev-b-antes", ideaB, "2026-12-09T10:30:00.000Z")).toEqual({ ok: false, reason: "not_active", status: "archived" });
        // Por MCP la fecha la pone el servidor: ahora la idea está archivada.
        clock = new Date("2026-12-09T12:00:00.000Z");
        expect(await tool("record_review", { ideaId: ideaA, form: "recall", grade: "good" })).toEqual({
          isError: true,
          data: `Idea ${ideaA} is archived: it has to be restored before it can be reviewed.`,
        });

        // A las 13:00 restauramos ambas: A vuelve a active, B vuelve a inbox (nunca se aceptó).
        clock = new Date("2026-12-09T13:00:00.000Z");
        const restored = (await tool("restore_ideas", { ideaIds: [ideaA, ideaB] })).data;
        expect(restored).toEqual({
          restored: [ideaA, ideaB],
          status: { [ideaA]: "active", [ideaB]: "inbox" },
        });
        for (const id of [ideaA, ideaB]) {
          const item = await store.getIdea(id);
          expect(item).not.toHaveProperty("archivedFrom");
          expect(item).not.toHaveProperty("archivedAt");
        }
        expect((await store.getIdea(ideaA))?.status).toBe("active");
        expect((await store.getIdea(ideaB))?.status).toBe("inbox");
        expect(await tool("record_review", { ideaId: ideaB, form: "recall", grade: "good" })).toEqual({
          isError: true,
          data: `Idea ${ideaB} is in the inbox: it has to be accepted before it can be reviewed.`,
        });

        // Aceptado a propósito: ya activa, entra un repaso fechado mientras estuvo archivada.
        expect(await at("rev-a-tras-restaurar", ideaA, "2026-12-09T12:00:00.000Z")).toMatchObject({ ok: true, duplicate: false });
        // Lo mismo con B al aceptarla: entra un repaso fechado mientras estaba en la bandeja.
        clock = new Date("2026-12-09T14:00:00.000Z");
        await tool("accept_ideas", { ideaIds: [ideaB] });
        expect(await at("rev-b-tras-aceptar", ideaB, "2026-12-09T10:00:00.000Z")).toMatchObject({ ok: true, duplicate: false });

        // Archivada de nuevo desde activa, B vuelve a active al recuperarla.
        await store.setIdeaStatus([ideaB], "archived", { at: "2026-12-09T15:00:00.000Z" });
        expect(await store.getIdea(ideaB)).toMatchObject({ archivedFrom: "active", archivedAt: "2026-12-09T15:00:00.000Z" });
        expect(await store.restoreIdeas([ideaB, "no-existe", ideaA])).toEqual([{ id: ideaB, status: "active" }]);
        expect((await store.listReviews()).map((r) => r.id)).toEqual(["rev-b-tras-aceptar", "rev-a-antes", "rev-a-tras-restaurar"]);
        await client.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reconcilia la cola de sesión en record_review si una idea se archiva o borra a mitad de sesión (también en cabeza)", async () => {
    const store = memoryStore(undefined, { now: () => clock });
    const { tool } = await connect(store);
    const nb = (await tool("create_notebook", { title: "Cola", language: "es" })).data;
    const mk = (label: string) => ({
      title: `Idea ${label}`,
      rubric: [label],
      topics: [label],
      cards: [{ prompt: `¿${label}?`, answer: label }],
    });
    const { ids } = (
      await tool("add_ideas", { notebookId: nb.id, provider: "claude", ideas: ["A", "B", "C", "D", "E"].map(mk) })
    ).data;
    await tool("accept_ideas", { ideaIds: ids });
    clock = new Date("2026-12-09T09:00:00.000Z");

    const session = (await tool("get_review_session")).data;
    type Row = { ideaId: string; card: { id: string } };
    const [A, B, C, D, E] = session.items as [Row, Row, Row, Row, Row];

    // Se falla A (vuelve tras B, C, D) y se acierta B.
    const afterA = (await tool("record_review", { ideaId: A.ideaId, cardId: A.card.id, grade: "again", queue: session.queue })).data;
    expect(afterA.queue.pending).toEqual([B.ideaId, C.ideaId, D.ideaId, A.ideaId, E.ideaId]);
    const afterB = (await tool("record_review", { ideaId: B.ideaId, cardId: B.card.id, grade: "good", queue: afterA.queue })).data;

    // Se archiva A a mitad de sesión: al contestar C, A sale sola de la cola y la respuesta lo indica.
    await store.setIdeaStatus([A.ideaId], "archived", { at: clock.toISOString() });
    const afterC = (await tool("record_review", { ideaId: C.ideaId, cardId: C.card.id, grade: "good", queue: afterB.queue })).data;
    expect(afterC.removedFromQueue).toEqual([{ ideaId: A.ideaId, reason: "archived" }]);
    expect(afterC.queue.pending).toEqual([D.ideaId, E.ideaId]);

    // Ahora D es la cabeza y se BORRA justo antes de responder:
    await store.deleteIdea(D.ideaId, { at: clock.toISOString() });
    // 1) Intentar responder D (la cabeza desaparecida) no registra ningún repaso y avanza la cola hasta E.
    const reviewsBefore = (await store.listReviews()).length;
    const tryD = (await tool("record_review", { ideaId: D.ideaId, cardId: D.card.id, grade: "good", queue: afterC.queue })).data;
    expect(tryD.recorded).toBe(false);
    expect(tryD.removedFromQueue).toEqual([{ ideaId: D.ideaId, reason: "deleted" }]);
    expect(tryD.nextIdeaId).toBe(E.ideaId);
    expect(tryD.sessionFinished).toBe(false);
    expect((await store.listReviews()).length).toBe(reviewsBefore);

    // 2) También responder directamente E con la cola vieja `[D, E]` funciona reconciliando la cabeza borrada.
    const afterE = (await tool("record_review", { ideaId: E.ideaId, cardId: E.card.id, grade: "good", queue: afterC.queue })).data;
    expect(afterE.removedFromQueue).toEqual([{ ideaId: D.ideaId, reason: "deleted" }]);
    expect(afterE.queue.pending).toEqual([]);
    expect(afterE.nextIdeaId).toBeNull();
    expect(afterE.sessionFinished).toBe(true);
  });

  it("responder una tarjeta puente con bridge: true y again no repite en sesión y termina la sesión", async () => {
    const { tool, client } = await seeded();
    const s0 = (await tool("get_review_session")).data;
    for (let i = 0; i < s0.items.length; i += 1) {
      clock = new Date(`2026-12-08T09:0${i}:00.000Z`);
      await tool("record_review", { ideaId: s0.items[i].ideaId, cardId: s0.items[i].card.id, pace: "light", grade: "easy" });
    }
    clock = new Date("2027-01-15T09:00:00.000Z");
    const later = (await tool("get_review_session", { pace: "light" })).data;
    expect(later.bridge).toBeDefined();

    // La descripción de get_review_session indica bridge: true.
    const { tools } = await client.listTools();
    const sessDesc = tools.find((t) => t.name === "get_review_session")?.description ?? "";
    expect(sessDesc).toMatch(/bridge:\s*true/);

    // Fallar la puente con bridge: true muestra explicación pero NO repite ni pide repeatGap, y termina la sesión.
    const bridgeFail = await tool("record_review", {
      ideaId: later.bridge.ideaId,
      cardId: later.bridge.card.id,
      pace: "deep",
      grade: "again",
      bridge: true,
    });
    expect(bridgeFail.isError).toBe(false);
    expect(bridgeFail.data.feedback).toEqual({ repeatInSession: false, askWhy: false });
    expect(bridgeFail.data.repeatGap).toBeUndefined();
    expect(bridgeFail.data.sessionFinished).toBe(true);
    expect(bridgeFail.data.nextIdeaId).toBeNull();

    // Con cola pendiente sin terminar, bridge: true se rechaza.
    const badBridge = await tool("record_review", {
      ideaId: later.bridge.ideaId,
      cardId: later.bridge.card.id,
      pace: "deep",
      grade: "good",
      bridge: true,
      queue: later.queue,
    });
    expect(badBridge.isError).toBe(true);
  });

  it("un reintento idéntico no guarda nada, devuelve duplicate: true con el reviewedAt original y calcula el feedback con el estado actual", async () => {
    const { tool, ids, store } = await seeded();
    const first = (await tool("record_review", { reviewId: "retry-a", ideaId: ids[0], form: "recall", grade: "again" })).data;
    expect(first.feedback.askWhy).toBe(false);
    expect(first.duplicate).toBeUndefined();

    clock = new Date("2026-12-08T09:05:00.000Z");
    const second = (await tool("record_review", { reviewId: "fail-b", ideaId: ids[0], form: "recall", grade: "again" })).data;
    expect(second.feedback.askWhy).toBe(true);
    const stateBefore = (await store.getIdea(ids[0]!))!.state;
    const reviewsBefore = await store.listReviews();

    // Repetir la primera llamada no guarda nada; su feedback ya cuenta los dos fallos de la idea.
    clock = new Date("2026-12-08T09:10:00.000Z");
    const retryFirst = (await tool("record_review", { reviewId: "retry-a", ideaId: ids[0], form: "recall", grade: "again" })).data;
    expect(retryFirst).toMatchObject({ duplicate: true, reviewId: "retry-a", reviewedAt: first.reviewedAt, nextDue: stateBefore.due });
    expect(retryFirst.feedback.askWhy).toBe(true);
    expect(await store.listReviews()).toEqual(reviewsBefore);
    expect((await store.getIdea(ids[0]!))!.state).toEqual(stateBefore);
  });

  it("add_cards respeta el tope único de 50 tarjetas por idea", async () => {
    const { tool, notebook, store } = await seeded();
    const added = (
      await tool("add_ideas", {
        notebookId: notebook.id,
        provider: "claude",
        ideas: [
          {
            title: "Tope de tarjetas",
            rubric: ["r"],
            cards: Array.from({ length: 45 }, (_, i) => ({ prompt: `¿P${i}?`, answer: "R" })),
          },
        ],
        warningsReviewed: true,
      })
    ).data;
    const ideaId = added.ids[0] as string;
    const saved = await store.getIdea(ideaId);
    expect(saved?.idea.cards).toHaveLength(45);

    // Intentar pasar de 50 con add_cards falla sin modificar la idea.
    const tooMany = await tool("add_cards", {
      ideaId,
      cards: Array.from({ length: 6 }, (_, i) => ({ prompt: `¿Extra ${i}?`, answer: "R" })),
    });
    expect(tooMany.isError).toBe(true);
    expect((await store.getIdea(ideaId))?.idea.cards).toHaveLength(45);

    // Llegar exactamente a MAX_CARDS_PER_IDEA (50) sí funciona.
    const exact = await tool("add_cards", {
      ideaId,
      cards: Array.from({ length: MAX_CARDS_PER_IDEA - 45 }, (_, i) => ({ prompt: `¿Justa ${i}?`, answer: "R" })),
    });
    expect(exact.isError).toBe(false);
    expect(exact.data.cards).toBe(MAX_CARDS_PER_IDEA);
  });

  it("record_review no recuerda rechazos: tras aceptar, restaurar o llegar la fecha el reintento entra", async () => {
    const store = memoryStore(undefined, { now: () => clock });
    await store.updateSettings({ timeZone: "Europe/Madrid" });
    const { tool } = await connect(store);
    const nb = (await tool("create_notebook", { title: "Historia", language: "es" })).data;
    const { ids } = (await tool("add_ideas", { notebookId: nb.id, provider: "claude", ideas: [mitocondria] })).data;
    const ideaId = ids[0] as string;

    // 1) En bandeja: falla con reviewId explícito; tras aceptar y llegar la fecha, el mismo reviewId sí entra.
    clock = new Date("2026-12-07T22:00:00.000Z");
    const whileInbox = await tool("record_review", {
      reviewId: "rej-mcp-inbox",
      ideaId,
      form: "recall",
      grade: "good",
    });
    expect(whileInbox.isError).toBe(true);
    expect(whileInbox.data).toMatch(/is in the inbox/i);

    await tool("accept_ideas", { ideaIds: [ideaId] });

    // 2) Antes de la primera fecha admisible (23:00Z): falla con too_early.
    const early = await tool("record_review", {
      reviewId: "rej-mcp-early",
      ideaId,
      form: "recall",
      grade: "good",
    });
    expect(early.isError).toBe(true);
    expect(early.data).toMatch(/first review is from .* on/i);

    // Al día siguiente, reenviar exactamente la misma llamada con el mismo reviewId SÍ se aplica.
    clock = new Date("2026-12-08T10:00:00.000Z");
    const afterReady = await tool("record_review", {
      reviewId: "rej-mcp-early",
      ideaId,
      form: "recall",
      grade: "good",
    });
    expect(afterReady.isError).toBe(false);

    // 3) Archivada: falla; tras restaurar, el mismo reviewId SÍ entra.
    await tool("archive_ideas", { ideaIds: [ideaId] });
    const whileArchived = await tool("record_review", {
      reviewId: "rej-mcp-arch",
      ideaId,
      form: "recall",
      grade: "good",
    });
    expect(whileArchived.isError).toBe(true);
    expect(whileArchived.data).toMatch(/is archived/i);

    await tool("restore_ideas", { ideaIds: [ideaId] });
    const afterRestore = await tool("record_review", {
      reviewId: "rej-mcp-arch",
      ideaId,
      form: "recall",
      grade: "good",
    });
    expect(afterRestore.isError).toBe(false);
    expect(await store.listReviews()).toHaveLength(2);

    // 4) Un rechazo previo recordado en el almacén (p. ej. desde otra entrada) no bloquea record_review en MCP.
    clock = new Date("2026-12-08T11:00:00.000Z");
    await tool("archive_ideas", { ideaIds: [ideaId] });
    const cachedRejection = await store.review({
      id: "rej-shared-id",
      ideaId,
      form: "recall",
      grade: "good",
      reviewedAt: clock.toISOString(),
    });
    expect(cachedRejection).toMatchObject({ ok: false, reason: "not_active", status: "archived" });
    await tool("restore_ideas", { ideaIds: [ideaId] });
    const mcpAfterRestore = await tool("record_review", {
      reviewId: "rej-shared-id",
      ideaId,
      form: "recall",
      grade: "good",
    });
    expect(mcpAfterRestore.isError).toBe(false);
  });

  it("procesos reales sobre jsonFileStore: no roba bloqueos vivos pausados, comprueba propiedad antes del rename, retira el de un propietario muerto, no pierde escrituras en paralelo y avisa en JSON corrupto", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mnemia-multiproc-"));
    const storeUrl = new URL("./store.ts", import.meta.url).href;
    const runChild = (script: string, args: string[] = []) =>
      spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, ...args], {
        stdio: ["ignore", "pipe", "pipe"],
      });
    const waitOutput = (child: ReturnType<typeof spawn>) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
        let stdout = "";
        let stderr = "";
        child.stdout?.on("data", (c) => {
          stdout += String(c);
        });
        child.stderr?.on("data", (c) => {
          stderr += String(c);
        });
        child.once("exit", (code) => resolve({ code, stdout, stderr }));
      });
    const waitForLine = (child: ReturnType<typeof spawn>, marker: string) =>
      new Promise<void>((resolve, reject) => {
        let buf = "";
        const onData = (c: Buffer) => {
          buf += String(c);
          if (buf.includes(marker)) {
            child.stdout?.off("data", onData);
            resolve();
          }
        };
        child.stdout?.on("data", onData);
        child.once("exit", (code) => reject(new Error(`Hijo terminó antes de '${marker}' (code=${code})`)));
      });

    try {
      const file = join(dir, "store.json");
      const baseStore = jsonFileStore(file);
      const nb = { id: "nb-1", title: "Base", language: "es", createdAt: "2026-12-07T09:00:00.000Z" };
      await baseStore.createNotebook(nb);
      await baseStore.addIdeas([
        {
          idea: {
            id: "idea-1",
            notebookId: "nb-1",
            title: "Original",
            rubric: ["r"],
            topics: [],
            links: [],
            cards: [{ id: "c1", form: "recall", prompt: "¿?", media: [] }],
            createdAt: "2026-12-07T09:00:00.000Z",
          },
          status: "active",
        },
      ]);

      // El hijo toma el bloqueo, avisa con LOCKED y espera (síncrono, dentro del bloqueo) a que exista goFile.
      const holdScript = `
        import { existsSync } from "node:fs";
        import { jsonFileStore } from ${JSON.stringify(storeUrl)};
        const [file, newTitle, goFile] = process.argv.slice(1);
        const store = jsonFileStore(file, { lockTimeoutMs: 5000 });
        await store.updateIdeas(["idea-1"], (found) => {
          const idea = found.get("idea-1");
          process.stdout.write("LOCKED\\n");
          while (!existsSync(goFile)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
          return { save: new Map([["idea-1", { ...idea, title: newTitle }]]), result: true };
        });
        process.stdout.write("DONE\\n");
      `;
      const contenderScript = `
        import { jsonFileStore } from ${JSON.stringify(storeUrl)};
        const file = process.argv[1];
        const store = jsonFileStore(file, { lockTimeoutMs: 180, lockRetryMs: 10 });
        try {
          await store.createNotebook({ id: "nb-contender", title: "No debe entrar", language: "es", createdAt: "2026-12-07T09:01:00.000Z" });
          process.exit(0);
        } catch (err) {
          process.stderr.write(err.message);
          process.exit(2);
        }
      `;

      // 1) Propietario vivo pausado (SIGSTOP): el otro proceso agota el plazo sin robarle el bloqueo
      //    y, al reanudarse, el propietario confirma su escritura.
      const go1 = join(dir, "go-1");
      const holder = runChild(holdScript, [file, "Escrito tras pausa", go1]);
      await waitForLine(holder, "LOCKED");
      holder.kill("SIGSTOP");
      try {
        // El bloqueo ya está escrito entero cuando aparece: PID, token y fecha de creación.
        const lock = JSON.parse(readFileSync(`${file}.lock`, "utf8"));
        expect(Object.keys(lock).sort()).toEqual(["createdAt", "pid", "token"]);
        expect(lock.pid).toBe(holder.pid);
        const contenderRes = await waitOutput(runChild(contenderScript, [file]));
        expect(contenderRes.code).toBe(2);
        // `toContain`: las primeras versiones de Node 22 avisan antes de que ejecutan TypeScript.
        expect(contenderRes.stderr).toContain(
          `Could not get the lock ${file}.lock in 180 ms: the process with PID ${holder.pid} holds it and is still alive. ` +
            `If no Mnemia server is writing (or that PID now belongs to another program), stop the Mnemia servers that use ${file} and delete ${file}.lock.`,
        );
      } finally {
        holder.kill("SIGCONT");
        writeFileSync(go1, "");
      }
      const holderRes = await waitOutput(holder);
      expect(holderRes.code).toBe(0);
      expect((await baseStore.getIdea("idea-1"))?.idea.title).toBe("Escrito tras pausa");
      expect((await baseStore.listNotebooks()).some((n) => n.id === "nb-contender")).toBe(false);
      unlinkSync(go1);

      // 2) Comprobación de propiedad antes del rename: si alguien borra a mano .lock y otro proceso escribe mientras
      //    el primero está pausado, al reanudarse el primero ve que perdió el bloqueo, borra su .tmp y NO pisa al segundo.
      const go2 = join(dir, "go-2");
      const fenced = runChild(holdScript, [file, "Intento obsoleto", go2]);
      await waitForLine(fenced, "LOCKED");
      fenced.kill("SIGSTOP");
      try {
        unlinkSync(`${file}.lock`);
        const winnerScript = `
          import { jsonFileStore } from ${JSON.stringify(storeUrl)};
          const file = process.argv[1];
          const store = jsonFileStore(file);
          await store.updateIdeas(["idea-1"], (found) => {
            const idea = found.get("idea-1");
            return { save: new Map([["idea-1", { ...idea, title: "Ganador real" }]]), result: true };
          });
        `;
        const winnerRes = await waitOutput(runChild(winnerScript, [file]));
        expect(winnerRes.code).toBe(0);
        expect((await baseStore.getIdea("idea-1"))?.idea.title).toBe("Ganador real");
      } finally {
        fenced.kill("SIGCONT");
        writeFileSync(go2, "");
      }
      const fencedRes = await waitOutput(fenced);
      expect(fencedRes.code).not.toBe(0);
      expect(fencedRes.stderr).toContain(`The lock ${file}.lock was lost before saving: ${file} was not overwritten.`);
      expect((await baseStore.getIdea("idea-1"))?.idea.title).toBe("Ganador real");
      expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
      unlinkSync(go2);

      // 3) Propietario muerto (SIGKILL con el bloqueo tomado) y un .tmp huérfano suyo: la siguiente escritura
      //    retira el bloqueo, limpia el temporal y lo que el muerto no confirmó no aparece.
      const doomed = runChild(holdScript, [file, "Nunca confirmado", join(dir, "go-never")]);
      await waitForLine(doomed, "LOCKED");
      const deadPid = doomed.pid!;
      doomed.kill("SIGKILL");
      await waitOutput(doomed);
      expect(JSON.parse(readFileSync(`${file}.lock`, "utf8")).pid).toBe(deadPid);
      const orphanTmp = `${file}.${deadPid}.orphan-uuid.tmp`;
      writeFileSync(orphanTmp, '{"partial": true');
      await baseStore.createNotebook({
        id: "nb-after-crash",
        title: "Tras caída",
        language: "es",
        createdAt: "2026-12-07T09:05:00.000Z",
      });
      expect(existsSync(orphanTmp)).toBe(false);
      expect(existsSync(`${file}.lock`)).toBe(false);
      expect((await baseStore.getIdea("idea-1"))?.idea.title).toBe("Ganador real");
      expect((await baseStore.listNotebooks()).some((n) => n.id === "nb-after-crash")).toBe(true);

      // 4) Tres procesos reales escribiendo en paralelo sobre el mismo archivo no pierden ninguna escritura ni dejan basura.
      const stressScript = `
        import { jsonFileStore } from ${JSON.stringify(storeUrl)};
        const file = process.argv[1];
        const worker = process.argv[2];
        const count = Number(process.argv[3]);
        const store = jsonFileStore(file, { lockTimeoutMs: 15000 });
        for (let i = 0; i < count; i += 1) {
          await store.createNotebook({
            id: "w-" + worker + "-" + i,
            title: "W" + worker + "-" + i,
            language: "es",
            createdAt: "2026-12-07T10:00:00.000Z",
          });
        }
      `;
      const workers = [0, 1, 2].map((w) => waitOutput(runChild(stressScript, [file, String(w), "8"])));
      const workerResults = await Promise.all(workers);
      for (const res of workerResults) expect(res.code).toBe(0);
      const allNbIds = new Set((await baseStore.listNotebooks()).map((n) => n.id));
      for (let w = 0; w < 3; w += 1) {
        for (let i = 0; i < 8; i += 1) {
          expect(allNbIds.has(`w-${w}-${i}`)).toBe(true);
        }
      }
      expect(readdirSync(dir)).toEqual(["store.json"]);

      // 5) Archivo vacío o JSON truncado: error claro nombrando la ruta del archivo.
      const emptyFile = join(dir, "empty.json");
      writeFileSync(emptyFile, "   \n");
      await expect(jsonFileStore(emptyFile).listNotebooks()).rejects.toThrow(new RegExp(`${emptyFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*is empty`, "i"));
      const corruptFile = join(dir, "corrupt.json");
      writeFileSync(corruptFile, '{"version": 7, "notebooks": [');
      await expect(jsonFileStore(corruptFile).listNotebooks()).rejects.toThrow(
        new RegExp(`${corruptFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*(?:truncated|valid JSON)`, "i"),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // Arranca varios procesos de Node: en una máquina lenta tarda más que los 5 s por defecto.
  }, 30_000);

  it("record_review rechaza bridge: true con pace: light, reconcilia la cola en una sola lectura y valida Id en todas las herramientas", async () => {
    const base = memoryStore(undefined, { now: () => clock });
    await base.updateSettings({ timeZone: "Europe/Madrid" });
    let listIdeasCalls = 0;
    let getIdeaCalls = 0;
    let getIdeaStatusesCalls = 0;
    const spied: Store = {
      ...base,
      listIdeas: async (nbId) => {
        listIdeasCalls += 1;
        return base.listIdeas(nbId);
      },
      getIdea: async (id) => {
        getIdeaCalls += 1;
        return base.getIdea(id);
      },
      getIdeaStatuses: async (ids) => {
        getIdeaStatusesCalls += 1;
        return base.getIdeaStatuses!(ids);
      },
    };
    const { tool } = await connect(spied);
    const nb = (await tool("create_notebook", { title: "Química", language: "es" })).data;
    const batch = Array.from({ length: 12 }, (_, i) => ({
      title: `Idea ${i}`,
      rubric: [`Punto ${i}`],
      cards: [
        { prompt: `¿P${i}?`, answer: `R${i}` },
        { form: "explain" as const, prompt: `¿Por qué ${i}?` },
      ],
    }));
    const { ids } = (await tool("add_ideas", { notebookId: nb.id, provider: "claude", ideas: batch, warningsReviewed: true })).data;
    await tool("accept_ideas", { ideaIds: ids });
    clock = new Date("2026-12-08T10:00:00.000Z");

    // bridge: true + pace: "light" falla sin registrar nada.
    const badBridge = await tool("record_review", {
      ideaId: ids[0],
      form: "explain",
      pace: "light",
      grade: "good",
      bridge: true,
    });
    expect(badBridge.isError).toBe(true);
    expect(badBridge.data).toMatch(/always uses the deep pace/i);
    expect(await base.listReviews()).toHaveLength(0);

    // Con una cola de 10 ideas pendientes (tope de nuevas por sesión), record_review reconcilia en una única lectura getIdeaStatuses(), sin listIdeas() ni getIdea().
    const session = (await tool("get_review_session", { pace: "light" })).data;
    expect(session.queue.pending).toHaveLength(10);
    listIdeasCalls = 0;
    getIdeaCalls = 0;
    getIdeaStatusesCalls = 0;
    const rev = await tool("record_review", {
      ideaId: session.items[0].ideaId,
      cardId: session.items[0].card.id,
      pace: "light",
      grade: "again",
      queue: session.queue,
    });
    expect(rev.isError).toBe(false);
    expect(getIdeaStatusesCalls).toBe(1);
    expect(listIdeasCalls).toBe(0);
    expect(getIdeaCalls).toBe(0);

    // Sustitutos UTF-16 sueltos e ids de más de 200 caracteres se rechazan en los límites MCP.
    const tooLong = "x".repeat(MAX_ID_LENGTH + 1);
    for (const badId of ["\ud800", "\ud801", tooLong]) {
      expect((await tool("add_ideas", { notebookId: badId, provider: "claude", ideas: [mitocondria] })).isError).toBe(
        true,
      );
      expect((await tool("add_cards", { ideaId: badId, cards: [{ prompt: "¿?", answer: "R" }] })).isError).toBe(true);
      expect(
        (await tool("link_ideas", { links: [{ from: badId, to: ids[0], type: "related" }] })).isError,
      ).toBe(true);
      expect((await tool("record_review", { ideaId: badId, form: "recall", grade: "good" })).isError).toBe(true);
    }
  });

  it("updatedAt crece estrictamente en el mismo milisegundo y con reloj atrasado (también en propuestas de bandeja), y el feedback de un reintento cuenta los repasos que entraron después", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mnemia-mono-"));
    try {
      for (const store of [
        memoryStore(undefined, { now: () => clock }),
        jsonFileStore(join(dir, "store.json"), { now: () => clock }),
      ]) {
        const { tool, client } = await connect(store);
        clock = new Date("2026-12-07T10:00:00.000Z");
        const nb = (await tool("create_notebook", { title: "Física", language: "es" })).data;
        const { ids } = (
          await tool("add_ideas", { notebookId: nb.id, provider: "claude", ideas: [mitocondria, cloroplasto] })
        ).data;
        const [a, b] = ids as [string, string];

        // Propuestas en bandeja: add_cards, link_ideas y poda al borrar avanzan updatedAt estrictamente aunque el reloj no avance o retroceda.
        expect((await store.getIdea(a))?.idea.updatedAt).toBeUndefined();
        await tool("add_cards", { ideaId: a, cards: [{ form: "apply", prompt: "¿Aplicación 1?", answer: "R" }] });
        const u1 = (await store.getIdea(a))!.idea.updatedAt!;
        expect(new Date(u1).getTime()).toBeGreaterThan(new Date("2026-12-07T10:00:00.000Z").getTime());

        // Mismo milisegundo: segundo add_cards sube +1 ms.
        await tool("add_cards", { ideaId: a, cards: [{ form: "apply", prompt: "¿Aplicación 2?", answer: "R" }] });
        const u2 = (await store.getIdea(a))!.idea.updatedAt!;
        expect(new Date(u2).getTime()).toBeGreaterThan(new Date(u1).getTime());

        // Reloj retrocede: link_ideas simétrico avanza updatedAt en ambas propuestas de bandeja.
        clock = new Date("2026-12-07T09:00:00.000Z");
        await tool("link_ideas", { links: [{ from: a, to: b, type: "contrast" }] });
        const u3 = (await store.getIdea(a))!.idea.updatedAt!;
        const ub1 = (await store.getIdea(b))!.idea.updatedAt!;
        expect(new Date(u3).getTime()).toBeGreaterThan(new Date(u2).getTime());
        expect(new Date(ub1).getTime()).toBeGreaterThan(new Date("2026-12-07T10:00:00.000Z").getTime());

        // Borrar b poda el enlace en a y vuelve a subir updatedAt de a incluso con reloj atrasado.
        await store.deleteIdea(b, { at: "2026-12-07T09:00:00.000Z" });
        const u4 = (await store.getIdea(a))!.idea.updatedAt!;
        expect(new Date(u4).getTime()).toBeGreaterThan(new Date(u3).getTime());

        // Aceptar, archivar, restaurar y repasar NO cambian updatedAt.
        clock = new Date("2026-12-09T09:00:00.000Z");
        await tool("accept_ideas", { ideaIds: [a] });
        expect((await store.getIdea(a))!.idea.updatedAt).toBe(u4);
        await tool("archive_ideas", { ideaIds: [a] });
        expect((await store.getIdea(a))!.idea.updatedAt).toBe(u4);
        await tool("restore_ideas", { ideaIds: [a] });
        expect((await store.getIdea(a))!.idea.updatedAt).toBe(u4);

        // Primer repaso fallado a las 10:00 → failures = 1 (askWhy: false).
        clock = new Date("2026-12-09T10:00:00.000Z");
        const first = (await tool("record_review", { reviewId: "r-orig", ideaId: a, form: "recall", grade: "again" })).data;
        expect(first.feedback.askWhy).toBe(false);
        expect((await store.getIdea(a))!.idea.updatedAt).toBe(u4);

        // Llega tarde un repaso `again` fechado ANTES (09:30) que r-orig (10:00).
        const lateEarlier = await store.review({
          id: "r-earlier",
          ideaId: a,
          form: "recall",
          grade: "again",
          reviewedAt: "2026-12-09T09:30:00.000Z",
        });
        expect(lateEarlier.ok).toBe(true);

        // Reintentar r-orig no guarda nada y calcula el feedback con el estado actual: ya cuenta r-earlier.
        const retry = (await tool("record_review", { reviewId: "r-orig", ideaId: a, form: "recall", grade: "again" })).data;
        expect(retry).toMatchObject({ duplicate: true, reviewedAt: first.reviewedAt });
        expect(retry.feedback.askWhy).toBe(true);
        expect((await store.listReviews()).map((r) => r.id)).toEqual(["r-earlier", "r-orig"]);

        expect(nextUpdatedAt({ createdAt: "2026-12-07T10:00:00.000Z", updatedAt: "2026-12-07T10:00:00.005Z" }, new Date("2026-12-07T09:00:00.000Z"))).toBe(
          "2026-12-07T10:00:00.006Z",
        );
        await client.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("una idea borrada no admite repasos, estuviera en la bandeja o activa", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mnemia-del-rej-"));
    try {
      for (const store of [
        memoryStore(undefined, { now: () => clock }),
        jsonFileStore(join(dir, "store.json"), { now: () => clock }),
      ]) {
        clock = new Date("2026-12-07T10:00:00.000Z");
        await store.createNotebook({ id: "nb", title: "Bio", language: "es", createdAt: clock.toISOString() });
        const mk = (id: string, createdAt: string) => ({
          id,
          notebookId: "nb",
          title: id,
          rubric: ["r"],
          topics: [],
          links: [],
          cards: [{ id: `${id}-c1`, form: "recall" as const, prompt: "¿?", media: [] }],
          createdAt,
        });

        // De una idea borrada (estuviera en la bandeja o activa) no se valida nada más: siempre not_found.
        await store.addIdeas([
          { idea: mk("inbox-del", "2026-12-07T10:00:00.000Z"), status: "inbox", deferFirstReview: true },
          { idea: mk("active-del", "2026-12-07T10:00:00.000Z"), status: "active", deferFirstReview: true },
        ]);
        await store.deleteIdea("inbox-del", { at: "2026-12-09T12:00:00.000Z" });
        await store.deleteIdea("active-del", { at: "2026-12-09T12:00:00.000Z" });
        for (const [id, ideaId, reviewedAt] of [
          ["r-del-before", "inbox-del", "2026-12-07T09:00:00.000Z"],
          ["r-del-inbox", "inbox-del", "2026-12-08T12:00:00.000Z"],
          ["r-del-early", "active-del", "2026-12-07T15:00:00.000Z"],
          ["r-del-valid", "active-del", "2026-12-09T10:00:00.000Z"],
        ] as const) {
          expect(await store.review({ id, ideaId, form: "recall", grade: "good", reviewedAt })).toEqual({ ok: false, reason: "not_found" });
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retira bloqueos con el propio PID anteriores al arranque o inválidos, espera a otro hilo del mismo proceso, retira sin testigos y avisa sin enlaces duros", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mnemia-lock-recovery-"));
    try {
      const file = join(dir, "store.json");
      const lockPath = `${file}.lock`;
      const store = jsonFileStore(file, { lockTimeoutMs: 500, lockRetryMs: 10 });
      const notebook = (id: string) => ({ id, title: id, language: "es", createdAt: "2026-12-07T10:00:00.000Z" });

      // 1) Bloqueo con el PID de este proceso creado antes de que este proceso arrancara (PID reutilizado) → se retira solo.
      const beforeThisProcess = Date.now() - process.uptime() * 1000 - 1_000;
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "orphan-self-pid", createdAt: beforeThisProcess }));
      await store.createNotebook(notebook("nb-self"));
      expect((await store.listNotebooks()).map((n) => n.id)).toContain("nb-self");
      expect(existsSync(lockPath)).toBe(false);

      // 2) Con el PID de este proceso pero creado después de su arranque es de otro hilo o de otra copia del
      //    almacén: está vivo, no se roba; se espera a que lo suelte y, si no lo suelta, falla con el mensaje de siempre.
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "otro-hilo", createdAt: Date.now() }));
      await expect(store.createNotebook(notebook("nb-hilo"))).rejects.toThrow(
        `Could not get the lock ${lockPath} in 500 ms: the process with PID ${process.pid} holds it and is still alive.`,
      );
      expect(JSON.parse(readFileSync(lockPath, "utf8")).token).toBe("otro-hilo");
      expect((await store.listNotebooks()).map((n) => n.id)).not.toContain("nb-hilo");
      const released = setTimeout(() => rmSync(lockPath), 50);
      await store.createNotebook(notebook("nb-hilo"));
      clearTimeout(released);
      expect((await store.listNotebooks()).map((n) => n.id)).toContain("nb-hilo");

      // 3) Bloqueo con contenido inválido (`{}` o texto sin JSON) → se trata como abandonado y se retira enseguida.
      for (const [id, raw] of [["nb-empty-obj", "{}"], ["nb-basura", "basura"]] as const) {
        writeFileSync(lockPath, raw);
        await store.createNotebook(notebook(id));
        expect((await store.listNotebooks()).map((n) => n.id)).toContain(id);
      }

      // 4) Retirada sin testigos: aparta el bloqueo con rename y solo lo borra si es el que vio abandonado;
      //    si entre medias lo tomó otro, se lo devuelve. No deja nombres temporales.
      const dead = { pid: 2_147_483_646, token: "muerto", createdAt: Date.now() };
      const alive = JSON.stringify({ pid: process.pid, token: "vivo", createdAt: Date.now() });
      writeFileSync(lockPath, JSON.stringify(dead));
      await reapLock(lockPath, { raw: JSON.stringify(dead), meta: dead });
      expect(existsSync(lockPath)).toBe(false);
      writeFileSync(lockPath, alive);
      await reapLock(lockPath, { raw: JSON.stringify(dead), meta: dead });
      expect(readFileSync(lockPath, "utf8")).toBe(alive);
      writeFileSync(lockPath, "basura");
      await reapLock(lockPath, { raw: "basura" });
      expect(existsSync(lockPath)).toBe(false);
      writeFileSync(lockPath, "{}");
      await reapLock(lockPath, { raw: "basura" });
      expect(readFileSync(lockPath, "utf8")).toBe("{}");
      rmSync(lockPath);
      await reapLock(lockPath, { raw: "basura" }); // ya no está: no falla
      expect(readdirSync(dir).sort()).toEqual(["store.json"]);

      // 5) Sistema de archivos sin enlaces duros (exFAT / FAT: EPERM / ENOTSUP) → error claro en español.
      for (const code of ["EPERM", "ENOTSUP"] as const) {
        const fakeLink = async () => {
          const err = new Error("not supported") as NodeJS.ErrnoException;
          err.code = code;
          throw err;
        };
        await expect(linkLockFile(`${file}.cand`, lockPath, fakeLink)).rejects.toThrow(/hard links.*exFAT or FAT/i);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bandeja por MCP expone updatedAt y protege accept_ideas/archive_ideas con expectedUpdatedAt y expectedStatus, y el feedback de reintentar una puente sale del bridge de la llamada", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mnemia-mcp-inbox-bridge-"));
    try {
      for (const store of [
        memoryStore(undefined, { now: () => clock }),
        jsonFileStore(join(dir, "store.json"), { now: () => clock }),
      ]) {
        const { tool, client } = await connect(store);
        clock = new Date("2026-12-07T10:00:00.000Z");
        const nb = (await tool("create_notebook", { title: "Historia", language: "es" })).data;
        const { ids } = (
          await tool("add_ideas", {
            notebookId: nb.id,
            provider: "claude",
            ideas: [mitocondria, cloroplasto],
          })
        ).data as { ids: [string, string] };
        const [a, b] = ids;

        // list_inbox devuelve updatedAt: null en propuestas nuevas.
        const inbox1 = (await tool("list_inbox")).data;
        expect(inbox1.ideas.find((i: { id: string }) => i.id === a)?.updatedAt).toBeNull();
        expect(inbox1.ideas.find((i: { id: string }) => i.id === b)?.updatedAt).toBeNull();

        // Mapa incompleto en accept_ideas o archive_ideas falla sin cambiar nada.
        const incompleteAccept = await tool("accept_ideas", {
          ideaIds: [a, b],
          expectedUpdatedAt: { [a]: null },
        });
        expect(incompleteAccept.isError).toBe(true);
        expect((await store.getIdea(a))?.status).toBe("inbox");
        expect((await store.getIdea(b))?.status).toBe("inbox");

        // Otra sesión modifica `a` añadiendo una tarjeta: accept_ideas con versiones vistas acepta `b` y deja `a` en stale.
        await tool("add_cards", { ideaId: a, cards: [{ form: "apply", prompt: "¿Caso?", answer: "R" }] });
        const acc = (
          await tool("accept_ideas", {
            ideaIds: [a, b],
            expectedUpdatedAt: { [a]: null, [b]: null },
          })
        ).data;
        expect(acc).toEqual({ accepted: [b], stale: [a] });
        expect((await store.getIdea(a))?.status).toBe("inbox");
        expect((await store.getIdea(b))?.status).toBe("active");

        // `list_inbox` ya enseña la nueva `updatedAt` de `a`.
        const inbox2 = (await tool("list_inbox")).data;
        const freshA = inbox2.ideas.find((i: { id: string }) => i.id === a);
        expect(typeof freshA.updatedAt).toBe("string");

        // Intentar archivar `b` pensando que seguía en bandeja (expectedStatus: "inbox", aunque updatedAt siga siendo null) lo devuelve en stale sin archivarlo.
        const archStaleStatus = (
          await tool("archive_ideas", {
            ideaIds: [b],
            expectedUpdatedAt: { [b]: null },
            expectedStatus: "inbox",
          })
        ).data;
        expect(archStaleStatus).toEqual({ archived: [], stale: [b] });
        expect((await store.getIdea(b))?.status).toBe("active");

        // Archivar `a` con su versión fresca y expectedStatus: "inbox" sí la archiva.
        const archFresh = (
          await tool("archive_ideas", {
            ideaIds: [a],
            expectedUpdatedAt: { [a]: freshA.updatedAt },
            expectedStatus: "inbox",
          })
        ).data;
        expect(archFresh).toEqual({ archived: [a], stale: [] });
        expect((await store.getIdea(a))?.status).toBe("archived");

        // El feedback de un reintento de la tarjeta puente sale del `bridge` de esa llamada.
        clock = new Date("2026-12-09T10:00:00.000Z");
        const bridgeCall = { reviewId: "bridge-retry-id", ideaId: b, form: "explain", pace: "deep", grade: "again" };
        const firstBridge = (await tool("record_review", { ...bridgeCall, bridge: true })).data;
        expect(firstBridge.feedback.repeatInSession).toBe(false);
        expect(firstBridge.sessionFinished).toBe(true);

        const retryWithBridge = (await tool("record_review", { ...bridgeCall, bridge: true })).data;
        expect(retryWithBridge).toMatchObject({ duplicate: true, reviewedAt: firstBridge.reviewedAt, nextIdeaId: null, sessionFinished: true });
        expect(retryWithBridge.feedback.repeatInSession).toBe(false);

        const retryWithoutBridge = (await tool("record_review", bridgeCall)).data;
        expect(retryWithoutBridge).toMatchObject({ duplicate: true, reviewedAt: firstBridge.reviewedAt });
        expect(retryWithoutBridge.feedback.repeatInSession).toBe(true);
        expect(retryWithoutBridge.sessionFinished).toBeUndefined();
        expect((await store.listReviews()).filter((r) => r.id === "bridge-retry-id")).toHaveLength(1);

        await client.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("list_ideas y list_inbox filtran por query (sin distinguir mayúsculas) y paginan con limit y offset", async () => {
    const base = memoryStore(undefined, { now: () => clock });
    let listInboxCalls = 0;
    let getIdeasCalls = 0;
    let hasReviewCalls = 0;
    const spied: Store = {
      ...base,
      listInboxIdeas: async (nbId) => {
        listInboxCalls += 1;
        return base.listInboxIdeas!(nbId);
      },
      getIdeas: async (ids) => {
        getIdeasCalls += 1;
        return base.getIdeas!(ids);
      },
      hasReview: async (id) => {
        hasReviewCalls += 1;
        return base.hasReview!(id);
      },
    };
    const { tool, client } = await connect(spied);
    const nb = (await tool("create_notebook", { title: "Biología", language: "es" })).data as { id: string };
    const idea1 = {
      title: "La mitocondria sintetiza energía celular",
      rubric: ["Cadena de transporte de electrones"],
      topics: ["metabolismo"],
      cards: [{ prompt: "¿Qué molécula produce?", answer: "ATP" }],
    };
    const idea2 = {
      title: "El cloroplasto realiza la fotosíntesis",
      rubric: ["Convierte luz solar en glucosa"],
      topics: ["botánica"],
      cards: [{ prompt: "¿Qué pigmento captura la luz?", answer: "Clorofila" }],
    };
    const idea3 = {
      title: "El ribosoma traduce ARN mensajero",
      rubric: ["Ensambla cadenas polipeptídicas"],
      topics: ["genética"],
      cards: [{ prompt: "¿Dónde ocurre la síntesis proteica?", answer: "En el ribosoma" }],
    };

    clock = new Date("2026-12-07T09:00:00.000Z");
    const [id1] = (await tool("add_ideas", { notebookId: nb.id, provider: "claude", ideas: [idea1], warningsReviewed: true })).data.ids as string[];
    clock = new Date("2026-12-07T09:01:00.000Z");
    const [id2] = (await tool("add_ideas", { notebookId: nb.id, provider: "claude", ideas: [idea2], warningsReviewed: true })).data.ids as string[];
    clock = new Date("2026-12-07T09:02:00.000Z");
    const [id3] = (await tool("add_ideas", { notebookId: nb.id, provider: "claude", ideas: [idea3], warningsReviewed: true })).data.ids as string[];

    // list_inbox usa el atajo listInboxIdeas y pagina con total y hasMore.
    listInboxCalls = 0;
    const page1 = (await tool("list_inbox", { limit: 2, offset: 0 })).data as {
      ideas: { id: string }[];
      total: number;
      hasMore: boolean;
    };
    expect(listInboxCalls).toBe(1);
    expect(page1.ideas.map((i) => i.id)).toEqual([id1, id2]);
    expect(page1.total).toBe(3);
    expect(page1.hasMore).toBe(true);

    const page2 = (await tool("list_inbox", { limit: 2, offset: 2 })).data as {
      ideas: { id: string }[];
      total: number;
      hasMore: boolean;
    };
    expect(page2.ideas.map((i) => i.id)).toEqual([id3]);
    expect(page2.total).toBe(3);
    expect(page2.hasMore).toBe(false);

    // query busca en título, temas, rúbrica, pregunta y respuesta sin distinguir mayúsculas.
    const inboxByAnswer = (await tool("list_inbox", { query: "CLOROFILA" })).data as {
      ideas: { id: string }[];
      total: number;
      hasMore: boolean;
    };
    expect(inboxByAnswer.ideas.map((i) => i.id)).toEqual([id2]);
    expect(inboxByAnswer.total).toBe(1);
    expect(inboxByAnswer.hasMore).toBe(false);

    const byRubric = (await tool("list_ideas", { query: "POLIPEPTÍDICAS" })).data as { id: string }[];
    expect(byRubric.map((i) => i.id)).toEqual([id3]);
    const byTopic = (await tool("list_ideas", { query: "METABOLISMO" })).data as { id: string }[];
    expect(byTopic.map((i) => i.id)).toEqual([id1]);
    const byPrompt = (await tool("list_ideas", { query: "PIGMENTO" })).data as { id: string }[];
    expect(byPrompt.map((i) => i.id)).toEqual([id2]);

    // Paginación en list_ideas mantiene el formato de lista.
    const pagedIdeas = (await tool("list_ideas", { limit: 1, offset: 1 })).data as { id: string }[];
    expect(pagedIdeas).toHaveLength(1);
    expect(pagedIdeas[0]!.id).toBe(id2);

    // get_ideas y la validación de enlaces de add_ideas usan getIdeas en lote.
    getIdeasCalls = 0;
    const fetched = (await tool("get_ideas", { ideaIds: [id1!, id2!] })).data as { ideas: { id: string }[] };
    expect(fetched.ideas).toHaveLength(2);
    expect(getIdeasCalls).toBe(1);

    getIdeasCalls = 0;
    const linkedAdd = await tool("add_ideas", {
      notebookId: nb.id,
      provider: "claude",
      ideas: [
        {
          title: "La ATP sintasa aprovecha el gradiente de protones",
          rubric: ["Usa el gradiente electroquímico"],
          links: [{ type: "prerequisite", ideaId: id1 }],
          cards: [{ prompt: "¿Qué impulsa la ATP sintasa?", answer: "El gradiente de protones." }],
        },
      ],
      warningsReviewed: true,
    });
    expect(linkedAdd.isError).toBe(false);
    expect(getIdeasCalls).toBe(1);

    // record_review usa hasReview en el reintento de una idea retirada de la cola.
    await tool("accept_ideas", { ideaIds: [id1, id2] });
    clock = new Date("2026-12-08T10:00:00.000Z");
    const session = (await tool("get_review_session")).data as { items: { ideaId: string }[]; queue: unknown };
    const firstId = session.items[0]!.ideaId;
    await tool("record_review", {
      reviewId: "retry-removed-1",
      ideaId: firstId,
      form: "recall",
      grade: "good",
      queue: session.queue,
    });
    await tool("archive_ideas", { ideaIds: [firstId] });
    hasReviewCalls = 0;
    const retried = (await tool("record_review", {
      reviewId: "retry-removed-1",
      ideaId: firstId,
      form: "recall",
      grade: "good",
      queue: session.queue,
    })).data;
    expect(hasReviewCalls).toBe(1);
    expect(retried.duplicate).toBe(true);

    await client.close();
  });

  it("jsonFileStore invalida su caché de lectura por stat ante escrituras externas, mutaciones del llamador y borrado", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mnemia-stat-cache-"));
    const file = join(dir, "store.json");
    try {
      const storeA = jsonFileStore(file);
      const storeB = jsonFileStore(file);

      await storeA.createNotebook({
        id: "nb-1",
        title: "Original",
        language: "es",
        createdAt: "2026-12-07T09:00:00.000Z",
      });

      // Dos lecturas seguidas (la segunda desde caché) y aislamiento ante mutación del objeto devuelto.
      const firstRead = await storeA.listNotebooks();
      expect(firstRead.map((n) => n.title)).toEqual(["Original"]);
      firstRead[0]!.title = "Mutado en memoria";
      const secondRead = await storeA.listNotebooks();
      expect(secondRead.map((n) => n.title)).toEqual(["Original"]);

      // Escritura atómica externa desde otra instancia (rename → nuevo ino/mtime): storeA la ve al instante.
      await storeB.createNotebook({
        id: "nb-2",
        title: "Desde B",
        language: "es",
        createdAt: "2026-12-07T09:01:00.000Z",
      });
      expect((await storeA.listNotebooks()).map((n) => n.id)).toEqual(["nb-1", "nb-2"]);

      // Sobrescritura externa en el mismo inodo (writeFileSync): storeA también invalida la caché.
      const raw = JSON.parse(readFileSync(file, "utf8")) as { notebooks: { id: string; title: string }[] };
      raw.notebooks[0]!.title = "Editado fuera";
      writeFileSync(file, JSON.stringify(raw, null, 2), "utf8");
      expect((await storeA.listNotebooks())[0]!.title).toBe("Editado fuera");

      // Borrado externo del archivo: devuelve almacén vacío sin servir datos obsoletos.
      unlinkSync(file);
      expect(await storeA.listNotebooks()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("adelgaza get_review_session y wire queue conservando rúbrica, media no vacía, bridge.pace y clientes con completed", async () => {
    const { tool, store, notebook, ids } = await seeded();
    // Añadir una tarjeta con media no vacía y una idea cuya tarjeta no tiene answer.
    const noAns = {
      id: "no-answer",
      notebookId: notebook.id,
      title: "Sin respuesta en tarjeta",
      rubric: ["Punto clave de la rúbrica"],
      topics: ["tema-a"],
      links: [],
      cards: [
        {
          id: "c-no-ans",
          form: "explain" as const,
          prompt: "¿Por qué funciona?",
          media: [{ kind: "image" as const, url: "https://media.example/diagram.svg" }],
        },
      ],
      createdAt: "2026-12-07T09:00:00.000Z",
    };
    await store.addIdeas([{ idea: noAns, status: "active" }]);

    const light = (await tool("get_review_session", { pace: "light" })).data;
    const withAns = light.items.find((i: { ideaId: string }) => i.ideaId === ids[0]);
    const withoutAns = light.items.find((i: { ideaId: string }) => i.ideaId === "no-answer");
    expect(withAns).not.toHaveProperty("rubric");
    expect(withAns).not.toHaveProperty("pace");
    expect(withAns.card).not.toHaveProperty("media");
    expect(withoutAns.rubric).toEqual(["Punto clave de la rúbrica"]);
    expect(withoutAns).not.toHaveProperty("pace");
    expect(withoutAns.card.media).toEqual([{ kind: "image", url: "https://media.example/diagram.svg" }]);

    // En profundo se conserva la rúbrica y se omite pace por elemento.
    const deep = (await tool("get_review_session", { pace: "deep" })).data;
    expect(deep.items.every((i: { rubric?: string[]; pace?: string }) => Array.isArray(i.rubric) && i.pace === undefined)).toBe(true);

    // Clientes antiguos que siguen mandando `completed` en `queue` siguen funcionando y el wire queue lo omite.
    const legacyQueue = { ...light.queue, completed: ["old-id"] };
    const failed = (
      await tool("record_review", {
        ideaId: light.items[0].ideaId,
        cardId: light.items[0].card.id,
        pace: "light",
        grade: "again",
        queue: legacyQueue,
      })
    ).data;
    expect(failed.queue).not.toHaveProperty("completed");
    expect(failed.queue.failures).toEqual({ [light.items[0].ideaId]: 1 });

    // `listReviewsForIdeas` filtra por subconjunto, ordena y aísla mutaciones.
    const subset = await store.listReviewsForIdeas!([light.items[0].ideaId]);
    expect(subset).toHaveLength(1);
    expect(subset[0]!.ideaId).toBe(light.items[0].ideaId);
    subset[0]!.grade = "easy";
    expect((await store.listReviewsForIdeas!([light.items[0].ideaId]))[0]!.grade).toBe("again");
  });

  it("tools/list elimina $schema, factoriza Media en $defs y memoiza por configuración", async () => {
    const { client } = await seeded();
    const { tools } = await client.listTools();
    for (const t of tools) {
      const raw = JSON.stringify(t.inputSchema);
      expect(raw).not.toContain('"$schema"');
      // Lo que el servidor comprueba y a la IA no le dice nada: ocupa contexto en cada conversación.
      expect(raw, t.name).not.toMatch(/"pattern"|"minLength":1[,}]|9007199254740991/);
    }
    const dated = tools.find((t) => t.name === "update_idea")!.inputSchema as { properties: Record<string, unknown> };
    expect(dated.properties.expectedUpdatedAt).toMatchObject({ anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] });
    for (const name of ["add_ideas", "add_cards", "update_idea"]) {
      const schema = tools.find((t) => t.name === name)!.inputSchema as Record<string, unknown>;
      expect((schema.$defs as Record<string, unknown>)?.Media).toBeDefined();
      const raw = JSON.stringify(schema);
      expect(raw.match(/#\/\$defs\/Media/g)).toHaveLength(2);
    }
    await client.close();
  });
});
