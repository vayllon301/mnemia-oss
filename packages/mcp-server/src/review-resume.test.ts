import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createMnemiaServer } from "./server.js";
import { jsonFileStore, MAX_REVIEW_SESSIONS, memoryStore, STORE_VERSION, type Store } from "./store.js";
import { decodeSessionRef, encodeSession, sessionFromWire } from "./review-session.js";

let clock = new Date("2026-12-07T09:00:00.000Z");

/** Un asistente conectado a la cuenta: cada uno es un cliente MCP distinto sobre el mismo almacén. */
async function assistant(store: Store) {
  const handler = createMcpHandler(() => createMnemiaServer(store, { now: () => clock }), { responseMode: "auto" });
  const client = new Client({ name: "assistant", version: "0.0.0" }, { versionNegotiation: { mode: "auto" } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), { fetch: (url, init) => handler.fetch(new Request(url, init)) }),
  );
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { type: string; text: string }[])[0]!.text;
    return { isError: r.isError === true, raw: text, data: r.isError ? text : JSON.parse(text) };
  };
}

const ideas = [
  { title: "La mitocondria produce ATP", rubric: ["Por respiración celular"], topics: ["célula"], cards: [{ prompt: "¿Qué produce la mitocondria?", answer: "ATP" }] },
  { title: "El cloroplasto hace la fotosíntesis", rubric: ["Luz en glucosa"], topics: ["planta"], cards: [{ prompt: "¿Qué orgánulo hace la fotosíntesis?", answer: "El cloroplasto" }] },
  { title: "El ribosoma fabrica proteínas", rubric: ["Traduce ARNm"], topics: ["proteína"], cards: [{ prompt: "¿Dónde se traducen las proteínas?", answer: "En el ribosoma" }] },
];

async function seeded(store: Store = memoryStore()) {
  clock = new Date("2026-12-07T09:00:00.000Z");
  const setup = await assistant(store);
  const notebook = (await setup("create_notebook", { title: "Biología", language: "es" })).data;
  const { ids } = (await setup("add_ideas", { notebookId: notebook.id, provider: "claude", ideas })).data;
  await setup("accept_ideas", { ideaIds: ids });
  clock = new Date("2026-12-08T09:00:00.000Z");
  return { store, ids: ids as string[] };
}

const stateOf = async (store: Store, token: string) =>
  sessionFromWire((await store.getReviewSession!(decodeSessionRef(token)!.id))!.state)!;

describe("retomar un repaso desde otro asistente", () => {
  it("sigue en otro asistente la misma pregunta, y el primero no puede calificar ni revelar ese paso otra vez", async () => {
    const { store } = await seeded();
    const chatgpt = await assistant(store);
    const claude = await assistant(store);

    const started = (await chatgpt("start_review")).data;
    const revealedInChatgpt = (await chatgpt("reveal_answer", { session: started.session })).data;

    const resumed = (await claude("resume_review")).data;
    expect(resumed).toMatchObject({ resumed: true, pace: "light", session: started.session, question: started.question, progress: { answered: 0, remaining: 3 } });
    expect(resumed.startedAt).toBe("2026-12-08T09:00:00.000Z");
    for (const leak of ["\"answer\"", "\"title\"", "\"rubric\"", "ATP", "El cloroplasto", "En el ribosoma"]) expect(resumed.raw ?? JSON.stringify(resumed)).not.toContain(leak);

    // Quien retoma no vio la respuesta que se reveló en el otro chat: no puede calificar sin revelarla.
    const blind = await claude("submit_grade", { session: resumed.session, grade: "good" });
    expect(blind.isError).toBe(true);
    expect(await store.listReviews()).toHaveLength(0);
    expect((await stateOf(store, resumed.session)).r).toBe(false);

    const revealed = (await claude("reveal_answer", { session: resumed.session })).data;
    expect(revealed.answer).toBeDefined();
    const graded = (await claude("submit_grade", { session: revealed.session, grade: "good" })).data;
    expect(graded).toMatchObject({ recorded: true, progress: { answered: 1, remaining: 2 } });

    // El primer asistente se queda con un token de un paso que ya se calificó.
    const retry = (await chatgpt("submit_grade", { session: revealedInChatgpt.session, grade: "good" })).data;
    expect(retry).toMatchObject({ recorded: true, duplicate: true, reviewId: graded.reviewId, session: graded.session, question: graded.question });
    const other = await chatgpt("submit_grade", { session: revealedInChatgpt.session, grade: "easy" });
    expect(other.isError).toBe(true);
    expect(other.data).toContain("already recorded with another grade");
    expect(other.data).toContain(graded.session);
    // Revelar con el token viejo no enseña la respuesta de la pregunta siguiente.
    const late = await chatgpt("reveal_answer", { session: started.session });
    expect(late.data).toMatchObject({ skipped: true, reason: "step_already_done", session: graded.session, question: graded.question });
    expect(late.data).not.toHaveProperty("answer");
    expect(late.data).not.toHaveProperty("title");

    expect(await store.listReviews()).toHaveLength(1);
    expect((await stateOf(store, graded.session)).k).toBe(1);
  });

  it("dos asistentes que califican el mismo paso a la vez guardan un solo repaso y avanzan un solo paso", async () => {
    const { store } = await seeded();
    const a = await assistant(store);
    const b = await assistant(store);
    const started = (await a("start_review")).data;
    const revealed = (await a("reveal_answer", { session: started.session })).data;

    const [fromA, fromB] = await Promise.all([
      a("submit_grade", { session: revealed.session, grade: "good" }),
      b("submit_grade", { session: revealed.session, grade: "good" }),
    ]);
    expect(fromA.isError || fromB.isError).toBe(false);
    expect([fromA.data.duplicate === true, fromB.data.duplicate === true].filter(Boolean)).toHaveLength(1);
    expect(fromA.data.session).toBe(fromB.data.session);
    expect(fromA.data.question).toEqual(fromB.data.question);
    expect(await store.listReviews()).toHaveLength(1);
    expect((await stateOf(store, fromA.data.session)).q.answered).toBe(1);

    // Con calificaciones distintas, una se guarda y la otra no pisa nada.
    const again = (await a("reveal_answer", { session: fromA.data.session })).data;
    const [good, easy] = await Promise.all([
      a("submit_grade", { session: again.session, grade: "good" }),
      b("submit_grade", { session: again.session, grade: "easy" }),
    ]);
    expect([good.isError, easy.isError].filter(Boolean)).toHaveLength(1);
    expect(await store.listReviews()).toHaveLength(2);
    const current = good.isError ? easy.data : good.data;
    expect((await stateOf(store, current.session)).k).toBe(2);
  });

  it("al retomar, quita lo archivado y lo que se repasó en otra parte desde que empezó", async () => {
    const { store, ids } = await seeded();
    const a = await assistant(store);
    const started = (await a("start_review")).data;
    const order = (await stateOf(store, started.session)).q.pending;
    // Falla la primera: vuelve más tarde aunque se repase también fuera.
    const first = (await a("reveal_answer", { session: started.session })).data;
    const failed = (await a("submit_grade", { session: first.session, grade: "again" })).data;
    expect(failed.recorded).toBe(true);

    clock = new Date("2026-12-08T10:00:00.000Z");
    await a("record_review", { ideaId: order[1], form: "recall", grade: "good" });
    await a("archive_ideas", { ideaIds: [order[2]] });

    const resumed = (await (await assistant(store))("resume_review")).data;
    expect(resumed.removedFromQueue).toEqual([
      { ideaId: order[1], reason: "reviewed_elsewhere" },
      { ideaId: order[2], reason: "archived" },
    ]);
    expect(resumed.progress).toEqual({ answered: 1, remaining: 1 });
    expect(resumed.question.failuresInSession).toBe(1);
    expect((await stateOf(store, resumed.session)).q.pending).toEqual([order[0]]);
    expect(ids).toContain(order[0]);
    // Retomarla otra vez da lo mismo sin quitar nada más.
    const again = (await (await assistant(store))("resume_review")).data;
    expect(again).toMatchObject({ session: resumed.session, question: resumed.question });
    expect(again).not.toHaveProperty("removedFromQueue");
  });

  it("una sesión acabada o sin actividad en un día no se retoma", async () => {
    const { store } = await seeded();
    const a = await assistant(store);
    expect((await a("resume_review")).data).toMatchObject({ session: null, question: null, empty: { reason: "no_open_session" } });

    let step = (await a("start_review")).data;
    const token = step.session;
    clock = new Date("2026-12-09T09:00:01.000Z");
    expect((await a("resume_review")).data).toMatchObject({ session: null, empty: { reason: "no_open_session" } });
    const expired = await a("reveal_answer", { session: token });
    expect(expired.isError).toBe(true);
    expect(expired.data).toContain("no longer exists");

    step = (await a("start_review")).data;
    while (step.session) {
      const revealed = (await a("reveal_answer", { session: step.session })).data;
      step = (await a("submit_grade", { session: revealed.session, grade: "good" })).data;
    }
    expect(step.sessionFinished).toBe(true);
    expect((await a("resume_review")).data).toMatchObject({ session: null, empty: { reason: "no_open_session" } });
  });

  it("el token de una sesión no sirve en otra cuenta", async () => {
    const mine = await seeded();
    const theirs = await seeded(memoryStore());
    const started = (await (await assistant(mine.store))("start_review")).data;
    const other = await assistant(theirs.store);
    const read = await other("reveal_answer", { session: started.session });
    expect(read.isError).toBe(true);
    expect(read.data).not.toMatch(/ATP|mitocondria|cloroplasto|ribosoma/);
    expect((await other("submit_grade", { session: started.session, grade: "good" })).isError).toBe(true);
    expect((await other("resume_review")).data).toMatchObject({ session: null });
    expect(await theirs.store.listReviews()).toHaveLength(0);
  });

  it("rechaza tokens cortos manipulados y sigue aceptando los antiguos con el estado entero", async () => {
    const { store } = await seeded();
    const a = await assistant(store);
    const started = (await a("start_review")).data;
    const { id } = decodeSessionRef(started.session)!;
    expect((await a("reveal_answer", { session: `ms1.${id}.7` })).isError).toBe(true);
    expect((await a("reveal_answer", { session: `ms1.${id}` })).isError).toBe(true);
    expect((await a("reveal_answer", { session: `ms1.${id.toUpperCase()}.0` })).isError).toBe(true);

    const legacy = encodeSession(await stateOf(store, started.session));
    const revealed = (await a("reveal_answer", { session: legacy })).data;
    expect(revealed.session).toMatch(/^mr1\./);
    const graded = (await a("submit_grade", { session: revealed.session, grade: "good" })).data;
    expect(graded).toMatchObject({ recorded: true });
    expect(graded.session).toMatch(/^mr1\./);
  });

  it("si la pregunta actual cambia al retomar o al saltar una idea archivada, un token viejo no revela ni califica la siguiente", async () => {
    const { store } = await seeded();
    const chatgpt = await assistant(store);
    const claude = await assistant(store);

    const started = (await chatgpt("start_review")).data;
    const order = (await stateOf(store, started.session)).q.pending;
    await chatgpt("archive_ideas", { ideaIds: [order[0]] });

    // Claude retoma la sesión: la primera idea sale y pasa a la segunda, subiendo el paso del token.
    const resumed = (await claude("resume_review")).data;
    expect(resumed.session).not.toBe(started.session);
    expect(resumed.question.prompt).not.toBe(started.question.prompt);

    // ChatGPT todavía tenía el token de la primera pregunta: revelar no enseña la respuesta de la segunda.
    const lateReveal = (await chatgpt("reveal_answer", { session: started.session })).data;
    expect(lateReveal).toMatchObject({
      skipped: true,
      reason: "step_already_done",
      session: resumed.session,
      question: resumed.question,
    });
    expect(lateReveal).not.toHaveProperty("answer");
    expect(lateReveal).not.toHaveProperty("title");

    // Incluso después de que Claude revele la segunda, ChatGPT con el token viejo no puede calificarla.
    await claude("reveal_answer", { session: resumed.session });
    const lateGrade = (await chatgpt("submit_grade", { session: started.session, grade: "again" })).data;
    expect(lateGrade).toMatchObject({
      recorded: false,
      reason: "step_already_done",
      session: resumed.session,
      question: resumed.question,
    });
    expect(await store.listReviews()).toHaveLength(0);

    // Lo mismo si la idea se archiva y un asistente llama a reveal_answer (salta a la siguiente): sube el paso.
    await chatgpt("archive_ideas", { ideaIds: [order[1]] });
    const skipped = (await claude("reveal_answer", { session: resumed.session })).data;
    expect(skipped).toMatchObject({ skipped: true });
    expect(skipped.session).not.toBe(resumed.session);
    const staleAfterSkip = (await chatgpt("reveal_answer", { session: resumed.session })).data;
    expect(staleAfterSkip).toMatchObject({ skipped: true, reason: "step_already_done", session: skipped.session });
    expect(staleAfterSkip).not.toHaveProperty("answer");
  });
});

describe("sesiones guardadas en el archivo JSON", () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("otro proceso retoma la sesión, el archivo sigue en la misma versión y guarda solo ids", async () => {
    dir = await mkdtemp(join(tmpdir(), "mnemia-sessions-"));
    const path = join(dir, "store.json");
    const { store } = await seeded(jsonFileStore(path, { now: () => clock }));
    const started = (await (await assistant(store))("start_review")).data;

    const otherProcess = jsonFileStore(path, { now: () => clock });
    const resumed = (await (await assistant(otherProcess))("resume_review")).data;
    expect(resumed).toMatchObject({ session: started.session, question: started.question });

    const raw = JSON.parse(await readFile(path, "utf8"));
    expect(raw.version).toBe(STORE_VERSION);
    expect(STORE_VERSION).toBe(9);
    const saved = Object.values(raw.reviewSessions as Record<string, unknown>);
    expect(saved).toHaveLength(1);
    expect(JSON.stringify(saved)).not.toMatch(/ATP|mitocondria|cloroplasto|ribosoma|\?/i);
  });

  it("borra las sesiones abandonadas y conserva como mucho las más recientes", async () => {
    const store = memoryStore();
    const session = (id: string, updatedAt: string) => ({ id, step: 0, state: {}, finished: false, createdAt: updatedAt, updatedAt });
    await store.saveReviewSession!(session("old", "2026-12-01T09:00:00.000Z"), null);
    for (let i = 0; i < MAX_REVIEW_SESSIONS + 5; i += 1) {
      const id = `s${String(i).padStart(2, "0")}`;
      expect(await store.saveReviewSession!(session(id, `2026-12-08T09:00:${String(i).padStart(2, "0")}.000Z`), null)).toBe(true);
    }
    expect(await store.getReviewSession!("old")).toBeUndefined();
    expect(await store.getReviewSession!("s00")).toBeUndefined();
    expect(await store.getReviewSession!(`s${MAX_REVIEW_SESSIONS + 4}`)).toBeDefined();
    // Guardar exige el paso que se leyó; una sesión que ya existe no se crea otra vez.
    expect(await store.saveReviewSession!(session("s24", "2026-12-08T10:00:00.000Z"), null)).toBe(false);
    expect(await store.saveReviewSession!({ ...session("s24", "2026-12-08T10:00:00.000Z"), step: 1 }, 1)).toBe(false);
    expect(await store.saveReviewSession!({ ...session("s24", "2026-12-08T10:00:00.000Z"), step: 1 }, 0)).toBe(true);
    expect((await store.latestOpenReviewSession!("2026-12-08T00:00:00.000Z"))?.id).toBe("s24");
  });
});
