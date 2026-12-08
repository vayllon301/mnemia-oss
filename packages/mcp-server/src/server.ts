import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  Card,
  Form,
  Grade,
  Id,
  Idea,
  IdeaStatus,
  LinkType,
  Pace,
  SourceProvider,
  Topic,
  Notebook,
} from "@mnemia/format";
import {
  answerCurrent,
  calibration,
  createQueue,
  createScheduler,
  currentIdeaId,
  isFinished,
  isValidTimeZone,
  lastReviewedAt,
  lightFeedback,
  planSession,
  recalledIdeaIds,
  retention,
  streak,
  type ReviewQueue,
} from "@mnemia/scheduler";
import type { Store, StoredIdea, StoreReviewInput } from "./store.js";

export const SERVER_NAME = "mnemia";
export const SERVER_VERSION = "0.3.0";

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const fail = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });

const unknownNotebook = (id: string) =>
  fail(`No existe el cuaderno ${id}. Hace falta su id, no su título: usa list_notebooks o create_notebook.`);

/** Guía para que la IA saque buenas ideas de la conversación. */
export const EXTRACT_IDEAS_GUIDE = `Convierte lo aprendido en esta conversación en ideas de Mnemia.
Sigue los principios de "Make It Stick":
- Una idea es una cosa que la persona quiere recordar. Si la misma respuesta vale para dos preguntas, es la
  misma idea: no la dupliques (mira antes list_ideas).
- "title": la idea dicha en una frase. "rubric": de 1 a 4 puntos clave que debe tener una respuesta correcta.
- "cards": una o más preguntas sobre la idea, cada una en una forma. Pon primero una de forma "recall" (recordar)
  y añade otras cuando aporten: "explain" (explicar el porqué), "apply" (usarla en un caso concreto),
  "connect" (relacionarla con otra idea) o "tell" (contarla entera). Pregunta para recuperar, no para reconocer.
- "explanation": el porqué de la idea con un ejemplo concreto, en pocas frases.
- "topics": de 1 a 3 temas, para que el repaso pueda intercalarlos.
- "excerpt": la frase de la conversación de la que sale la idea.
Muestra las ideas a la persona antes de guardarlas con add_ideas: entran en la bandeja para que las acepte
(accept_ideas) o las archive (archive_ideas), y su primer repaso empieza al día siguiente.
Después enlázalas con link_ideas cuando una haga falta para entender otra o cuando dos se confundan.`;

export interface MnemiaServerOptions {
  /** Reloj inyectable para pruebas. */
  now?: () => Date;
}

// Mismas reglas que el formato: lo que entra por aquí tiene que poder exportarse después.
const CardInput = Card.pick({ prompt: true }).extend({
  form: Form.default("recall"),
  answer: Card.shape.answer.describe("Respuesta esperada; si falta, vale la rúbrica de la idea"),
});

const FailureCount = z.number().int().nonnegative();

// `z.record` en Zod copia claves con asignación (`out[k] = v`), lo que descarta `"__proto__"`.
// Validamos las entradas propias y reconstruimos el objeto con `defineProperty` para conservarlas.
const FailuresRecord = z
  .unknown()
  .superRefine((val, ctx) => {
    if (typeof val !== "object" || val === null || Array.isArray(val)) {
      ctx.addIssue({ code: "custom", message: "Se esperaba un objeto de fallos por id de idea" });
      return;
    }
    for (const [k, v] of Object.entries(val)) {
      const parsed = FailureCount.safeParse(v);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          ctx.addIssue({ ...issue, path: [k, ...issue.path] });
        }
      }
    }
  })
  .transform((val) => {
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(val as Record<string, number>)) {
      Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
    }
    return out;
  });

const QueueInput = z.object({
  pending: z.array(Id),
  failures: FailuresRecord.optional().transform((v) => v ?? {}),
  completed: z.array(Id).default([]),
  answered: z.number().int().nonnegative().default(0),
});

const TimeZoneInput = z.string().refine(isValidTimeZone, "Zona horaria IANA no válida");

const REPEAT_GAP = 3;

function formatSessionItem(
  { idea, state }: StoredIdea,
  card: Card,
  pace: Pace,
  lapses: number,
) {
  return {
    ideaId: idea.id,
    title: idea.title,
    rubric: idea.rubric,
    explanation: idea.explanation,
    card: { id: card.id, form: card.form, prompt: card.prompt, answer: card.answer, media: card.media },
    pace,
    isNew: state.phase === "new",
    lapses,
  };
}

export function createMnemiaServer(store: Store, opts: MnemiaServerOptions = {}) {
  const now = opts.now ?? (() => new Date());
  const scheduler = createScheduler();
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerPrompt(
    "extract_ideas",
    { title: "Sacar ideas de la conversación", description: "Guía para convertir la conversación en ideas para repasar" },
    () => ({ messages: [{ role: "user", content: { type: "text", text: EXTRACT_IDEAS_GUIDE } }] }),
  );

  server.registerTool(
    "create_notebook",
    {
      title: "Crear cuaderno",
      description: "Crea un cuaderno: el contenedor de las ideas de la persona. Puede tratar varios temas.",
      inputSchema: { title: Notebook.shape.title, description: z.string().optional(), language: z.string().default("es") },
      annotations: {
        title: "Crear cuaderno",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, description, language }) => {
      const notebook: Notebook = {
        id: randomUUID(),
        title,
        ...(description ? { description } : {}),
        language,
        createdAt: now().toISOString(),
      };
      await store.createNotebook(notebook);
      return json(notebook);
    },
  );

  server.registerTool(
    "list_notebooks",
    {
      title: "Listar cuadernos",
      description: "Lista los cuadernos con cuántas ideas activas tienen, cuántas tocan hoy y cuántas esperan en la bandeja.",
      inputSchema: {},
      annotations: {
        title: "Listar cuadernos",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const [notebooks, ideas] = await Promise.all([store.listNotebooks(), store.listIdeas()]);
      const t = now().getTime();
      return json(
        notebooks.map((n) => {
          const own = ideas.filter((i) => i.idea.notebookId === n.id);
          const active = own.filter((i) => i.status === "active");
          const due = active.filter((i) => i.state.phase !== "new" && new Date(i.state.due).getTime() <= t).length;
          const fresh = active.filter((i) => i.state.phase === "new" && new Date(i.state.due).getTime() <= t).length;
          const inbox = own.filter((i) => i.status === "inbox").length;
          return { id: n.id, title: n.title, ideas: active.length, due, new: fresh, inbox };
        }),
      );
    },
  );

  server.registerTool(
    "list_ideas",
    {
      title: "Listar ideas",
      description:
        "Lista las ideas guardadas (sin las preguntas), para no duplicarlas y para enlazarlas. Se puede filtrar por cuaderno, tema y situación.",
      inputSchema: { notebookId: Id.optional(), topic: Topic.optional(), status: IdeaStatus.optional() },
      annotations: {
        title: "Listar ideas",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ notebookId, topic, status }) => {
      if (notebookId && !(await store.getNotebook(notebookId))) return unknownNotebook(notebookId);
      const ideas = await store.listIdeas(notebookId);
      return json(
        ideas
          .filter((item) => (!topic || item.idea.topics.includes(topic)) && (!status || item.status === status))
          .map(({ idea, state, status: ideaStatus }) => ({
            id: idea.id,
            notebookId: idea.notebookId,
            title: idea.title,
            topics: idea.topics,
            forms: idea.cards.map((c) => c.form),
            links: idea.links,
            status: ideaStatus,
            phase: state.phase,
            due: state.due,
          })),
      );
    },
  );

  server.registerTool(
    "add_ideas",
    {
      title: "Añadir ideas",
      description: `Guarda ideas en la bandeja de un cuaderno, cada una con sus tarjetas. ${EXTRACT_IDEAS_GUIDE}`,
      inputSchema: {
        notebookId: z.string(),
        provider: SourceProvider.default("manual").describe("IA desde la que se crean las ideas"),
        ideas: z
          .array(
            z.object({
              title: z.string().min(1),
              rubric: z.array(z.string().min(1)).min(1),
              explanation: z.string().optional(),
              topics: z.array(Topic).default([]),
              excerpt: z.string().max(4000).optional(),
              cards: z.array(CardInput).min(1).max(20),
            }),
          )
          .min(1)
          .max(100),
      },
      annotations: {
        title: "Añadir ideas",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ notebookId, provider, ideas }) => {
      if (!(await store.getNotebook(notebookId))) return unknownNotebook(notebookId);
      const at = now();
      // Regla 5 de docs/capa-aprendizaje.md: las ideas de una conversación esperan en la bandeja
      // y su primer repaso se calcula con la zona horaria vigente DENTRO de `store.addIdeas`.
      const created = ideas.map(({ excerpt, cards, ...i }) => ({
        idea: Idea.parse({
          ...i,
          id: randomUUID(),
          notebookId,
          cards: cards.map((c) => ({ ...c, id: randomUUID() })),
          source: { provider, ...(excerpt ? { excerpt } : {}) },
          createdAt: at.toISOString(),
        }),
        status: "inbox" as const,
        deferFirstReview: true,
      }));
      const saved = await store.addIdeas(created);
      return json({
        added: saved.length,
        ids: saved.map((c) => c.idea.id),
        status: "inbox",
        firstReviewFrom: saved[0]!.firstReviewFrom ?? saved[0]!.state.due,
      });
    },
  );

  server.registerTool(
    "list_inbox",
    {
      title: "Ver bandeja",
      description:
        "Muestra las ideas que esperan en la bandeja por orden de llegada, con su rúbrica y tarjetas, para que la persona decida cuáles aceptar (accept_ideas) y cuáles archivar (archive_ideas).",
      inputSchema: { notebookId: Id.optional() },
      annotations: {
        title: "Ver bandeja",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ notebookId }) => {
      if (notebookId && !(await store.getNotebook(notebookId))) return unknownNotebook(notebookId);
      const ideas = (await store.listIdeas(notebookId))
        .filter((item) => item.status === "inbox")
        .sort((a, b) => new Date(a.idea.createdAt).getTime() - new Date(b.idea.createdAt).getTime());
      return json({
        ideas: ideas.map(({ idea, state, firstReviewFrom }) => ({
          id: idea.id,
          notebookId: idea.notebookId,
          title: idea.title,
          rubric: idea.rubric,
          explanation: idea.explanation,
          topics: idea.topics,
          cards: idea.cards,
          createdAt: idea.createdAt,
          firstReviewFrom: firstReviewFrom ?? state.due,
        })),
      });
    },
  );

  server.registerTool(
    "accept_ideas",
    {
      title: "Aceptar ideas de la bandeja",
      description:
        "Acepta ideas de la bandeja para que pasen a activas y entren en futuras sesiones de repaso. Llama solo después de que la persona las haya visto y aprobado.",
      inputSchema: { ideaIds: z.array(Id).min(1).max(100) },
      annotations: {
        title: "Aceptar ideas de la bandeja",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ ideaIds }) => {
      const accepted = await store.setIdeaStatus(ideaIds, "active", { onlyFrom: "inbox" });
      return json({ accepted });
    },
  );

  server.registerTool(
    "archive_ideas",
    {
      title: "Archivar ideas",
      description:
        "Archiva ideas (desde la bandeja o activas) para que no entren en sesiones. Conservan su historial si ya tenían repasos. Llama solo después de que la persona lo haya pedido o confirmado.",
      inputSchema: { ideaIds: z.array(Id).min(1).max(100) },
      annotations: {
        title: "Archivar ideas",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ ideaIds }) => {
      const archived = await store.setIdeaStatus(ideaIds, "archived", { at: now().toISOString() });
      return json({ archived });
    },
  );

  server.registerTool(
    "restore_ideas",
    {
      title: "Restaurar ideas archivadas",
      description:
        "Restaura ideas archivadas para que vuelvan a estar activas y entren en futuras sesiones de repaso. Llama solo después de que la persona lo haya pedido o confirmado.",
      inputSchema: { ideaIds: z.array(Id).min(1).max(100) },
      annotations: {
        title: "Restaurar ideas archivadas",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ ideaIds }) => {
      const restored = await store.setIdeaStatus(ideaIds, "active", { onlyFrom: "archived" });
      return json({ restored });
    },
  );

  server.registerTool(
    "get_settings",
    {
      title: "Ver ajustes",
      description:
        "Devuelve los ajustes actuales de la persona: zona horaria IANA (`timeZone`, necesaria para la racha y el primer repaso al día siguiente) y tamaño de sesión ligera (`sessionSize`).",
      inputSchema: {},
      annotations: {
        title: "Ver ajustes",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => json(await store.getSettings()),
  );

  server.registerTool(
    "update_settings",
    {
      title: "Cambiar ajustes",
      description:
        'Actualiza los ajustes de la persona: zona horaria IANA (`timeZone`, por ejemplo "Europe/Madrid", o `null` para quitarla) y/o tamaño de sesión ligera (`sessionSize`, entero entre 1 y 100).',
      inputSchema: {
        timeZone: TimeZoneInput.nullable().optional().describe('Zona horaria IANA (p. ej. "Europe/Madrid") o null'),
        sessionSize: z.number().int().min(1).max(100).optional().describe("Ideas por sesión ligera (1 a 100)"),
      },
      annotations: {
        title: "Cambiar ajustes",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ timeZone, sessionSize }) => {
      const patch = {
        ...(timeZone !== undefined ? { timeZone } : {}),
        ...(sessionSize !== undefined ? { sessionSize } : {}),
      };
      return json(await store.updateSettings(patch, { at: now() }));
    },
  );

  server.registerTool(
    "add_cards",
    {
      title: "Añadir tarjetas a una idea",
      description:
        "Añade a una idea que ya existe más formas de preguntar por ella. No cambia su progreso: se sigue programando la idea.",
      inputSchema: { ideaId: z.string(), cards: z.array(CardInput).min(1).max(20) },
      annotations: {
        title: "Añadir tarjetas a una idea",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ ideaId, cards }) => {
      const added = cards.map((c) => Card.parse({ ...c, id: randomUUID() }));
      const total = await store.updateIdeas([ideaId], (found) => {
        const idea = found.get(ideaId);
        if (!idea) return { save: new Map(), result: undefined };
        const updated = { ...idea, cards: [...idea.cards, ...added], updatedAt: now().toISOString() };
        return { save: new Map([[ideaId, updated]]), result: updated.cards.length };
      });
      if (total === undefined) return fail(`No existe la idea ${ideaId}.`);
      return json({ ideaId, added: added.length, ids: added.map((c) => c.id), cards: total });
    },
  );

  server.registerTool(
    "link_ideas",
    {
      title: "Enlazar ideas",
      description:
        'Crea enlaces entre ideas, aunque estén en cuadernos distintos. "prerequisite": `to` hace falta para entender ' +
        '`from` (no puede ir en los dos sentidos). "contrast": las dos se confunden entre sí. "related": tienen que ' +
        "ver, sin ser lo anterior. Contraste y relacionada valen en los dos sentidos.",
      inputSchema: {
        links: z
          .array(
            z.object({
              from: z.string().describe("Id de la idea que enlaza. En un prerrequisito, la que NECESITA a la otra"),
              to: z.string().describe("Id de la idea enlazada. En un prerrequisito, la que hay que saber ANTES"),
              type: LinkType,
            }),
          )
          .min(1)
          .max(100),
      },
      annotations: {
        title: "Enlazar ideas",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ links }) => {
      if (links.some((l) => l.from === l.to)) return fail("Una idea no se puede enlazar consigo misma.");
      const ids = [...new Set(links.flatMap((l) => [l.from, l.to]))];
      // Todo en una sola operación del almacén: dos llamadas a la vez no duplican un enlace.
      const outcome = await store.updateIdeas<{ error: string } | { linked: number }>(ids, (found) => {
        const missing = ids.filter((id) => !found.has(id));
        if (missing.length > 0) return { save: new Map(), result: { error: `No existen estas ideas: ${missing.join(", ")}.` } };
        const changed = new Map<string, Idea>();
        const current = (id: string) => changed.get(id) ?? found.get(id)!;
        const has = (id: string, type: LinkType, to: string) =>
          current(id).links.some((l) => l.type === type && l.ideaId === to);
        /** Añade el enlace a `id` si no lo tiene. */
        const add = (id: string, type: LinkType, to: string) => {
          if (has(id, type, to)) return;
          const idea = current(id);
          changed.set(id, { ...idea, links: [...idea.links, { type, ideaId: to }], updatedAt: now().toISOString() });
        };
        let linked = 0;
        for (const { from, to, type } of links) {
          if (type === "prerequisite" && has(to, type, from)) {
            return { save: new Map(), result: { error: `${from} ya es prerrequisito de ${to}: no puede serlo también al revés.` } };
          }
          const existed = has(from, type, to) || (type !== "prerequisite" && has(to, type, from));
          add(from, type, to);
          // Contraste y relacionada se guardan en las dos ideas: cada una dice sola con cuáles se relaciona.
          if (type !== "prerequisite") add(to, type, from);
          if (!existed) linked += 1;
        }
        return { save: changed, result: { linked } };
      });
      if ("error" in outcome) return fail(outcome.error);
      return json({ linked: outcome.linked, alreadyLinked: links.length - outcome.linked });
    },
  );

  server.registerTool(
    "get_review_session",
    {
      title: "Sesión de repaso",
      description:
        "Devuelve las ideas activas que tocan ahora, ordenadas por probabilidad de recuerdo e intercaladas por tema, " +
        "cada una con su tarjeta, la cola inicial de la sesión (`queue`) y (en ritmo `light`) una tarjeta puente opcional (`bridge`) " +
        "reservada fuera de `items` y de `queue` solo para ideas asentadas en recordar que vencieron después del último repaso de la cuenta " +
        "(si la persona la acepta, llama a record_review con `pace: \"deep\"` sin `queue`; si repasa otras ideas y la salta, " +
        "sigue vencida, ya no vuelve a reservarse como puente y pasará a `items` en forma `recall` cuando le toque por probabilidad de recuerdo). " +
        "Muestra solo la pregunta, deja que la persona responda (y si quieres, que diga su confianza de 0 a 1) antes " +
        "de enseñar la respuesta, y luego llama a record_review con ideaId, card.id, pace y la cola (`queue`). " +
        "Sigue el `feedback` de record_review (repetir lo fallado, mostrar la explicación o preguntar el porqué). " +
        "Ritmo `light`: recordar, respuesta mental y pocos minutos (tope: el menor entre `limit` y `sessionSize` de los ajustes). " +
        "Ritmo `deep`: cambia la forma de preguntar y pide una respuesta escrita (50 ideas por defecto, 100 como máximo); " +
        "puedes crear tú una pregunta nueva sobre la idea y comparar la respuesta con su rúbrica.",
      inputSchema: {
        notebookId: Id.optional(),
        limit: z.number().int().min(1).max(100).optional(),
        pace: Pace.default("light"),
      },
      annotations: {
        title: "Sesión de repaso",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ notebookId, limit, pace }) => {
      if (notebookId && !(await store.getNotebook(notebookId))) return unknownNotebook(notebookId);
      const [ideas, reviews, settings] = await Promise.all([
        store.listIdeas(notebookId),
        store.listReviews(),
        store.getSettings(),
      ]);
      const at = now();
      const planned = planSession(ideas, at, {
        pace,
        sessionSize: settings.sessionSize,
        ...(limit !== undefined ? { limit } : {}),
        retrievability: scheduler.retrievability,
        recalledIds: recalledIdeaIds(reviews, at),
        lastReviewedAt: lastReviewedAt(reviews, at) ?? null,
      });
      const failuresByIdea = new Map<string, number>();
      for (const r of reviews) {
        if (r.grade === "again") failuresByIdea.set(r.ideaId, (failuresByIdea.get(r.ideaId) ?? 0) + 1);
      }
      const items = planned.items.map(({ entry, card }) =>
        formatSessionItem(entry as StoredIdea, card, pace, failuresByIdea.get(entry.idea.id) ?? 0),
      );
      const bridge = planned.bridge
        ? formatSessionItem(
            planned.bridge.entry as StoredIdea,
            planned.bridge.card,
            "deep",
            failuresByIdea.get(planned.bridge.entry.idea.id) ?? 0,
          )
        : undefined;
      return json({
        pace,
        items,
        ...(bridge ? { bridge } : {}),
        queue: createQueue(planned.items.map((s) => s.entry.idea.id)),
      });
    },
  );

  server.registerTool(
    "record_review",
    {
      title: "Registrar repaso",
      description:
        "Registra cómo le fue a la persona con una idea activa y la reprograma con FSRS. La calificación la decide la persona. " +
        "Acepta un `reviewId` opcional para reintentos: debe ser un identificador único por repaso (por ejemplo un UUID), nunca un contador como r1 o r2. " +
        "Repetir el mismo repaso (mismo `reviewId`, misma idea, misma tarjeta o forma y misma calificación) devuelve éxito con `duplicate: true` y el `reviewedAt` original sin volver a programar; " +
        "si ese `reviewId` ya se usó para otro repaso distinto, falla y hay que usar uno nuevo. " +
        "Si pasas `queue`, su cabeza debe coincidir con `ideaId` (si no coincide se rechaza sin guardar) y devuelve la cola actualizada y la siguiente idea. " +
        "Devuelve `feedback` para guiar lo que sigue: si `showExplanation` es true muestra la explicación; si `repeatInSession` " +
        "es true vuelve a preguntar la idea más tarde en esta sesión (con unas 3 ideas por medio) hasta acertarla; si `askWhy` " +
        "es true pide a la persona que explique el porqué.",
      inputSchema: {
        reviewId: Id.optional().describe("Id único por repaso (por ejemplo un UUID, nunca un contador como r1/r2) para reintentos idempotentes"),
        ideaId: z.string(),
        cardId: Id.optional().describe("Tarjeta con la que se preguntó; omítelo si creaste tú la pregunta"),
        form: Form.optional().describe("Forma en la que se preguntó; obligatoria si no se usó una tarjeta guardada"),
        pace: Pace.optional().describe("Ritmo de la sesión en la que se preguntó"),
        grade: Grade.describe("again: no la sabía; hard: con esfuerzo; good: bien; easy: sin pensar"),
        confidence: z.number().min(0).max(1).optional().describe("Confianza declarada antes de ver la respuesta, de 0 a 1"),
        queue: QueueInput.optional().describe("Cola de la sesión devuelta por get_review_session o por el repaso anterior"),
      },
      annotations: {
        title: "Registrar repaso",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ reviewId, ideaId, cardId, form, pace, grade, confidence, queue }) => {
      if (queue !== undefined && currentIdeaId(queue) !== ideaId) {
        const expected = currentIdeaId(queue);
        return fail(
          expected === undefined
            ? `La cola de sesión ya está terminada y no corresponde a la idea ${ideaId}.`
            : `La idea ${ideaId} no es la actual en la cola de sesión (toca ${expected}).`,
        );
      }
      const review: StoreReviewInput = {
        id: reviewId ?? randomUUID(),
        ideaId,
        ...(cardId !== undefined ? { cardId } : {}),
        ...(form !== undefined ? { form } : {}),
        ...(pace ? { pace } : {}),
        grade,
        reviewedAt: now().toISOString(),
        ...(confidence !== undefined ? { confidence } : {}),
      };
      const outcome = await store.review(review);
      if (!outcome.ok) {
        if (outcome.reason === "not_found") return fail(`No existe la idea ${ideaId}.`);
        if (outcome.reason === "not_active") {
          return fail(
            outcome.status === "inbox"
              ? `La idea ${ideaId} está en la bandeja: hay que aceptarla antes de repasarla.`
              : `La idea ${ideaId} está archivada: hay que restaurarla antes de repasarla.`,
          );
        }
        if (outcome.reason === "too_early") {
          return fail(
            `La idea ${ideaId} viene de una conversación y su primer repaso es a partir de ${outcome.firstReviewFrom}: todavía no toca repasarla.`,
          );
        }
        if (outcome.reason === "card_mismatch") return fail(`${outcome.message}.`);
        return fail(
          `El reviewId ${review.id} ya se usó para otro repaso (idea ${outcome.existingIdeaId}, ${outcome.existingReviewedAt}): usa un reviewId nuevo y único (por ejemplo un UUID).`,
        );
      }
      const effectiveGrade = outcome.review.grade;
      let nextQueue: ReviewQueue | undefined;
      let feedback = lightFeedback(effectiveGrade, outcome.failures);
      if (queue) {
        const answered = answerCurrent(queue, ideaId, effectiveGrade, { gap: REPEAT_GAP }, outcome.failures);
        nextQueue = answered.queue;
        feedback = answered.feedback;
      }
      const explanation =
        feedback.showExplanation && !outcome.deleted ? (await store.getIdea(ideaId))?.idea.explanation : undefined;
      return json({
        ideaId,
        reviewId: outcome.review.id,
        reviewedAt: outcome.review.reviewedAt,
        ...(outcome.duplicate ? { duplicate: true } : {}),
        ...(outcome.deleted ? { deleted: true } : {}),
        ...(outcome.state ? { nextDue: outcome.state.due, phase: outcome.state.phase } : {}),
        feedback,
        ...(explanation ? { explanation } : {}),
        ...(feedback.repeatInSession ? { repeatGap: REPEAT_GAP } : {}),
        ...(nextQueue
          ? {
              queue: nextQueue,
              nextIdeaId: currentIdeaId(nextQueue) ?? null,
              sessionFinished: isFinished(nextQueue),
            }
          : {}),
      });
    },
  );

  server.registerTool(
    "get_stats",
    {
      title: "Estadísticas",
      description: "Resumen del progreso, racha (si hay zona horaria en ajustes), retención y calibración.",
      inputSchema: {},
      annotations: {
        title: "Estadísticas",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const [notebooks, ideas, reviews, settings] = await Promise.all([
        store.listNotebooks(),
        store.listIdeas(),
        store.listReviews(),
        store.getSettings(),
      ]);
      const at = now();
      const existingIdeaIds = new Set(ideas.map((i) => i.idea.id));
      const liveReviews = reviews.filter((r) => existingIdeaIds.has(r.ideaId));
      return json({
        notebooks: notebooks.length,
        ideas: ideas.length,
        active: ideas.filter((i) => i.status === "active").length,
        inbox: ideas.filter((i) => i.status === "inbox").length,
        cards: ideas.reduce((n, i) => n + i.idea.cards.length, 0),
        reviews: reviews.length,
        streak: settings.timeZone ? streak(reviews, at, { timeZone: settings.timeZone }) : null,
        retention: retention(liveReviews, at),
        calibration: calibration(reviews),
      });
    },
  );

  return server;
}
