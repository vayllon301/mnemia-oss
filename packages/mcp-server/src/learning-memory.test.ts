import { describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createMnemiaServer } from "./server.js";
import { memoryStore, type Store } from "./store.js";
import { LOW_RETRIEVABILITY } from "./learning-memory.js";
import { goals } from "./pedagogy.js";

let clock = new Date("2026-11-01T09:00:00.000Z");
const at = (iso: string) => {
  clock = new Date(iso);
};

/** Cuenta las lecturas de ideas y repasos para comprobar que, desactivado, no se lee nada. */
function counting(store: Store) {
  const reads = { ideas: 0, reviews: 0 };
  const wrapped: Store = {
    ...store,
    listIdeas: (...args) => {
      reads.ideas += 1;
      return store.listIdeas(...args);
    },
    listReviews: () => {
      reads.reviews += 1;
      return store.listReviews();
    },
    listReviewsSince: (...args) => {
      reads.reviews += 1;
      return store.listReviewsSince!(...args);
    },
    listReviewsForIdeas: (ids) => {
      reads.reviews += 1;
      return store.listReviewsForIdeas ? store.listReviewsForIdeas(ids) : store.listReviews();
    },
  };
  return { wrapped, reads };
}

async function connect(store: Store) {
  const handler = createMcpHandler(() => createMnemiaServer(store, { now: () => clock }), { responseMode: "auto" });
  const transport = new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  const client = new Client({ name: "test", version: "0.0.0" }, { versionNegotiation: { mode: "auto" } });
  await client.connect(transport);
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { type: string; text: string }[])[0]!.text;
    return { isError: r.isError === true, text, data: r.isError ? text : JSON.parse(text) };
  };
  return { client, handler, tool };
}

const card = (prompt: string, answer: string) => ({ form: "recall" as const, prompt, answer });

// Dos cuadernos: aprendizaje automático y física/matemáticas. Las respuestas llevan marcas fáciles de buscar.
const ML = [
  {
    key: "gd",
    title: "Gradient descent moves parameters against the gradient to reduce the loss",
    topics: ["optimization"],
    rubric: ["Steps opposite to the gradient", "Step size set by the learning rate"],
    cards: [card("Why does gradient descent step against the gradient?", "ANSWER-GD because the gradient points uphill")],
  },
  {
    key: "adam",
    title: "Adam scales each parameter's step by running averages of past gradients and squared gradients",
    topics: ["adam", "optimization"],
    rubric: ["First and second moment estimates", "Per-parameter step size"],
    cards: [card("How does Adam choose a different step for each parameter?", "ANSWER-ADAM moment estimates per parameter")],
  },
  {
    key: "momentum",
    title: "Momentum accumulates past gradients so steps keep going through small bumps and damp oscillation",
    topics: ["optimization"],
    rubric: ["Velocity from past gradients", "Damps zig-zag across narrow valleys"],
    cards: [card("Why does momentum reduce zig-zagging in a narrow valley?", "ANSWER-MOMENTUM opposite components cancel")],
  },
  {
    key: "rmsprop",
    title: "RMSProp divides each step by the root of a running average of squared gradients",
    topics: ["optimization"],
    rubric: ["Only second moment", "No bias correction"],
    cards: [card("What does RMSProp divide each step by?", "ANSWER-RMSPROP root of mean squared gradients")],
  },
];
const MATH = [
  {
    key: "chain",
    title: "The chain rule multiplies derivatives along nested functions",
    topics: ["calculus"],
    rubric: ["Outer derivative times inner derivative"],
    cards: [card("Why does differentiating f(g(x)) need the derivative of g?", "ANSWER-CHAIN the inner function scales the change")],
  },
  {
    key: "ball",
    title: "A ball released on a hill rolls along the steepest descent of the slope",
    topics: ["mechanics"],
    rubric: ["Gravity component along the slope", "Steepest descent direction"],
    cards: [card("Which way does a ball released on a hill start to roll, and why?", "ANSWER-BALL along the steepest downhill direction")],
  },
];
const ANSWERS = [...ML, ...MATH].map((i) => i.cards[0]!.answer);
const PROMPTS = [...ML, ...MATH].map((i) => i.cards[0]!.prompt);

async function seeded(store: Store = memoryStore(undefined, { now: () => clock })) {
  at("2026-11-01T09:00:00.000Z");
  const ctx = await connect(store);
  const { tool } = ctx;
  const ml = (await tool("create_notebook", { title: "Machine learning", language: "en" })).data;
  const math = (await tool("create_notebook", { title: "Maths and physics", language: "en" })).data;
  const strip = ({ key: _key, ...idea }: (typeof ML)[number]) => idea;
  const mlIds = (await tool("add_ideas", { notebookId: ml.id, ideas: ML.map(strip), warningsReviewed: true })).data.ids as string[];
  const mathIds = (await tool("add_ideas", { notebookId: math.id, ideas: MATH.map(strip), warningsReviewed: true })).data.ids as string[];
  await tool("accept_ideas", { ideaIds: [...mlIds, ...mathIds] });
  const id: Record<string, string> = {};
  ML.forEach((i, n) => (id[i.key] = mlIds[n]!));
  MATH.forEach((i, n) => (id[i.key] = mathIds[n]!));
  // Adam necesita el descenso de gradiente, el momento y la regla de la cadena (en el otro cuaderno). Se confunde con RMSProp.
  await tool("link_ideas", {
    links: [
      { from: id.adam, to: id.gd, type: "prerequisite" },
      { from: id.adam, to: id.momentum, type: "prerequisite" },
      { from: id.adam, to: id.chain, type: "prerequisite" },
      { from: id.adam, to: id.rmsprop, type: "contrast" },
    ],
  });
  const review = async (key: string, grade: string, extra: Record<string, unknown> = {}) => {
    const r = await tool("record_review", { ideaId: id[key], form: "recall", grade, ...extra });
    expect(r.isError, r.text).toBe(false);
  };
  // Asentadas: descenso de gradiente, la pelota, el momento y Adam (fácil al primer repaso).
  at("2026-11-02T09:00:00.000Z");
  for (const key of ["gd", "ball", "momentum", "adam", "rmsprop"]) await review(key, "easy");
  at("2026-11-20T09:00:00.000Z");
  await review("gd", "good");
  await review("ball", "good");
  // El momento se falla sin entenderlo; Adam se confunde (con RMSProp), y luego se acierta.
  await review("momentum", "again", { failureReason: "did_not_understand" });
  await review("adam", "again", { failureReason: "confused" });
  at("2026-11-21T09:00:00.000Z");
  await review("adam", "good");
  // La regla de la cadena no se ha repasado nunca.
  at("2026-11-22T09:00:00.000Z");
  return { ...ctx, id, ml, math, store };
}

const ids = (items: { id: string }[]) => items.map((i) => i.id);

type Item = {
  id: string;
  status: string;
  signals?: { signal: string; evidence: string }[];
  demonstrated: { successes: number; lastSuccess?: { at: string; form: string; grade: string }; misses30d?: number };
  estimated: { phase: string; retrievability?: number };
  contrastsWith?: Item[];
};

const EVIDENCE: Record<string, string> = {
  recent_miss: "demonstrated",
  did_not_understand: "demonstrated",
  could_not_apply: "demonstrated",
  confused: "demonstrated",
  not_yet_reviewed: "demonstrated",
  still_learning: "estimated",
  low_retrievability: "estimated",
};

/** Comprueba cada idea contra el almacén: lo demostrado sale de los repasos y lo estimado del estado de FSRS. */
async function checkEvidence(store: Store, items: Item[]) {
  const reviews = await store.listReviews();
  const states = new Map((await store.listIdeas()).map((i) => [i.idea.id, i.state]));
  for (const item of items) {
    const own = reviews.filter((r) => r.ideaId === item.id && Date.parse(r.reviewedAt) <= clock.getTime());
    const successes = own.filter((r) => r.grade !== "again");
    expect(item.demonstrated.successes, item.id).toBe(successes.length);
    const last = successes.at(-1);
    if (last) expect(item.demonstrated.lastSuccess).toEqual({ at: last.reviewedAt, form: last.form, grade: last.grade });
    else expect(item.demonstrated).not.toHaveProperty("lastSuccess");
    const phase = states.get(item.id)!.phase;
    expect(item.estimated.phase).toBe(phase);
    if (phase === "new") expect(item.estimated).not.toHaveProperty("retrievability");
    else expect(item.estimated.retrievability).toBeGreaterThanOrEqual(0);
    for (const s of item.signals ?? []) expect(s.evidence, s.signal).toBe(EVIDENCE[s.signal]);
    const low = (item.estimated.retrievability ?? 1) < LOW_RETRIEVABILITY;
    const expected =
      phase === "new" ? "new" : phase === "review" ? ((item.demonstrated.misses30d ?? 0) > 0 || low ? "fragile" : "settled") : "learning";
    expect(item.status, item.id).toBe(expected);
    if (item.contrastsWith) await checkEvidence(store, item.contrastsWith);
  }
}

function expectNoCards(text: string) {
  for (const answer of ANSWERS) expect(text).not.toContain(answer);
  for (const prompt of PROMPTS) expect(text).not.toContain(prompt);
  expect(text).not.toContain("ANSWER-");
}

describe("memoria pedagógica en get_learning_context", () => {
  it("separa lo demostrado de lo estimado en prerrequisitos, huecos, confusiones y explicación, sobre dos cuadernos", async () => {
    const { tool, id, store, client, handler, ml, math } = await seeded();
    const before = { ideas: await store.listIdeas(), reviews: await store.listReviews() };
    const call = async (args: Record<string, unknown>) => {
      const r = await tool("get_learning_context", args);
      expect(r.isError, r.text).toBe(false);
      expectNoCards(r.text);
      return r.data;
    };

    const prereq = await call({ goal: "prerequisites", topic: "Adam", terms: ["steepest descent"] });
    expect(prereq).toMatchObject({ goal: "prerequisites", enabled: true, matched: { topic: 1, terms: 1 }, total: 4 });
    expect(prereq.guide).toContain("`demonstrated`");
    expect(prereq.guide).toContain("never stores assistant hypotheses");
    expect(ids(prereq.topicIdeas)).toEqual([id.adam]);
    // Primero los enlazados, de menos a más asentados (nueva, aprendiendo, asentada); después los términos.
    expect(ids(prereq.items)).toEqual([id.chain, id.momentum, id.gd, id.ball]);
    expect(prereq.items[0]).toMatchObject({
      source: "link",
      requiredBy: [id.adam],
      notebookId: math.id,
      notebookTitle: "Maths and physics",
      status: "new",
      signals: [{ signal: "not_yet_reviewed", evidence: "demonstrated" }],
      demonstrated: { successes: 0 },
      estimated: { phase: "new" },
    });
    expect(prereq.items[1]).toMatchObject({ status: "learning", demonstrated: { misses30d: 1, reasons30d: { did_not_understand: 1 } } });
    expect(prereq.items[2]).toMatchObject({ status: "settled", demonstrated: { successes: 2, lastSuccess: { form: "recall", grade: "good" } } });
    expect(prereq.items[2]).not.toHaveProperty("signals");
    expect(prereq.items[3]).toMatchObject({ source: "term", matchedTerms: ["steepest descent"], status: "settled" });
    await checkEvidence(store, [...prereq.topicIdeas, ...prereq.items]);

    const gaps = await call({ goal: "gaps", topic: "adam" });
    expect(gaps).toMatchObject({ goal: "gaps", windowDays: 30, total: 3, matched: { topic: 1, terms: 0 } });
    // «No lo entendí» y prerrequisito sin dominar, después el fallo por confusión, después el prerrequisito nunca repasado.
    expect(ids(gaps.items)).toEqual([id.momentum, id.adam, id.chain]);
    expect(gaps.items[0]).toMatchObject({ source: "prerequisite", unmasteredPrerequisiteOf: [id.adam] });
    expect(gaps.items[1]).toMatchObject({ source: "topic", status: "fragile" });
    expect(gaps.items[1]).not.toHaveProperty("unmasteredPrerequisiteOf");
    await checkEvidence(store, gaps.items);
    const scopeGaps = await call({ goal: "gaps" });
    expect(ids(scopeGaps.items)).toEqual([id.momentum, id.adam, id.chain]);
    expect(scopeGaps.items[0]).not.toHaveProperty("source");
    expect(scopeGaps).not.toHaveProperty("matched");
    await checkEvidence(store, scopeGaps.items);

    const confusions = await call({ goal: "confusions" });
    expect(confusions).toMatchObject({ total: 1, items: [{ id: id.adam, confusion: { count: 1, last: "2026-11-20T09:00:00.000Z", evidence: "demonstrated" } }] });
    expect(ids(confusions.items[0].contrastsWith)).toEqual([id.rmsprop]);
    await checkEvidence(store, confusions.items);
    expect((await call({ goal: "confusions", topic: "rmsprop" })).items).toMatchObject([{ id: id.adam }]);
    expect((await call({ goal: "confusions", topic: "chain rule" })).items).toEqual([]);

    const explain = await call({ goal: "explain", topic: "adam", terms: ["steepest descent"] });
    expect(explain).toMatchObject({ enabled: true, topic: "adam", matched: { topic: 1, prerequisites: 3, contrasts: 1, terms: 1 } });
    expect(ids(explain.avoidAssuming)).toEqual([id.adam, id.momentum, id.chain]);
    expect(ids(explain.distinguishFrom)).toEqual([id.rmsprop]);
    expect(ids(explain.recallFirst)).toEqual([]);
    expect(ids(explain.takeAsKnown)).toEqual([id.gd]);
    // La pelota es de otro cuaderno y está asentada: fuente de analogía, no base que dar por sabida.
    expect(explain.analogySources).toMatchObject([{ id: id.ball, source: "term", notebookId: math.id, matchedTerms: ["steepest descent"] }]);
    await checkEvidence(store, [...explain.avoidAssuming, ...explain.distinguishFrom, ...explain.takeAsKnown, ...explain.analogySources]);

    // Con el cuaderno acotado no aparece nada del otro.
    const scoped = await call({ goal: "explain", topic: "adam", terms: ["steepest descent"], notebookId: ml.id });
    expect(ids(scoped.avoidAssuming)).toEqual([id.adam, id.momentum]);
    expect(scoped.analogySources).toEqual([]);
    expect(ids(scoped.takeAsKnown)).toEqual([id.gd]);
    expect(ids((await call({ goal: "prerequisites", topic: "adam", notebookId: ml.id })).items)).toEqual([id.momentum, id.gd]);
    expect((await call({ goal: "confusions", notebookId: math.id })).items).toEqual([]);

    // Solo lectura: ni ideas ni repasos cambian.
    expect(await store.listIdeas()).toEqual(before.ideas);
    expect(await store.listReviews()).toEqual(before.reviews);
    await client.close();
    await handler.close();
  });

  it("la probabilidad de recuerdo baja es una estimación y los fallos viejos salen de la ventana", async () => {
    const { tool, id, store, client, handler } = await seeded();
    at("2027-08-01T09:00:00.000Z");
    const gaps = (await tool("get_learning_context", { goal: "gaps" })).data;
    const gd = gaps.items.find((i: Item) => i.id === id.gd);
    expect(gd.estimated.retrievability).toBeLessThan(LOW_RETRIEVABILITY);
    expect(gd).toMatchObject({ status: "fragile", signals: [{ signal: "low_retrievability", evidence: "estimated" }] });
    const momentum = gaps.items.find((i: Item) => i.id === id.momentum);
    expect(momentum.signals.map((s: { signal: string }) => s.signal)).not.toContain("recent_miss");
    expect(momentum.demonstrated).not.toHaveProperty("misses30d");
    expect((await tool("get_learning_context", { goal: "confusions" })).data.items).toEqual([]);
    await checkEvidence(store, gaps.items);
    await client.close();
    await handler.close();
  });

  it("con las explicaciones personalizadas apagadas no lee ideas ni repasos", async () => {
    const base = memoryStore(undefined, { now: () => clock });
    const { wrapped, reads } = counting(base);
    const { tool, client, handler } = await seeded(wrapped);
    await base.updateSettings({ personalizedExplanations: false });
    reads.ideas = 0;
    reads.reviews = 0;
    for (const args of [
      { goal: "prerequisites", topic: "adam" },
      { goal: "gaps" },
      { goal: "gaps", topic: "adam" },
      { goal: "confusions" },
      { goal: "explain", topic: "adam" },
    ]) {
      const r = await tool("get_learning_context", args);
      expect(r.data).toMatchObject({ goal: args.goal, enabled: false });
      expect(r.data.guide).toContain("Explain normally");
      if (args.goal === "explain") {
        for (const group of ["takeAsKnown", "recallFirst", "avoidAssuming", "distinguishFrom", "analogySources"]) expect(r.data[group]).toEqual([]);
      } else expect(r.data.items).toEqual([]);
    }
    expect(reads).toEqual({ ideas: 0, reviews: 0 });
    // Lo que la persona pide expresamente sigue disponible.
    expect((await tool("get_learning_context", { goal: "study" })).data).toHaveProperty("weak");
    await client.close();
    await handler.close();
  });

  it("desactivado, la IA no recibe la instrucción de usarlo ni los objetivos que no contestan", async () => {
    const store = memoryStore();
    const seen = async () => {
      const { client, handler } = await connect(store);
      const tool = (await client.listTools()).tools.find((t) => t.name === "get_learning_context")!;
      const properties = tool.inputSchema.properties as Record<string, { enum?: string[]; default?: string }>;
      const instructions = client.getInstructions()!;
      await client.close();
      await handler.close();
      return { tool, properties, instructions };
    };
    const on = await seen();
    expect(on.instructions).toContain("Before explaining something");
    expect(on.properties.goal!.enum).toEqual([...goals]);
    expect(Object.keys(on.properties)).toEqual(expect.arrayContaining(["topic", "terms"]));

    await store.updateSettings({ personalizedExplanations: false });
    const off = await seen();
    expect(off.instructions).not.toContain("Before explaining something");
    // Los consejos y ejercicios que pide la persona siguen explicados y disponibles.
    expect(off.instructions).toContain("Use get_learning_context for study advice");
    expect(off.properties.goal).toMatchObject({ default: "study", enum: ["study", "connect", "analogy", "tension", "apply", "health"] });
    expect(Object.keys(off.properties).sort()).toEqual(["focusId", "goal", "limit", "notebookId", "offset"]);
    expect(off.tool.description).toMatch(/^Read-only study guidance/);
    expect(off.tool.description).not.toMatch(/teach|prerequisites/);
    expect(off.tool.annotations).toEqual(on.tool.annotations);
  });

  it("valida los argumentos y pagina", async () => {
    const { tool, id, client, handler } = await seeded();
    const error = async (args: Record<string, unknown>) => {
      const r = await tool("get_learning_context", args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      return r.text;
    };
    expect(await error({ goal: "prerequisites" })).toContain("topic");
    expect(await error({ goal: "explain" })).toContain("topic");
    expect(await error({ goal: "explain", topic: "adam", offset: 1 })).toContain("offset");
    expect(await error({ goal: "gaps", terms: ["momentum"] })).toContain("topic");
    expect(await error({ goal: "confusions", focusId: id.adam })).toContain("focusId");
    expect(await error({ goal: "gaps", notebookId: "missing" })).toContain("does not exist");
    const first = (await tool("get_learning_context", { goal: "gaps", limit: 2 })).data;
    expect(first).toMatchObject({ total: 3, offset: 0 });
    expect(first.items).toHaveLength(2);
    const second = (await tool("get_learning_context", { goal: "gaps", limit: 2, offset: 2 })).data;
    expect(second).not.toHaveProperty("guide");
    expect(ids(second.items)).toEqual([id.chain]);
    // explain acota cada grupo aunque se pidan más.
    const explain = (await tool("get_learning_context", { goal: "explain", topic: "adam", limit: 2 })).data;
    expect(explain.avoidAssuming).toHaveLength(2);
    await client.close();
    await handler.close();
  });
});
