import { describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createMnemiaServer } from "./server.js";
import { memoryStore, type Store } from "./store.js";
import {
  attemptReviewId,
  decodeSession,
  decodeSessionRef,
  encodeSession,
  sessionFromWire,
  type ReviewSessionState,
} from "./review-session.js";

let clock = new Date("2026-12-07T09:00:00.000Z");

type FormReply = { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> };

/** Cliente de prueba; con `form`, declara formularios y contesta cada uno con lo que devuelva. */
async function connect(store: Store, form?: (params: { message: string; requestedSchema: unknown }) => FormReply) {
  const handler = createMcpHandler(() => createMnemiaServer(store, { now: () => clock }), { responseMode: "auto" });
  const transport = new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  const client = new Client(
    { name: "test", version: "0.0.0" },
    { versionNegotiation: { mode: "auto" }, ...(form ? { capabilities: { elicitation: { form: {} } } } : {}) },
  );
  const forms: { message: string; requestedSchema: unknown }[] = [];
  if (form) {
    client.setRequestHandler("elicitation/create", async (request) => {
      const params = request.params as unknown as { message: string; requestedSchema: unknown };
      forms.push(params);
      return form(params) as never;
    });
  }
  await client.connect(transport);
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { type: string; text: string }[])[0]!.text;
    return { isError: r.isError === true, raw: text, data: r.isError ? text : JSON.parse(text) };
  };
  return { client, tool, forms };
}

const mitocondria = {
  title: "La mitocondria produce ATP",
  rubric: ["Produce ATP", "Por respiración celular"],
  topics: ["célula"],
  cards: [{ prompt: "¿Qué produce la mitocondria?", answer: "ATP por respiración celular" }],
};
const cloroplasto = {
  title: "El cloroplasto hace la fotosíntesis",
  rubric: ["Convierte luz en glucosa"],
  topics: ["fotosíntesis"],
  cards: [{ prompt: "¿Qué orgánulo hace la fotosíntesis?", answer: "El cloroplasto" }],
};

/** Estado de la sesión de un token, vaya entero en él (`mr1.`) o guardado en el almacén (`ms1.`). */
async function stateOf(store: Store, token: string): Promise<ReviewSessionState> {
  const inline = decodeSession(token);
  if (inline) return inline;
  const ref = decodeSessionRef(token)!;
  return sessionFromWire((await store.getReviewSession!(ref.id))!.state)!;
}

/** Un almacén que no guarda sesiones: el estado entero va en el token, como antes. */
function withoutSessions(store: Store): Store {
  const { saveReviewSession: _save, getReviewSession: _get, latestOpenReviewSession: _latest, ...rest } = store;
  return rest;
}

async function seeded(form?: Parameters<typeof connect>[1], opts: { inline?: boolean } = {}) {
  clock = new Date("2026-12-07T09:00:00.000Z");
  const store = opts.inline ? withoutSessions(memoryStore()) : memoryStore();
  await store.updateSettings({ timeZone: "Europe/Madrid" });
  const setup = await connect(store);
  const notebook = (await setup.tool("create_notebook", { title: "Biología", language: "es" })).data;
  const { ids } = (await setup.tool("add_ideas", { notebookId: notebook.id, provider: "claude", ideas: [mitocondria, cloroplasto] })).data;
  await setup.tool("accept_ideas", { ideaIds: ids });
  clock = new Date("2026-12-08T09:00:00.000Z");
  const ctx = form ? await connect(store, form) : setup;
  return { ...ctx, store, notebook, ids: ids as string[] };
}

describe("repaso con la respuesta oculta", () => {
  it("no entrega a la IA respuestas, títulos ni las preguntas siguientes antes de tiempo", async () => {
    const { tool, store } = await seeded();
    const started = await tool("start_review");
    expect(started.isError).toBe(false);
    for (const leak of ["ATP", "El cloroplasto", "La mitocondria produce", "Convierte luz", "\"rubric\"", "\"answer\"", "\"title\""]) {
      // La pregunta de la mitocondria dice «mitocondria», pero nunca la respuesta ni el título.
      expect(started.raw).not.toContain(leak);
    }
    expect(started.data.question.prompt).toMatch(/\?$/);
    expect(started.data.progress).toEqual({ answered: 0, remaining: 2 });
    // El token solo nombra la sesión, y lo guardado solo lleva ids.
    expect(started.data.session).toMatch(/^ms1\.[0-9a-f-]{36}\.0$/);
    const saved = await store.getReviewSession!(decodeSessionRef(started.data.session)!.id);
    expect(JSON.stringify(saved)).not.toMatch(/ATP|cloroplasto|mitocondria|\?/i);

    // No se puede calificar sin haber enseñado la respuesta.
    const early = await tool("submit_grade", { session: started.data.session, grade: "good" });
    expect(early.isError).toBe(true);
    expect(await store.listReviews()).toHaveLength(0);

    const revealed = await tool("reveal_answer", { session: started.data.session });
    expect(revealed.data.answer).toBeDefined();
    expect(revealed.data.title).toBeDefined();
    expect(revealed.data).not.toHaveProperty("rubric"); // ritmo ligero con respuesta propia
    expect(revealed.raw).not.toContain(started.data.question.prompt === mitocondria.cards[0]!.prompt ? "cloroplasto" : "mitocondria");

    // Sin calificación de la persona no se guarda nada.
    const noGrade = await tool("submit_grade", { session: revealed.data.session });
    expect(noGrade.isError).toBe(true);

    const graded = await tool("submit_grade", { session: revealed.data.session, grade: "good" });
    expect(graded.data).toMatchObject({ recorded: true, sessionFinished: false, progress: { answered: 1, remaining: 1 } });
    expect(graded.data.question.prompt).not.toBe(started.data.question.prompt);
    expect(graded.raw).not.toMatch(/ATP|El cloroplasto"/);
    expect(graded.data.reviewId).toBe(attemptReviewId((await stateOf(store, started.data.session)).s, 0));

    // Un reintento del mismo paso (p. ej. tras un corte de red) no guarda otro repaso.
    const retry = await tool("submit_grade", { session: revealed.data.session, grade: "good" });
    expect(retry.data).toMatchObject({ recorded: true, duplicate: true, reviewId: graded.data.reviewId });
    expect(retry.data.session).toBe(graded.data.session);
    expect(await store.listReviews()).toHaveLength(1);
    // Cambiar la calificación al reintentar no pisa la guardada.
    const changed = await tool("submit_grade", { session: revealed.data.session, grade: "easy" });
    expect(changed.isError).toBe(true);
    expect(changed.data).toContain("already recorded");
    expect(changed.data).not.toContain("reviewId");

    const second = await tool("reveal_answer", { session: graded.data.session });
    const last = await tool("submit_grade", { session: second.data.session, grade: "easy" });
    expect(last.data).toMatchObject({ recorded: true, sessionFinished: true, session: null, question: null });
    const reviews = await store.listReviews();
    expect(reviews).toHaveLength(2);
    expect(reviews.every((r) => r.cardId && r.form === "recall" && r.pace === "light")).toBe(true);
  });

  it("repite en la misma sesión lo que falla, con la misma tarjeta, y avisa del fallo", async () => {
    const { tool, store } = await seeded();
    let step = (await tool("start_review")).data;
    const firstPrompt = step.question.prompt;
    const failed = await tool("submit_grade", { session: (await tool("reveal_answer", { session: step.session })).data.session, grade: "again" });
    expect(failed.data.feedback.repeatInSession).toBe(true);
    step = failed.data;
    const prompts: string[] = [];
    while (step.session) {
      prompts.push(step.question.prompt);
      if (step.question.prompt === firstPrompt) expect(step.question.failuresInSession).toBe(1);
      const revealed = (await tool("reveal_answer", { session: step.session })).data;
      step = (await tool("submit_grade", { session: revealed.session, grade: "good" })).data;
    }
    expect(prompts).toContain(firstPrompt);
    expect(await store.listReviews()).toHaveLength(3);
  });

  it("salta una idea archivada a mitad de sesión sin revelar su respuesta", async () => {
    const { tool, ids, store } = await seeded();
    const step = (await tool("start_review")).data;
    const firstId = (await stateOf(store, step.session)).q.pending[0]!;
    await tool("archive_ideas", { ideaIds: [firstId] });
    const revealed = await tool("reveal_answer", { session: step.session });
    expect(revealed.data).toMatchObject({ skipped: true, removedFromQueue: [{ ideaId: firstId }] });
    expect(revealed.data).not.toHaveProperty("answer");
    expect(revealed.data.question.prompt).not.toBe(step.question.prompt);
    expect(ids).toContain(firstId);
  });

  it("rechaza una sesión manipulada o de otra versión", async () => {
    const { tool } = await seeded(undefined, { inline: true });
    expect((await tool("reveal_answer", { session: "mr1.e30" })).isError).toBe(true);
    expect((await tool("reveal_answer", { session: "x" })).isError).toBe(true);
    const step = (await tool("start_review")).data;
    const wire = JSON.parse(Buffer.from(step.session.slice(4), "base64url").toString());
    const forge = (w: unknown) => "mr1." + Buffer.from(JSON.stringify(w)).toString("base64url");
    // Una cola que apunta fuera de las tarjetas de la sesión no es válida.
    expect((await tool("reveal_answer", { session: forge({ ...wire, c: [] }) })).isError).toBe(true);
    expect((await tool("reveal_answer", { session: forge({ ...wire, q: { ...wire.q, pending: [7] } }) })).isError).toBe(true);
    expect((await tool("reveal_answer", { session: forge({ ...wire, c: [wire.c[0], wire.c[0]] }) })).isError).toBe(true);
    // La cola va por posición: cada id sale una sola vez en el token.
    expect(wire.q.pending).toEqual([0, 1]);
    expect(decodeSession(encodeSession(decodeSession(step.session)!))).toEqual(decodeSession(step.session));
  });

  it("si se quita la tarjeta antes de revelar, cambia de pregunta sin enseñar la respuesta", async () => {
    const { tool, store } = await seeded();
    const step = (await tool("start_review")).data;
    const state = await stateOf(store, step.session);
    const ideaId = state.q.pending[0]!;
    const [idea] = (await tool("get_ideas", { ideaIds: [ideaId] })).data.ideas;
    await tool("add_cards", { ideaId, cards: [{ form: "apply", prompt: "Caso: ¿qué orgánulo falla si no hay ATP?", answer: "La mitocondria" }] });
    const [withTwo] = (await tool("get_ideas", { ideaIds: [ideaId] })).data.ideas;
    const other = withTwo.cards.find((c: { id: string }) => c.id !== state.c[0]![1]);
    const upd = await tool("update_idea", { ideaId, cards: [{ id: other.id }], expectedUpdatedAt: withTwo.updatedAt ?? null, warningsReviewed: true });
    expect(upd.isError).toBe(false);
    const revealed = (await tool("reveal_answer", { session: step.session })).data;
    expect(revealed).toMatchObject({ skipped: true, question: { prompt: other.prompt } });
    expect(revealed).not.toHaveProperty("answer");
    expect(idea.cards).toHaveLength(1);
  });

  it("si se quita la tarjeta después de revelar, guarda el repaso con la tarjeta y la forma preguntadas", async () => {
    const { tool, store } = await seeded();
    const step = (await tool("start_review")).data;
    const state = await stateOf(store, step.session);
    const [ideaId, askedCard] = state.c[0]!;
    await tool("add_cards", { ideaId, cards: [{ form: "apply", prompt: "Caso nuevo", answer: "Respuesta" }] });
    const revealed = (await tool("reveal_answer", { session: step.session })).data;
    const [idea] = (await tool("get_ideas", { ideaIds: [ideaId] })).data.ideas;
    const keep = idea.cards.find((c: { id: string }) => c.id !== askedCard);
    const upd = await tool("update_idea", { ideaId, cards: [{ id: keep.id }], expectedUpdatedAt: idea.updatedAt ?? null, warningsReviewed: true });
    expect(upd.isError).toBe(false);
    const graded = await tool("submit_grade", { session: revealed.session, grade: "good" });
    expect(graded.isError).toBe(false);
    const [review] = await store.listReviews();
    expect(review).toMatchObject({ ideaId, cardId: askedCard, form: "recall", grade: "good" });
    // Reintentar el mismo paso sigue siendo un duplicado.
    expect((await tool("submit_grade", { session: revealed.session, grade: "good" })).data).toMatchObject({ duplicate: true });
  });

  it("si la idea se archiva después de revelar, no guarda nada y sigue con la siguiente", async () => {
    const { tool, store } = await seeded(() => ({ action: "accept", content: { grade: "good" } }));
    const step = (await tool("start_review")).data;
    const firstId = (await stateOf(store, step.session)).q.pending[0]!;
    const revealed = (await tool("reveal_answer", { session: step.session })).data;
    await tool("archive_ideas", { ideaIds: [firstId] });
    // Sin calificación del modelo: en un cliente con formularios no hace falta.
    const graded = (await tool("submit_grade", { session: revealed.session })).data;
    expect(graded).toMatchObject({ recorded: false, removedFromQueue: [{ ideaId: firstId }], sessionFinished: false });
    expect(graded.question.prompt).not.toBe(step.question.prompt);
    expect(await store.listReviews()).toHaveLength(0);
    const next = (await tool("reveal_answer", { session: graded.session })).data;
    expect((await tool("submit_grade", { session: next.session })).data).toMatchObject({ recorded: true, sessionFinished: true });
  });

  it("dice por qué no hay nada que repasar", async () => {
    clock = new Date("2026-12-07T09:00:00.000Z");
    const { tool } = await connect(memoryStore());
    const empty = (await tool("start_review")).data;
    expect(empty).toMatchObject({ session: null, sessionFinished: true, question: null, empty: { scheduled: 0, inbox: 0 } });
  });
});

describe("decide la persona en clientes con formularios", () => {
  it("la calificación sale del formulario de la persona, no de la que mande la IA", async () => {
    const { tool, store, forms } = await seeded(() => ({ action: "accept", content: { grade: "again" } }));
    const step = (await tool("start_review")).data;
    const revealed = (await tool("reveal_answer", { session: step.session })).data;
    const graded = await tool("submit_grade", { session: revealed.session, grade: "easy" });
    expect(graded.isError).toBe(false);
    expect(forms).toHaveLength(1);
    expect(forms[0]!.message).toBe("¿Cómo te ha ido? La calificación la pones tú.");
    const schema = forms[0]!.requestedSchema as { properties: Record<string, { oneOf?: { const: string; title: string }[] }> };
    expect(schema.properties.grade!.oneOf!.map((o) => o.title)).toEqual(["Otra vez", "Difícil", "Bien", "Fácil"]);
    // Primera vez que falla: no se ofrece motivo.
    expect(schema.properties).not.toHaveProperty("reason");
    const [review] = await store.listReviews();
    expect(review!.grade).toBe("again");

    // En el repaso clásico también manda el formulario.
    clock = new Date("2026-12-20T09:00:00.000Z");
    const ideaId = review!.ideaId;
    await tool("record_review", { ideaId, form: "recall", grade: "easy" });
    expect((await store.listReviews()).filter((r) => r.ideaId === ideaId).map((r) => r.grade)).toEqual(["again", "again"]);
    // Ya había fallado: ahora el formulario ofrece el motivo.
    expect(forms.at(-1)!.requestedSchema).toMatchObject({ properties: { reason: { type: "string" } } });
  });

  it("guarda el motivo solo si la persona lo da y con «Otra vez»", async () => {
    const { tool, store } = await seeded(() => ({ action: "accept", content: { grade: "good", reason: "forgot" } }));
    const step = (await tool("start_review")).data;
    const revealed = (await tool("reveal_answer", { session: step.session })).data;
    await tool("submit_grade", { session: revealed.session, grade: "again", failureReason: "confused" });
    const [review] = await store.listReviews();
    expect(review).toMatchObject({ grade: "good" });
    expect(review).not.toHaveProperty("failureReason");
  });

  it("si la persona cierra el formulario no se guarda nada y la sesión sigue en la misma pregunta", async () => {
    const { tool, store } = await seeded(() => ({ action: "decline" }));
    const step = (await tool("start_review")).data;
    const revealed = (await tool("reveal_answer", { session: step.session })).data;
    const graded = (await tool("submit_grade", { session: revealed.session, grade: "good" })).data;
    expect(graded).toMatchObject({ recorded: false, reason: "person_did_not_grade", session: revealed.session });
    expect(await store.listReviews()).toHaveLength(0);
  });

  it("acepta solo las ideas que marca la persona", async () => {
    clock = new Date("2026-12-07T09:00:00.000Z");
    const store = memoryStore();
    let pick: string[] = [];
    const { tool, forms } = await connect(store, () => ({ action: "accept", content: { ideas: pick } }));
    const notebook = (await tool("create_notebook", { title: "Biology", language: "en" })).data;
    const { ids } = (await tool("add_ideas", { notebookId: notebook.id, ideas: [mitocondria, cloroplasto] })).data;
    pick = [ids[1], "not-offered"];
    const accepted = (await tool("accept_ideas", { ideaIds: ids })).data;
    expect(accepted).toMatchObject({ accepted: [ids[1]], notChosen: [ids[0]] });
    expect(forms[0]!.message).toBe("Which ideas do you want to start reviewing?");
    expect(forms[0]!.requestedSchema).toMatchObject({
      properties: { ideas: { type: "array", default: ids, items: { anyOf: [{ const: ids[0], title: mitocondria.title }, { const: ids[1] }] } } },
    });
    expect((await store.getIdea(ids[0]))!.status).toBe("inbox");
    expect((await store.getIdea(ids[1]))!.status).toBe("active");
  });
});
