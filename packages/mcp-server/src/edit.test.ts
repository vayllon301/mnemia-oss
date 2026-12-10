import { describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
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
  const handler = createMcpHandler(() => createMnemiaServer(store, { now: () => new Date((clock += 1000)) }), {
    responseMode: "auto",
  });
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
  const notebook = (await tool("create_notebook", { title: "Arquitectura", language: "es" })).data as { id: string };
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
    const [same, needs, free] = schema.properties.cards.items.anyOf;
    // Solo el id: la tarjeta se queda como está.
    expect(same).toMatchObject({ required: ["id"], additionalProperties: false });
    for (const key of ["form", "prompt", "answer"]) expect(same.properties[key]).toEqual({ not: {} });
    expect(needs.required).toEqual(expect.arrayContaining(["prompt", "form", "answer"]));
    expect(needs.properties.form.enum).toEqual(["recall", "apply"]);
    expect(needs.properties.form.default).toBeUndefined();
    expect(free.required).toEqual(expect.arrayContaining(["prompt", "form"]));
    expect(free.required).not.toContain("answer");
    for (const branch of [needs, free]) {
      expect(branch.additionalProperties).toBe(false);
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
    expect(first.data).toContain("Nothing was saved");
    expect(first.data).toContain("update_idea");
    expect(first.data).toContain("5 points");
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
    expect(stale.data).toContain("has changed");
    const current = await whole(id!);
    expect(current.topics).toEqual(old.topics);
    expect((await tool("update_idea", { ideaId: id, topics: ["riesgos"], expectedUpdatedAt: current.updatedAt })).isError).toBe(false);
  });

  it("rechaza tarjetas sin respuesta, con otra forma, repetidas o que no son de la idea, sin guardar nada", async () => {
    const { tool, add, whole } = await connect();
    const [id] = await add(old);
    const before = await whole(id!);
    const [recall, explain] = before.cards as [Card, Card];
    const attempt = (cards: object[]) =>
      tool("update_idea", { ideaId: id, cards, expectedUpdatedAt: before.updatedAt, warningsReviewed: true });

    expect((await attempt([{ id: recall.id, form: "recall", prompt: "¿Qué es un riesgo de datos?" }])).data).toContain('"answer"');
    expect((await attempt([{ id: recall.id, prompt: "¿Qué es?", answer: "Eso." }])).data).toContain('"form"');
    const otherForm = await attempt([{ id: explain.id, ...RECALL }]);
    expect(otherForm.isError).toBe(true);
    expect(otherForm.data).toContain('has the form "explain"');
    expect((await attempt([{ id: recall.id, ...RECALL }, { id: recall.id, ...RECALL }])).data).toContain("is repeated");
    expect((await attempt([{ id: "de-otra-idea", ...RECALL }])).data).toContain("has no card");
    expect((await attempt([{ id: "de-otra-idea" }])).data).toContain("has no card");
    expect((await attempt([{ id: recall.id }, { id: recall.id }])).data).toContain("is repeated");
    // Una clave mal escrita no deja la tarjeta como estaba haciendo ver que se ha cambiado.
    const typo = await attempt([{ id: recall.id, question: "¿Qué es un riesgo de datos?" }]);
    expect(typo.isError).toBe(true);
    expect(typo.data).toContain("question");
    // Ni crea una tarjeta nueva retirando la que se quería conservar.
    for (const card of [RECALL, { form: "explain", prompt: "¿Por qué aparece?" }]) {
      const wrongKey = await attempt([{ cardId: recall.id, ...card }]);
      expect(wrongKey.isError).toBe(true);
      expect(wrongKey.data).toContain("cardId");
    }
    // Sin la versión leída no se cambian las tarjetas: podría retirar una añadida mientras tanto.
    const blind = await tool("update_idea", { ideaId: id, cards: [{ id: recall.id }], warningsReviewed: true });
    expect(blind.isError).toBe(true);
    expect(blind.data).toContain("expectedUpdatedAt");
    expect((await attempt([])).isError).toBe(true);
    expect(await whole(id!)).toEqual(before);
  });

  it("una tarjeta que solo trae su id se queda como está, aunque no tenga respuesta; la que trae texto se sustituye entera", async () => {
    const { tool, store, notebook, whole } = await connect();
    // Como las crea la app: recordar sin respuesta propia (vale la rúbrica) y explicar con la suya.
    await store.addIdeas([
      {
        idea: {
          id: "idea-app",
          notebookId: notebook.id,
          title: "La mitocondria produce el ATP de la célula",
          rubric: ["Produce ATP"],
          topics: [],
          links: [],
          cards: [
            { id: "c-recall", form: "recall", prompt: "¿Qué produce la mitocondria?", media: [{ kind: "image", url: "https://example.com/m.png" }] },
            { id: "c-explain", form: "explain", prompt: "¿Por que el musculo tiene tantas?", answer: "Porque gasta mucho ATP.", media: [] },
          ],
          createdAt: "2026-12-01T09:00:00.000Z",
        },
      },
    ]);
    const before = await whole("idea-app");
    const fixed = await tool("update_idea", {
      ideaId: "idea-app",
      cards: [{ id: "c-recall" }, { id: "c-explain", form: "explain", prompt: "¿Por qué el músculo tiene tantas?" }],
      expectedUpdatedAt: before.updatedAt,
    });
    expect(fixed.isError).toBe(false);
    expect(fixed.data.retiredCards).toBe(0);
    const after = await whole("idea-app");
    expect(after.cards[0]).toEqual(before.cards[0]);
    // El texto nuevo sustituye a la tarjeta entera: la respuesta que no se repite se quita.
    expect(after.cards[1]).toEqual({ id: "c-explain", form: "explain", prompt: "¿Por qué el músculo tiene tantas?", media: [] });
  });

  it("dice qué falta cuando no hay nada que cambiar o la idea no existe", async () => {
    const { tool, add } = await connect();
    const [id] = await add(old);
    expect((await tool("update_idea", { ideaId: id })).data).toContain("nothing to change");
    expect((await tool("update_idea", { ideaId: "no-existe", topics: ["x"] })).data).toContain("Idea no-existe does not exist");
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

  it("quita un enlace a una idea que ya no existe", async () => {
    const { tool, store, notebook, whole } = await connect();
    await store.addIdeas([
      {
        idea: {
          id: "suelta",
          notebookId: notebook.id,
          title: "A",
          rubric: ["a"],
          topics: [],
          links: [
            { type: "related", ideaId: "borrada" },
            { type: "prerequisite", ideaId: "borrada" },
          ],
          cards: [{ id: "c", form: "recall", prompt: "¿A?", answer: "a", media: [] }],
          createdAt: "2026-12-01T09:00:00.000Z",
        },
      },
    ]);
    // Desde cualquiera de los dos lados en un enlace simétrico; el prerrequisito, solo desde quien lo tiene.
    const wrong = await tool("unlink_ideas", { links: [{ from: "borrada", to: "suelta", type: "prerequisite" }] });
    expect(wrong.isError).toBe(true);
    expect(wrong.data).toContain("borrada");
    const result = await tool("unlink_ideas", {
      links: [
        { from: "borrada", to: "suelta", type: "related" },
        { from: "suelta", to: "borrada", type: "prerequisite" },
      ],
    });
    expect(result.data).toEqual({ unlinked: 2, notLinked: 0 });
    expect((await whole("suelta")).links).toEqual([]);
  });

  it("un enlace suelto repetido en la llamada cuenta como ya quitado y no anula el resto", async () => {
    const { tool, store, notebook, add, whole } = await connect();
    const [b] = (await add({ title: "B", rubric: ["b"], cards: [{ prompt: "¿B?", answer: "b" }] })) as [string];
    await store.addIdeas([
      {
        idea: {
          id: "suelta",
          notebookId: notebook.id,
          title: "A",
          rubric: ["a"],
          topics: [],
          links: [{ type: "related", ideaId: "borrada" }],
          cards: [{ id: "c", form: "recall", prompt: "¿A?", answer: "a", media: [] }],
          createdAt: "2026-12-01T09:00:00.000Z",
        },
      },
    ]);
    await tool("link_ideas", { links: [{ from: "suelta", to: b, type: "contrast" }] });
    const result = await tool("unlink_ideas", {
      links: [
        { from: "suelta", to: b, type: "contrast" },
        { from: "suelta", to: "borrada", type: "related" },
        { from: "borrada", to: "suelta", type: "related" },
      ],
    });
    expect(result.data).toEqual({ unlinked: 2, notLinked: 1 });
    expect((await whole("suelta")).links).toEqual([]);
    expect((await whole(b)).links).toEqual([]);

    // Con un id equivocado de verdad no se quita nada de la llamada.
    await tool("link_ideas", { links: [{ from: "suelta", to: b, type: "contrast" }] });
    const wrong = await tool("unlink_ideas", {
      links: [
        { from: "suelta", to: b, type: "contrast" },
        { from: "suelta", to: "nunca-existio", type: "related" },
      ],
    });
    expect(wrong.isError).toBe(true);
    expect((await whole(b)).links).toEqual([{ type: "contrast", ideaId: "suelta" }]);
  });
});
