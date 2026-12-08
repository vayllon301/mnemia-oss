import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createScheduler, newSchedulingState, replayReviews } from "@mnemia/scheduler";
import { createMnemiaServer, SERVER_VERSION } from "./server.js";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonFileStore, memoryStore, STORE_VERSION, type Store } from "./store.js";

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
    expect((await tool("accept_ideas", { ideaIds: [added.ids[0]] })).data).toEqual({ accepted: [added.ids[0]] });
    expect((await tool("archive_ideas", { ideaIds: [added.ids[1]] })).data).toEqual({ archived: [added.ids[1]] });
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
    expect((await tool("restore_ideas", { ideaIds: [...ids, ...inboxIds] })).data).toEqual({ restored: ids });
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

        // Borrar i1 con fecha explícita conserva repasos, bloquea reutilizar el id y acepta repasos anteriores al borrado (no posteriores).
        expect(await store.deleteIdea("i1", { at: "2026-12-12T18:00:00.000Z" })).toBe(true);
        expect((await store.listReviews()).map((r) => r.id)).toEqual(["r-early", "r-late", "r-before-arch"]);
        expect(
          await store.review({
            id: "r-before-del",
            ideaId: "i1",
            cardId: "i1-c2",
            grade: "good",
            reviewedAt: "2026-12-12T17:00:00.000Z",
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
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
