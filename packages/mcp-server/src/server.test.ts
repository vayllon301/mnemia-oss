import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createScheduler, newSchedulingState, replayReviews } from "@mnemia/scheduler";
import { createMnemiaServer } from "./server.js";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonFileStore, memoryStore } from "./store.js";

let clock = new Date("2026-12-07T09:00:00.000Z");

async function connect(store = memoryStore()) {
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
  return { client, tool };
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

async function seeded() {
  const ctx = await connect();
  const notebook = (await ctx.tool("create_notebook", { title: "Biología" })).data;
  const { ids } = (await ctx.tool("add_ideas", { notebookId: notebook.id, provider: "claude", ideas: [mitocondria, cloroplasto] })).data;
  return { ...ctx, notebook, ids: ids as string[] };
}

describe("servidor MCP", () => {
  it("expone las herramientas", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_cards",
      "add_ideas",
      "create_notebook",
      "get_review_session",
      "get_stats",
      "link_ideas",
      "list_ideas",
      "list_notebooks",
      "record_review",
    ]);
  });

  it("crea ideas, las repasa y programa la idea, no la tarjeta", async () => {
    const { tool, notebook } = await seeded();
    expect((await tool("list_notebooks")).data).toEqual([{ id: notebook.id, title: "Biología", ideas: 2, due: 0, new: 2 }]);

    const session = (await tool("get_review_session")).data;
    expect(session).toHaveLength(2);
    const first = session[0];
    expect(first).toMatchObject({ title: mitocondria.title, isNew: true, card: { form: "recall", answer: "ATP" } });

    expect(first).toMatchObject({ pace: "light", card: { media: [] } });
    const graded = (await tool("record_review", { ideaId: first.ideaId, cardId: first.card.id, pace: first.pace, grade: "good", confidence: 0.8 })).data;
    expect(graded.phase).not.toBe("new");

    // Tras el repaso la idea ya no es nueva, se pregunte con la tarjeta que se pregunte.
    const ideas = (await tool("list_ideas", { topic: " Célula" })).data;
    expect(ideas).toMatchObject([{ id: first.ideaId, forms: ["recall", "explain"], phase: graded.phase }]);
    expect((await tool("get_stats")).data).toMatchObject({ notebooks: 1, ideas: 2, cards: 3, reviews: 1 });
  });

  it("en ritmo profundo cambia la forma de un repaso a otro", async () => {
    const { tool, ids } = await seeded();
    const cardOf = async () => {
      const session = (await tool("get_review_session", { pace: "deep" })).data as { ideaId: string; card: { id: string; form: string } }[];
      return session.find((s) => s.ideaId === ids[0])!.card;
    };
    const before = await cardOf();
    expect(before.form).toBe("recall");
    // Si se falla, la idea no está asentada y se sigue preguntando en recordar.
    await tool("record_review", { ideaId: ids[0], cardId: before.id, pace: "deep", grade: "again" });
    clock = new Date("2026-12-08T09:00:00.000Z");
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

  it("la sesión devuelve los medios de la tarjeta", async () => {
    const at = "2026-12-07T09:00:00.000Z";
    const media = [{ kind: "image" as const, url: "https://ejemplo.org/celula.png", alt: "Una célula" }];
    const store = memoryStore();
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
      },
    ]);
    const { tool } = await connect(store);
    expect((await tool("get_review_session")).data[0].card.media).toEqual(media);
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

  it("el archivo de datos guarda y recupera, y rechaza los de otra versión", async () => {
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
      // Otra instancia (otro arranque del servidor) lee lo guardado.
      expect(await jsonFileStore(file).listNotebooks()).toMatchObject([{ id: "n1", title: "Biología" }]);

      const old = join(dir, "antiguo.json");
      writeFileSync(old, JSON.stringify({ decks: [], cards: [], states: {}, logs: [] }));
      await expect(jsonFileStore(old).listNotebooks()).rejects.toThrow(/otra versión/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
