import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMnemiaServer } from "./server.js";
import { memoryStore } from "./store.js";

const TITLE = "Hay un riesgo de datos cuando una instrucción necesita un resultado que otra anterior aún no ha escrito";
const RECALL = {
  form: "recall",
  prompt: "¿Qué tiene que pasar entre dos instrucciones para que haya un riesgo de datos?",
  answer: "Que la segunda lea lo que la primera aún no ha escrito.",
};
const APPLY = {
  form: "apply",
  prompt: "add x1,x2,x3 y después sub x4,x1,x5, sin anticipación: ¿qué riesgo hay?",
  answer: "De datos: sub lee x1 antes de que add lo escriba.",
};

// Una idea como las de antes de la guía: un rótulo, una rúbrica que es una lista y una tarjeta que pide enumerar.
const old = {
  title: "Tipos de riesgos de un procesador segmentado",
  rubric: ["Estructurales", "De datos", "De control", "Se resuelven con burbujas", "O con anticipación"],
  explanation: "Hay tres tipos de riesgo.",
  topics: ["segmentación"],
  cards: [
    { form: "recall", prompt: "Enumera y define los tres tipos de riesgo.", answer: "Estructural, de datos y de control." },
    { form: "explain", prompt: "¿Por qué aparecen?" },
  ],
};

type Card = { id: string; form: string; prompt: string; answer?: string };
type Whole = { id: string; title: string; rubric: string[]; explanation?: string; topics: string[]; cards: Card[]; links: unknown[]; status: string; updatedAt: string | null };

async function connect() {
  let clock = new Date("2026-12-07T09:00:00.000Z").getTime();
  const store = memoryStore();
  // Cada lectura del reloj avanza un segundo: las versiones (`updatedAt`) salen distintas y en orden.
  const server = createMnemiaServer(store, { now: () => new Date((clock += 1000)) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { type: string; text: string }[])[0]!.text;
    return { isError: r.isError === true, data: r.isError ? text : JSON.parse(text) };
  };
  const notebook = (await tool("create_notebook", { title: "Arquitectura" })).data as { id: string };
  const add = async (...ideas: object[]) =>
    (await tool("add_ideas", { notebookId: notebook.id, ideas, warningsReviewed: true })).data.ids as string[];
  const whole = async (id: string) => ((await tool("get_ideas", { ideaIds: [id] })).data.ideas as Whole[])[0]!;
  return { client, tool, store, notebook, add, whole };
}

describe("get_ideas", () => {
  it("devuelve las ideas enteras, con el id y la respuesta de cada tarjeta, y dice cuáles no existen", async () => {
    const { tool, add } = await connect();
    const [id] = await add(old);
    const { data } = await tool("get_ideas", { ideaIds: [id, "no-existe", id] });
    expect(data.missing).toEqual(["no-existe"]);
    expect(data.ideas).toHaveLength(1);
    expect(data.ideas[0]).toMatchObject({
      id,
      title: old.title,
      rubric: old.rubric,
      explanation: old.explanation,
      topics: old.topics,
      links: [],
      status: "inbox",
      phase: "new",
      updatedAt: null,
    });
    expect(data.ideas[0].cards).toMatchObject(old.cards);
    expect(data.ideas[0].cards.every((c: Card) => typeof c.id === "string")).toBe(true);
  });
});

describe("update_idea", () => {
  it("el esquema publicado pide la forma de cada tarjeta, su respuesta en recordar y aplicar, y admite su id", async () => {
    const { client } = await connect();
    const schema = (await client.listTools()).tools.find((t) => t.name === "update_idea")!.inputSchema as any;
    expect(schema.required).toEqual(["ideaId"]);
    const [needs, free] = schema.properties.cards.items.anyOf;
    expect(needs.required).toEqual(expect.arrayContaining(["prompt", "form", "answer"]));
    expect(needs.properties.form.enum).toEqual(["recall", "apply"]);
    expect(needs.properties.form.default).toBeUndefined();
    expect(free.required).toEqual(expect.arrayContaining(["prompt", "form"]));
    expect(free.required).not.toContain("answer");
    for (const branch of [needs, free]) {
      expect(branch.properties.id).toBeDefined();
      expect(branch.required).not.toContain("id");
    }
  });

  it("corrige una idea activa sin tocar su progreso, su situación ni sus enlaces", async () => {
    const { tool, add, whole, store } = await connect();
    const [id, other] = await add(old, { title: "Otra idea", rubric: ["Otra"], cards: [{ prompt: "¿Otra?", answer: "Sí." }] });
    await tool("accept_ideas", { ideaIds: [id, other] });
    await tool("link_ideas", { links: [{ from: id, to: other, type: "prerequisite" }] });
    const before = await whole(id!);
    const stateBefore = (await store.getIdea(id!))!.state;
    const [recall, explain] = before.cards as [Card, Card];

    const result = await tool("update_idea", {
      ideaId: id,
      title: TITLE,
      rubric: ["Depende de un resultado anterior", "Que todavía no está escrito"],
      explanation: "Si sub lee x1 antes de que add lo escriba, usa un valor viejo.",
      topics: ["Riesgos"],
      cards: [{ id: recall.id, ...RECALL }, APPLY],
      expectedUpdatedAt: before.updatedAt,
    });
    expect(result.isError).toBe(false);
    expect(result.data.retiredCards).toBe(1);
    expect(result.data.cards.map((c: Card) => c.form)).toEqual(["recall", "apply"]);

    const after = await whole(id!);
    expect(after).toMatchObject({
      title: TITLE,
      rubric: ["Depende de un resultado anterior", "Que todavía no está escrito"],
      explanation: "Si sub lee x1 antes de que add lo escriba, usa un valor viejo.",
      topics: ["riesgos"],
      links: [{ type: "prerequisite", ideaId: other }],
      status: "active",
      updatedAt: result.data.updatedAt,
    });
    // La tarjeta que traía su id es la misma con el texto nuevo; la otra es nueva y la que faltaba se retira.
    expect(after.cards[0]).toMatchObject({ id: recall.id, ...RECALL });
    expect(after.cards[1]).toMatchObject(APPLY);
    expect(after.cards[1]!.id).not.toBe(explain.id);
    const stored = (await store.getIdea(id!))!;
    expect(stored.state).toEqual(stateBefore);
    expect(Object.keys(stored.retiredCards ?? {})).toEqual([explain.id]);
    expect(stored.retiredCards![explain.id]!.form).toBe("explain");
  });

  it("lo que no se pasa se queda como está, y null quita la explicación", async () => {
    const { tool, add, whole } = await connect();
    const [id] = await add(old);
    const before = await whole(id!);
    expect((await tool("update_idea", { ideaId: id, topics: ["riesgos"] })).isError).toBe(false);
    const after = await whole(id!);
    expect(after).toMatchObject({ title: old.title, rubric: old.rubric, explanation: old.explanation, topics: ["riesgos"] });
    expect(after.cards).toEqual(before.cards);
    expect((await tool("update_idea", { ideaId: id, explanation: null })).isError).toBe(false);
    expect((await whole(id!)).explanation).toBeUndefined();
    expect((await tool("update_idea", { ideaId: id, explanation: "  " })).isError).toBe(false);
    expect((await whole(id!)).explanation).toBeUndefined();
  });

  it("revisa cómo queda la idea: con avisos no guarda nada, y guarda al reintentar con los avisos revisados", async () => {
    const { tool, add, whole } = await connect();
    const [id] = await add(old);
    const before = await whole(id!);
    // Cambiar solo el título deja la rúbrica de cinco puntos y la tarjeta que enumera.
    const first = await tool("update_idea", { ideaId: id, title: TITLE });
    expect(first.isError).toBe(true);
    expect(first.data).toContain("No se ha guardado nada");
    expect(first.data).toContain("update_idea");
    expect(first.data).toContain("5 puntos");
    expect(await whole(id!)).toEqual(before);
    const second = await tool("update_idea", { ideaId: id, title: TITLE, warningsReviewed: true });
    expect(second.isError).toBe(false);
    expect((await whole(id!)).title).toBe(TITLE);
  });

  it("no guarda nada si la idea cambió después de leerla", async () => {
    const { tool, add, whole } = await connect();
    const [id] = await add(old);
    const seen = await whole(id!);
    await tool("add_cards", { ideaId: id, cards: [{ form: "tell", prompt: "Cuéntala entera." }] });
    const stale = await tool("update_idea", { ideaId: id, topics: ["riesgos"], expectedUpdatedAt: seen.updatedAt });
    expect(stale.isError).toBe(true);
    expect(stale.data).toContain("ha cambiado");
    const current = await whole(id!);
    expect(current.topics).toEqual(old.topics);
    expect((await tool("update_idea", { ideaId: id, topics: ["riesgos"], expectedUpdatedAt: current.updatedAt })).isError).toBe(false);
  });

  it("rechaza tarjetas sin respuesta, con otra forma, repetidas o que no son de la idea, sin guardar nada", async () => {
    const { tool, add, whole } = await connect();
    const [id] = await add(old);
    const before = await whole(id!);
    const [recall, explain] = before.cards as [Card, Card];
    const attempt = (cards: object[]) => tool("update_idea", { ideaId: id, cards, warningsReviewed: true });

    expect((await attempt([{ id: recall.id, form: "recall", prompt: "¿Qué es un riesgo de datos?" }])).data).toContain('"answer"');
    expect((await attempt([{ id: recall.id, prompt: "¿Qué es?", answer: "Eso." }])).data).toContain('"form"');
    const otherForm = await attempt([{ id: explain.id, ...RECALL }]);
    expect(otherForm.isError).toBe(true);
    expect(otherForm.data).toContain('es de forma "explain"');
    expect((await attempt([{ id: recall.id, ...RECALL }, { id: recall.id, ...RECALL }])).data).toContain("repetida");
    expect((await attempt([{ id: "de-otra-idea", ...RECALL }])).data).toContain("no tiene ninguna tarjeta");
    expect((await attempt([])).isError).toBe(true);
    expect(await whole(id!)).toEqual(before);
  });

  it("dice qué falta cuando no hay nada que cambiar o la idea no existe", async () => {
    const { tool, add } = await connect();
    const [id] = await add(old);
    expect((await tool("update_idea", { ideaId: id })).data).toContain("nada que cambiar");
    expect((await tool("update_idea", { ideaId: "no-existe", topics: ["x"] })).data).toContain("No existe la idea no-existe");
  });
});

describe("unlink_ideas", () => {
  it("quita contraste y relacionada de las dos ideas, y un prerrequisito de la que lo tenía", async () => {
    const { tool, add, whole } = await connect();
    const [a, b, c] = (await add(
      { title: "A", rubric: ["a"], cards: [{ prompt: "¿A?", answer: "a" }] },
      { title: "B", rubric: ["b"], cards: [{ prompt: "¿B?", answer: "b" }] },
      { title: "C", rubric: ["c"], cards: [{ prompt: "¿C?", answer: "c" }] },
    )) as [string, string, string];
    await tool("link_ideas", {
      links: [
        { from: a, to: b, type: "contrast" },
        { from: a, to: c, type: "related" },
        { from: b, to: c, type: "prerequisite" },
      ],
    });
    const versionOfC = (await whole(c)).updatedAt;

    const result = await tool("unlink_ideas", {
      links: [
        { from: b, to: a, type: "contrast" },
        { from: b, to: c, type: "prerequisite" },
        { from: c, to: b, type: "prerequisite" },
        { from: a, to: b, type: "related" },
      ],
    });
    expect(result.data).toEqual({ unlinked: 2, notLinked: 2 });
    expect((await whole(a)).links).toEqual([{ type: "related", ideaId: c }]);
    expect((await whole(b)).links).toEqual([]);
    // C no tenía ninguno de los enlaces quitados: ni cambia ni avanza de versión.
    expect((await whole(c)).links).toEqual([{ type: "related", ideaId: a }]);
    expect((await whole(c)).updatedAt).toBe(versionOfC);

    expect((await tool("unlink_ideas", { links: [{ from: a, to: c, type: "related" }] })).data).toEqual({ unlinked: 1, notLinked: 0 });
    expect((await whole(c)).links).toEqual([]);
    const missing = await tool("unlink_ideas", { links: [{ from: a, to: "no-existe", type: "related" }] });
    expect(missing.isError).toBe(true);
    expect(missing.data).toContain("no-existe");
  });
});
