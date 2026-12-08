import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createScheduler, newSchedulingState, replayReviews } from "@mnemia/scheduler";
import { createMnemiaServer, SERVER_VERSION } from "./server.js";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { MAX_CARDS_PER_IDEA, MAX_ID_LENGTH } from "@mnemia/format";
import {
  jsonFileStore,
  linkLockFile,
  MAX_REJECTED_REVIEWS,
  MAX_STATUS_HISTORY,
  memoryStore,
  nextUpdatedAt,
  pruneRejectedReviews,
  statusDecisionAt,
  STORE_VERSION,
  type Store,
  type StoredRejection,
} from "./store.js";

let clock = new Date("2026-12-07T09:00:00.000Z");

async function connect(store: Store = memoryStore()) {
  clock = new Date("2026-12-07T09:00:00.000Z");
  const server = createMnemiaServer(store, { now: () => clock });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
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
  explanation: "Convierte la energía química de los nutrientes en ATP utilizable.",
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
  const notebook = (await ctx.tool("create_notebook", { title: "Biología" })).data;
  const { ids } = (await ctx.tool("add_ideas", { notebookId: notebook.id, provider: "claude", ideas: [mitocondria, cloroplasto] })).data;
  await ctx.tool("accept_ideas", { ideaIds: ids });
  // Regla 5: primer repaso al día siguiente.
  clock = new Date("2026-12-08T09:00:00.000Z");
  return { ...ctx, notebook, ids: ids as string[] };
}

describe("servidor MCP", () => {
  it("expone las herramientas, la versión actualizada, confirmación al archivar y anotaciones en las nuevas", async () => {
    const { client } = await connect();
    expect(SERVER_VERSION).not.toBe("0.2.0");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "accept_ideas",
      "add_cards",
      "add_ideas",
      "archive_ideas",
      "create_notebook",
      "get_review_session",
      "get_settings",
      "get_stats",
      "link_ideas",
      "list_ideas",
      "list_inbox",
      "list_notebooks",
      "record_review",
      "restore_ideas",
      "update_settings",
    ]);
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("archive_ideas")?.description).toMatch(/persona|confirm/i);
    // El detalle de las anotaciones de todas las herramientas está en annotations.test.ts.
    expect(byName.get("get_settings")).toMatchObject({
      title: expect.any(String),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    });
    expect(byName.get("update_settings")).toMatchObject({
      title: expect.any(String),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    });
    expect(byName.get("restore_ideas")).toMatchObject({
      title: expect.any(String),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    });
  });

  it("las ideas de conversación entran en bandeja, no se repasan hasta aceptarlas y empiezan al día siguiente", async () => {
    const store = memoryStore();
    await store.updateSettings({ timeZone: "Europe/Madrid" });
    const { tool } = await connect(store);
    const notebook = (await tool("create_notebook", { title: "Biología" })).data;
    const added = (await tool("add_ideas", { notebookId: notebook.id, provider: "claude", ideas: [mitocondria, cloroplasto] })).data;
    expect(added.status).toBe("inbox");
    // 09:00 UTC del 7 dic son las 10:00 en Madrid → siguiente día: 8 dic 00:00 CET = 7 dic 23:00 UTC.
    expect(added.firstReviewFrom).toBe("2026-12-07T23:00:00.000Z");

    // Mientras están en bandeja no entran en sesión ni aceptan repasos.
    expect((await tool("list_notebooks")).data).toEqual([{ id: notebook.id, title: "Biología", ideas: 0, due: 0, new: 0, inbox: 2 }]);
    expect((await tool("get_review_session")).data.items).toEqual([]);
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
    expect((await tool("get_review_session")).data.items).toEqual([]);
    expect((await tool("list_notebooks")).data).toEqual([{ id: notebook.id, title: "Biología", ideas: 1, due: 0, new: 0, inbox: 0 }]);
    const tooEarly = await tool("record_review", { ideaId: added.ids[0], form: "recall", grade: "good" });
    expect(tooEarly.isError).toBe(true);
    expect(tooEarly.data).toMatch(/primer repaso|mañana|todavía|a partir de/i);

    // Un minuto después ya es día siguiente en Madrid (00:00 CET = 23:00 UTC): entra la aceptada, no la archivada.
    clock = new Date("2026-12-07T23:00:00.000Z");
    const session = (await tool("get_review_session")).data;
    expect(session.items.map((i: { ideaId: string }) => i.ideaId)).toEqual([added.ids[0]]);
    expect((await tool("record_review", { ideaId: added.ids[1], form: "recall", grade: "good" })).isError).toBe(true);
  });

  it("crea ideas, las repasa y programa la idea, no la tarjeta", async () => {
    const { tool, notebook } = await seeded();
    expect((await tool("list_notebooks")).data).toEqual([{ id: notebook.id, title: "Biología", ideas: 2, due: 0, new: 2, inbox: 0 }]);

    const session = (await tool("get_review_session")).data;
    expect(session.pace).toBe("light");
    expect(session.items).toHaveLength(2);
    expect(session.queue.pending).toHaveLength(2);
    const first = session.items[0];
    expect(first).toMatchObject({ title: mitocondria.title, isNew: true, card: { form: "recall", answer: "ATP" } });

    expect(first).toMatchObject({ pace: "light", card: { media: [] } });
    const graded = (
      await tool("record_review", {
        ideaId: first.ideaId,
        cardId: first.card.id,
        pace: first.pace,
        grade: "good",
        confidence: 0.8,
        queue: session.queue,
      })
    ).data;
    expect(graded.phase).not.toBe("new");
    expect(graded.feedback).toEqual({ showExplanation: false, repeatInSession: false, askWhy: false });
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
      streak: { days: 0, todayDone: false, remainingToday: 4, freezes: 0 },
    });
  });

  it("record_review guía a la IA tras fallar y repetir en la sesión, y get_review_session ofrece tarjeta puente", async () => {
    const { tool, ids } = await seeded();
    const session = (await tool("get_review_session")).data;
    expect(session.bridge).toBeUndefined();
    const first = session.items[0];
    const second = session.items[1];

    // Primer fallo: abre explicación y repite en la sesión, aún sin preguntar el porqué.
    const fail1 = (
      await tool("record_review", { ideaId: first.ideaId, cardId: first.card.id, pace: "light", grade: "again", queue: session.queue })
    ).data;
    expect(fail1.feedback).toEqual({ showExplanation: true, repeatInSession: true, askWhy: false });
    expect(fail1.repeatGap).toBe(3);
    expect(fail1.explanation).toBe(mitocondria.explanation);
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
    expect(fail2.feedback).toEqual({ showExplanation: true, repeatInSession: true, askWhy: true });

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
    const added = (await tool("add_cards", { ideaId: ids[1], cards: [{ form: "apply", prompt: "¿Qué pasa si falta luz?" }] })).data;
    expect(added).toMatchObject({ added: 1, cards: 2 });
    const after = (await tool("list_ideas")).data.find((i: { id: string }) => i.id === ids[1]);
    expect(after).toMatchObject({ forms: ["recall", "apply"], phase: before.phase, due: before.due });
    expect((await tool("add_cards", { ideaId: "x", cards: [{ prompt: "a" }] })).isError).toBe(true);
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
    expect((await tool("add_cards", { ideaId: ids[0], cards: [{ prompt: "   " }] })).isError).toBe(true);
    expect((await tool("add_ideas", { notebookId: "x", ideas: [{ ...mitocondria, cards: [{ prompt: " " }] }] })).isError).toBe(true);
    expect((await tool("create_notebook", { title: "   " })).isError).toBe(true);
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
          status: "archived",
        },
      ]);
      // Otra instancia (otro arranque del servidor) lee cuadernos, situación y ajustes.
      const reloaded = jsonFileStore(file);
      expect(await reloaded.listNotebooks()).toMatchObject([{ id: "n1", title: "Biología" }]);
      expect(await reloaded.getSettings()).toEqual({ timeZone: "Europe/Madrid", sessionSize: 10 });
      expect((await reloaded.getIdea("i1"))?.status).toBe("inbox");
      expect((await reloaded.getIdea("__proto__"))?.status).toBe("archived");

      const old = join(dir, "antiguo.json");
      writeFileSync(old, JSON.stringify({ version: STORE_VERSION - 1, notebooks: [], ideas: [], states: {}, reviews: [] }));
      await expect(jsonFileStore(old).listNotebooks()).rejects.toThrow(/otra versión/);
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
    expect(wrongGrade.data).toMatch(/ya se usó para otro repaso/i);
    expect(wrongGrade.data).toMatch(/nuevo|UUID/i);

    // Reutilizar el mismo reviewId con otra tarjeta o forma sobre la misma idea también falla.
    const wrongCard = await tool("record_review", {
      reviewId: "rev-estable-1",
      ideaId: first.ideaId,
      form: "explain",
      grade: "good",
    });
    expect(wrongCard.isError).toBe(true);
    expect(wrongCard.data).toMatch(/ya se usó para otro repaso/i);

    // Reutilizar el mismo reviewId para otra idea se rechaza.
    const conflict = await tool("record_review", {
      reviewId: "rev-estable-1",
      ideaId: second.ideaId,
      cardId: second.card.id,
      grade: "good",
    });
    expect(conflict.isError).toBe(true);
    expect(conflict.data).toMatch(/ya se usó para otro repaso/i);
    expect(await store.listReviews()).toHaveLength(1);
  });

  it("record_review pide un identificador único (UUID) en su descripción y get_review_session describe la regla real de la puente", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    const rec = byName.get("record_review");
    expect(rec?.description).toMatch(/UUID/i);
    expect(rec?.description).toMatch(/contador/i);
    expect(rec?.description).toMatch(/duplicate/i);
    const reviewIdSchema = (rec?.inputSchema as { properties?: Record<string, { description?: string }> })?.properties?.reviewId;
    expect(reviewIdSchema?.description).toMatch(/UUID/i);
    const sess = byName.get("get_review_session");
    expect(sess?.description).toMatch(/último repaso/i);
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

  it("record_review acepta un repaso fechado antes del borrado y rechaza los posteriores", async () => {
    const store = memoryStore(undefined, { now: () => clock });
    const { tool } = await connect(store);
    const nb = (await tool("create_notebook", { title: "Historia" })).data;
    const { ids } = (await tool("add_ideas", { notebookId: nb.id, provider: "claude", ideas: [mitocondria] })).data;
    await tool("accept_ideas", { ideaIds: ids });
    const idea = (await store.getIdea(ids[0]))!;

    // Se borra la idea con fecha de las 16:00Z.
    expect(await store.deleteIdea(ids[0], { at: "2026-12-08T16:00:00.000Z" })).toBe(true);

    // Con el reloj a las 15:30Z (anterior al borrado): se acepta y se conserva para totales/racha, sin retención.
    clock = new Date("2026-12-08T15:30:00.000Z");
    const beforeDel = await tool("record_review", {
      reviewId: "rev-pre-del",
      ideaId: ids[0],
      cardId: idea.idea.cards[0]!.id,
      grade: "good",
    });
    expect(beforeDel.isError).toBe(false);
    expect(beforeDel.data).toMatchObject({ ideaId: ids[0], reviewId: "rev-pre-del", deleted: true, reviewedAt: "2026-12-08T15:30:00.000Z" });
    expect(beforeDel.data.nextDue).toBeUndefined();

    // Reintento del mismo repaso sobre la idea borrada devuelve duplicate: true; con otra calificación falla.
    clock = new Date("2026-12-08T17:00:00.000Z");
    const retryDel = await tool("record_review", {
      reviewId: "rev-pre-del",
      ideaId: ids[0],
      cardId: idea.idea.cards[0]!.id,
      grade: "good",
    });
    expect(retryDel.isError).toBe(false);
    expect(retryDel.data).toMatchObject({ duplicate: true, deleted: true, reviewedAt: "2026-12-08T15:30:00.000Z" });
    const conflictDel = await tool("record_review", {
      reviewId: "rev-pre-del",
      ideaId: ids[0],
      cardId: idea.idea.cards[0]!.id,
      grade: "again",
    });
    expect(conflictDel.isError).toBe(true);

    // Un repaso nuevo posterior al borrado (17:00Z >= 16:00Z) falla como idea inexistente.
    const afterDel = await tool("record_review", {
      reviewId: "rev-post-del",
      ideaId: ids[0],
      cardId: idea.idea.cards[0]!.id,
      grade: "good",
    });
    expect(afterDel.isError).toBe(true);
    expect(afterDel.data).toMatch(/No existe la idea/i);
    expect((await tool("get_stats")).data).toMatchObject({ reviews: 1, retention: null });
  });

  it("get_settings, update_settings y restore_ideas funcionan en autoalojado y no esconden ideas ya disponibles", async () => {
    const store = memoryStore(undefined, { now: () => clock });
    const { tool } = await connect(store);
    expect((await tool("get_settings")).data).toEqual({ timeZone: null, sessionSize: 15 });

    // Configura Madrid y crea una idea a las 23:30 de Madrid (22:30 UTC) → disponible a las 23:00 UTC.
    expect((await tool("update_settings", { timeZone: "Europe/Madrid", sessionSize: 8 })).data).toEqual({
      timeZone: "Europe/Madrid",
      sessionSize: 8,
    });
    const nb = (await tool("create_notebook", { title: "Geografía" })).data;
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
    const nb = (await tool("create_notebook", { title: "Historia" })).data;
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
        ).rejects.toThrow(/forma/i);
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

        // Borrar i1 con fecha explícita conserva repasos, bloquea reutilizar el id,
        // acepta repasos fechados mientras estuvo activa antes del borrado y rechaza
        // tanto los fechados mientras estuvo archivada como los posteriores al borrado.
        expect(await store.deleteIdea("i1", { at: "2026-12-12T18:00:00.000Z" })).toBe(true);
        expect((await store.listReviews()).map((r) => r.id)).toEqual(["r-early", "r-late", "r-before-arch"]);
        expect(
          await store.review({
            id: "r-archived-before-del",
            ideaId: "i1",
            cardId: "i1-c2",
            grade: "good",
            reviewedAt: "2026-12-12T17:00:00.000Z",
          }),
        ).toMatchObject({ ok: false, reason: "not_active", status: "archived" });
        expect(
          await store.review({
            id: "r-before-del",
            ideaId: "i1",
            cardId: "i1-c2",
            grade: "good",
            reviewedAt: "2026-12-12T11:30:00.000Z",
          }),
        ).toMatchObject({ ok: true, duplicate: false, deleted: true, review: { id: "r-before-del", form: "explain" } });
        expect(
          await store.review({
            id: "r-after-del",
            ideaId: "i1",
            cardId: "i1-c2",
            grade: "good",
            reviewedAt: "2026-12-12T18:00:00.000Z",
          }),
        ).toMatchObject({ ok: false, reason: "not_found" });
        await expect(
          store.addIdeas([{ idea: mkIdea("i1"), state: newSchedulingState(clock), status: "active" }]),
        ).rejects.toThrow(/borrada|existe/i);

        // En get_stats: los repasos de i1 (incluido el llegado antes del borrado) cuentan para reviews/racha, no para retención.
        const { tool } = await connect(store);
        clock = new Date("2026-12-13T10:00:00.000Z");
        const stats = (await tool("get_stats")).data;
        expect(stats.reviews).toBe(4);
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
        ).rejects.toThrow(/No existe el cuaderno nb-temp/);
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
        calls.push(ctxA.tool("create_notebook", { title: `A-${i}` }));
        calls.push(ctxB.tool("create_notebook", { title: `B-${i}` }));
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
        JSON.stringify({ pid: deadPid, token: "dead-token", host: hostname(), createdAt: Date.now() }),
      );
      const afterDeadLock = await ctxA.tool("create_notebook", { title: "Tras proceso muerto" });
      expect(afterDeadLock.isError).toBe(false);
      expect((await reader.listNotebooks()).some((n) => n.id === afterDeadLock.data.id)).toBe(true);

      // Un bloqueo mantenido por un proceso vivo hace fallar con mensaje claro tras el plazo sin escribir nada.
      const liveChild = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
      const livePid = liveChild.pid!;
      try {
        const beforeRaw = readFileSync(file, "utf8");
        writeFileSync(
          `${file}.lock`,
          JSON.stringify({ pid: livePid, token: "live-token", host: hostname(), createdAt: Date.now() }),
        );
        const fastTimeoutStore = jsonFileStore(file, { lockTimeoutMs: 120, lockRetryMs: 10 });
        const ctxTimeout = await connect(fastTimeoutStore);
        const blocked = await ctxTimeout.tool("create_notebook", { title: "Bloqueado" });
        expect(blocked.isError).toBe(true);
        expect(blocked.data).toMatch(/bloqueo/i);
        expect(readFileSync(file, "utf8")).toBe(beforeRaw);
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

  it("el historial de situaciones acotado rechaza repasos en intervalos inactivos y restore_ideas devuelve cada idea a su origen", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mnemia-status-"));
    try {
      for (const store of [
        memoryStore(undefined, { now: () => clock }),
        jsonFileStore(join(dir, "store.json"), { now: () => clock }),
      ]) {
        const { tool, client } = await connect(store);
        clock = new Date("2026-12-07T10:00:00.000Z");
        const nb = (await tool("create_notebook", { title: "Física" })).data;
        const { ids } = (
          await tool("add_ideas", { notebookId: nb.id, provider: "claude", ideas: [mitocondria, cloroplasto] })
        ).data;
        const [ideaA, ideaB] = ids as [string, string];

        // Aceptamos A a las 10:30 (primera fecha admisible 24 h después: 2026-12-08T10:00Z). B sigue en bandeja.
        clock = new Date("2026-12-07T10:30:00.000Z");
        await tool("accept_ideas", { ideaIds: [ideaA] });

        // El 9 dic a las 11:00 archivamos A (desde active) y B (desde inbox).
        clock = new Date("2026-12-09T11:00:00.000Z");
        await tool("archive_ideas", { ideaIds: [ideaA, ideaB] });
        const listed = (await tool("list_ideas")).data as { id: string; status: string; archivedFrom?: string }[];
        expect(listed.find((i) => i.id === ideaA)).toMatchObject({ status: "archived", archivedFrom: "active" });
        expect(listed.find((i) => i.id === ideaB)).toMatchObject({ status: "archived", archivedFrom: "inbox" });

        // A las 13:00 restauramos ambas: A vuelve a active, B vuelve a inbox (nunca se aceptó).
        clock = new Date("2026-12-09T13:00:00.000Z");
        const restored = (await tool("restore_ideas", { ideaIds: [ideaA, ideaB] })).data;
        expect(restored).toEqual({
          restored: [ideaA, ideaB],
          status: { [ideaA]: "active", [ideaB]: "inbox" },
        });
        expect((await store.getIdea(ideaA))?.status).toBe("active");
        expect((await store.getIdea(ideaA))?.archivedFrom).toBeUndefined();
        expect((await store.getIdea(ideaB))?.status).toBe("inbox");
        expect((await store.getIdea(ideaB))?.archivedFrom).toBeUndefined();

        // Un repaso de A fechado a las 12:00 (mientras estuvo archivada entre 11:00 y 13:00) sigue rechazándose tras restaurar.
        const duringArchive = await store.review({
          id: "rev-durante-archivo",
          ideaId: ideaA,
          form: "recall",
          grade: "good",
          reviewedAt: "2026-12-09T12:00:00.000Z",
        });
        expect(duringArchive).toEqual({ ok: false, reason: "not_active", status: "archived" });

        // Un repaso fechado antes de archivar (10:30) o tras restaurar (13:05) sí se acepta.
        expect(
          await store.review({
            id: "rev-antes-archivo",
            ideaId: ideaA,
            form: "recall",
            grade: "good",
            reviewedAt: "2026-12-09T10:30:00.000Z",
          }),
        ).toMatchObject({ ok: true });
        expect(
          await store.review({
            id: "rev-tras-restaurar",
            ideaId: ideaA,
            form: "recall",
            grade: "good",
            reviewedAt: "2026-12-09T13:05:00.000Z",
          }),
        ).toMatchObject({ ok: true });

        // Aceptamos B a las 14:00: un repaso de B fechado a las 12:00 (archivada) y otro a las 13:30 (en bandeja tras restaurar) se rechazan con su situación real.
        clock = new Date("2026-12-09T14:00:00.000Z");
        await tool("accept_ideas", { ideaIds: [ideaB] });
        expect(
          await store.review({
            id: "rev-b-archivada",
            ideaId: ideaB,
            form: "recall",
            grade: "good",
            reviewedAt: "2026-12-09T12:00:00.000Z",
          }),
        ).toEqual({ ok: false, reason: "not_active", status: "archived" });
        expect(
          await store.review({
            id: "rev-durante-bandeja",
            ideaId: ideaB,
            form: "recall",
            grade: "good",
            reviewedAt: "2026-12-09T13:30:00.000Z",
          }),
        ).toEqual({ ok: false, reason: "not_active", status: "inbox" });

        // El historial de situaciones se acota a MAX_STATUS_HISTORY (64) aunque se archive/restaure 100 veces.
        for (let i = 0; i < 80; i += 1) {
          const t1 = new Date(Date.UTC(2026, 11, 10, 0, i * 2)).toISOString();
          const t2 = new Date(Date.UTC(2026, 11, 10, 0, i * 2 + 1)).toISOString();
          await store.setIdeaStatus([ideaA], "archived", { at: t1 });
          await store.restoreIdeas([ideaA], { at: t2 });
        }
        const bounded = await store.getIdea(ideaA);
        expect(bounded?.statusHistory?.length).toBeLessThanOrEqual(MAX_STATUS_HISTORY);

        // Pasados más de 90 días, al cambiar de situación se compactan los intervalos cerrados antiguos conservando el origen del archivado.
        await store.setIdeaStatus([ideaA], "archived", { at: "2027-04-01T10:00:00.000Z" });
        const after90 = await store.getIdea(ideaA);
        expect(after90?.statusHistory?.length).toBe(2);
        expect(after90?.archivedFrom).toBe("active");

        // Respaldo para ideas archivadas sin origen previo en su historial: sin repasos → inbox; con repaso → active.
        await store.addIdeas([
          {
            idea: {
              id: "legacy-inbox",
              notebookId: nb.id,
              title: "Sin origen ni repasos",
              rubric: ["r"],
              topics: [],
              links: [],
              cards: [{ id: "li-c", form: "recall", prompt: "¿?", media: [] }],
              createdAt: "2026-12-09T14:00:00.000Z",
            },
            state: newSchedulingState(new Date("2026-12-09T14:00:00.000Z")),
            status: "archived",
          },
        ]);
        expect((await store.getIdea("legacy-inbox"))?.archivedFrom).toBe("inbox");
        expect(await store.restoreIdeas(["legacy-inbox"])).toEqual([{ id: "legacy-inbox", status: "inbox" }]);
        await client.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reconcilia la cola de sesión en record_review si una idea se archiva o borra a mitad de sesión (también en cabeza)", async () => {
    const store = memoryStore(undefined, { now: () => clock });
    const { tool } = await connect(store);
    const nb = (await tool("create_notebook", { title: "Cola" })).data;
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
    expect(bridgeFail.data.feedback).toEqual({ showExplanation: true, repeatInSession: false, askWhy: false });
    expect(bridgeFail.data.repeatGap).toBeUndefined();
    expect(bridgeFail.data.sessionFinished).toBe(true);
    expect(bridgeFail.data.nextIdeaId).toBeNull();
    expect(bridgeFail.data.explanation).toBe(mitocondria.explanation);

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

  it("un reintento idéntico devuelve el feedback original (askWhy: false) aunque después haya habido otro fallo", async () => {
    const { tool, ids } = await seeded();
    const first = (await tool("record_review", { reviewId: "retry-a", ideaId: ids[0], form: "recall", grade: "again" })).data;
    expect(first.feedback.askWhy).toBe(false);

    clock = new Date("2026-12-08T09:05:00.000Z");
    const second = (await tool("record_review", { reviewId: "fail-b", ideaId: ids[0], form: "recall", grade: "again" })).data;
    expect(second.feedback.askWhy).toBe(true);

    // Repetir exactamente la primera llamada conserva askWhy: false (calculado hasta retry-a, no con el total actual).
    clock = new Date("2026-12-08T09:10:00.000Z");
    const retryFirst = (await tool("record_review", { reviewId: "retry-a", ideaId: ids[0], form: "recall", grade: "again" })).data;
    expect(retryFirst.duplicate).toBe(true);
    expect(retryFirst.feedback.askWhy).toBe(false);
    expect(retryFirst.reviewedAt).toBe(first.reviewedAt);
  });

  it("add_cards respeta el tope único de 50 tarjetas por idea y add_ideas no guarda explicación vacía", async () => {
    const { tool, notebook, store } = await seeded();
    const added = (
      await tool("add_ideas", {
        notebookId: notebook.id,
        provider: "claude",
        ideas: [
          {
            title: "Sin explicación vacía",
            rubric: ["r"],
            explanation: "   ",
            cards: Array.from({ length: 45 }, (_, i) => ({ prompt: `¿P${i}?` })),
          },
        ],
      })
    ).data;
    const ideaId = added.ids[0] as string;
    const saved = await store.getIdea(ideaId);
    expect("explanation" in saved!.idea).toBe(false);
    expect(saved?.idea.cards).toHaveLength(45);

    // Intentar pasar de 50 con add_cards falla sin modificar la idea.
    const tooMany = await tool("add_cards", {
      ideaId,
      cards: Array.from({ length: 6 }, (_, i) => ({ prompt: `¿Extra ${i}?` })),
    });
    expect(tooMany.isError).toBe(true);
    expect((await store.getIdea(ideaId))?.idea.cards).toHaveLength(45);

    // Llegar exactamente a MAX_CARDS_PER_IDEA (50) sí funciona.
    const exact = await tool("add_cards", {
      ideaId,
      cards: Array.from({ length: MAX_CARDS_PER_IDEA - 45 }, (_, i) => ({ prompt: `¿Justa ${i}?` })),
    });
    expect(exact.isError).toBe(false);
    expect(exact.data.cards).toBe(MAX_CARDS_PER_IDEA);
  });

  it("record_review no recuerda rechazos: tras aceptar, restaurar o llegar la fecha el reintento entra", async () => {
    const store = memoryStore(undefined, { now: () => clock });
    await store.updateSettings({ timeZone: "Europe/Madrid" });
    const { tool } = await connect(store);
    const nb = (await tool("create_notebook", { title: "Historia" })).data;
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
    expect(whileInbox.data).toMatch(/bandeja/i);

    await tool("accept_ideas", { ideaIds: [ideaId] });

    // 2) Antes de la primera fecha admisible (23:00Z): falla con too_early.
    const early = await tool("record_review", {
      reviewId: "rej-mcp-early",
      ideaId,
      form: "recall",
      grade: "good",
    });
    expect(early.isError).toBe(true);
    expect(early.data).toMatch(/primer repaso|a partir de/i);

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
    expect(whileArchived.data).toMatch(/archivada/i);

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

  it("procesos reales sobre jsonFileStore: no roba bloqueos vivos pausados, comprueba propiedad antes del rename, limpia temporales huérfanos, rechaza bloqueos de otra máquina y avisa en JSON corrupto", async () => {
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

      // 1) Proceso pausado con SIGSTOP: aunque pase mucho más que lockStaleMs, otro proceso NO roba su bloqueo vivo.
      const pauseScript = `
        import { jsonFileStore } from ${JSON.stringify(storeUrl)};
        const file = process.argv[1];
        const newTitle = process.argv[2];
        const store = jsonFileStore(file, { lockTimeoutMs: 5000, lockStaleMs: 20 });
        await store.updateIdeas(["idea-1"], (found) => {
          const idea = found.get("idea-1");
          process.stdout.write("LOCKED\\n");
          // Breve espera síncrona para dar margen a que el padre envíe SIGSTOP dentro del bloqueo.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);
          return { save: new Map([["idea-1", { ...idea, title: newTitle }]]), result: true };
        });
        process.stdout.write("DONE\\n");
      `;
      const holder = runChild(pauseScript, [file, "Escrito tras pausa"]);
      await waitForLine(holder, "LOCKED");
      holder.kill("SIGSTOP");
      try {
        // Otro proceso intenta escribir con lockStaleMs=20 y lockTimeoutMs=180: no debe robar el bloqueo del PID vivo.
        const contenderScript = `
          import { jsonFileStore } from ${JSON.stringify(storeUrl)};
          const file = process.argv[1];
          const store = jsonFileStore(file, { lockTimeoutMs: 180, lockStaleMs: 20, lockRetryMs: 10 });
          try {
            await store.createNotebook({ id: "nb-contender", title: "No debe entrar", language: "es", createdAt: "2026-12-07T09:01:00.000Z" });
            process.exit(0);
          } catch (err) {
            process.stderr.write(err.message);
            process.exit(2);
          }
        `;
        const contenderRes = await waitOutput(runChild(contenderScript, [file]));
        expect(contenderRes.code).toBe(2);
        expect(contenderRes.stderr).toContain(`${file}.lock`);
        expect(contenderRes.stderr).toContain(`PID ${holder.pid}`);
      } finally {
        holder.kill("SIGCONT");
      }
      const holderRes = await waitOutput(holder);
      expect(holderRes.code).toBe(0);
      expect((await baseStore.getIdea("idea-1"))?.idea.title).toBe("Escrito tras pausa");
      expect((await baseStore.listNotebooks()).some((n) => n.id === "nb-contender")).toBe(false);

      // 2) Fencing antes del rename: si alguien borra manualmente .lock y otro proceso escribe mientras el primero está pausado,
      //    al reanudarse el primero comprueba propiedad del bloqueo, borra su .tmp y NO pisa los datos del segundo.
      const fenced = runChild(pauseScript, [file, "Intento obsoleto"]);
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
      }
      const fencedRes = await waitOutput(fenced);
      expect(fencedRes.code).not.toBe(0);
      expect(fencedRes.stderr).toMatch(/perdió el bloqueo|no se sobrescribió/i);
      expect((await baseStore.getIdea("idea-1"))?.idea.title).toBe("Ganador real");
      expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

      // 3) Proceso muerto (SIGKILL) con bloqueo y .tmp huérfano: la siguiente escritura limpia ambos.
      const doomed = spawn(process.execPath, ["-e", "process.exit(0)"]);
      const deadPid = doomed.pid!;
      await new Promise<void>((resolve) => doomed.once("exit", () => resolve()));
      writeFileSync(
        `${file}.lock`,
        JSON.stringify({ pid: deadPid, token: "dead-tok-1", host: hostname(), createdAt: Date.now() }),
      );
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

      // 4) Bloqueo de otra máquina (incluso muy antiguo): NUNCA se roba y falla indicando la otra máquina.
      writeFileSync(
        `${file}.lock`,
        JSON.stringify({
          pid: deadPid,
          token: "remote-tok",
          host: "otra-maquina.local",
          createdAt: Date.now() - 600_000,
        }),
      );
      const remoteStore = jsonFileStore(file, { lockTimeoutMs: 120, lockStaleMs: 10, lockRetryMs: 10 });
      await expect(
        remoteStore.createNotebook({
          id: "nb-remote",
          title: "No entra",
          language: "es",
          createdAt: "2026-12-07T09:06:00.000Z",
        }),
      ).rejects.toThrow(/otra máquina.*otra-maquina\.local/i);
      unlinkSync(`${file}.lock`);

      // 5) Tres procesos reales escribiendo en paralelo sobre el mismo archivo no pierden ninguna escritura ni dejan basura.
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

      // 6) Archivo vacío o JSON truncado: error claro nombrando la ruta del archivo.
      const emptyFile = join(dir, "empty.json");
      writeFileSync(emptyFile, "   \n");
      await expect(jsonFileStore(emptyFile).listNotebooks()).rejects.toThrow(new RegExp(`${emptyFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*vacío`, "i"));
      const corruptFile = join(dir, "corrupt.json");
      writeFileSync(corruptFile, '{"version": 7, "notebooks": [');
      await expect(jsonFileStore(corruptFile).listNotebooks()).rejects.toThrow(
        new RegExp(`${corruptFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*truncado|JSON válido`, "i"),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("record_review rechaza bridge: true con pace: light, reconcilia la cola en una sola lectura y valida Id en todas las herramientas", async () => {
    const base = memoryStore(undefined, { now: () => clock });
    await base.updateSettings({ timeZone: "Europe/Madrid" });
    let listIdeasCalls = 0;
    let getIdeaCalls = 0;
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
    };
    const { tool } = await connect(spied);
    const nb = (await tool("create_notebook", { title: "Química" })).data;
    const batch = Array.from({ length: 12 }, (_, i) => ({
      title: `Idea ${i}`,
      rubric: [`Punto ${i}`],
      explanation: `Explicación ${i}`,
      cards: [
        { prompt: `¿P${i}?`, answer: `R${i}` },
        { form: "explain" as const, prompt: `¿Por qué ${i}?` },
      ],
    }));
    const { ids } = (await tool("add_ideas", { notebookId: nb.id, provider: "claude", ideas: batch })).data;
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
    expect(badBridge.data).toMatch(/profundo|light/i);
    expect(await base.listReviews()).toHaveLength(0);

    // Con una cola de 10 ideas pendientes (tope de nuevas por sesión), record_review hace una única lectura listIdeas() y cero getIdea().
    const session = (await tool("get_review_session", { pace: "light" })).data;
    expect(session.queue.pending).toHaveLength(10);
    listIdeasCalls = 0;
    getIdeaCalls = 0;
    const rev = await tool("record_review", {
      ideaId: session.items[0].ideaId,
      cardId: session.items[0].card.id,
      pace: "light",
      grade: "again",
      queue: session.queue,
    });
    expect(rev.isError).toBe(false);
    expect(rev.data.explanation).toBeDefined();
    expect(listIdeasCalls).toBe(1);
    expect(getIdeaCalls).toBe(0);

    // Sustitutos UTF-16 sueltos e ids de más de 200 caracteres se rechazan en los límites MCP.
    const tooLong = "x".repeat(MAX_ID_LENGTH + 1);
    for (const badId of ["\ud800", "\ud801", tooLong]) {
      expect((await tool("add_ideas", { notebookId: badId, provider: "claude", ideas: [mitocondria] })).isError).toBe(
        true,
      );
      expect((await tool("add_cards", { ideaId: badId, cards: [{ prompt: "¿?" }] })).isError).toBe(true);
      expect(
        (await tool("link_ideas", { links: [{ from: badId, to: ids[0], type: "related" }] })).isError,
      ).toBe(true);
      expect((await tool("record_review", { ideaId: badId, form: "recall", grade: "good" })).isError).toBe(true);
    }
  });

  it("updatedAt crece estrictamente en el mismo milisegundo y con reloj atrasado (también en propuestas de bandeja), y el feedback de reintento no cambia si luego entra un repaso anterior", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mnemia-mono-"));
    try {
      for (const store of [
        memoryStore(undefined, { now: () => clock }),
        jsonFileStore(join(dir, "store.json"), { now: () => clock }),
      ]) {
        const { tool, client } = await connect(store);
        clock = new Date("2026-12-07T10:00:00.000Z");
        const nb = (await tool("create_notebook", { title: "Física" })).data;
        const { ids } = (
          await tool("add_ideas", { notebookId: nb.id, provider: "claude", ideas: [mitocondria, cloroplasto] })
        ).data;
        const [a, b] = ids as [string, string];

        // Propuestas en bandeja: add_cards, link_ideas y poda al borrar avanzan updatedAt estrictamente aunque el reloj no avance o retroceda.
        expect((await store.getIdea(a))?.idea.updatedAt).toBeUndefined();
        await tool("add_cards", { ideaId: a, cards: [{ form: "apply", prompt: "¿Aplicación 1?" }] });
        const u1 = (await store.getIdea(a))!.idea.updatedAt!;
        expect(new Date(u1).getTime()).toBeGreaterThan(new Date("2026-12-07T10:00:00.000Z").getTime());

        // Mismo milisegundo: segundo add_cards sube +1 ms.
        await tool("add_cards", { ideaId: a, cards: [{ form: "apply", prompt: "¿Aplicación 2?" }] });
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

        // Reintentar r-orig conserva el feedback original (askWhy: false), no cambia a true por r-earlier.
        const retry = (await tool("record_review", { reviewId: "r-orig", ideaId: a, form: "recall", grade: "again" })).data;
        expect(retry.duplicate).toBe(true);
        expect(retry.feedback.askWhy).toBe(false);

        expect(nextUpdatedAt({ createdAt: "2026-12-07T10:00:00.000Z", updatedAt: "2026-12-07T10:00:00.005Z" }, new Date("2026-12-07T09:00:00.000Z"))).toBe(
          "2026-12-07T10:00:00.006Z",
        );
        await client.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("borrar una idea conserva su historial y reglas temporales, los rechazos recordados se indexan por (id, ideaId, reviewedAt) con desalojo por orden de inserción, y el historial compactado avisa con precisión", async () => {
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

        // Borrar una idea de la bandeja sigue rechazando repasos fechados mientras estuvo en bandeja o antes de crearse.
        await store.addIdeas([
          { idea: mk("inbox-del", "2026-12-07T10:00:00.000Z"), status: "inbox", deferFirstReview: true },
          { idea: mk("active-del", "2026-12-07T10:00:00.000Z"), status: "active", deferFirstReview: true },
        ]);
        await store.deleteIdea("inbox-del", { at: "2026-12-09T12:00:00.000Z" });
        expect(
          await store.review({
            id: "r-del-before",
            ideaId: "inbox-del",
            form: "recall",
            grade: "good",
            reviewedAt: "2026-12-07T09:00:00.000Z",
          }),
        ).toEqual({ ok: false, reason: "before_idea" });
        expect(
          await store.review({
            id: "r-del-inbox",
            ideaId: "inbox-del",
            form: "recall",
            grade: "good",
            reviewedAt: "2026-12-08T12:00:00.000Z",
          }),
        ).toEqual({ ok: false, reason: "not_active", status: "inbox" });

        // Idea activa aplazada borrada antes de firstReviewFrom: rechaza too_early y acepta si se borra después y el repaso es válido.
        await store.deleteIdea("active-del", { at: "2026-12-09T12:00:00.000Z" });
        expect(
          await store.review({
            id: "r-del-early",
            ideaId: "active-del",
            form: "recall",
            grade: "good",
            reviewedAt: "2026-12-07T15:00:00.000Z",
          }),
        ).toMatchObject({ ok: false, reason: "too_early" });
        expect(
          await store.review({
            id: "r-del-valid",
            ideaId: "active-del",
            form: "recall",
            grade: "good",
            reviewedAt: "2026-12-09T10:00:00.000Z",
          }),
        ).toMatchObject({ ok: true, deleted: true });

        // Dos rechazos con el mismo id y distinta reviewedAt no se sobrescriben, añadir durationMs devuelve el rechazo recordado,
        // y los rechazos recordados se comprueban antes que los repasos aceptados.
        await store.addIdeas([{ idea: mk("live", "2026-12-07T10:00:00.000Z"), status: "inbox" }]);
        const rej1 = await store.review({
          id: "same-id",
          ideaId: "live",
          form: "recall",
          grade: "good",
          reviewedAt: "2026-12-07T11:00:00.000Z",
        });
        expect(rej1).toEqual({ ok: false, reason: "not_active", status: "inbox" });
        const rej2 = await store.review({
          id: "same-id",
          ideaId: "live",
          form: "recall",
          grade: "good",
          reviewedAt: "2026-12-07T12:00:00.000Z",
        });
        expect(rej2).toEqual({ ok: false, reason: "not_active", status: "inbox" });

        // Aceptamos la idea a las 13:00 y entra `same-id` a las 14:00.
        await store.setIdeaStatus(["live"], "active", { at: "2026-12-07T13:00:00.000Z" });
        expect(
          await store.review({
            id: "same-id",
            ideaId: "live",
            form: "recall",
            grade: "good",
            reviewedAt: "2026-12-07T14:00:00.000Z",
          }),
        ).toMatchObject({ ok: true });

        // Reenviar cualquiera de las dos ternas rechazadas (incluso añadiendo durationMs) devuelve el rechazo recordado, NO duplicate_conflict.
        expect(
          await store.review({
            id: "same-id",
            ideaId: "live",
            form: "recall",
            grade: "good",
            durationMs: 4200,
            reviewedAt: "2026-12-07T11:00:00.000Z",
          }),
        ).toEqual({ ok: false, reason: "not_active", status: "inbox" });
        expect(
          await store.review({
            id: "same-id",
            ideaId: "live",
            form: "recall",
            grade: "good",
            durationMs: 9000,
            reviewedAt: "2026-12-07T12:00:00.000Z",
          }),
        ).toEqual({ ok: false, reason: "not_active", status: "inbox" });

        // Historial compactado devuelve history_compacted en vez de afirmar falsamente que estaba archivada.
        for (let i = 0; i < 80; i += 1) {
          const t1 = new Date(Date.UTC(2026, 11, 10, 0, i * 2)).toISOString();
          const t2 = new Date(Date.UTC(2026, 11, 10, 0, i * 2 + 1)).toISOString();
          await store.setIdeaStatus(["live"], "archived", { at: t1 });
          await store.restoreIdeas(["live"], { at: t2 });
        }
        const compacted = await store.review({
          id: "r-old-compacted",
          ideaId: "live",
          form: "recall",
          grade: "good",
          reviewedAt: "2026-12-08T10:00:00.000Z",
        });
        expect(compacted).toMatchObject({ ok: false, reason: "history_compacted" });
        const d = statusDecisionAt(
          "active",
          (await store.getIdea("live"))!.statusHistory,
          "2026-12-07T10:00:00.000Z",
          new Date("2026-12-08T10:00:00.000Z").getTime(),
          0,
        );
        expect(d).toMatchObject({ active: false, reason: "history_compacted" });
      }

      // Desalojo por orden de inserción aunque todos los rechazos compartan la misma fecha rejectedAt (o con reloj atrasado).
      const list: StoredRejection[] = [];
      const sameTs = "2026-12-07T10:00:00.000Z";
      for (let i = 0; i < MAX_REJECTED_REVIEWS + 3; i += 1) {
        list.push({
          id: `r-${i}`,
          ideaId: "i1",
          reviewedAt: sameTs,
          outcome: { ok: false, reason: "not_found" },
          // Fechas en orden inverso para demostrar que el desalojo sigue el orden de inserción, no rejectedAt.
          rejectedAt: new Date(new Date(sameTs).getTime() - i * 1000).toISOString(),
        });
      }
      pruneRejectedReviews(list, new Date(sameTs).getTime());
      expect(list).toHaveLength(MAX_REJECTED_REVIEWS);
      expect(list[0]?.id).toBe("r-3");
      expect(list[list.length - 1]?.id).toBe(`r-${MAX_REJECTED_REVIEWS + 2}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("borrar una idea conserva su mapa de tarjetas (vigentes y retiradas) y valida igual que si estuviera viva", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mnemia-del-cards-"));
    try {
      for (const store of [
        memoryStore(undefined, { now: () => clock }),
        jsonFileStore(join(dir, "store.json"), { now: () => clock }),
      ]) {
        clock = new Date("2026-12-07T10:00:00.000Z");
        await store.createNotebook({ id: "nb", title: "Bio", language: "es", createdAt: clock.toISOString() });
        await store.addIdeas([
          {
            idea: {
              id: "i-cards",
              notebookId: "nb",
              title: "Mitocondria",
              rubric: ["ATP"],
              topics: [],
              links: [],
              cards: [
                { id: "card-explain", form: "explain", prompt: "¿Por qué?", media: [] },
                { id: "card-retired", form: "apply", prompt: "¿Dónde?", media: [] },
              ],
              createdAt: "2026-12-07T10:00:00.000Z",
            },
            status: "active",
          },
        ]);
        // Retiramos card-retired editando la idea.
        clock = new Date("2026-12-07T11:00:00.000Z");
        await store.updateIdeas(["i-cards"], (found) => {
          const cur = found.get("i-cards")!;
          return {
            save: new Map([["i-cards", { ...cur, cards: [cur.cards[0]!] }]]),
            result: true,
          };
        });
        // Borramos la idea a las 12:00.
        await store.deleteIdea("i-cards", { at: "2026-12-07T12:00:00.000Z" });

        // Una tarjeta ajena sigue rechazándose tras el borrado (no se cuela en applied).
        expect(
          await store.review({
            id: "r-bogus-card",
            ideaId: "i-cards",
            cardId: "not-in-idea",
            form: "recall",
            grade: "good",
            reviewedAt: "2026-12-07T11:30:00.000Z",
          }),
        ).toMatchObject({ ok: false, reason: "card_mismatch" });

        // Una tarjeta vigente sin `form` conserva su forma real (`explain`), sin inferir `recall`.
        expect(
          await store.review({
            id: "r-valid-explain",
            ideaId: "i-cards",
            cardId: "card-explain",
            grade: "good",
            reviewedAt: "2026-12-07T11:31:00.000Z",
          }),
        ).toMatchObject({ ok: true, deleted: true, review: { id: "r-valid-explain", form: "explain" } });

        // Una tarjeta retirada conservada al borrarla mantiene su forma original (`apply`).
        expect(
          await store.review({
            id: "r-valid-retired",
            ideaId: "i-cards",
            cardId: "card-retired",
            grade: "good",
            reviewedAt: "2026-12-07T11:32:00.000Z",
          }),
        ).toMatchObject({ ok: true, deleted: true, review: { id: "r-valid-retired", form: "apply" } });

        // Sin cardId pero con form explícita (pregunta al vuelo) sigue entrando.
        expect(
          await store.review({
            id: "r-adhoc-tell",
            ideaId: "i-cards",
            form: "tell",
            grade: "good",
            reviewedAt: "2026-12-07T11:33:00.000Z",
          }),
        ).toMatchObject({ ok: true, deleted: true, review: { id: "r-adhoc-tell", form: "tell" } });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retira bloqueos huérfanos con el propio PID, anteriores al arranque o inválidos ({}), avisa al agotar generaciones o sin enlaces duros, y el historial compactado ignora el margen de reloj", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mnemia-lock-recovery-"));
    try {
      const file = join(dir, "store.json");
      const store = jsonFileStore(file, { lockTimeoutMs: 500, lockRetryMs: 10 });

      // 1) Bloqueo con el PID de este proceso creado antes de que este proceso arrancara (PID reutilizado) → se retira solo.
      const beforeThisProcess = Date.now() - process.uptime() * 1000 - 1_000;
      writeFileSync(
        `${file}.lock`,
        JSON.stringify({ pid: process.pid, token: "orphan-self-pid", host: hostname(), createdAt: beforeThisProcess }),
      );
      await store.createNotebook({
        id: "nb-self",
        title: "Tras PID propio huérfano",
        language: "es",
        createdAt: "2026-12-07T10:00:00.000Z",
      });
      expect((await store.listNotebooks()).map((n) => n.id)).toContain("nb-self");

      // 1b) Con el PID de este proceso pero creado después de su arranque es de otro hilo o de otra copia del
      // almacén: está vivo, no se roba, y el error dice que es este mismo proceso y cómo salir.
      writeFileSync(
        `${file}.lock`,
        JSON.stringify({ pid: process.pid, token: "otro-hilo", host: hostname(), createdAt: Date.now() }),
      );
      await expect(
        store.createNotebook({ id: "nb-hilo", title: "No entra", language: "es", createdAt: "2026-12-07T10:00:30.000Z" }),
      ).rejects.toThrow(/este mismo proceso.*borra/s);
      expect(JSON.parse(readFileSync(`${file}.lock`, "utf8")).token).toBe("otro-hilo");
      expect((await store.listNotebooks()).map((n) => n.id)).not.toContain("nb-hilo");
      rmSync(`${file}.lock`);

      // 2) Bloqueo creado antes del arranque de la máquina aunque lleve un PID vivo → se retira solo.
      const liveChild = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
      try {
        const preBootMs = Date.now() - uptime() * 1000 - 180_000;
        writeFileSync(
          `${file}.lock`,
          JSON.stringify({ pid: liveChild.pid!, token: "pre-boot-tok", host: hostname(), createdAt: preBootMs }),
        );
        await store.createNotebook({
          id: "nb-preboot",
          title: "Tras reinicio",
          language: "es",
          createdAt: "2026-12-07T10:01:00.000Z",
        });
        expect((await store.listNotebooks()).map((n) => n.id)).toContain("nb-preboot");
      } finally {
        liveChild.kill();
        await new Promise<void>((resolve) => liveChild.once("exit", () => resolve()));
      }

      // 3) Bloqueo con objeto JSON sin pid ni token válidos (`{}`) → se trata como abandonado y se retira enseguida.
      writeFileSync(`${file}.lock`, "{}");
      await store.createNotebook({
        id: "nb-empty-obj",
        title: "Tras JSON vacío de bloqueo",
        language: "es",
        createdAt: "2026-12-07T10:02:00.000Z",
      });
      expect((await store.listNotebooks()).map((n) => n.id)).toContain("nb-empty-obj");

      // 4) 16 limpiadores muertos seguidos para el mismo bloqueo → error específico nombrando .lock y cómo desbloquearlo.
      const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"]);
      const deadPid = deadChild.pid!;
      await new Promise<void>((resolve) => deadChild.once("exit", () => resolve()));
      writeFileSync(
        `${file}.lock`,
        JSON.stringify({ pid: deadPid, token: "stuck-tok", host: hostname(), createdAt: Date.now() }),
      );
      for (let g = 0; g < 16; g += 1) {
        writeFileSync(
          `${file}.lock.reap.stuck-tok.${g}`,
          JSON.stringify({ pid: deadPid, token: `dead-reap-${g}`, host: hostname(), createdAt: Date.now() }),
        );
      }
      await expect(
        store.createNotebook({
          id: "nb-exhausted",
          title: "No entra",
          language: "es",
          createdAt: "2026-12-07T10:03:00.000Z",
        }),
      ).rejects.toThrow(
        new RegExp(`${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.lock.*agotar 16.*borra`, "i"),
      );
      unlinkSync(`${file}.lock`);
      for (let g = 0; g < 16; g += 1) unlinkSync(`${file}.lock.reap.stuck-tok.${g}`);

      // 5) Bloqueo de otra máquina (o cambio de nombre del equipo): error nombra el .lock y explica cómo salir.
      writeFileSync(
        `${file}.lock`,
        JSON.stringify({ pid: deadPid, token: "other-tok", host: "equipo-anterior.local", createdAt: Date.now() }),
      );
      const shortStore = jsonFileStore(file, { lockTimeoutMs: 80, lockRetryMs: 10 });
      await expect(
        shortStore.createNotebook({
          id: "nb-other",
          title: "No entra",
          language: "es",
          createdAt: "2026-12-07T10:04:00.000Z",
        }),
      ).rejects.toThrow(/equipo-anterior\.local.*para todos los servidores.*borra/i);
      unlinkSync(`${file}.lock`);

      // 6) Sistema de archivos sin enlaces duros (exFAT / FAT: EPERM / ENOTSUP) → error claro en español.
      for (const code of ["EPERM", "ENOTSUP"] as const) {
        const fakeLink = async () => {
          const err = new Error("not supported") as NodeJS.ErrnoException;
          err.code = code;
          throw err;
        };
        await expect(linkLockFile(`${file}.cand`, `${file}.lock`, fakeLink)).rejects.toThrow(
          /enlaces duros.*exFAT o FAT/i,
        );
      }

      // 7) Historial compactado: 1 ms antes de la primera entrada conservada falla cerrado incluso con margen de 5 min.
      const decision = statusDecisionAt(
        "active",
        [{ status: "active", at: "2026-12-10T10:00:00.000Z" }],
        "2026-12-07T10:00:00.000Z",
        new Date("2026-12-10T09:59:59.999Z").getTime(),
        5 * 60_000,
      );
      expect(decision).toEqual({
        active: false,
        reason: "history_compacted",
        retainedFrom: "2026-12-10T10:00:00.000Z",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bandeja por MCP expone updatedAt y protege accept_ideas/archive_ideas con expectedUpdatedAt y expectedStatus, y reintentar una puente sin bridge conserva repeatInSession: false", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mnemia-mcp-inbox-bridge-"));
    try {
      for (const store of [
        memoryStore(undefined, { now: () => clock }),
        jsonFileStore(join(dir, "store.json"), { now: () => clock }),
      ]) {
        const { tool, client } = await connect(store);
        clock = new Date("2026-12-07T10:00:00.000Z");
        const nb = (await tool("create_notebook", { title: "Historia" })).data;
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
        await tool("add_cards", { ideaId: a, cards: [{ form: "apply", prompt: "¿Caso?" }] });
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

        // Reintento de una tarjeta puente (`again` con `bridge: true`) omitiendo `bridge` conserva repeatInSession: false y sessionFinished: true.
        clock = new Date("2026-12-09T10:00:00.000Z");
        const firstBridge = (
          await tool("record_review", {
            reviewId: "bridge-retry-id",
            ideaId: b,
            form: "explain",
            pace: "deep",
            grade: "again",
            bridge: true,
          })
        ).data;
        expect(firstBridge.feedback.repeatInSession).toBe(false);
        expect(firstBridge.sessionFinished).toBe(true);

        const retryWithoutBridge = (
          await tool("record_review", {
            reviewId: "bridge-retry-id",
            ideaId: b,
            form: "explain",
            pace: "deep",
            grade: "again",
          })
        ).data;
        expect(retryWithoutBridge.duplicate).toBe(true);
        expect(retryWithoutBridge.feedback.repeatInSession).toBe(false);
        expect(retryWithoutBridge.sessionFinished).toBe(true);
        expect(retryWithoutBridge.nextIdeaId).toBeNull();

        await client.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
