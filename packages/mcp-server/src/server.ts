import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  ArchivedFrom,
  Card,
  Form,
  Grade,
  Id,
  Idea,
  IdeaStatus,
  LinkType,
  MAX_CARDS_PER_IDEA,
  Pace,
  SourceProvider,
  Timestamp,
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
  reconcileQueue,
  retention,
  streak,
  type RemovedQueueIdea,
  type ReviewQueue,
} from "@mnemia/scheduler";
import { FORMS_NEEDING_ANSWER, proposalWarnings } from "./proposal.js";
import { matchesExpectedUpdatedAt, nextUpdatedAt, type Store, type StoredIdea, type StoreReviewInput } from "./store.js";

export const SERVER_NAME = "mnemia";
/** La misma versión que `package.json` (lo comprueba una prueba). */
export const SERVER_VERSION = "0.6.0";

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const fail = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });

const unknownNotebook = (id: string) =>
  fail(`No existe el cuaderno ${id}. Hace falta su id, no su título: usa list_notebooks o create_notebook.`);

/** Guía para que la IA saque buenas ideas de la conversación. */
export const EXTRACT_IDEAS_GUIDE = `Convierte lo aprendido en esta conversación en ideas de Mnemia.
Sigue "Make It Stick": se aprende recuperando la idea, no reconociéndola.

Qué proponer
- Pocas y buenas: lo que la persona no sabía, le costó entender o dijo que quiere recordar. Lo normal son entre
  3 y 10 por conversación. Deja fuera lo trivial, lo que ya sabía y los datos que se consultan (cifras sueltas,
  catálogos). Di qué has dejado fuera; si la persona pide más, añádelas.
- Una idea es UNA cosa. Si contestarla obliga a enumerar (tipos, pasos, ventajas), no hagas una tarjeta
  «enumera los N»: haz una idea por cada elemento que merezca la pena, o una sobre el criterio que los ordena,
  y enlázalas.
- No dupliques: mira antes list_ideas. Escribe en el idioma del cuaderno.

Cada idea
- "title": la idea como afirmación completa en una frase («X hace Y porque Z»), no un rótulo («Tipos de X»).
- "rubric": de 1 a 3 puntos que debe tener una respuesta correcta. Si hacen falta más, son varias ideas.
- "explanation": el porqué de la idea con un ejemplo concreto, en pocas frases.
- "topics": de 1 a 3 temas, para que el repaso pueda intercalarlos.
- "excerpt": la frase de la conversación de la que sale la idea.

Cada tarjeta ("cards")
- Pon primero una de forma "recall" (recordar) cuya respuesta sea la idea del título. Añade otra, en una forma
  distinta, solo si aporta: "explain" (explicar el porqué), "apply" (usarla en un caso concreto con datos, que
  no sea el ejemplo de la explicación), "connect" (relacionarla con otra idea) o "tell" (contarla entera).
- La pregunta se entiende sola, sin la conversación delante, tiene una única respuesta correcta y no la deja
  ver en el enunciado. Mejor un caso o un porqué que «define X».
- "answer": la respuesta a ESA pregunta, en una o dos frases. Es obligatoria en "recall" y "apply"; en las
  demás formas, ponla si la rúbrica no contesta a esa pregunta. Todo lo que pide la pregunta está en la respuesta, y la respuesta no
  trae nada que la pregunta no pida.

Ejemplo
- Mal: título «Tipos de riesgos de un procesador segmentado»; tarjeta «Enumera y define los tres tipos».
- Bien: título «Hay un riesgo de datos cuando una instrucción necesita un resultado que otra anterior aún no
  ha escrito»; "recall": «¿Qué tiene que pasar entre dos instrucciones para que haya un riesgo de datos?», con
  su respuesta; "apply": «add x1,x2,x3 y después sub x4,x1,x5, sin anticipación: ¿qué riesgo hay y por qué?»,
  con su respuesta.

Cómo guardarlas
- "conversationTitle" (en add_ideas): un título breve de la conversación, de 2 a 6 palabras y en el idioma de la
  persona (por ejemplo "Fotosíntesis y respiración"). La bandeja agrupa las ideas por conversación con él: usa el
  mismo título en cada add_ideas de una misma conversación.
- Guarda cada idea en el cuaderno de su materia (list_notebooks); si ninguno encaja, propón crear uno.
Muestra las ideas a la persona antes de guardarlas con add_ideas. add_ideas revisa la propuesta: si devuelve
avisos no ha guardado nada; corrige lo que señalan y vuelve a llamar. Las ideas entran en la bandeja para que
la persona las acepte (accept_ideas) o las archive (archive_ideas), y su primer repaso empieza al día siguiente.
Después enlázalas con link_ideas solo cuando una haga falta para entender otra ("prerequisite") o cuando dos se
confundan ("contrast"); "related" con moderación. Una pareja es contraste o relacionada, no las dos.`;

/** Lo que la IA lee al conectarse, antes de ver ninguna herramienta. */
export const SERVER_INSTRUCTIONS = `Mnemia guarda las ideas que la persona quiere recordar y se las pregunta con repetición espaciada.
- Proponer ideas: cuando la persona lo pida o al cerrar una conversación en la que ha aprendido algo, ofrécele
  guardar lo que merece la pena. Sigue la guía de add_ideas: pocas ideas, una cosa por idea y cada tarjeta con
  su respuesta. Enséñale siempre la propuesta antes de guardarla; nada se activa sin que la acepte.
- Mejorar ideas que ya existen: léelas enteras con get_ideas y corrígelas con update_idea, con la misma guía.
  Enséñale el cambio antes de guardarlo. La idea conserva su progreso.
- Repasar: get_review_session y record_review. Muestra solo la pregunta, espera su respuesta y enseña después
  la correcta. La calificación la pone la persona.
- Los cuadernos y las ideas se nombran por id: empieza por list_notebooks.`;

export interface MnemiaServerOptions {
  /** Reloj inyectable para pruebas. */
  now?: () => Date;
}

// Mismas reglas que el formato: lo que entra por aquí tiene que poder exportarse después.
// Una unión, y no una comprobación aparte, para que el esquema que ve la IA diga cuándo hace falta `answer`.
const ANSWER_HELP = "Respuesta a esta pregunta, en una o dos frases";
const CardNeedingAnswer = Card.pick({ prompt: true }).extend({
  form: Form.extract(FORMS_NEEDING_ANSWER),
  answer: Card.shape.answer.unwrap().describe(`${ANSWER_HELP}. Obligatoria en esta forma`),
});
const CardOtherForm = Card.pick({ prompt: true }).extend({
  form: Form.exclude(FORMS_NEEDING_ANSWER),
  answer: Card.shape.answer.describe(`${ANSWER_HELP}. Ponla si la rúbrica de la idea no contesta a esta pregunta`),
});
const CardInput = z.union(
  [CardNeedingAnswer.extend({ form: Form.extract(FORMS_NEEDING_ANSWER).default("recall") }), CardOtherForm],
  {
    error:
      'Tarjeta no válida: lleva un "prompt" con texto, una forma conocida y, si es "recall" (la forma por defecto) o "apply", su respuesta en "answer"',
  },
);

// Al editar, una tarjeta que solo trae su `id` se queda como está (también las que no tienen respuesta
// propia, que se crean así en la app). La que trae texto dice su forma, que en una tarjeta que ya existe
// no cambia, y sustituye a la guardada.
const CardKeptId = Id.optional().describe(
  "Id de la tarjeta que ya existe (de get_ideas) para conservarla con este texto; sin él se crea una tarjeta nueva",
);
// Ninguna opción admite claves de más: con una mal escrita, la tarjeta que solo trae su id se quedaría igual
// sin avisar («question») y la que trae texto se crearía como nueva, retirando la que se quería conservar
// («cardId»). Las claves de más de un objeto estricto no abortan, y la unión devolvería ese fallo («claves no
// reconocidas») para cualquier tarjeta mal escrita si fuera la única opción sin abortar: por eso las de una
// tarjeta con texto se declaran en la primera opción como ausentes, que sí aborta.
const Absent = z.never().optional();
const CardEditInput = z.union(
  [
    z.strictObject({
      id: Id.describe("Id de una tarjeta de la idea que se queda como está"),
      form: Absent,
      prompt: Absent,
      answer: Absent,
    }),
    CardNeedingAnswer.extend({ id: CardKeptId }).strict(),
    CardOtherForm.extend({ id: CardKeptId }).strict(),
  ],
  {
    error:
      'Tarjeta no válida: o solo su "id" para dejarla como está, o un "prompt" con texto, su forma en "form" y, si es "recall" o "apply", su respuesta en "answer"',
  },
);

/** Por qué una sesión sale vacía: lo que espera su fecha y lo que sigue sin aceptar. */
function whyEmpty(ideas: readonly StoredIdea[]) {
  const dues = ideas.filter((i) => i.status === "active").map((i) => new Date(i.state.due).getTime());
  return {
    scheduled: dues.length,
    nextDue: dues.length ? new Date(dues.reduce((a, b) => Math.min(a, b))).toISOString() : null,
    inbox: ideas.filter((i) => i.status === "inbox").length,
  };
}

/** Texto con el que una herramienta devuelve los avisos de una propuesta sin guardarla. */
const warningsFailure = (tool: string, warnings: readonly string[]) =>
  fail(
    `No se ha guardado nada. Corrige la propuesta y vuelve a llamar a ${tool}:\n` +
      warnings.map((w) => `- ${w}`).join("\n") +
      "\nSi después de corregirla queda algún aviso que no aplica, repite la llamada con `warningsReviewed: true`.",
  );

const WarningsReviewed = z
  .boolean()
  .default(false)
  .describe(
    "Pásalo a true solo al reintentar, después de corregir lo que señalaban los avisos de la llamada anterior: guarda la propuesta aunque quede alguno que no aplica",
  );

const FailureCount = z.number().int().nonnegative();

/**
 * Tope de elementos de las listas y mapas de entrada sin otro límite. Zod apunta un fallo por cada
 * elemento que no encaja: sin tope, una sola llamada de 1 MB llena la memoria del servidor con fallos.
 */
const MAX_INPUT_ENTRIES = 5000;
const MAX_RUBRIC_POINTS = 50;
const MAX_TOPICS = 50;

// `z.record` en Zod copia claves con asignación (`out[k] = v`), lo que descarta `"__proto__"`.
// Validamos las entradas propias y reconstruimos el objeto con `defineProperty` para conservarlas.
const FailuresRecord = z
  .unknown()
  .superRefine((val, ctx) => {
    if (typeof val !== "object" || val === null || Array.isArray(val)) {
      ctx.addIssue({ code: "custom", message: "Se esperaba un objeto de fallos por id de idea" });
      return;
    }
    if (Object.keys(val).length > MAX_INPUT_ENTRIES) {
      ctx.addIssue({ code: "custom", message: `Como mucho ${MAX_INPUT_ENTRIES} ideas` });
      return;
    }
    for (const [k, v] of Object.entries(val)) {
      const parsedKey = Id.safeParse(k);
      if (!parsedKey.success) {
        for (const issue of parsedKey.error.issues) {
          ctx.addIssue({ ...issue, path: [k, ...issue.path] });
        }
      }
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
  pending: z.array(Id).max(MAX_INPUT_ENTRIES),
  failures: FailuresRecord.optional().transform((v) => v ?? {}),
  completed: z.array(Id).max(MAX_INPUT_ENTRIES).default([]),
  answered: z.number().int().nonnegative().default(0),
});

// Mapa seguro frente a claves como "__proto__" o "constructor": id de idea → updatedAt visto (o null si no tenía).
const ExpectedUpdatedAtMap = z
  .unknown()
  .superRefine((val, ctx) => {
    if (typeof val !== "object" || val === null || Array.isArray(val)) {
      ctx.addIssue({ code: "custom", message: "Se esperaba un objeto de id de idea a updatedAt o null" });
      return;
    }
    if (Object.keys(val).length > MAX_INPUT_ENTRIES) {
      ctx.addIssue({ code: "custom", message: `Como mucho ${MAX_INPUT_ENTRIES} ideas` });
      return;
    }
    for (const [k, v] of Object.entries(val)) {
      const parsedKey = Id.safeParse(k);
      if (!parsedKey.success) {
        for (const issue of parsedKey.error.issues) {
          ctx.addIssue({ ...issue, path: [k, ...issue.path] });
        }
      }
      const parsedVal = Timestamp.nullable().safeParse(v);
      if (!parsedVal.success) {
        for (const issue of parsedVal.error.issues) {
          ctx.addIssue({ ...issue, path: [k, ...issue.path] });
        }
      }
    }
  })
  .transform((val) => {
    const out: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(val as Record<string, string | null>)) {
      Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
    }
    return out;
  });

function missingExpectedVersions(
  ideaIds: readonly string[],
  expectedUpdatedAt: Readonly<Record<string, string | null>> | undefined,
): string[] {
  if (expectedUpdatedAt === undefined) return [];
  const missing: string[] = [];
  for (const id of new Set(ideaIds)) {
    if (!Object.hasOwn(expectedUpdatedAt, id)) missing.push(id);
  }
  return missing;
}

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

/**
 * Cambios de enlaces sobre las ideas leídas en una operación del almacén. `changed` lleva las que hay
 * que guardar, cada una con su `updatedAt` avanzado una sola vez.
 */
function linkChanges(found: ReadonlyMap<string, Idea>, at: Date) {
  const changed = new Map<string, Idea>();
  const current = (id: string) => changed.get(id) ?? found.get(id)!;
  const has = (id: string, type: LinkType, to: string) =>
    current(id).links.some((l) => l.type === type && l.ideaId === to);
  const setLinks = (id: string, links: Idea["links"]) =>
    changed.set(id, { ...current(id), links, updatedAt: nextUpdatedAt(found.get(id)!, at) });
  /** Añade el enlace a `id` si no lo tiene. */
  const add = (id: string, type: LinkType, to: string) => {
    if (!has(id, type, to)) setLinks(id, [...current(id).links, { type, ideaId: to }]);
  };
  /** Quita el enlace de `id` si lo tiene, y dice si lo tenía. */
  const remove = (id: string, type: LinkType, to: string) => {
    if (!has(id, type, to)) return false;
    setLinks(
      id,
      current(id).links.filter((l) => !(l.type === type && l.ideaId === to)),
    );
    return true;
  };
  return { changed, has, add, remove };
}

export function createMnemiaServer(store: Store, opts: MnemiaServerOptions = {}) {
  const now = opts.now ?? (() => new Date());
  const scheduler = createScheduler();
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: SERVER_INSTRUCTIONS });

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
          .map(({ idea, state, status: ideaStatus, archivedFrom }) => ({
            id: idea.id,
            notebookId: idea.notebookId,
            title: idea.title,
            topics: idea.topics,
            forms: idea.cards.map((c) => c.form),
            links: idea.links,
            status: ideaStatus,
            ...(archivedFrom !== undefined ? { archivedFrom } : {}),
            phase: state.phase,
            due: state.due,
          })),
      );
    },
  );

  server.registerTool(
    "get_ideas",
    {
      title: "Ver ideas enteras",
      description:
        "Devuelve ideas enteras por su id (los da list_ideas): rúbrica, explicación, tarjetas con su id y su respuesta, " +
        "enlaces, situación y versión (`updatedAt`, o `null` si aún no se ha editado). Sirve para revisarlas y corregirlas " +
        "con update_idea. No la uses para repasar: enseña las respuestas.",
      inputSchema: { ideaIds: z.array(Id).min(1).max(50) },
      annotations: {
        title: "Ver ideas enteras",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ ideaIds }) => {
      const ids = [...new Set(ideaIds)];
      const found = await Promise.all(ids.map((id) => store.getIdea(id)));
      return json({
        ideas: found
          .filter((item) => item !== undefined)
          .map(({ idea, state, status, archivedFrom }) => ({
            id: idea.id,
            notebookId: idea.notebookId,
            title: idea.title,
            rubric: idea.rubric,
            explanation: idea.explanation,
            topics: idea.topics,
            cards: idea.cards,
            links: idea.links,
            status,
            ...(archivedFrom !== undefined ? { archivedFrom } : {}),
            phase: state.phase,
            updatedAt: idea.updatedAt ?? null,
          })),
        missing: ids.filter((_, i) => found[i] === undefined),
      });
    },
  );

  server.registerTool(
    "add_ideas",
    {
      title: "Añadir ideas",
      description: `Guarda ideas en la bandeja de un cuaderno, cada una con sus tarjetas. ${EXTRACT_IDEAS_GUIDE}`,
      inputSchema: {
        notebookId: Id,
        provider: SourceProvider.default("manual").describe("IA desde la que se crean las ideas"),
        conversationTitle: z
          .string()
          .trim()
          .max(200)
          .optional()
          .describe("Título breve de la conversación (2 a 6 palabras); la bandeja agrupa las ideas por él"),
        ideas: z
          .array(
            z.object({
              title: z.string().min(1),
              rubric: z.array(z.string().min(1)).min(1).max(MAX_RUBRIC_POINTS),
              explanation: z.string().optional(),
              topics: z.array(Topic).max(MAX_TOPICS).default([]),
              excerpt: z.string().max(4000).optional(),
              cards: z.array(CardInput).min(1).max(MAX_CARDS_PER_IDEA),
            }),
          )
          .min(1)
          .max(100),
        warningsReviewed: WarningsReviewed,
      },
      annotations: {
        title: "Añadir ideas",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ notebookId, provider, conversationTitle, ideas, warningsReviewed }) => {
      if (!(await store.getNotebook(notebookId))) return unknownNotebook(notebookId);
      const warnings = warningsReviewed ? [] : proposalWarnings(ideas);
      if (warnings.length > 0) return warningsFailure("add_ideas", warnings);
      const at = now();
      // Regla 5 de docs/capa-aprendizaje.md: las ideas de una conversación esperan en la bandeja
      // y su primer repaso se calcula con la zona horaria vigente DENTRO de `store.addIdeas`.
      const created = ideas.map(({ excerpt, cards, ...i }) => ({
        idea: Idea.parse({
          ...i,
          id: randomUUID(),
          notebookId,
          cards: cards.map((c) => ({ ...c, id: randomUUID() })),
          source: { provider, ...(excerpt ? { excerpt } : {}), ...(conversationTitle ? { conversationTitle } : {}) },
          createdAt: at.toISOString(),
        }),
        status: "inbox" as const,
        deferFirstReview: true,
      }));
      let saved: StoredIdea[];
      try {
        saved = await store.addIdeas(created);
      } catch (err) {
        if (err instanceof Error && err.message === `No existe el cuaderno ${notebookId}`) {
          return unknownNotebook(notebookId);
        }
        throw err;
      }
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
        "Muestra las ideas que esperan en la bandeja por orden de llegada, con su rúbrica, tarjetas y versión (`updatedAt`, o `null` si aún no se ha editado), para que la persona decida cuáles aceptar (accept_ideas) y cuáles archivar (archive_ideas). Pasa esas versiones en `expectedUpdatedAt` al aceptar o archivar para no activar ni archivar una propuesta modificada en otra sesión sin verla.",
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
          ...(idea.source?.conversationTitle ? { conversationTitle: idea.source.conversationTitle } : {}),
          createdAt: idea.createdAt,
          updatedAt: idea.updatedAt ?? null,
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
        "Acepta ideas de la bandeja para que pasen a activas y entren en futuras sesiones de repaso. Llama solo después de que la persona las haya visto y aprobado. Pasa `expectedUpdatedAt` con el mapa de cada id de `ideaIds` al `updatedAt` visto en `list_inbox` (`null` si no tenía): si alguna cambió en otra sesión, no se acepta y vuelve en `stale` para volver a mostrarla antes de aceptar.",
      inputSchema: {
        ideaIds: z.array(Id).min(1).max(100),
        expectedUpdatedAt: ExpectedUpdatedAtMap.optional().describe(
          "Mapa opcional `id -> updatedAt | null` con la versión vista en list_inbox (si se pasa, debe cubrir todos los ideaIds)",
        ),
      },
      annotations: {
        title: "Aceptar ideas de la bandeja",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ ideaIds, expectedUpdatedAt }) => {
      const missing = missingExpectedVersions(ideaIds, expectedUpdatedAt);
      if (missing.length > 0) {
        return fail(`Falta expectedUpdatedAt para estas ideas: ${missing.join(", ")}.`);
      }
      const { changed, stale } = await store.setIdeaStatusChecked(ideaIds, "active", {
        onlyFrom: "inbox",
        at: now().toISOString(),
        ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
      });
      return json({ accepted: changed, stale });
    },
  );

  server.registerTool(
    "archive_ideas",
    {
      title: "Archivar ideas",
      description:
        "Archiva ideas (desde la bandeja o activas) para que no entren en sesiones. Conservan su historial si ya tenían repasos. Llama solo después de que la persona lo haya pedido o confirmado. Al archivar propuestas vistas en `list_inbox`, pasa `expectedUpdatedAt` (con el `updatedAt` visto, o `null` si no tenía) y `expectedStatus: \"inbox\"`: si alguna cambió de contenido o ya salió de la bandeja en otra sesión, no se archiva y vuelve en `stale`.",
      inputSchema: {
        ideaIds: z.array(Id).min(1).max(100),
        expectedUpdatedAt: ExpectedUpdatedAtMap.optional().describe(
          "Mapa opcional `id -> updatedAt | null` con la versión vista (si se pasa, debe cubrir todos los ideaIds)",
        ),
        expectedStatus: ArchivedFrom.optional().describe(
          'Situación esperada antes de archivar ("inbox" o "active"); si alguna idea ya está en otra situación, sale en `stale` sin archivarse',
        ),
      },
      annotations: {
        title: "Archivar ideas",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ ideaIds, expectedUpdatedAt, expectedStatus }) => {
      const missing = missingExpectedVersions(ideaIds, expectedUpdatedAt);
      if (missing.length > 0) {
        return fail(`Falta expectedUpdatedAt para estas ideas: ${missing.join(", ")}.`);
      }
      const { changed, stale } = await store.setIdeaStatusChecked(ideaIds, "archived", {
        at: now().toISOString(),
        ...(expectedStatus !== undefined ? { expectedStatus } : {}),
        ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
      });
      return json({ archived: changed, stale });
    },
  );

  server.registerTool(
    "restore_ideas",
    {
      title: "Restaurar ideas archivadas",
      description:
        "Restaura ideas archivadas devolviendo cada una a la situación desde la que se archivó (`active` si ya se había aceptado, `inbox` si se archivó desde la bandeja). Devuelve `restored` y `status` indicando adónde volvió cada idea. Llama solo después de que la persona lo haya pedido o confirmado.",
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
      const entries = await store.restoreIdeas(ideaIds, { at: now().toISOString() });
      const status: Record<string, "active" | "inbox"> = {};
      for (const entry of entries) {
        Object.defineProperty(status, entry.id, {
          value: entry.status,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return json({ restored: entries.map((e) => e.id), status });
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
        `Añade a una idea que ya existe más formas de preguntar por ella (máximo ${MAX_CARDS_PER_IDEA} tarjetas en total por idea). No cambia su progreso: se sigue programando la idea. ` +
        'Cada pregunta se entiende sola y tiene una única respuesta correcta; "recall" y "apply" llevan su `answer`.',
      inputSchema: { ideaId: Id, cards: z.array(CardInput).min(1).max(MAX_CARDS_PER_IDEA) },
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
      const outcome = await store.updateIdeas<
        { status: "missing" } | { status: "too_many"; current: number } | { status: "ok"; total: number }
      >([ideaId], (found) => {
        const idea = found.get(ideaId);
        if (!idea) return { save: new Map(), result: { status: "missing" } };
        if (idea.cards.length + added.length > MAX_CARDS_PER_IDEA) {
          return { save: new Map(), result: { status: "too_many", current: idea.cards.length } };
        }
        const updated = { ...idea, cards: [...idea.cards, ...added], updatedAt: nextUpdatedAt(idea, now()) };
        return { save: new Map([[ideaId, updated]]), result: { status: "ok", total: updated.cards.length } };
      });
      if (outcome.status === "missing") return fail(`No existe la idea ${ideaId}.`);
      if (outcome.status === "too_many") {
        return fail(
          `La idea ${ideaId} ya tiene ${outcome.current} tarjetas y el máximo es ${MAX_CARDS_PER_IDEA} (no caben ${added.length} más).`,
        );
      }
      return json({ ideaId, added: added.length, ids: added.map((c) => c.id), cards: outcome.total });
    },
  );

  server.registerTool(
    "update_idea",
    {
      title: "Corregir una idea",
      description:
        "Corrige una idea que ya existe: su título, rúbrica, explicación, temas o tarjetas. Lo que no pases se queda como " +
        "está, y la idea conserva su progreso y sus enlaces. Léela antes con get_ideas, sigue la guía de add_ideas, enseña " +
        "a la persona cómo era y cómo queda, y llama solo cuando lo apruebe. Pasa siempre en `expectedUpdatedAt` la " +
        "versión que leíste: si la idea cambió mientras tanto no se guarda nada; vuelve a leerla y enseña de nuevo el " +
        "cambio. `cards` sustituye la lista entera: una tarjeta que solo trae su `id` se queda como está; una que trae " +
        "su `id` y texto se conserva con ese texto (que la sustituye entero: repite su `answer` si la tenía y quieres " +
        "conservarla); las que no traen `id` se crean y las que falten se retiran. Si una idea junta varias cosas, " +
        "déjala en una sola y propón las demás con add_ideas. Revisa el resultado igual que add_ideas: si devuelve " +
        "avisos no ha guardado nada.",
      inputSchema: {
        ideaId: Id,
        title: z.string().min(1).optional(),
        rubric: z.array(z.string().min(1)).min(1).max(MAX_RUBRIC_POINTS).optional(),
        explanation: z.string().nullable().optional().describe("El porqué de la idea; null la quita"),
        topics: z.array(Topic).max(MAX_TOPICS).optional(),
        cards: z.array(CardEditInput).min(1).max(MAX_CARDS_PER_IDEA).optional(),
        expectedUpdatedAt: Timestamp.nullable()
          .optional()
          .describe(
            "Versión de la idea vista en get_ideas (`updatedAt`, o null si no tenía): si la idea cambió después, no se guarda nada. Obligatoria al cambiar las tarjetas",
          ),
        warningsReviewed: WarningsReviewed,
      },
      annotations: {
        title: "Corregir una idea",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ ideaId, title, rubric, explanation, topics, cards, expectedUpdatedAt, warningsReviewed }) => {
      if ([title, rubric, explanation, topics, cards].every((field) => field === undefined)) {
        return fail("No has indicado nada que cambiar: pasa title, rubric, explanation, topics o cards.");
      }
      // `cards` sustituye la lista: sin la versión leída, retiraría una tarjeta añadida mientras la persona decidía.
      if (cards !== undefined && expectedUpdatedAt === undefined) {
        return fail(
          "Para cambiar las tarjetas pasa en `expectedUpdatedAt` la versión de la idea que leíste con get_ideas (su `updatedAt`, o null si no tenía).",
        );
      }
      type Outcome = { error: string } | { warnings: string[] } | { idea: Idea; retired: number };
      const outcome = await store.updateIdeas<Outcome>([ideaId], (found) => {
        const stop = (result: Outcome) => ({ save: new Map<string, Idea>(), result });
        const idea = found.get(ideaId);
        if (!idea) return stop({ error: `No existe la idea ${ideaId}.` });
        if (expectedUpdatedAt !== undefined && !matchesExpectedUpdatedAt(idea.updatedAt, expectedUpdatedAt)) {
          return stop({
            error: `La idea ${ideaId} ha cambiado desde que la leíste: vuelve a leerla con get_ideas y enseña de nuevo el cambio a la persona.`,
          });
        }
        let nextCards: Card[] = idea.cards;
        if (cards !== undefined) {
          const existing = new Map(idea.cards.map((c) => [c.id, c]));
          const kept = new Set<string>();
          nextCards = [];
          for (const input of cards) {
            const { id } = input;
            const content =
              input.prompt !== undefined
                ? { form: input.form, prompt: input.prompt, ...(input.answer !== undefined ? { answer: input.answer } : {}) }
                : undefined;
            if (id === undefined) {
              nextCards.push({ ...content!, id: randomUUID(), media: [] });
              continue;
            }
            const card = existing.get(id);
            if (!card) {
              return stop({
                error: `La idea no tiene ninguna tarjeta ${id}: para crear una tarjeta nueva no le pongas "id".`,
              });
            }
            if (kept.has(id)) return stop({ error: `La tarjeta ${id} está repetida.` });
            kept.add(id);
            if (!content) {
              nextCards.push(card);
              continue;
            }
            if (card.form !== content.form) {
              return stop({
                error: `La tarjeta ${id} es de forma "${card.form}" y la forma de una tarjeta no cambia: quítale el "id" para crear otra en "${content.form}".`,
              });
            }
            // La IA no ve ni envía los adjuntos: los de una tarjeta que se conserva siguen con ella.
            nextCards.push({ ...content, id, media: card.media });
          }
        }
        const { explanation: currentExplanation, ...rest } = idea;
        const nextExplanation = explanation === undefined ? currentExplanation : (explanation ?? undefined);
        const parsed = Idea.safeParse({
          ...rest,
          ...(title !== undefined ? { title } : {}),
          ...(rubric !== undefined ? { rubric } : {}),
          ...(topics !== undefined ? { topics } : {}),
          ...(nextExplanation !== undefined ? { explanation: nextExplanation } : {}),
          cards: nextCards,
          updatedAt: nextUpdatedAt(idea, now()),
        });
        if (!parsed.success) {
          return stop({ error: `La idea no queda válida: ${parsed.error.issues.map((i) => i.message).join("; ")}.` });
        }
        // Los avisos miran la idea como queda, pero solo si el cambio toca lo que revisan.
        if (!warningsReviewed && (title !== undefined || rubric !== undefined || cards !== undefined)) {
          const warnings = proposalWarnings([parsed.data]);
          if (warnings.length > 0) return stop({ warnings });
        }
        const nextIds = new Set(parsed.data.cards.map((c) => c.id));
        return {
          save: new Map([[ideaId, parsed.data]]),
          result: { idea: parsed.data, retired: idea.cards.filter((c) => !nextIds.has(c.id)).length },
        };
      });
      if ("error" in outcome) return fail(outcome.error);
      if ("warnings" in outcome) return warningsFailure("update_idea", outcome.warnings);
      return json({
        ideaId,
        updatedAt: outcome.idea.updatedAt,
        cards: outcome.idea.cards.map((c) => ({ id: c.id, form: c.form })),
        retiredCards: outcome.retired,
      });
    },
  );

  server.registerTool(
    "link_ideas",
    {
      title: "Enlazar ideas",
      description:
        'Crea enlaces entre ideas, aunque estén en cuadernos distintos. "prerequisite": `to` hace falta para entender ' +
        '`from` (no puede ir en los dos sentidos). "contrast": las dos se confunden entre sí. "related": tienen que ' +
        "ver, sin ser lo anterior. Contraste y relacionada valen en los dos sentidos, y una pareja lleva solo uno de los " +
        "dos: si ya es contraste, relacionada no añade nada, y marcarla como contraste sustituye a relacionada.",
      inputSchema: {
        links: z
          .array(
            z.object({
              from: Id.describe("Id de la idea que enlaza. En un prerrequisito, la que NECESITA a la otra"),
              to: Id.describe("Id de la idea enlazada. En un prerrequisito, la que hay que saber ANTES"),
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
        const { changed, has, add, remove } = linkChanges(found, now());
        const hasEither = (a: string, type: LinkType, b: string) => has(a, type, b) || has(b, type, a);
        const pair = (a: string, b: string) => (a < b ? `${a}\n${b}` : `${b}\n${a}`);
        // Contraste ya dice que dos ideas tienen que ver: una pareja no lleva además «relacionada»,
        // venga el contraste de antes o de esta misma llamada, en el orden que sea.
        const contrasted = new Set(links.filter((l) => l.type === "contrast").map((l) => pair(l.from, l.to)));
        let linked = 0;
        for (const { from, to, type } of links) {
          if (type === "prerequisite" && has(to, type, from)) {
            return { save: new Map(), result: { error: `${from} ya es prerrequisito de ${to}: no puede serlo también al revés.` } };
          }
          if (type === "related" && (contrasted.has(pair(from, to)) || hasEither(from, "contrast", to))) continue;
          const existed = has(from, type, to) || (type !== "prerequisite" && has(to, type, from));
          if (type === "contrast") {
            remove(from, "related", to);
            remove(to, "related", from);
          }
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
    "unlink_ideas",
    {
      title: "Quitar enlaces entre ideas",
      description:
        "Quita enlaces entre ideas, con el mismo `from`, `to` y `type` con que se crearon en link_ideas (los da get_ideas " +
        'o list_ideas). "contrast" y "related" se quitan de las dos ideas. Llama solo después de que la persona lo haya ' +
        "pedido o confirmado.",
      inputSchema: {
        links: z
          .array(
            z.object({
              from: Id.describe("Id de la idea que tiene el enlace. En un prerrequisito, la que NECESITA a la otra"),
              to: Id.describe("Id de la idea enlazada"),
              type: LinkType,
            }),
          )
          .min(1)
          .max(100),
      },
      annotations: {
        title: "Quitar enlaces entre ideas",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ links }) => {
      const ids = [...new Set(links.flatMap((l) => [l.from, l.to]))];
      const outcome = await store.updateIdeas<{ error: string } | { unlinked: number }>(ids, (found) => {
        const { changed, remove } = linkChanges(found, now());
        const had = (id: string, type: LinkType, to: string) =>
          found.get(id)?.links.some((l) => l.type === type && l.ideaId === to) === true;
        const missing = new Set<string>();
        let unlinked = 0;
        for (const { from, to, type } of links) {
          const removed = found.has(from) && remove(from, type, to);
          // Contraste y relacionada están en las dos ideas, y en datos antiguos puede faltar un lado.
          const removedBack = type !== "prerequisite" && found.has(to) && remove(to, type, from);
          if (removed || removedBack) unlinked += 1;
          // Un enlace a una idea que ya no existe se puede quitar. Si nunca lo hubo, es un id equivocado; si lo
          // quitó otra entrada de esta misma llamada, solo está repetido.
          else if (!had(from, type, to) && !(type !== "prerequisite" && had(to, type, from))) {
            for (const id of [from, to]) if (!found.has(id)) missing.add(id);
          }
        }
        if (missing.size > 0) {
          return { save: new Map(), result: { error: `No existen estas ideas: ${[...missing].join(", ")}.` } };
        }
        return { save: changed, result: { unlinked } };
      });
      if ("error" in outcome) return fail(outcome.error);
      return json({ unlinked: outcome.unlinked, notLinked: links.length - outcome.unlinked });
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
        "(si la persona la acepta, llama a record_review con `pace: \"deep\"`, `bridge: true` y sin `queue`: es un único repaso y la sesión " +
        "termina tras guardarlo, también con `again`; si repasa otras ideas y la salta, " +
        "sigue vencida, ya no vuelve a reservarse como puente y pasará a `items` en forma `recall` cuando le toque por probabilidad de recuerdo). " +
        "Muestra solo la pregunta, deja que la persona responda (y si quieres, que diga su confianza de 0 a 1) antes " +
        "de enseñar la respuesta, y luego llama a record_review con ideaId, card.id, pace y la cola (`queue`). " +
        "La cola se reconcilia con las ideas que siguen activas en cada paso: si alguna se archivó o borró a mitad de sesión, sale sola y la respuesta indica cuál y por qué. " +
        "Sigue el `feedback` de record_review (repetir lo fallado, mostrar la explicación o preguntar el porqué). " +
        "Ritmo `light`: recordar, respuesta mental y pocos minutos (tope: el menor entre `limit` y `sessionSize` de los ajustes). " +
        "Ritmo `deep`: cambia la forma de preguntar y pide una respuesta escrita (50 ideas por defecto, 100 como máximo); " +
        "puedes crear tú una pregunta nueva sobre la idea y comparar la respuesta con su rúbrica. " +
        "Si no toca nada, `items` viene vacío y `empty` dice por qué: ideas activas que esperan su fecha (`scheduled`), " +
        "cuándo toca la primera (`nextDue`) e ideas sin aceptar en la bandeja (`inbox`). Cuéntaselo a la persona.",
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
        ...(items.length === 0 ? { empty: whyEmpty(ideas) } : {}),
      });
    },
  );

  server.registerTool(
    "record_review",
    {
      title: "Registrar repaso",
      description:
        "Registra cómo le fue a la persona con una idea activa y la reprograma con FSRS. La calificación la decide la persona. " +
        "Una idea en la bandeja, archivada o borrada no admite repasos. " +
        "Acepta un `reviewId` opcional para reintentos: debe ser un identificador único por repaso (por ejemplo un UUID), nunca un contador como r1 o r2. " +
        "Repetir el mismo repaso (mismo `reviewId`, misma idea, misma tarjeta o forma y misma calificación) no guarda nada y devuelve `duplicate: true` con el `reviewedAt` original; " +
        "el `feedback` de esa respuesta se calcula con el estado de la idea en ese momento y con el `bridge` que traiga la llamada. " +
        "Si el `reviewId` ya se usó para otro repaso distinto falla y hay que usar uno nuevo. Un fallo previo (por ejemplo, idea en bandeja, archivada o temprana) no queda bloqueado si después cambia la situación o llega la fecha. " +
        "Si pasas `queue`, primero se reconcilia con las ideas que siguen activas (quitando las archivadas, borradas o devueltas a bandeja y avisando en `removedFromQueue`), su cabeza debe coincidir con `ideaId` y devuelve la cola actualizada y la siguiente idea. " +
        "Cuando respondes a la tarjeta puente ofrecida al final de una sesión ligera, pasa `bridge: true` (y `pace: \"deep\"` o sin `pace`, nunca `pace: \"light\"`, y sin `queue`): es un solo repaso, `repeatInSession` es siempre `false` y la sesión termina (`sessionFinished: true`), también con `again`. " +
        "Devuelve `feedback` para guiar lo que sigue: si `showExplanation` es true muestra la explicación; si `repeatInSession` " +
        "es true vuelve a preguntar la idea más tarde en esta sesión (con unas 3 ideas por medio) hasta acertarla; si `askWhy` " +
        "es true pide a la persona que explique el porqué.",
      inputSchema: {
        reviewId: Id.optional().describe("Id único por repaso (por ejemplo un UUID, nunca un contador como r1/r2) para reintentos idempotentes"),
        ideaId: Id,
        cardId: Id.optional().describe("Tarjeta con la que se preguntó; omítelo si creaste tú la pregunta"),
        form: Form.optional().describe("Forma en la que se preguntó; obligatoria si no se usó una tarjeta guardada"),
        pace: Pace.optional().describe("Ritmo de la sesión en la que se preguntó"),
        grade: Grade.describe("again: no la sabía; hard: con esfuerzo; good: bien; easy: sin pensar"),
        confidence: z.number().min(0).max(1).optional().describe("Confianza declarada antes de ver la respuesta, de 0 a 1"),
        queue: QueueInput.optional().describe("Cola de la sesión devuelta por get_review_session o por el repaso anterior"),
        bridge: z
          .boolean()
          .optional()
          .describe("Marca este repaso como respuesta a la tarjeta puente de una sesión ligera (único repaso; termina la sesión también con again)"),
      },
      annotations: {
        title: "Registrar repaso",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ reviewId, ideaId, cardId, form, pace, grade, confidence, queue, bridge }) => {
      const isBridge = bridge === true;
      if (isBridge && pace === "light") {
        return fail(
          'La tarjeta puente siempre usa ritmo profundo: pasa `pace: "deep"` u omite `pace` (no `pace: "light"`).',
        );
      }
      if (isBridge && queue !== undefined && !isFinished(queue)) {
        return fail(
          "La tarjeta puente va al final de la sesión y fuera de la cola: omite `queue` o termina antes las ideas pendientes.",
        );
      }

      let activeQueue: ReviewQueue | undefined = isBridge ? undefined : queue;
      let removedFromQueue: RemovedQueueIdea[] = [];
      let statusById: Map<string, IdeaStatus | "deleted"> | undefined;
      let ideasById: Map<string, StoredIdea> | undefined;
      let isRetryOfRemoved = false;

      if (activeQueue !== undefined) {
        const allIdeas = await store.listIdeas();
        ideasById = new Map(allIdeas.map((item) => [item.idea.id, item]));
        const uniquePending = [...new Set(activeQueue.pending)];
        statusById = new Map(
          uniquePending.map((id): [string, IdeaStatus | "deleted"] => [id, ideasById!.get(id)?.status ?? "deleted"]),
        );
        const reconciled = reconcileQueue(activeQueue, (id) => statusById!.get(id) ?? "deleted");
        activeQueue = reconciled.queue;
        removedFromQueue = reconciled.removed;

        const targetWasRemoved = removedFromQueue.some((r) => r.ideaId === ideaId);
        if (targetWasRemoved) {
          if (reviewId !== undefined) {
            const existingReviews = await store.listReviews();
            isRetryOfRemoved = existingReviews.some((r) => r.id === reviewId);
          }
          if (!isRetryOfRemoved) {
            return json({
              ideaId,
              recorded: false,
              removedFromQueue,
              queue: activeQueue,
              nextIdeaId: currentIdeaId(activeQueue) ?? null,
              sessionFinished: isFinished(activeQueue),
            });
          }
        } else if (currentIdeaId(activeQueue) !== ideaId) {
          const expected = currentIdeaId(activeQueue);
          const removedNote =
            removedFromQueue.length > 0
              ? ` (salieron de la cola por no estar activas: ${removedFromQueue.map((r) => `${r.ideaId} [${r.reason}]`).join(", ")})`
              : "";
          return fail(
            expected === undefined
              ? `La cola de sesión ya está terminada y no corresponde a la idea ${ideaId}${removedNote}.`
              : `La idea ${ideaId} no es la actual en la cola de sesión (toca ${expected})${removedNote}.`,
          );
        }
      }

      const effectivePace = pace ?? (isBridge ? "deep" : undefined);
      const review: StoreReviewInput = {
        id: reviewId ?? randomUUID(),
        ideaId,
        ...(cardId !== undefined ? { cardId } : {}),
        ...(form !== undefined ? { form } : {}),
        ...(effectivePace ? { pace: effectivePace } : {}),
        grade,
        reviewedAt: now().toISOString(),
        ...(confidence !== undefined ? { confidence } : {}),
      };
      const outcome = await store.review(review);
      if (!outcome.ok) {
        if (
          activeQueue !== undefined &&
          (outcome.reason === "not_found" || outcome.reason === "not_active") &&
          currentIdeaId(activeQueue) === ideaId
        ) {
          const latest = await store.getIdea(ideaId);
          if (!latest || latest.status !== "active") {
            const reason = !latest ? "deleted" : latest.status;
            const lateReconcile = reconcileQueue(activeQueue, (id) => (id === ideaId ? reason : "active"));
            return json({
              ideaId,
              recorded: false,
              removedFromQueue: [...removedFromQueue, ...lateReconcile.removed],
              queue: lateReconcile.queue,
              nextIdeaId: currentIdeaId(lateReconcile.queue) ?? null,
              sessionFinished: isFinished(lateReconcile.queue),
            });
          }
        }
        if (outcome.reason === "not_found") return fail(`No existe la idea ${ideaId}.`);
        if (outcome.reason === "before_idea") {
          return fail(`La fecha del repaso es anterior a la creación de la idea ${ideaId}.`);
        }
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
      if (isBridge) {
        feedback = { ...feedback, repeatInSession: false };
      } else if (activeQueue !== undefined) {
        if (isRetryOfRemoved && queue !== undefined && currentIdeaId(queue) === ideaId) {
          const answered = answerCurrent(queue, ideaId, effectiveGrade, { gap: REPEAT_GAP }, outcome.failures);
          nextQueue = reconcileQueue(answered.queue, (id) => statusById?.get(id) ?? "active").queue;
          feedback = answered.feedback;
        } else {
          const answered = answerCurrent(activeQueue, ideaId, effectiveGrade, { gap: REPEAT_GAP }, outcome.failures);
          nextQueue = answered.queue;
          feedback = answered.feedback;
        }
      }
      // Reintento de un repaso cuya idea ya se borró: no queda nada que repetir en la sesión.
      if (outcome.state === undefined) feedback = { ...feedback, repeatInSession: false };
      const explanation = feedback.showExplanation
        ? ideasById !== undefined
          ? ideasById.get(ideaId)?.idea.explanation
          : (await store.getIdea(ideaId))?.idea.explanation
        : undefined;
      return json({
        ideaId,
        reviewId: outcome.review.id,
        reviewedAt: outcome.review.reviewedAt,
        ...(outcome.duplicate ? { duplicate: true } : {}),
        ...(outcome.state ? { nextDue: outcome.state.due, phase: outcome.state.phase } : {}),
        feedback,
        ...(explanation ? { explanation } : {}),
        ...(feedback.repeatInSession ? { repeatGap: REPEAT_GAP } : {}),
        ...(removedFromQueue.length > 0 ? { removedFromQueue } : {}),
        ...(isBridge
          ? {
              ...(queue ? { queue } : {}),
              nextIdeaId: null,
              sessionFinished: true,
            }
          : nextQueue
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
