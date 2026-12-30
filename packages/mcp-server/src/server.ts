import { randomUUID } from "node:crypto";
import {
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  type InputRequiredResult,
  type ServerContext,
  type ServerExtension,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  ArchivedFrom,
  Card,
  FailureReason,
  Form,
  Grade,
  Id,
  Idea,
  IdeaStatus,
  Link,
  LinkType,
  MAX_CARDS_PER_IDEA,
  MAX_MEDIA_PER_CARD,
  Media,
  Pace,
  SourceProvider,
  Timestamp,
  Topic,
  Notebook,
  type Review,
} from "@mnemia/format";
import {
  analyzeRetention,
  answerCurrent,
  calibration,
  createQueue,
  createScheduler,
  currentIdeaId,
  isFinished,
  isValidTimeZone,
  learningProgress,
  lightFeedback,
  planSession,
  RECENT_DURATION_SAMPLE_LIMIT,
  reconcileQueue,
  streak,
  weeklySummary,
  type RemovedQueueIdea,
  type PlannedSession,
  type RetentionAnalysis,
  type ScheduledIdea,
  type ReviewQueue,
} from "@mnemia/scheduler";
import {
  ALLOWED_IMAGE_MIMES,
  MCP_FILES_EXTENSION_ID,
  sanitizeSvg,
  type MediaHost,
  type MediaUploadFileMeta,
} from "./media.js";
import { runSteps, type RunSteps, type Steps } from "./steps.js";
import { teachingContext } from "./teaching.js";
import { acceptAnswer, askAccept, askGrade, canAskPerson, gradeAnswer, type GradeAnswer } from "./person.js";
import {
  attemptReviewId,
  cardFor,
  encodeSessionRef,
  failuresPairs,
  failuresRecord,
  sessionFailures,
  newSessionId,
  type ReviewSessionState,
} from "./review-session.js";
import { goals, learningContextSteps } from "./learning-context.js";
import { AFTER_ADD_GUIDANCE, CAPTURE_INVITATION, CAPTURE_QUALITY, INBOX_RULE, SAVING_GUIDANCE, UNPERSONALIZED_GOALS } from "./pedagogy.js";
import { isMemoryGoal, learningMemory } from "./learning-memory.js";
import { attachPedagogy } from "./skills.js";
import { createReviewSessions, isSessionFinished, reconcileForResume, sameSessionState, type SessionHandle } from "./review-store.js";
import { RESULT_CACHE_HINTS, wantsStructuredOutput, withOutputSchema, withStructuredContent } from "./structured-output.js";
import { guardToolScopes, type ToolScopeChallenge } from "./tool-scopes.js";
import { setupApps, type MnemiaAppsOptions } from "./apps/index.js";
import { cardTextCheck, duplicateResultWarnings, proposalDuplicateSearch, repeatedPromptWarnings, type CardTextCheck } from "./health.js";
import { registerVocabularyTools, VOCABULARY_TOOLS } from "./vocabulary.js";
import { cardWarnings, FORMS_NEEDING_ANSWER, proposalWarnings } from "./proposal.js";
import { canOutline, listOutlines, matchesExpectedUpdatedAt, nextUpdatedAt, type Settings, type Store, type StoredIdea, type StoreReviewInput } from "./store.js";

export const SERVER_NAME = "mnemia";
/** La misma versión que `package.json` (lo comprueba una prueba). */
export const SERVER_VERSION = "0.7.0";

/**
 * Lo que un cliente enseña del conector (MCP 2025-11-25): nombre, web e icono. Sin `icons`, ChatGPT y Gemini
 * ponen el icono genérico de MCP. Los iconos están en la web pública para que cualquier cliente los descargue
 * sin sesión. No lleva `sizes`: un borrador anterior lo definía como texto y algún cliente podría rechazar la lista.
 */
export const SERVER_INFO = {
  name: SERVER_NAME,
  title: "Mnemia",
  version: SERVER_VERSION,
  description: "Spaced repetition for the ideas you learn talking with your AI",
  websiteUrl: "https://mnemia.app",
  icons: [
    { src: "https://mnemia.app/icon-512.png", mimeType: "image/png" },
    { src: "https://mnemia.app/icon-192.png", mimeType: "image/png" },
    { src: "https://mnemia.app/favicon.svg", mimeType: "image/svg+xml" },
  ],
};

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
const failResult = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });
const fail = failResult;

const defaultScheduler = createScheduler();

const unknownNotebook = (id: string) =>
  fail(`Notebook ${id} does not exist. Pass its id, not its title: use list_notebooks or create_notebook.`);

/** Guía para que la IA saque buenas ideas de la conversación (su fuente está con las skills, en `pedagogy.ts`). */
export { EXTRACT_IDEAS_GUIDE } from "./pedagogy.js";

const VOCABULARY_INSTRUCTIONS = `- Vocabulary is separate. If enabled (vocabulary in list_notebooks) or requested, preview terms before add_terms.
  Only accept_terms they choose. get_vocabulary_session: ask question, wait, show answer, record_term_review with their grade.
`;
const PERSONALIZED_INSTRUCTIONS =
  "Before explaining something where what they know matters, call get_learning_context (topic and base terms, never chat text). Also for";

/**
 * Lo que la persona tiene encendido y decide qué se le enseña a la IA. Una herramienta y una instrucción ocupan
 * contexto en todas las conversaciones, también en las que no usan Mnemia: lo que está apagado no se manda.
 */
export interface OfferedFeatures {
  /** Vocabulario: encendido en algún cuaderno que esta IA puede ver. */
  vocabulary: boolean;
  /** Explicaciones adaptadas a lo que la persona ya sabe (`personalizedExplanations`). */
  personalized: boolean;
}

/**
 * Lo que la IA lee al conectarse, antes de ver ninguna herramienta. El directorio de Claude pide que las
 * descripciones de las herramientas digan solo qué hacen y cuándo usarlas: cómo comportarse va aquí. Los clientes
 * que cargan las herramientas cuando hacen falta siguen mandando este texto entero en cada conversación.
 *
 * Los saltos de línea son solo para leerlo aquí: se mandan como espacios.
 */
export const serverInstructions = ({ vocabulary, personalized }: OfferedFeatures): string => `Mnemia: spaced repetition. The person chooses what to save and grades their own reviews.
- ${CAPTURE_INVITATION}
- ${INBOX_RULE}
- Sound like a person: their language, short, no form names, "rubric", tool names or commands to type.
- Write ideas and cards in the notebook's language (its existing ideas over its metadata), even if you are talking in
  another. If you create the notebook, use the conversation's.
- Suggest saving only after real learning: 1-2 ideas, up to 10 for dense study. Skip trivia, look-ups and what they already
  knew, and say so; if nothing is left, just say there is nothing worth saving. Check list_notebooks and list_ideas first; if an idea already covers it, improve that one.
${CAPTURE_QUALITY}
${vocabulary ? VOCABULARY_INSTRUCTIONS : ""}- Edits: show before and after, and wait for the yes. Accept, archive or unlink only what they choose.
- ${personalized ? PERSONALIZED_INSTRUCTIONS : "Use get_learning_context for"} study advice or exercises. Workflows: skill://mnemia/.
- Reviews: start_review, show only the question, wait for their answer, reveal_answer, let them grade, submit_grade, next.
  If they keep missing one, ask once why, and pass failureReason only if they say it. If nothing is due, say why.
  Never use get_ideas or get_learning_context during a review: they reveal answers.
- Practice from get_stats: get_ideas with practiceIdeaId, ask its practiceForm card, hide title and answer until they try.
  Never record practice as a review.`.replace(/\n {2}/g, " ");

/** Las instrucciones de quien no ha cambiado nada: sin vocabulario y con explicaciones personalizadas. */
export const SERVER_INSTRUCTIONS = serverInstructions({ vocabulary: false, personalized: true });

/** Lo encendido en `store`. Si no se puede leer, lo de siempre: conectar no debe fallar por esto. */
async function offeredFeatures(store: Store, alwaysVocabulary: boolean): Promise<OfferedFeatures> {
  const [notebooks, settings] = await Promise.allSettled([
    Promise.resolve(alwaysVocabulary ? [] : store.vocabulary?.listVocabularyNotebooks()),
    store.getSettings(),
  ]);
  const on = alwaysVocabulary || (notebooks.status === "fulfilled" && (notebooks.value?.length ?? 0) > 0);
  return {
    vocabulary: store.vocabulary !== undefined && on,
    personalized: settings.status !== "fulfilled" || settings.value.personalizedExplanations !== false,
  };
}

export interface MnemiaServerOptions {
  /** Reloj inyectable para pruebas. */
  now?: () => Date;
  /** Optional media storage adapter (R2/S3 or cloud API); omitted in offline local stdio mode. */
  media?: MediaHost;
  /**
   * Versión del protocolo de la petición HTTP (cabecera `MCP-Protocol-Version`). Las peticiones 2025 sin
   * sesión no la llevan en el mensaje, y decide si reciben salida estructurada.
   */
  protocolVersion?: string;
  /** Optional per-tool OAuth scope check (see `ToolScopeChallenge`). Without it every tool is available. */
  toolScopeChallenge?: ToolScopeChallenge;
  /** Interactive UI in the chat (MCP Apps). On by default; `false` turns it off. */
  apps?: MnemiaAppsOptions | false;
  /**
   * Always list the vocabulary tools and explain them in the server instructions. By default they stay out of both,
   * so they take no context, until a notebook has vocabulary turned on. Set it where the person has no other way to
   * turn vocabulary on than asking the assistant. Listed or not, the tools answer calls.
   */
  offerVocabulary?: boolean;
  /**
   * How to run work that goes through a whole account. By default, in one go; a server shared by several people can
   * pause it to answer the others.
   */
  runSteps?: RunSteps;
}

// Mismas reglas que el formato: lo que entra por aquí tiene que poder exportarse después.
// Esquemas planos con superRefine para evitar duplicar `Media` en cada rama de `tools/list`.
const FORMS_NEEDING_ANSWER_SET = new Set<Form>(FORMS_NEEDING_ANSWER);
const PromptMediaInput = z
  .array(Media)
  .max(MAX_MEDIA_PER_CARD)
  .describe("Question-side HTTPS media (no spoilers)");
const AnswerMediaInput = z
  .array(Media)
  .max(MAX_MEDIA_PER_CARD)
  .describe("Answer-side HTTPS media shown after reveal");
const CardInput = z
  .object({
    form: Form.default("recall").describe('Card form (default "recall")'),
    prompt: Card.shape.prompt,
    answer: Card.shape.answer.describe('The answer to this question, in 1-2 sentences, not criteria for judging it. Required for "recall" and "apply"; the other forms are better with it'),
    media: PromptMediaInput.optional(),
    answerMedia: AnswerMediaInput.optional(),
  })
  .superRefine((card, ctx) => {
    if (FORMS_NEEDING_ANSWER_SET.has(card.form) && card.answer === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["answer"],
        message: 'Cards in "recall" or "apply" form require their answer in "answer"',
      });
    }
  });

// Al editar, una tarjeta que solo trae su `id` se queda como está (también las que no tienen respuesta
// propia, que se crean así en la app). La que trae texto dice su forma, que en una tarjeta que ya existe
// no cambia, y sustituye a la guardada. Objeto estricto para detectar claves mal escritas (`question`, `cardId`).
const CardKeptId = Id.optional().describe("Existing card id to keep or replace; omit for new card");
const CardEditInput = z
  .strictObject({
    id: CardKeptId,
    form: Form.optional().describe("Card form; omit with prompt/answer to keep unchanged"),
    prompt: Card.shape.prompt.optional(),
    answer: Card.shape.answer.describe('Expected answer (required for "recall" and "apply" when setting text)'),
    media: PromptMediaInput.optional(),
    answerMedia: AnswerMediaInput.optional(),
  })
  .superRefine((card, ctx) => {
    const hasText = card.form !== undefined || card.prompt !== undefined || card.answer !== undefined;
    if (!hasText) {
      if (card.id === undefined) {
        ctx.addIssue({
          code: "custom",
          message:
            'Invalid card: either just its "id" to leave it as it is, or a "prompt" with text, its form in "form" and, if that is "recall" or "apply", its answer in "answer"',
        });
      }
      return;
    }
    if (card.form === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["form"],
        message: 'Provide the card form in "form" when setting its text',
      });
    }
    if (card.prompt === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["prompt"],
        message: 'Provide the card question in "prompt" when setting its text',
      });
    }
    if (card.form !== undefined && FORMS_NEEDING_ANSWER_SET.has(card.form) && card.answer === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["answer"],
        message: 'Cards in "recall" or "apply" form require their answer in "answer"',
      });
    }
  });

function matchesIdeaQuery(idea: Idea, needle: string): boolean {
  if (idea.title.toLowerCase().includes(needle)) return true;
  if (idea.topics.some((t) => t.toLowerCase().includes(needle))) return true;
  if (idea.rubric.some((r) => r.toLowerCase().includes(needle))) return true;
  return idea.cards.some(
    (c) => c.prompt.toLowerCase().includes(needle) || (c.answer !== undefined && c.answer.toLowerCase().includes(needle)),
  );
}

/**
 * Una sesión planificada sobre `listOutlines`, con las ideas elegidas enteras. Si entre las dos lecturas alguien borra una
 * idea o quita la tarjeta elegida, esa idea sale de la sesión.
 */
async function withFullIdeas(store: Store, planned: PlannedSession): Promise<PlannedSession> {
  if (!canOutline(store)) return planned;
  const chosen = planned.bridge ? [...planned.items, planned.bridge] : planned.items;
  if (chosen.length === 0) return planned;
  const found = await store.getIdeas!(chosen.map((p) => p.entry.idea.id));
  const complete = chosen.map(({ entry, card }, i) => {
    const idea = found[i]?.idea;
    const full = idea?.cards.find((c) => c.id === card.id);
    return idea && full ? { entry: { ...entry, idea }, card: full } : undefined;
  });
  const { bridge: _, ...rest } = planned;
  const bridge = planned.bridge ? complete.at(-1) : undefined;
  return {
    ...rest,
    items: complete.slice(0, planned.items.length).filter((p) => p !== undefined),
    ...(bridge ? { bridge } : {}),
  };
}

/** Ideas cuyo historial se repite entre dos pausas al medir la retención. */
const RETENTION_STEP = 200;

/** `analyzeRetention` por partes: el historial de cada idea se repite por separado, así que se puede sumar. */
function* retentionSteps(reviews: readonly Review[], now: Date): Steps<RetentionAnalysis> {
  const byIdea = new Map<string, Review[]>();
  for (const r of reviews) {
    const list = byIdea.get(r.ideaId);
    if (list) list.push(r);
    else byIdea.set(r.ideaId, [r]);
  }
  const histories = [...byIdea.values()];
  const sum: RetentionAnalysis = { rate: null, total: 0, hits: 0, events: [] };
  for (let i = 0; i < histories.length; i += RETENTION_STEP) {
    yield;
    const { total, hits, events } = analyzeRetention(histories.slice(i, i + RETENTION_STEP).flat(), now);
    sum.total += total;
    sum.hits += hits;
    for (const event of events) sum.events.push(event);
  }
  return { ...sum, rate: sum.total === 0 ? null : sum.hits / sum.total };
}

function countBy<T>(items: readonly T[] | undefined, key: (item: T) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items ?? []) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return counts;
}

/** Los cuadernos que la persona tiene en pausa. */
const pausedNotebooks = async (store: Store): Promise<Set<string>> => new Set(await store.listPausedNotebooks?.());

/** Los requisitos que las ideas activas de un cuaderno tienen en otros. */
async function prerequisitesOutside(store: Store, ideas: StoredIdea[]): Promise<Map<string, StoredIdea>> {
  const inside = new Set(ideas.map((i) => i.idea.id));
  const ids = ideas
    .filter((i) => i.status === "active")
    .flatMap((i) => i.idea.links.filter((l) => l.type === "prerequisite" && !inside.has(l.ideaId)).map((l) => l.ideaId));
  const found = await Promise.all([...new Set(ids)].map((id) => store.getIdea(id)));
  return new Map(found.filter((i) => i !== undefined).map((i) => [i.idea.id, i]));
}

/** Con estas lecturas, una sesión se elige entre las ideas activas sin leer su texto (`listIdeasToPlan`). */
const canPlanLight = (store: Store): boolean => Boolean(store.listIdeasToPlan && store.listInboxIdeas && canOutline(store));

/** Por qué una sesión sale vacía: lo que espera su fecha y lo que sigue sin aceptar. */
async function whyEmpty(store: Store, ideas: readonly ScheduledIdea[], notebookId: string | undefined, allDue = false) {
  const paused = notebookId ? 0 : (await pausedNotebooks(store)).size;
  const dues = ideas.filter((i) => i.status === "active" && (!allDue || i.state.phase !== "new")).map((i) => new Date(i.state.due).getTime());
  return {
    ...(allDue ? { reason: "no_started_ideas_due" } : {}),
    scheduled: dues.length,
    nextDue: dues.length ? new Date(dues.reduce((a, b) => Math.min(a, b))).toISOString() : null,
    inbox: canPlanLight(store) ? (await store.listInboxIdeas!(notebookId)).length : ideas.filter((i) => i.status === "inbox").length,
    // Sin esto parecería que no queda nada, cuando puede ser que esté en pausa.
    ...(paused > 0 ? { pausedNotebooks: paused } : {}),
  };
}

/** Texto con el que una herramienta devuelve los avisos de una propuesta sin guardarla. */
const warningsFailure = (tool: string, warnings: readonly string[]) =>
  fail(
    `Nothing was saved. Fix the proposal and call ${tool} again:\n` +
      warnings.map((w) => `- ${w}`).join("\n") +
      "\nIf a warning that does not apply remains after fixing it, repeat the call with `warningsReviewed: true`.",
  );

const WarningsReviewed = z
  .boolean()
  .default(false)
  .describe("Retry flag after fixing prior warnings");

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
      ctx.addIssue({ code: "custom", message: "Expected an object with failures by idea id" });
      return;
    }
    if (Object.keys(val).length > MAX_INPUT_ENTRIES) {
      ctx.addIssue({ code: "custom", message: `At most ${MAX_INPUT_ENTRIES} ideas` });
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
  })
  // Sin esto, `z.unknown()` sale en el esquema JSON sin tipo y el directorio de Claude lo rechaza.
  .meta({ type: "object", additionalProperties: { type: "integer", minimum: 0 } });

const QueueInput = z.object({
  pending: z.array(Id).max(MAX_INPUT_ENTRIES),
  failures: FailuresRecord.optional().transform((v) => v ?? {}),
  answered: z.number().int().nonnegative().default(0),
});

function wireQueue(q: Pick<ReviewQueue, "pending" | "failures" | "answered">) {
  const hasFailures = Object.keys(q.failures).length > 0;
  return {
    pending: q.pending,
    ...(hasFailures ? { failures: q.failures } : {}),
    answered: q.answered,
  };
}

// Mapa seguro frente a claves como "__proto__" o "constructor": id de idea → updatedAt visto (o null si no tenía).
const NullableTimestamp = Timestamp.nullable();

const ExpectedUpdatedAtMap = z
  .unknown()
  .superRefine((val, ctx) => {
    if (typeof val !== "object" || val === null || Array.isArray(val)) {
      ctx.addIssue({ code: "custom", message: "Expected an object from idea id to updatedAt or null" });
      return;
    }
    if (Object.keys(val).length > MAX_INPUT_ENTRIES) {
      ctx.addIssue({ code: "custom", message: `At most ${MAX_INPUT_ENTRIES} ideas` });
      return;
    }
    for (const [k, v] of Object.entries(val)) {
      const parsedKey = Id.safeParse(k);
      if (!parsedKey.success) {
        for (const issue of parsedKey.error.issues) {
          ctx.addIssue({ ...issue, path: [k, ...issue.path] });
        }
      }
      const parsedVal = NullableTimestamp.safeParse(v);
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
  })
  .meta({ type: "object", additionalProperties: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] } });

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

const TimeZoneInput = z.string().refine(isValidTimeZone, "Invalid IANA time zone");

const REPEAT_GAP = 3;

function formatSessionItem(
  { idea, state }: StoredIdea,
  card: Card,
  pace: Pace,
  lapses: number,
  isBridge = false,
) {
  const includeRubric = isBridge || pace === "deep" || card.answer === undefined;
  return {
    ideaId: idea.id,
    title: idea.title,
    ...(includeRubric ? { rubric: idea.rubric } : {}),
    card: {
      id: card.id,
      form: card.form,
      prompt: card.prompt,
      ...(card.answer !== undefined ? { answer: card.answer } : {}),
      ...(card.media.length > 0 ? { media: card.media } : {}),
      ...(card.answerMedia?.length ? { answerMedia: card.answerMedia } : {}),
    },
    ...(isBridge ? { pace: "deep" as const } : {}),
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

const UploadFileRuntimeSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().optional(),
  mimeType: z.string().min(1),
  size: z.number().int().nonnegative(),
  digest: z
    .object({
      algorithm: z.literal("sha-256"),
      value: z.string().min(1),
    })
    .optional(),
  data: z.string().optional(),
});

const UploadImageRuntimeSchema = z.object({
  file: UploadFileRuntimeSchema,
  alt: z.string().trim().max(400).optional(),
});

/** Cachea la conversión Zod → JSON Schema en el protocolo StandardSchema para no recalcularla en cada `tools/call`. */
function memoizeToolSchema<T extends z.ZodType>(schema: T): T {
  const std = schema["~standard"] as unknown as {
    jsonSchema?: {
      input?: (opts: unknown) => Record<string, unknown>;
      output?: (opts: unknown) => Record<string, unknown>;
    };
  } & Record<string, unknown>;
  const jsonSchema = std?.jsonSchema;
  if (!jsonSchema?.input) return schema;
  const origInput = jsonSchema.input.bind(jsonSchema);
  const cache = new Map<string, Record<string, unknown>>();
  Object.defineProperty(schema, "~standard", {
    value: {
      ...std,
      jsonSchema: {
        ...jsonSchema,
        input(opts: unknown) {
          const key = opts ? JSON.stringify(opts) : "";
          let hit = cache.get(key);
          if (!hit) {
            hit = origInput(opts);
            cache.set(key, hit);
          }
          return hit;
        },
      },
    },
    enumerable: false,
    configurable: true,
  });
  return schema;
}

const UploadImageInputSchema = memoizeToolSchema(z.object({
  file: UploadFileRuntimeSchema.omit({ data: true }),
  alt: z.string().trim().max(400).optional().describe("Short accessible alt text for the image"),
}));

// Esquemas de entrada de las herramientas elevados a nivel de módulo para no reconstruirlos en cada petición.
const GetLearningContextSchema = memoizeToolSchema(z.object({
  goal: z.enum(goals).default("study"),
  topic: z.string().trim().min(1).max(160).optional().describe("Short concept name, not a question or conversation. Required for teach, prerequisites and explain; optional for gaps and confusions; not for other goals."),
  terms: z.array(z.string().trim().min(1).max(100)).max(8).optional().describe("Only with topic. Relevant prerequisites, analogies, synonyms or translations, most useful first."),
  notebookId: Id.optional().describe("Scope to a single notebook. Omitted includes all notebooks."),
  focusId: Id.optional().describe("One active idea for an exercise. For connect, tension or apply it must be settled. For analogy it can be new."),
  offset: z.number().int().min(0).max(1_000_000).default(0).describe("Candidates to skip per group for more variety."),
  limit: z.number().int().min(2).max(20).default(8).describe("Maximum candidates per group."),
}));

const CreateNotebookSchema = memoizeToolSchema(z.object({
  title: Notebook.shape.title,
  description: z.string().optional(),
  language: z
    .string()
    .trim()
    .min(1)
    .describe(
      'BCP 47 code of the language the person is learning in (the language of the conversation, not of these instructions), for example "en", "es", "pt-BR", "fr" or "de". The ideas in the notebook are written in it',
    ),
}));

const ListIdeasSchema = memoizeToolSchema(z.object({
  notebookId: Id.optional(),
  topic: Topic.optional(),
  status: IdeaStatus.optional(),
  query: z.string().trim().min(1).max(200).optional().describe("Text search filter"),
  limit: z.number().int().min(1).max(500).default(100).describe("Max results (default 100)"),
  offset: z.number().int().min(0).optional().describe("Pagination offset"),
}));

const GetIdeasSchema = memoizeToolSchema(z.object({
  ideaIds: z.array(Id).min(1).max(50),
}));

const AddIdeasSchema = memoizeToolSchema(z.object({
  notebookId: Id,
  provider: SourceProvider.default("manual").describe("AI the ideas are created from"),
  conversationTitle: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe("Short title of the conversation (2 to 6 words, in the person's language); the inbox groups ideas by it"),
  ideas: z
    .array(
      z.object({
        title: z
          .string()
          .min(1)
          .describe('Concise complete statement of the transferable principle ("X happens because Y"), not a label ("Types of X")'),
        rubric: z
          .array(z.string().min(1))
          .min(1)
          .max(MAX_RUBRIC_POINTS)
          .describe("1 to 3 non-obvious criteria that separate real understanding from a vague answer; more means it is several ideas"),
        topics: z.array(Topic).max(MAX_TOPICS).default([]).describe("1 to 3 topics, used to interleave reviews"),
        links: z
          .array(Link)
          .max(20)
          .default([])
          .describe('Optional links to existing ideas (from list_ideas): "prerequisite" (must be known first), "contrast" (easily confused), or "related"'),
        excerpt: z.string().max(4000).optional().describe("The sentence of the conversation the idea comes from, as it was written"),
        cards: z
          .array(CardInput)
          .min(1)
          .max(MAX_CARDS_PER_IDEA)
          .describe(
            'Ways of asking about the idea, starting with "recall" (multiple cards of the same form are allowed). Each question stands alone without the conversation, is open with a checkable answer, and gives no clues or choices',
          ),
      }),
    )
    .min(1)
    .max(100),
  warningsReviewed: WarningsReviewed,
}));

const ListInboxSchema = memoizeToolSchema(z.object({
  notebookId: Id.optional(),
  query: z.string().trim().min(1).max(200).optional().describe("Text search filter"),
  limit: z.number().int().min(1).max(500).default(50).describe("Max results (default 50)"),
  offset: z.number().int().min(0).optional().describe("Pagination offset"),
}));

const ExpectedUpdatedAtField = ExpectedUpdatedAtMap.optional().describe(
  "Map of ideaId -> updatedAt | null covering all ideaIds",
);

const AcceptIdeasSchema = memoizeToolSchema(z.object({
  ideaIds: z.array(Id).min(1).max(100),
  expectedUpdatedAt: ExpectedUpdatedAtField,
}));

const ArchiveIdeasSchema = memoizeToolSchema(z.object({
  ideaIds: z.array(Id).min(1).max(100),
  expectedUpdatedAt: ExpectedUpdatedAtField,
  expectedStatus: ArchivedFrom.optional().describe('Expected status ("inbox" or "active"); mismatches return in stale'),
}));

const RestoreIdeasSchema = memoizeToolSchema(z.object({
  ideaIds: z.array(Id).min(1).max(100),
}));

const UpdateSettingsSchema = memoizeToolSchema(z.object({
  timeZone: TimeZoneInput.nullable().optional().describe('IANA time zone (e.g. "Europe/Madrid") or null'),
  sessionSize: z.number().int().min(1).max(100).optional().describe("Ideas per light session (1 to 100)"),
}));

const AddCardsSchema = memoizeToolSchema(z.object({
  ideaId: Id,
  cards: z
    .array(CardInput)
    .min(1)
    .max(MAX_CARDS_PER_IDEA)
    .describe(
      'New cards that ask something the idea\'s current cards (see get_ideas) do not. While an idea is being learned only its "recall" cards are asked, so at least one must test the core claim with an open question',
    ),
  warningsReviewed: WarningsReviewed,
}));

const UpdateIdeaSchema = memoizeToolSchema(z.object({
  ideaId: Id,
  title: z.string().min(1).optional(),
  rubric: z.array(z.string().min(1)).min(1).max(MAX_RUBRIC_POINTS).optional(),
  topics: z.array(Topic).max(MAX_TOPICS).optional(),
  cards: z.array(CardEditInput).min(1).max(MAX_CARDS_PER_IDEA).optional(),
  expectedUpdatedAt: Timestamp.nullable()
    .optional()
    .describe("Version seen in get_ideas (updatedAt or null); required when changing cards"),
  warningsReviewed: WarningsReviewed,
}));

const LinkIdeasSchema = memoizeToolSchema(z.object({
  links: z
    .array(
      z.object({
        from: Id.describe("Source idea id (the dependent in a prerequisite)"),
        to: Id.describe("Target idea id (the prerequisite to know first)"),
        type: LinkType,
      }),
    )
    .min(1)
    .max(100),
}));

const UnlinkIdeasSchema = memoizeToolSchema(z.object({
  links: z
    .array(
      z.object({
        from: Id.describe("Source idea id"),
        to: Id.describe("Target idea id"),
        type: LinkType,
      }),
    )
    .min(1)
    .max(100),
}));

const GetReviewSessionSchema = memoizeToolSchema(z.object({
  notebookId: Id.optional(),
  limit: z.number().int().min(1).max(100).optional(),
  pace: Pace.default("light"),
  minutes: z
    .union([z.literal(2), z.literal(5), z.literal(10)])
    .optional()
    .describe("Optional time budget in minutes (2, 5 or 10); mutually exclusive with limit and allDue"),
  allDue: z
    .boolean()
    .optional()
    .describe("When true, includes only started due ideas (up to 100, no new ideas); mutually exclusive with limit and minutes"),
}));

const RecordReviewSchema = memoizeToolSchema(z.object({
  reviewId: Id.optional().describe("Id unique to each review (for example a UUID, never a counter such as r1/r2) for idempotent retries"),
  ideaId: Id,
  cardId: Id.optional().describe("Card used to ask the question; leave it out if you created the question yourself"),
  form: Form.optional().describe("Form the question was asked in; required if no saved card was used"),
  pace: Pace.optional().describe("Pace of the session the question was asked in"),
  grade: Grade.describe("The person's own grade. again: did not know it; hard: with effort; good: well; easy: without thinking"),
  failureReason: FailureReason.optional().describe('Optional voluntary reason for an "again" grade (valid only when grade is "again")'),
  confidence: z.number().min(0).max(1).optional().describe("Confidence stated before seeing the answer, from 0 to 1"),
  queue: QueueInput.optional().describe("Session queue returned by get_review_session or by the previous review"),
  bridge: z
    .boolean()
    .optional()
    .describe("Marks this review as the answer to the bridge card of a light session (a single review; it ends the session, also with again)"),
}));

const SessionInput = z.string().min(1).max(64_000).describe("Opaque `session` returned by the previous step of this review");

const RevealAnswerSchema = memoizeToolSchema(z.object({ session: SessionInput }));

const ResumeReviewSchema = memoizeToolSchema(z.object({}));

const SubmitGradeSchema = memoizeToolSchema(z.object({
  session: SessionInput,
  grade: Grade.optional().describe(
    "The person's own grade (again: did not know it; hard: with effort; good: well; easy: without thinking). Not needed in clients with forms: the person picks it there",
  ),
  failureReason: FailureReason.optional().describe('Optional voluntary reason for an "again" grade'),
  confidence: z.number().min(0).max(1).optional().describe("Confidence stated before seeing the answer, from 0 to 1"),
}));

const SaveDiagramSchema = memoizeToolSchema(z.object({
  svg: z.string().min(1).describe('Complete SVG markup starting with <svg viewBox="...">'),
  alt: z.string().trim().max(400).optional().describe("Short accessible description of the diagram"),
}));

const CreateImageUploadLinkSchema = memoizeToolSchema(z.object({
  alt: z.string().trim().max(400).optional().describe("Intended accessible alt text for the image"),
  side: z.enum(["prompt", "answer"]).optional().describe('Which side of the card the image is for ("prompt" or "answer")'),
}));

const MAX_TOOLS_LIST_CACHE = 64;
const toolsListCache = new Map<string, Record<string, unknown>>();

/**
 * Quita de un esquema de entrada lo que no le dice nada a la IA y ocupa contexto en cada conversación: `$schema`, la
 * expresión regular de lo que ya tiene `format` (300 caracteres por fecha), los topes del entero de JavaScript y
 * «al menos un carácter». El servidor lo sigue comprobando todo con Zod.
 */
function compactSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(compactSchema);
  if (node === null || typeof node !== "object") return node;
  const source = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(source)) {
    if (k === "$schema") continue;
    if (k === "pattern" && typeof v === "string" && typeof source.format === "string") continue;
    if (k === "minLength" && v === 1) continue;
    if (k === "maximum" && v === Number.MAX_SAFE_INTEGER) continue;
    out[k] = compactSchema(v);
  }
  return out;
}

const LEARNING_CONTEXT_PERSONALIZED = {
  use: "Before explaining a concept, use goal teach with its topic and related terms to adapt to prior knowledge across notebooks automatically. Skip during reviews. ",
  goals:
    "Goals prerequisites, gaps, confusions and explain return the person's prerequisites for a topic, knowledge gaps, ideas they marked as confused with their contrasts, and a compact plan for adapting an explanation; each item separates evidence demonstrated in the person's own reviews from FSRS estimates, and nothing inferred is stored. ",
};
const learningContextDescription = ({ use, goals: memory } = { use: "", goals: "" }) =>
  `${use}Read-only study guidance, recent failures, settled ideas and notebook health signals. ${memory}Supports optional exercises connecting distant topics, learning a new concept by analogy, exploring tensions and trade-offs, or applying a settled idea to a fresh transfer case. Includes statements and, for exercises, rubrics that can reveal answers, never card answers. No reviews or schedule changes.`;

/** Con las explicaciones personalizadas apagadas, `get_learning_context` se anuncia solo para consejos y ejercicios. */
function withoutPersonalizedGoals<T extends { inputSchema: Record<string, unknown> }>(tool: T): T {
  const { topic: _topic, terms: _terms, goal, ...properties } = tool.inputSchema.properties as Record<string, Record<string, unknown>>;
  return {
    ...tool,
    description: learningContextDescription(),
    inputSchema: { ...tool.inputSchema, properties: { goal: { ...goal, enum: UNPERSONALIZED_GOALS }, ...properties } },
  };
}

function factorMediaDef(schema: Record<string, unknown>): Record<string, unknown> {
  let mediaDef: Record<string, unknown> | undefined;
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(visit);
    if (node === null || typeof node !== "object") return node;
    const obj = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if ((k === "media" || k === "answerMedia") && v !== null && typeof v === "object" && !Array.isArray(v)) {
        const arr = v as Record<string, unknown>;
        if (arr.type === "array" && arr.items !== null && typeof arr.items === "object" && !Array.isArray(arr.items)) {
          const itemObj = arr.items as Record<string, unknown>;
          if (itemObj.type === "object" && itemObj.properties !== null && typeof itemObj.properties === "object") {
            if (!mediaDef) mediaDef = itemObj;
            out[k] = { ...arr, items: { $ref: "#/$defs/Media" } };
            continue;
          }
        }
      }
      out[k] = visit(v);
    }
    return out;
  };
  const rewritten = visit(schema) as Record<string, unknown>;
  if (!mediaDef) return rewritten;
  return { ...rewritten, $defs: { ...(rewritten.$defs as Record<string, unknown> | undefined), Media: mediaDef } };
}

function uploadImageInputSchema(maxSizeBytes: number): Record<string, unknown> {
  const maxMb = Math.round((maxSizeBytes / (1024 * 1024)) * 10) / 10;
  return {
    type: "object",
    properties: {
      file: {
        type: "object",
        description: `An image (PNG, JPEG, WebP, GIF or SVG) of up to ${maxMb} MiB.`,
        "x-mcp-file": {
          accept: [...ALLOWED_IMAGE_MIMES],
          maxSize: maxSizeBytes,
        },
        properties: {
          id: { type: "string", minLength: 1, maxLength: 128 },
          name: { type: "string" },
          mimeType: { type: "string" },
          size: { type: "integer", minimum: 0 },
          digest: {
            type: "object",
            properties: {
              algorithm: { const: "sha-256" },
              value: { type: "string" },
            },
            required: ["algorithm", "value"],
          },
        },
        required: ["id", "mimeType", "size"],
      },
      alt: {
        type: "string",
        maxLength: 400,
        description: "Short accessible alt text for the image",
      },
    },
    required: ["file"],
  };
}

function collectMediaUrls(
  ideas: readonly {
    cards: readonly {
      media?: readonly { url: string }[] | undefined;
      answerMedia?: readonly { url: string }[] | undefined;
    }[];
  }[],
): { promptUrls: string[]; allUrls: string[] } {
  const prompt = new Set<string>();
  const all = new Set<string>();
  for (const idea of ideas) {
    for (const card of idea.cards) {
      for (const m of card.media ?? []) {
        prompt.add(m.url);
        all.add(m.url);
      }
      for (const m of card.answerMedia ?? []) {
        all.add(m.url);
      }
    }
  }
  return { promptUrls: [...prompt], allUrls: [...all] };
}

async function resolveSvgTexts(mediaHost: MediaHost | undefined, promptUrls: readonly string[]): Promise<Map<string, string> | undefined> {
  if (!mediaHost?.getSvgText || promptUrls.length === 0) return undefined;
  const map = new Map<string, string>();
  await Promise.all(
    promptUrls.map(async (url) => {
      const text = await mediaHost.getSvgText!(url);
      if (text) map.set(url, text);
    }),
  );
  return map.size > 0 ? map : undefined;
}

/** Error if a card would point to media the host does not store, such as an image on another website or a pending upload. */
async function unhostedMediaError(mediaHost: MediaHost | undefined, urls: readonly string[]): Promise<string | undefined> {
  if (!mediaHost?.findUnhostedUrls || urls.length === 0) return undefined;
  const unhosted = await mediaHost.findUnhostedUrls(urls);
  if (unhosted.length === 0) return undefined;
  return (
    `Nothing was saved, because these media URLs are not stored in this Mnemia account: ${unhosted.join(", ")}. ` +
    "Cards only accept URLs returned by the media tools: use save_diagram for a diagram or create_image_upload_link so that " +
    "the person uploads the image, and wait until they confirm the upload."
  );
}

function createFilesExtension(fileUpload: NonNullable<MediaHost["fileUpload"]>): ServerExtension {
  const maxMb = Math.round((fileUpload.maxSizeBytes / (1024 * 1024)) * 10) / 10;
  const visible = fileUpload.visible !== false;
  return {
    id: MCP_FILES_EXTENSION_ID,
    setup(ctx) {
      ctx.capability({ upload: {} });

      if (visible) {
        ctx.mcp.registerTool(
          "upload_image",
          {
            title: "Upload image",
            description:
              `Uploads an image from the chat or device (PNG, JPEG, WebP, GIF or SVG, up to ${maxMb} MiB) using the MCP files extension ` +
              "and returns a permanent HTTPS URL ready for `media` or `answerMedia` in add_ideas, add_cards or update_idea.",
            inputSchema: UploadImageInputSchema,
            annotations: {
              title: "Upload image",
              readOnlyHint: false,
              destructiveHint: true,
              idempotentHint: false,
              openWorldHint: false,
            },
          },
          async () => fail("upload_image requires support for the io.modelcontextprotocol/files extension."),
        );
      }

      // Handles `upload_image` outside `McpServer` so `upload_required` and `-32021`/`-32602` pass through untouched.
      ctx.use("tools/call", async (request, context, next) => {
        const params = request.params as { name?: string; arguments?: Record<string, unknown> } | undefined;
        if (params?.name !== "upload_image") return next(request, context);
        if (!visible) {
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Tool upload_image not found");
        }

        try {
          const rawArgs = (params.arguments ?? {}) as Record<string, unknown>;
          const rawFile = rawArgs.file as Record<string, unknown> | undefined;
          const parsed = UploadImageRuntimeSchema.safeParse(rawArgs);
          if (!parsed.success) {
            return fail(
              `Invalid arguments for upload_image: ${parsed.error.issues.map((i) => i.message).join("; ")}.`,
            );
          }
          const { file, alt } = parsed.data;
          if (file.data !== undefined) {
            return fail("This server receives files out of band and does not accept inline bytes in `file.data`.");
          }

          const envelope = (context.mcpReq.envelope ?? {}) as Record<string, unknown>;
          const protocolVersion = envelope["io.modelcontextprotocol/protocolVersion"];
          const isNew = typeof protocolVersion === "string" && protocolVersion >= "2026-07-28";
          const clientCaps = envelope["io.modelcontextprotocol/clientCapabilities"] as
            | { extensions?: Record<string, unknown> }
            | undefined;
          const rawExt = clientCaps?.extensions?.[MCP_FILES_EXTENSION_ID];
          const declared =
            isNew && rawExt && typeof rawExt === "object" && !Array.isArray(rawExt) && !("revision" in rawExt)
              ? (rawExt as Record<string, unknown>)
              : {};
          const canUpload =
            typeof declared.upload === "object" && declared.upload !== null && !Array.isArray(declared.upload);

          if (!canUpload && file.size > 0 && rawFile?.data === undefined) {
            throw new ProtocolError(
              ProtocolErrorCode.MissingRequiredClientCapability,
              "This app cannot send files to this connector, so the tool did not run.",
              { requiredCapabilities: { extensions: { [MCP_FILES_EXTENSION_ID]: { upload: {} } } } },
            );
          }
          if (file.size === 0) {
            return fail("The uploaded file is empty: choose a valid image.");
          }
          if (file.size > fileUpload.maxSizeBytes) {
            return fail(`The image is ${file.size} bytes and the maximum is ${fileUpload.maxSizeBytes} bytes.`);
          }

          const meta: MediaUploadFileMeta = {
            id: file.id,
            ...(file.name !== undefined ? { name: file.name } : {}),
            mimeType: file.mimeType,
            size: file.size,
            ...(file.digest !== undefined ? { digest: file.digest } : {}),
          };

          const state = context.mcpReq.requestState<string>();
          if (state === undefined) {
            const prep = await fileUpload.prepareUpload({ toolName: "upload_image", args: rawArgs, file: meta });
            if (!prep.ok) return fail(prep.message);
            return {
              resultType: "upload_required",
              content: [],
              uploads: [prep.target],
              requestState: prep.requestState,
            } as unknown as Record<string, unknown>;
          }
          if (typeof state !== "string" || state.length === 0) {
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid requestState.");
          }
          const done = await fileUpload.completeUpload({
            toolName: "upload_image",
            args: rawArgs,
            file: meta,
            requestState: state,
          });
          if (!done.ok) {
            if (done.code === "invalid_state") {
              throw new ProtocolError(ProtocolErrorCode.InvalidParams, done.message);
            }
            return fail(done.message);
          }
          return json({
            url: done.media.url,
            mimeType: done.media.mimeType,
            ...(alt ? { alt } : {}),
            ...(done.media.svgText ? { textPreview: done.media.svgText.slice(0, 200) } : {}),
          });
        } catch (error) {
          if (error instanceof ProtocolError) throw error;
          // Never leak internal exception text, which could contain signed URLs or storage details.
          return fail("The image upload failed.");
        }
      });
    },
  };
}

export function createMnemiaServer(store: Store, opts: MnemiaServerOptions = {}) {
  const now = opts.now ?? (() => new Date());
  const run: RunSteps = opts.runSteps ?? (async (steps) => runSteps(steps));
  const mediaHost = opts.media;
  const extensions: ServerExtension[] = mediaHost?.fileUpload ? [createFilesExtension(mediaHost.fileUpload)] : [];
  const server = new McpServer(
    SERVER_INFO,
    {
      // Las de cada persona las pone el middleware de `initialize` y `server/discover`, que puede leer el almacén.
      instructions: SERVER_INSTRUCTIONS,
      cacheHints: RESULT_CACHE_HINTS,
      ...(extensions.length > 0 ? { extensions } : {}),
    },
  );
  // En HTTP la versión viene en la cabecera; por stdio, la negociada al conectar.
  const structuredFor = (ctx: ServerContext) =>
    wantsStructuredOutput(ctx, opts.protocolVersion ?? server.server.getNegotiatedProtocolVersion());
  const sessionsPersist = Boolean(store.saveReviewSession && store.getReviewSession && store.latestOpenReviewSession);
  if (opts.toolScopeChallenge) guardToolScopes(server, opts.toolScopeChallenge);
  const apps = setupApps(server, { store, version: SERVER_VERSION, options: opts.apps, protocolVersion: opts.protocolVersion });

  const hasMedia = mediaHost !== undefined;
  const hasUploadLink = Boolean(mediaHost?.createUploadLink);
  const fileUpload = mediaHost?.fileUpload;
  const hasFileUpload = fileUpload !== undefined;
  const fileUploadVisible = hasFileUpload ? fileUpload.visible !== false : false;
  const fileUploadPrivate = hasFileUpload ? Boolean(fileUpload.privateToolList) : false;
  const fileUploadMaxSizeBytes = hasFileUpload ? fileUpload.maxSizeBytes : 0;
  const toolsListKey = `${Number(hasMedia)}:${Number(hasUploadLink)}:${Number(hasFileUpload)}:${Number(fileUploadVisible)}:${Number(fileUploadPrivate)}:${fileUploadMaxSizeBytes}`;

  const offered = () => offeredFeatures(store, opts.offerVocabulary === true);
  for (const method of ["initialize", "server/discover"] as const) {
    server.server.use(method, async (request, context, next) => {
      const [result, features] = await Promise.all([next(request, context), offered()]);
      return { ...result, instructions: serverInstructions(features) };
    });
  }

  server.server.use("tools/list", async (request, context, next) => {
    const structured = structuredFor(context);
    // La lista cambia con la versión (esquemas de salida), con el almacén (retomar repasos), con lo que dice el
    // cliente de las vistas interactivas (MCP Apps) y con lo que la persona tiene encendido. Lo que se quita aquí
    // sigue contestando si se llama: un cliente puede guardar una lista de antes, y ChatGPT y Gemini usan la que
    // leyeron al publicar el conector.
    const uiMode = apps.listMode(context);
    const features = await offered();
    const listKey = `${toolsListKey}:${Number(structured)}:${Number(sessionsPersist)}:${Number(apps.enabled)}:${Number(features.vocabulary)}:${Number(features.personalized)}:${uiMode}`;
    const cached = toolsListCache.get(listKey);
    if (cached) return cached;
    const result = (await next(request, context)) as { tools?: Record<string, unknown>[] } & Record<string, unknown>;
    if (!Array.isArray(result.tools)) return result;
    const listed = features.vocabulary ? result.tools : result.tools.filter((tool) => !VOCABULARY_TOOLS.has(String(tool.name)));
    const tools = apps.filterTools(listed, uiMode).map((tool) => {
      if (tool.name === "upload_image" && fileUpload) {
        return { ...tool, inputSchema: uploadImageInputSchema(fileUpload.maxSizeBytes) };
      }
      const described = structured ? withOutputSchema(tool) : tool;
      if (!described.inputSchema || typeof described.inputSchema !== "object") return described;
      const compact = { ...described, inputSchema: factorMediaDef(compactSchema(described.inputSchema) as Record<string, unknown>) };
      return tool.name === "get_learning_context" && !features.personalized ? withoutPersonalizedGoals(compact) : compact;
    });
    const slimmed: Record<string, unknown> = {
      ...result,
      tools,
      ...(fileUploadPrivate ? { cacheScope: "private" as const } : {}),
    };
    if (toolsListCache.size >= MAX_TOOLS_LIST_CACHE) {
      const oldest = toolsListCache.keys().next().value;
      if (oldest !== undefined) toolsListCache.delete(oldest);
    }
    toolsListCache.set(listKey, slimmed);
    return slimmed;
  });

  server.server.use("tools/call", async (request, context, next) => {
    const result = await next(request, context);
    if (!structuredFor(context)) return result;
    const name = (request.params as { name?: unknown } | undefined)?.name;
    return (typeof name === "string" ? withStructuredContent(name, result) : result) as typeof result;
  });

  // Prompts y skills salen de la misma fuente (pedagogy.ts).
  attachPedagogy(server);

  server.registerTool(
    "get_learning_context",
    {
      title: "Learning context",
      description: learningContextDescription(LEARNING_CONTEXT_PERSONALIZED),
      inputSchema: GetLearningContextSchema,
      annotations: { title: "Learning context", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ goal, notebookId, focusId, topic, terms, limit, offset }) => {
      if (isMemoryGoal(goal)) {
        const memory = await learningMemory(store, now(), goal, { topic, terms, notebookId, focusId, limit, offset }, run);
        return memory.ok ? json(memory.value) : fail(memory.error);
      }
      if (goal === "teach") {
        if (!topic || focusId || offset) return fail("Use teach with topic and optional terms, without focusId or offset.");
        const result = await teachingContext(store, now(), topic, terms ?? [], Math.min(limit, 5), notebookId, run);
        return json(result);
      }
      if (topic || terms) return fail("topic and terms are only available for teach, prerequisites, gaps, confusions and explain.");
      const at = now();
      const sinceIso = new Date(at.getTime() - 30 * 86_400_000).toISOString();
      const cardChecks = goal === "health" ? new Map<string, CardTextCheck>() : undefined;
      const [notebooks, ideas, reviews] = await Promise.all([
        store.listNotebooks(),
        // `health` revisa también las preguntas y respuestas: apunta lo que encuentra en cada idea al leerla.
        listOutlines(
          store,
          notebookId,
          cardChecks && ((i) => {
            if (i.status === "active") cardChecks.set(i.idea.id, cardTextCheck(i.idea));
          }),
        ),
        store.listReviewsSince ? store.listReviewsSince(sinceIso, at.toISOString()) : store.listReviews(),
      ]);
      if (notebookId && !notebooks.some((n) => n.id === notebookId)) return unknownNotebook(notebookId);
      if (focusId) {
        if (goal === "study" || goal === "health") return fail("focusId is only available for exercises.");
        const focus = ideas.find(i => i.idea.id === focusId && i.status === "active");
        if (!focus) return fail("No active focus idea in this scope.");
        if (goal !== "analogy" && focus.state.phase !== "review") return fail("This focus is still being learned. The analogy exercise accepts new ideas.");
      }
      const timeZone = goal === "health" ? (await store.getSettings()).timeZone : undefined;
      // `study` propone qué repasar ahora: lo que está en pausa no saldría en la sesión. Lo demás usa lo que ya se sabe.
      const paused = goal === "study" && !notebookId ? await pausedNotebooks(store) : undefined;
      const chosen = paused?.size ? ideas.filter((i) => !paused.has(i.idea.notebookId)) : ideas;
      const flags = goal === "health" ? await store.listCardFlags?.({ notebookId, active: true }) : undefined;
      const externalStates = goal === "health" && notebookId ? await prerequisitesOutside(store, ideas) : undefined;
      return json(await run(learningContextSteps(chosen, reviews, at, goal, limit, offset, focusId, notebooks, timeZone, cardChecks, flags, externalStates)));
    },
  );

  server.registerTool(
    "create_notebook",
    {
      title: "Create notebook",
      description: "Creates a notebook, the container for a person's ideas, which can cover several topics. `language` is the language its ideas are written in, and its title and description are written in that language.",
      inputSchema: CreateNotebookSchema,
      annotations: {
        title: "Create notebook",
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
      title: "List notebooks",
      description:
        "Lists the notebooks with their optional description (`description`), the language their ideas are written in (`language`), how many active ideas they have, how many are due today and how many are waiting in the inbox.",
      annotations: {
        title: "List notebooks",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const at = now();
      let notebooks: Notebook[];
      let counts: Map<string, { ideas: number; due: number; fresh: number; inbox: number }>;
      if (store.listNotebookCounts) {
        [notebooks, counts] = await Promise.all([store.listNotebooks(), store.listNotebookCounts(at.toISOString())]);
      } else {
        const [nbs, ideas] = await Promise.all([store.listNotebooks(), store.listIdeas()]);
        notebooks = nbs;
        const t = at.getTime();
        counts = new Map();
        for (const item of ideas) {
          const nbId = item.idea.notebookId;
          let c = counts.get(nbId);
          if (!c) {
            c = { ideas: 0, due: 0, fresh: 0, inbox: 0 };
            counts.set(nbId, c);
          }
          if (item.status === "active") {
            c.ideas += 1;
            if (Date.parse(item.state.due) <= t) {
              if (item.state.phase === "new") c.fresh += 1;
              else c.due += 1;
            }
          } else if (item.status === "inbox") {
            c.inbox += 1;
          }
        }
      }
      const withVocabulary = new Set(await store.vocabulary?.listVocabularyNotebooks());
      const paused = await pausedNotebooks(store);
      const flagged = countBy(await store.listCardFlags?.({ active: true }), (f) => f.notebookId);
      const listed = json(
        notebooks.map((n) => {
          const c = counts.get(n.id);
          return {
            id: n.id,
            title: n.title,
            ...(n.description ? { description: n.description } : {}),
            language: n.language,
            ideas: c?.ideas ?? 0,
            due: c?.due ?? 0,
            new: c?.fresh ?? 0,
            inbox: c?.inbox ?? 0,
            ...(paused.has(n.id) ? { paused: true } : {}),
            ...(flagged.has(n.id) ? { flaggedQuestions: flagged.get(n.id) } : {}),
            ...(withVocabulary.has(n.id) ? { vocabulary: true } : {}),
          };
        }),
      );
      // Aparte de la lista, que sigue siendo el primer texto: quien la lee como JSON no nota el cambio.
      return { content: [...listed.content, { type: "text" as const, text: SAVING_GUIDANCE }] };
    },
  );

  server.registerTool(
    "list_ideas",
    {
      title: "List ideas",
      description: "Lists saved ideas without their questions, filtered by notebook, topic, status or text query, with optional pagination. Useful to find duplicates and ideas to link.",
      inputSchema: ListIdeasSchema,
      annotations: {
        title: "List ideas",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ notebookId, topic, status, query, limit, offset }) => {
      if (notebookId && !(await store.getNotebook(notebookId))) return unknownNotebook(notebookId);
      const needle = query?.toLowerCase();
      // Solo la búsqueda por texto mira dentro de las tarjetas: apunta las que coinciden al leerlas.
      const matches = new Set<string>();
      const ideas = await listOutlines(
        store,
        notebookId,
        needle ? ({ idea }) => void (matchesIdeaQuery(idea, needle) && matches.add(idea.id)) : undefined,
      );
      const filtered = ideas.filter(
        (item) =>
          (!topic || item.idea.topics.includes(topic)) &&
          (!status || item.status === status) &&
          (!needle || matches.has(item.idea.id)),
      );
      const flagged = countBy(await store.listCardFlags?.({ notebookId, active: true }), (f) => f.ideaId);
      const start = offset ?? 0;
      const sliced = limit !== undefined ? filtered.slice(start, start + limit) : start > 0 ? filtered.slice(start) : filtered;
      return json(
        sliced.map(({ idea, state, status: ideaStatus, archivedFrom }) => ({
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
          ...(flagged.has(idea.id) ? { flaggedQuestions: flagged.get(idea.id) } : {}),
        })),
      );
    },
  );

  server.registerTool(
    "get_ideas",
    {
      title: "View full ideas",
      description: "Returns full ideas by id: rubric, cards with their id and answer, links, status and version (`updatedAt`, or `null` if it has not been edited yet). It includes the answers, so it is for checking and correcting ideas, not for reviewing them.",
      inputSchema: GetIdeasSchema,
      annotations: {
        title: "View full ideas",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ ideaIds }) => {
      const ids = [...new Set(ideaIds)];
      const found = store.getIdeas ? await store.getIdeas(ids) : await Promise.all(ids.map((id) => store.getIdea(id)));
      const flags = (await store.listCardFlags?.({ ideaIds: ids })) ?? [];
      const flagsOf = (ideaId: string) =>
        flags.filter((f) => f.ideaId === ideaId).map(({ cardId, note, flaggedAt }) => ({ cardId, ...(note ? { note } : {}), flaggedAt }));
      return json({
        ideas: found
          .filter((item) => item !== undefined)
          .map(({ idea, state, status, archivedFrom }) => ({
            id: idea.id,
            notebookId: idea.notebookId,
            title: idea.title,
            rubric: idea.rubric,
            topics: idea.topics,
            cards: idea.cards,
            links: idea.links,
            status,
            ...(archivedFrom !== undefined ? { archivedFrom } : {}),
            phase: state.phase,
            updatedAt: idea.updatedAt ?? null,
            // La persona vio un problema en estas preguntas. Al corregir la tarjeta dejan de estar señaladas.
            ...(flags.some((f) => f.ideaId === idea.id) ? { flaggedQuestions: flagsOf(idea.id) } : {}),
          })),
        missing: ids.filter((_, i) => found[i] === undefined),
      });
    },
  );

  server.registerTool(
    "add_ideas",
    {
      title: "Add ideas",
      description: `Saves ideas the person asked to save, each with its cards, in the inbox of a notebook. They become active only when accepted, and their first review is from the next day on. It checks the proposal: if it returns warnings, it has saved nothing. ` +
        "An idea is one statement; its cards ask about it in different forms, and each card's question makes sense on its own and has a single correct answer.",
      inputSchema: AddIdeasSchema,
      _meta: apps.toolMeta("inbox"),
      annotations: {
        title: "Add ideas",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ notebookId, provider, conversationTitle, ideas, warningsReviewed }) => {
      if (!(await store.getNotebook(notebookId))) return unknownNotebook(notebookId);
      const { promptUrls, allUrls } = collectMediaUrls(ideas);
      const unhosted = await unhostedMediaError(mediaHost, allUrls);
      if (unhosted) return fail(unhosted);
      const svgTextByUrl = warningsReviewed ? undefined : await resolveSvgTexts(mediaHost, promptUrls);
      const linkedIds = [...new Set(ideas.flatMap((i) => i.links.map((l) => l.ideaId)))];
      if (linkedIds.length > 0) {
        const foundLinked = store.getIdeas
          ? await store.getIdeas(linkedIds)
          : await Promise.all(linkedIds.map((targetId) => store.getIdea(targetId)));
        const missing = linkedIds.filter((_, i) => foundLinked[i] === undefined);
        if (missing.length > 0) return fail(`These linked ideas do not exist: ${missing.join(", ")}.`);
      }
      let warnings: string[] = [];
      if (!warningsReviewed) {
        const search = proposalDuplicateSearch(ideas);
        await listOutlines(store, notebookId, (i) => {
          if (i.status !== "archived") search.add(i);
        });
        warnings = [...proposalWarnings(ideas, { svgTextByUrl }), ...duplicateResultWarnings(ideas, search.results())];
      }
      if (warnings.length > 0) return warningsFailure("add_ideas", warnings);
      const at = now();
      // Normaliza enlaces por idea: sin duplicados y `contrast` desplaza a `related` sobre el mismo destino.
      const normalizeLinks = (raw: Link[]) => {
        const contrasted = new Set(raw.filter((l) => l.type === "contrast").map((l) => l.ideaId));
        const seen = new Set<string>();
        return raw.filter((l) => {
          if (l.type === "related" && contrasted.has(l.ideaId)) return false;
          const key = `${l.type}:${l.ideaId}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      };
      // Regla 5 de docs/capa-aprendizaje.md: las ideas de una conversación esperan en la bandeja
      // y su primer repaso se calcula con la zona horaria vigente DENTRO de `store.addIdeas`.
      const created = ideas.map(({ excerpt, cards, links, ...i }) => ({
        idea: Idea.parse({
          ...i,
          id: randomUUID(),
          notebookId,
          links: normalizeLinks(links),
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
        if (err instanceof Error && err.message === `Notebook ${notebookId} does not exist`) {
          return unknownNotebook(notebookId);
        }
        throw err;
      }
      // Contraste y relacionada son simétricos: escribir también el enlace inverso en las ideas existentes.
      const reciprocal = saved.flatMap((s) =>
        s.idea.links
          .filter((l) => l.type !== "prerequisite")
          .map((l) => ({ targetId: l.ideaId, fromId: s.idea.id, type: l.type })),
      );
      if (reciprocal.length > 0) {
        const targetIds = [...new Set(reciprocal.map((r) => r.targetId))];
        await store.updateIdeas(targetIds, (found) => {
          const { changed, has, add, remove } = linkChanges(found, now());
          for (const { targetId, fromId, type } of reciprocal) {
            if (!found.has(targetId)) continue;
            if (type === "related" && has(targetId, "contrast", fromId)) continue;
            if (type === "contrast") remove(targetId, "related", fromId);
            add(targetId, type, fromId);
          }
          return { save: changed, result: undefined };
        });
      }
      const added = json({
        added: saved.length,
        ids: saved.map((c) => c.idea.id),
        status: "inbox",
        firstReviewFrom: saved[0]!.firstReviewFrom ?? saved[0]!.state.due,
      });
      // Recordatorio breve aparte del JSON (primer bloque): en tandas siguientes no se vuelve a llamar a `list_notebooks`.
      return { content: [...added.content, { type: "text" as const, text: AFTER_ADD_GUIDANCE }] };
    },
  );

  server.registerTool(
    "list_inbox",
    {
      title: "View inbox",
      description: "Lists the proposed ideas waiting in the inbox, in order of arrival, with their rubric, cards and version (`updatedAt`, or `null` if it has not been edited yet). Supports optional text filtering and pagination.",
      inputSchema: ListInboxSchema,
      _meta: apps.toolMeta("inbox"),
      annotations: {
        title: "View inbox",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ notebookId, query, limit, offset }) => {
      if (notebookId && !(await store.getNotebook(notebookId))) return unknownNotebook(notebookId);
      const rawInbox = store.listInboxIdeas
        ? await store.listInboxIdeas(notebookId)
        : (await store.listIdeas(notebookId)).filter((item) => item.status === "inbox");
      const needle = query?.toLowerCase();
      const filtered = (needle ? rawInbox.filter((item) => matchesIdeaQuery(item.idea, needle)) : rawInbox)
        .map((item) => ({ item, createdMs: Date.parse(item.idea.createdAt) }))
        .sort((a, b) => a.createdMs - b.createdMs);
      const total = filtered.length;
      const start = offset ?? 0;
      const sliced = limit !== undefined ? filtered.slice(start, start + limit) : start > 0 ? filtered.slice(start) : filtered;
      return json({
        ideas: sliced.map(({ item: { idea, state, firstReviewFrom } }) => ({
          id: idea.id,
          notebookId: idea.notebookId,
          title: idea.title,
          rubric: idea.rubric,
          topics: idea.topics,
          cards: idea.cards,
          ...(idea.source?.conversationTitle ? { conversationTitle: idea.source.conversationTitle } : {}),
          createdAt: idea.createdAt,
          updatedAt: idea.updatedAt ?? null,
          firstReviewFrom: firstReviewFrom ?? state.due,
        })),
        total,
        hasMore: start + sliced.length < total,
      });
    },
  );

  const acceptIdeasTool = server.registerTool(
    "accept_ideas",
    {
      title: "Accept ideas from the inbox",
      description: "Accepts inbox ideas the person approved, so that they become active and enter future review sessions. Pass `expectedUpdatedAt` (a map from each id in `ideaIds` to the `updatedAt` listed in the inbox, or `null`): an idea that changed in another session since then is not accepted and comes back in `stale`, because the person has not seen it as it is now. In clients that support forms the person ticks which ideas to accept; the rest stay in the inbox and come back in `notChosen`.",
      inputSchema: AcceptIdeasSchema,
      annotations: {
        title: "Accept ideas from the inbox",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ ideaIds, expectedUpdatedAt }, ctx) => {
      const missing = missingExpectedVersions(ideaIds, expectedUpdatedAt);
      if (missing.length > 0) {
        return fail(`expectedUpdatedAt is missing for these ideas: ${missing.join(", ")}.`);
      }
      // Con formularios, la persona marca en uno qué ideas acepta: la lista de la IA solo sale preseleccionada.
      let chosen = ideaIds;
      let notChosen: string[] = [];
      if (canAskPerson(ctx)) {
        const offered = [...new Set(ideaIds)];
        const answer = acceptAnswer(ctx, offered);
        if (answer.kind === "declined") return json({ accepted: [], stale: [], notChosen: offered, declined: true });
        if (answer.kind === "ask") {
          const found = store.getIdeas ? await store.getIdeas(offered) : await Promise.all(offered.map((id) => store.getIdea(id)));
          const inbox = found.filter((i): i is StoredIdea => i !== undefined && i.status === "inbox");
          if (inbox.length > 0) {
            const notebook = await store.getNotebook(inbox[0]!.idea.notebookId);
            return askAccept(notebook?.language, inbox.map((i) => ({ id: i.idea.id, title: i.idea.title })));
          }
        } else {
          chosen = answer.value;
          // Solo vuelven en `notChosen` las que el formulario enseñó: las que siguen en la bandeja.
          const found = store.getIdeas ? await store.getIdeas(offered) : await Promise.all(offered.map((id) => store.getIdea(id)));
          notChosen = found
            .filter((i): i is StoredIdea => i !== undefined && i.status === "inbox" && !chosen.includes(i.idea.id))
            .map((i) => i.idea.id);
        }
      }
      if (chosen.length === 0) return json({ accepted: [], stale: [], notChosen });
      const { changed, stale } = await store.setIdeaStatusChecked(chosen, "active", {
        onlyFrom: "inbox",
        at: now().toISOString(),
        ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
      });
      return json({ accepted: changed, stale, ...(notChosen.length > 0 ? { notChosen } : {}) });
    },
  );

  const archiveIdeasTool = server.registerTool(
    "archive_ideas",
    {
      title: "Archive ideas",
      description: "Archives ideas the person asked to archive or confirmed, from the inbox or active, so that they stay out of review sessions. Ideas that already had reviews keep their history. With `expectedUpdatedAt` (the `updatedAt` seen, or `null`) and `expectedStatus: \"inbox\"`, an idea whose content changed or that already left the inbox in another session is not archived and comes back in `stale`.",
      inputSchema: ArchiveIdeasSchema,
      annotations: {
        title: "Archive ideas",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ ideaIds, expectedUpdatedAt, expectedStatus }) => {
      const missing = missingExpectedVersions(ideaIds, expectedUpdatedAt);
      if (missing.length > 0) {
        return fail(`expectedUpdatedAt is missing for these ideas: ${missing.join(", ")}.`);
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
      title: "Restore archived ideas",
      description: "Restores archived ideas the person asked to restore or confirmed, returning each one to the status it was archived from (`active` if it had been accepted, `inbox` if it was archived from the inbox). Returns `restored` and `status`, which says where each idea went back to.",
      inputSchema: RestoreIdeasSchema,
      annotations: {
        title: "Restore archived ideas",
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
      title: "View settings",
      description:
        "Returns the person's current settings: IANA time zone (`timeZone`, needed for the streak and for the first review on the next day) light session size (`sessionSize`) and the read-only personalizedExplanations preference.",
      annotations: {
        title: "View settings",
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
      title: "Change settings",
      description:
        'Updates the person\'s settings: IANA time zone (`timeZone`, for example "Europe/Madrid", or `null` to remove it) and/or light session size (`sessionSize`, an integer between 1 and 100).',
      inputSchema: UpdateSettingsSchema,
      annotations: {
        title: "Change settings",
        readOnlyHint: false,
        destructiveHint: true,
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
      title: "Add cards to an idea",
      description: `Adds cards, new ways of asking about an existing idea (at most ${MAX_CARDS_PER_IDEA} cards per idea in total). Its progress does not change: what is scheduled is the idea. ` +
        '"recall" and "apply" cards carry their `answer`. `media` is shown with the question and `answerMedia` only after the person answers. It checks the cards for quality issues and media spoilers: if it returns warnings, nothing is saved.',
      inputSchema: AddCardsSchema,
      annotations: {
        title: "Add cards to an idea",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ ideaId, cards, warningsReviewed }) => {
      const { promptUrls, allUrls } = collectMediaUrls([{ cards }]);
      const unhosted = await unhostedMediaError(mediaHost, allUrls);
      if (unhosted) return fail(unhosted);
      if (!warningsReviewed) {
        const existingIdea = await store.getIdea(ideaId);
        if (!existingIdea) return fail(`Idea ${ideaId} does not exist.`);
        const svgTextByUrl = promptUrls.length > 0 ? await resolveSvgTexts(mediaHost, promptUrls) : undefined;
        const warnings = [
          ...cardWarnings(`Idea ${ideaId}`, cards, { svgTextByUrl }),
          ...repeatedPromptWarnings(ideaId, cards, existingIdea.idea.cards),
        ];
        if (warnings.length > 0) return warningsFailure("add_cards", warnings);
      }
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
      if (outcome.status === "missing") return fail(`Idea ${ideaId} does not exist.`);
      if (outcome.status === "too_many") {
        return fail(
          `Idea ${ideaId} already has ${outcome.current} cards and the maximum is ${MAX_CARDS_PER_IDEA} (there is no room for ${added.length} more).`,
        );
      }
      return json({ ideaId, added: added.length, ids: added.map((c) => c.id), cards: outcome.total });
    },
  );

  server.registerTool(
    "update_idea",
    {
      title: "Correct an idea",
      description: "Corrects an existing idea, for a change the person approved: its title, rubric, topics or cards. Whatever is not passed stays as it is, and the idea keeps its progress and its links. `expectedUpdatedAt` is the version that was read: if the idea changed since then, nothing is saved. `cards` replaces the whole list: a card with only its `id` stays as it is; one with its `id` and text is kept with that text, which replaces it entirely (including its `answer`); cards without an `id` are created and missing ones are retired. It checks the result the same way new ideas are checked: if it returns warnings, it has saved nothing.",
      inputSchema: UpdateIdeaSchema,
      annotations: {
        title: "Correct an idea",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ ideaId, title, rubric, topics, cards, expectedUpdatedAt, warningsReviewed }) => {
      if ([title, rubric, topics, cards].every((field) => field === undefined)) {
        return fail("There is nothing to change: pass title, rubric, topics or cards.");
      }
      // `cards` sustituye la lista: sin la versión leída, retiraría una tarjeta añadida mientras la persona decidía.
      if (cards !== undefined && expectedUpdatedAt === undefined) {
        return fail(
          "To change the cards, pass in `expectedUpdatedAt` the version of the idea you read with get_ideas (its `updatedAt`, or null if it had none).",
        );
      }
      let svgTextByUrl: Map<string, string> | undefined;
      if (cards !== undefined) {
        const { promptUrls, allUrls } = collectMediaUrls([{ cards }]);
        if (allUrls.length > 0) {
          // Lo que la idea ya llevaba se conserva aunque esté fuera (p. ej. si vino en una colección).
          const current = await store.getIdea(ideaId);
          const already = new Set(current ? collectMediaUrls([current.idea]).allUrls : []);
          const unhosted = await unhostedMediaError(mediaHost, allUrls.filter((url) => !already.has(url)));
          if (unhosted) return fail(unhosted);
        }
        if (!warningsReviewed) svgTextByUrl = await resolveSvgTexts(mediaHost, promptUrls);
      }
      type Outcome = { error: string } | { warnings: string[] } | { idea: Idea; retired: number; removedMedia: string[] };
      const outcome = await store.updateIdeas<Outcome>([ideaId], (found) => {
        const stop = (result: Outcome) => ({ save: new Map<string, Idea>(), result });
        const idea = found.get(ideaId);
        if (!idea) return stop({ error: `Idea ${ideaId} does not exist.` });
        if (expectedUpdatedAt !== undefined && !matchesExpectedUpdatedAt(idea.updatedAt, expectedUpdatedAt)) {
          return stop({
            error: `Idea ${ideaId} has changed since you read it: read it again with get_ideas and show the person the change again.`,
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
                ? { form: input.form!, prompt: input.prompt, ...(input.answer !== undefined ? { answer: input.answer } : {}) }
                : undefined;
            if (id === undefined) {
              nextCards.push({
                ...content!,
                id: randomUUID(),
                media: input.media ?? [],
                ...(input.answerMedia?.length ? { answerMedia: input.answerMedia } : {}),
              });
              continue;
            }
            const card = existing.get(id);
            if (!card) {
              return stop({
                error: `The idea has no card ${id}: to create a new card, leave out its "id".`,
              });
            }
            if (kept.has(id)) return stop({ error: `Card ${id} is repeated.` });
            kept.add(id);
            const nextMedia = input.media ?? card.media;
            const nextAnswerMedia = input.answerMedia !== undefined ? input.answerMedia : card.answerMedia;
            if (!content) {
              const updated: Card = { ...card, media: nextMedia };
              if (nextAnswerMedia && nextAnswerMedia.length > 0) updated.answerMedia = nextAnswerMedia;
              else delete updated.answerMedia;
              nextCards.push(updated);
              continue;
            }
            if (card.form !== content.form) {
              return stop({
                error: `Card ${id} has the form "${card.form}", and the form of a card does not change: remove its "id" to create another one in "${content.form}".`,
              });
            }
            const updated: Card = { ...content, id, media: nextMedia };
            if (nextAnswerMedia && nextAnswerMedia.length > 0) updated.answerMedia = nextAnswerMedia;
            nextCards.push(updated);
          }
        }
        const parsed = Idea.safeParse({
          ...idea,
          ...(title !== undefined ? { title } : {}),
          ...(rubric !== undefined ? { rubric } : {}),
          ...(topics !== undefined ? { topics } : {}),
          cards: nextCards,
          updatedAt: nextUpdatedAt(idea, now()),
        });
        if (!parsed.success) {
          return stop({ error: `The resulting idea is not valid: ${parsed.error.issues.map((i) => i.message).join("; ")}.` });
        }
        // Los avisos miran la idea como queda, pero solo si el cambio toca lo que revisan.
        if (!warningsReviewed && (title !== undefined || rubric !== undefined || cards !== undefined)) {
          const warnings = proposalWarnings([parsed.data], { svgTextByUrl });
          if (warnings.length > 0) return stop({ warnings });
        }
        const nextIds = new Set(parsed.data.cards.map((c) => c.id));
        const beforeUrls = collectMediaUrls([idea]).allUrls;
        const afterUrlSet = new Set(collectMediaUrls([parsed.data]).allUrls);
        const removedMedia = beforeUrls.filter((u) => !afterUrlSet.has(u));
        return {
          save: new Map([[ideaId, parsed.data]]),
          result: { idea: parsed.data, retired: idea.cards.filter((c) => !nextIds.has(c.id)).length, removedMedia },
        };
      });
      if ("error" in outcome) return fail(outcome.error);
      if ("warnings" in outcome) return warningsFailure("update_idea", outcome.warnings);
      if (outcome.removedMedia.length > 0 && mediaHost?.onMediaRemoved) {
        await Promise.resolve(mediaHost.onMediaRemoved(outcome.removedMedia)).catch(() => {});
      }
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
      title: "Link ideas",
      description:
        'Creates links between ideas, even in different notebooks. "prerequisite": `to` is needed to understand `from` ' +
        '(it cannot go both ways). "contrast": the two are easily confused with each other. "related": they have to do with ' +
        "each other, without being either of the above. Contrast and related work both ways, and a pair has only one of the " +
        "two: if it is already contrast, related adds nothing, and marking it as contrast replaces related.",
      inputSchema: LinkIdeasSchema,
      annotations: {
        title: "Link ideas",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ links }) => {
      if (links.some((l) => l.from === l.to)) return fail("An idea cannot be linked to itself.");
      const ids = [...new Set(links.flatMap((l) => [l.from, l.to]))];
      // Todo en una sola operación del almacén: dos llamadas a la vez no duplican un enlace.
      const outcome = await store.updateIdeas<{ error: string } | { linked: number }>(ids, (found) => {
        const missing = ids.filter((id) => !found.has(id));
        if (missing.length > 0) return { save: new Map(), result: { error: `These ideas do not exist: ${missing.join(", ")}.` } };
        const { changed, has, add, remove } = linkChanges(found, now());
        const hasEither = (a: string, type: LinkType, b: string) => has(a, type, b) || has(b, type, a);
        const pair = (a: string, b: string) => (a < b ? `${a}\n${b}` : `${b}\n${a}`);
        // Contraste ya dice que dos ideas tienen que ver: una pareja no lleva además «relacionada»,
        // venga el contraste de antes o de esta misma llamada, en el orden que sea.
        const contrasted = new Set(links.filter((l) => l.type === "contrast").map((l) => pair(l.from, l.to)));
        let linked = 0;
        for (const { from, to, type } of links) {
          if (type === "prerequisite" && has(to, type, from)) {
            return { save: new Map(), result: { error: `${from} is already a prerequisite of ${to}: it cannot also go the other way round.` } };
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
      title: "Remove links between ideas",
      description: "Removes links between ideas that the person asked to remove or confirmed, identified by the `from`, `to` and `type` they were created with. \"contrast\" and \"related\" links are removed from both ideas.",
      inputSchema: UnlinkIdeasSchema,
      annotations: {
        title: "Remove links between ideas",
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
          return { save: new Map(), result: { error: `These ideas do not exist: ${[...missing].join(", ")}.` } };
        }
        return { save: changed, result: { unlinked } };
      });
      if ("error" in outcome) return fail(outcome.error);
      return json({ unlinked: outcome.unlinked, notLinked: links.length - outcome.unlinked });
    },
  );

  /** Fallos («Otra vez») que lleva una idea en total. */
  async function ideaFailures(ideaId: string): Promise<number> {
    if (store.countIdeaFailures) return (await store.countIdeaFailures([ideaId])).get(ideaId) ?? 0;
    const reviews = store.listReviewsForIdeas
      ? await store.listReviewsForIdeas([ideaId])
      : (await store.listReviews()).filter((r) => r.ideaId === ideaId);
    return reviews.filter((r) => r.ideaId === ideaId && r.grade === "again").length;
  }

  type PersonGrade =
    | { kind: "model" }
    | { kind: "ask"; request: InputRequiredResult }
    | { kind: "declined" }
    | { kind: "answered"; value: GradeAnswer };
  /**
   * Con un cliente que admite formularios, la calificación la elige la persona en uno y la que mande el modelo
   * no cuenta. El motivo de fallo solo se ofrece si la idea ya había fallado, como en las instrucciones.
   */
  async function personGrade(
    ideaId: string,
    inSession: number,
    ctx: ServerContext | undefined,
    loaded?: StoredIdea,
  ): Promise<PersonGrade> {
    if (!canAskPerson(ctx)) return { kind: "model" };
    const answer = gradeAnswer(ctx);
    if (answer.kind !== "ask") return answer;
    const item = loaded ?? (await store.getIdea(ideaId));
    if (!item) return { kind: "model" };
    const [notebook, failures] = await Promise.all([store.getNotebook(item.idea.notebookId), ideaFailures(ideaId)]);
    return { kind: "ask", request: askGrade(notebook?.language, failures + inSession > 0) };
  }

  function withPersonGrade<T extends { grade?: Grade | undefined; failureReason?: FailureReason | undefined }>(args: T, value: GradeAnswer): T {
    const { failureReason: _ignored, ...rest } = args;
    return { ...rest, grade: value.grade, ...(value.failureReason ? { failureReason: value.failureReason } : {}) } as T;
  }

  type PlanArgs = { notebookId?: string | undefined; limit?: number | undefined; pace: Pace; minutes?: 2 | 5 | 10 | undefined; allDue?: boolean | undefined };
  /** Planifica una sesión de repaso: la comparten `get_review_session` y `start_review`. */
  async function planReview({ notebookId, limit, pace, minutes, allDue }: PlanArgs): Promise<
    | { error: ReturnType<typeof fail> }
    | { ideas: ScheduledIdea[]; planned: ReturnType<typeof planSession>; failuresByIdea: Map<string, number> }
  > {
    if (minutes !== undefined && allDue === true) {
      return { error: fail("minutes and allDue cannot be combined.") };
    }
    const hasExplicitBudget = minutes !== undefined || allDue === true;
    if (hasExplicitBudget && limit !== undefined) {
      return { error: fail("minutes and allDue cannot be combined with limit.") };
    }
    if (notebookId && !(await store.getNotebook(notebookId))) return { error: unknownNotebook(notebookId) };
    const at = now();
    const atIso = at.toISOString();
    const canFastLight = Boolean(store.getLastReviewAt && store.listRecalledIdeaIds && (store.countIdeaFailures || store.listReviewsForIdeas));
    const canFastDeep = Boolean(store.countIdeaFailures || store.listReviewsForIdeas);
    const useFastPath = pace === "deep" ? canFastDeep : canFastLight;

    const ideasToPlan = async (): Promise<ScheduledIdea[]> => {
      const [found, paused] = await Promise.all([
        canPlanLight(store) ? store.listIdeasToPlan!(notebookId) : listOutlines(store, notebookId),
        notebookId ? undefined : pausedNotebooks(store),
      ]);
      // Las de la bandeja se quedan: solo se cuentan.
      return paused?.size ? found.filter((i) => i.status === "inbox" || !paused.has(i.idea.notebookId)) : found;
    };
    let ideas: ScheduledIdea[];
    let settings: Settings;
    let recalledIds: Set<string> | undefined;
    let lastReview: Date | null | undefined;
    let failuresByIdea = new Map<string, number>();
    let recentReviews: Awaited<ReturnType<Store["listReviews"]>> | undefined;

    if (useFastPath) {
      const recentPromise = hasExplicitBudget
        ? store.listRecentReviews
          ? store.listRecentReviews(atIso, RECENT_DURATION_SAMPLE_LIMIT)
          : store.listReviews()
        : Promise.resolve(undefined);
      if (pace === "light" && !hasExplicitBudget) {
        [ideas, settings, recalledIds, lastReview, recentReviews] = await Promise.all([
          ideasToPlan(),
          store.getSettings(),
          store.listRecalledIdeaIds!(atIso),
          store.getLastReviewAt!(atIso),
          recentPromise,
        ]);
      } else {
        [ideas, settings, recentReviews] = await Promise.all([ideasToPlan(), store.getSettings(), recentPromise]);
      }
    } else {
      const [loadedIdeas, reviews, loadedSettings] = await Promise.all([
        ideasToPlan(),
        store.listReviews(),
        store.getSettings(),
      ]);
      ideas = loadedIdeas;
      settings = loadedSettings;
      if (hasExplicitBudget) recentReviews = reviews;
      const atMs = at.getTime();
      recalledIds = new Set<string>();
      let latestMs = -Infinity;
      for (const r of reviews) {
        if (r.grade === "again") {
          failuresByIdea.set(r.ideaId, (failuresByIdea.get(r.ideaId) ?? 0) + 1);
        }
        const ms = Date.parse(r.reviewedAt);
        if (ms <= atMs) {
          if (ms > latestMs) latestMs = ms;
          if (r.form === "recall" && r.grade !== "again") recalledIds.add(r.ideaId);
        }
      }
      lastReview = Number.isFinite(latestMs) ? new Date(latestMs) : null;
    }

    const chosen = planSession(ideas, at, {
      pace,
      sessionSize: settings.sessionSize,
      ...(limit !== undefined ? { limit } : {}),
      ...(minutes !== undefined ? { minutes } : {}),
      ...(allDue === true ? { allDue: true } : {}),
      ...(recentReviews !== undefined ? { recentReviews } : {}),
      retrievability: defaultScheduler.retrievability,
      ...(recalledIds ? { recalledIds } : {}),
      ...(lastReview !== undefined ? { lastReviewedAt: lastReview } : {}),
    });

    const planned = await withFullIdeas(store, chosen);

    if (useFastPath) {
      const selectedIds = planned.items.map((s) => s.entry.idea.id);
      if (planned.bridge) selectedIds.push(planned.bridge.entry.idea.id);
      if (selectedIds.length > 0) {
        if (store.countIdeaFailures) {
          failuresByIdea = await store.countIdeaFailures(selectedIds);
        } else if (store.listReviewsForIdeas) {
          for (const r of await store.listReviewsForIdeas(selectedIds)) {
            if (r.grade === "again") failuresByIdea.set(r.ideaId, (failuresByIdea.get(r.ideaId) ?? 0) + 1);
          }
        }
      }
    }
    return { ideas, planned, failuresByIdea };
  }

  server.registerTool(
    "get_review_session",
    {
      title: "Review session",
      description: 'Starts a review session: returns active due ideas ordered by recall probability and interleaved by topic, each with one card, plus the session `queue`. `card.media` goes with the question; `card.answer` and `card.answerMedia` reveal the answer. `light` pace is short (mental answer; optional `bridge` card outside `items`/`queue` for a settled idea due after the account\'s last review, recorded once with `bridge: true`, `pace: "deep"` and no `queue`). `deep` pace varies forms (written answer, default 50, max 100). Optional `minutes` (2, 5 or 10) or `allDue: true` (started due ideas only, max 100) bypasses `sessionSize` and returns `totalDue`, `hasMoreDue` and `estimatedMinutes`. When empty, `empty` reports `scheduled`, `nextDue` and `inbox`.',
      inputSchema: GetReviewSessionSchema,
      annotations: {
        title: "Review session",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ notebookId, limit, pace, minutes, allDue }) => {
      const plan = await planReview({ notebookId, limit, pace, minutes, allDue });
      if ("error" in plan) return plan.error;
      const { ideas, planned, failuresByIdea } = plan;
      const items = planned.items.map(({ entry, card }) =>
        formatSessionItem(entry as StoredIdea, card, pace, failuresByIdea.get(entry.idea.id) ?? 0, false),
      );
      const bridge = planned.bridge
        ? formatSessionItem(
            planned.bridge.entry as StoredIdea,
            planned.bridge.card,
            "deep",
            failuresByIdea.get(planned.bridge.entry.idea.id) ?? 0,
            true,
          )
        : undefined;
      return json({
        pace,
        items,
        ...(bridge ? { bridge } : {}),
        ...(planned.totalDue !== undefined
          ? {
              totalDue: planned.totalDue,
              hasMoreDue: planned.hasMoreDue,
              estimatedMinutes: planned.estimatedMinutes,
            }
          : {}),
        queue: wireQueue(createQueue(planned.items.map((s) => s.entry.idea.id))),
        ...(items.length === 0 ? { empty: await whyEmpty(store, ideas, notebookId, allDue) } : {}),
      });
    },
  );

  type RecordArgs = z.output<typeof RecordReviewSchema>;
  type RecordOutcome =
    | { ok: true; value: Record<string, unknown> }
    | { ok: false; error: ReturnType<typeof fail>; conflict?: boolean };
  /** Guarda una calificación con su cola: la comparten `record_review` y `submit_grade`. */
  async function recordReview({ reviewId, ideaId, cardId, form, pace, grade, failureReason, confidence, queue, bridge }: RecordArgs): Promise<RecordOutcome> {
    const done = (value: Record<string, unknown>): RecordOutcome => ({ ok: true, value });
    const fail = (message: string): RecordOutcome => ({ ok: false, error: failResult(message) });
    const conflict = (message: string): RecordOutcome => ({ ok: false, error: failResult(message), conflict: true });
    if (failureReason !== undefined && grade !== "again") {
      return fail('failureReason is only allowed when grade is "again".');
    }
    const isBridge = bridge === true;
    const normalizedQueue: ReviewQueue | undefined = queue ? { ...queue, completed: [] } : undefined;
    if (isBridge && pace === "light") {
      return fail(
        'The bridge card always uses the deep pace: pass `pace: "deep"` or leave `pace` out (not `pace: "light"`).',
      );
    }
    if (isBridge && normalizedQueue !== undefined && !isFinished(normalizedQueue)) {
      return fail(
        "The bridge card goes at the end of the session and outside the queue: leave `queue` out or finish the pending ideas first.",
      );
    }

    let activeQueue: ReviewQueue | undefined = isBridge ? undefined : normalizedQueue;
    let removedFromQueue: RemovedQueueIdea[] = [];
    let statusById: Map<string, IdeaStatus | "deleted"> | undefined;
    let isRetryOfRemoved = false;

    if (activeQueue !== undefined) {
      const uniquePending = [...new Set(activeQueue.pending)];
      if (store.getIdeaStatuses) {
        const statuses = await store.getIdeaStatuses(uniquePending);
        statusById = new Map(
          uniquePending.map((id): [string, IdeaStatus | "deleted"] => [id, statuses.get(id) ?? "deleted"]),
        );
      } else {
        const allIdeas = await store.listIdeas();
        const ideasById = new Map(allIdeas.map((item) => [item.idea.id, item]));
        statusById = new Map(
          uniquePending.map((id): [string, IdeaStatus | "deleted"] => [id, ideasById.get(id)?.status ?? "deleted"]),
        );
      }
      const reconciled = reconcileQueue(activeQueue, (id) => statusById!.get(id) ?? "deleted");
      activeQueue = reconciled.queue;
      removedFromQueue = reconciled.removed;

      const targetWasRemoved = removedFromQueue.some((r) => r.ideaId === ideaId);
      if (targetWasRemoved) {
        if (reviewId !== undefined) {
          isRetryOfRemoved = store.hasReview
            ? await store.hasReview(reviewId)
            : (await store.listReviews()).some((r) => r.id === reviewId);
        }
        if (!isRetryOfRemoved) {
          return done({
            ideaId,
            recorded: false,
            removedFromQueue,
            queue: wireQueue(activeQueue),
            nextIdeaId: currentIdeaId(activeQueue) ?? null,
            sessionFinished: isFinished(activeQueue),
          });
        }
      } else if (currentIdeaId(activeQueue) !== ideaId) {
        const expected = currentIdeaId(activeQueue);
        const removedNote =
          removedFromQueue.length > 0
            ? ` (these left the queue because they are not active: ${removedFromQueue.map((r) => `${r.ideaId} [${r.reason}]`).join(", ")})`
            : "";
        return fail(
          expected === undefined
            ? `The session queue is already finished and does not correspond to idea ${ideaId}${removedNote}.`
            : `Idea ${ideaId} is not the current one in the session queue (${expected} is next)${removedNote}.`,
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
      ...(failureReason !== undefined ? { failureReason } : {}),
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
          return done({
            ideaId,
            recorded: false,
            removedFromQueue: [...removedFromQueue, ...lateReconcile.removed],
            queue: wireQueue(lateReconcile.queue),
            nextIdeaId: currentIdeaId(lateReconcile.queue) ?? null,
            sessionFinished: isFinished(lateReconcile.queue),
          });
        }
      }
      if (outcome.reason === "not_found") return fail(`Idea ${ideaId} does not exist.`);
      if (outcome.reason === "before_idea") {
        return fail(`The date of the review is earlier than the creation of idea ${ideaId}.`);
      }
      if (outcome.reason === "not_active") {
        return fail(
          outcome.status === "inbox"
            ? `Idea ${ideaId} is in the inbox: it has to be accepted before it can be reviewed.`
            : `Idea ${ideaId} is archived: it has to be restored before it can be reviewed.`,
        );
      }
      if (outcome.reason === "too_early") {
        return fail(
          `Idea ${ideaId} comes from a conversation and its first review is from ${outcome.firstReviewFrom} on: it is not time to review it yet.`,
        );
      }
      if (outcome.reason === "card_mismatch") return fail(`${outcome.message}.`);
      return conflict(
        `The reviewId ${review.id} was already used for another review (idea ${outcome.existingIdeaId}, ${outcome.existingReviewedAt}): use a new, unique reviewId (for example a UUID).`,
      );
    }
    const effectiveGrade = outcome.review.grade;
    let nextQueue: ReviewQueue | undefined;
    let feedback = lightFeedback(effectiveGrade, outcome.failures);
    if (isBridge) {
      feedback = { ...feedback, repeatInSession: false };
    } else if (activeQueue !== undefined) {
      if (isRetryOfRemoved && normalizedQueue !== undefined && currentIdeaId(normalizedQueue) === ideaId) {
        const answered = answerCurrent(normalizedQueue, ideaId, effectiveGrade, { gap: REPEAT_GAP }, outcome.failures);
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
    return done({
      ideaId,
      reviewId: outcome.review.id,
      reviewedAt: outcome.review.reviewedAt,
      ...(outcome.duplicate ? { duplicate: true } : {}),
      ...(outcome.state ? { nextDue: outcome.state.due, phase: outcome.state.phase } : {}),
      feedback,
      ...(feedback.repeatInSession ? { repeatGap: REPEAT_GAP } : {}),
      ...(removedFromQueue.length > 0 ? { removedFromQueue } : {}),
      ...(isBridge
        ? {
            ...(normalizedQueue ? { queue: wireQueue(normalizedQueue) } : {}),
            nextIdeaId: null,
            sessionFinished: true,
          }
        : nextQueue
          ? {
              queue: wireQueue(nextQueue),
              nextIdeaId: currentIdeaId(nextQueue) ?? null,
              sessionFinished: isFinished(nextQueue),
            }
          : {}),
    });
  }

  server.registerTool(
    "record_review",
    {
      title: "Record review",
      description: 'Records the person\'s grade for an active idea and reschedules it with FSRS (inbox, archived or deleted ideas are rejected). Optional unique `reviewId` (UUID, never a counter) makes identical retries idempotent (`duplicate: true`); reusing it for another review fails. With `queue`, reconciles active ideas (`removedFromQueue`), verifies `ideaId` is at the head and returns the updated queue and `nextIdeaId`. `bridge: true` uses `pace: "deep"` (or omitted) and no `queue`, ending the session (`sessionFinished: true`). Returns `feedback` (`repeatInSession`, `askWhy`).',
      inputSchema: RecordReviewSchema,
      annotations: {
        title: "Record review",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      const failures = args.queue?.failures;
      const asked = await personGrade(args.ideaId, failures && Object.hasOwn(failures, args.ideaId) ? failures[args.ideaId]! : 0, ctx);
      if (asked.kind === "ask") return asked.request;
      if (asked.kind === "declined") return json({ ideaId: args.ideaId, recorded: false, reason: "person_did_not_grade" });
      const outcome = await recordReview(asked.kind === "answered" ? withPersonGrade(args, asked.value) : args);
      return outcome.ok ? json(outcome.value) : outcome.error;
    },
  );

  // ---- Repaso con la respuesta oculta ----
  // La IA solo ve la pregunta hasta que la persona lo intenta; la respuesta llega después y la calificación al final.
  // El estado viaja en `session` o, si el almacén sabe guardarlo, vive allí y `session` solo lo nombra
  // (review-session.ts, review-store.ts). El id de cada repaso lo pone el servidor.

  const sessions = createReviewSessions(store, now);

  const invalidSession = () =>
    fail("This review session is not valid or comes from another version: start a new review session.");
  const expiredSession = () =>
    fail("This review session no longer exists (sessions expire after a day without activity): start a new review session.");

  function sessionQueue(state: ReviewSessionState): ReviewQueue {
    return { pending: [...state.q.pending], failures: failuresRecord(state), answered: state.q.answered, completed: [] };
  }

  function withQueue(state: ReviewSessionState, queue: Pick<ReviewQueue, "pending" | "failures" | "answered">): ReviewSessionState {
    return { ...state, q: { pending: [...queue.pending], failures: failuresPairs(queue.failures), answered: queue.answered } };
  }

  /** La idea que toca: la cabeza de la cola o, acabada la cola, la tarjeta puente. */
  function currentTarget(state: ReviewSessionState): { ideaId: string; cardId: string; bridge: boolean } | undefined {
    const head = currentIdeaId(sessionQueue(state));
    if (head !== undefined) return { ideaId: head, cardId: cardFor(state, head)!, bridge: false };
    if (state.b) return { ideaId: state.b[0], cardId: state.b[1], bridge: true };
    return undefined;
  }

  function targetChanged(a: ReviewSessionState, b: ReviewSessionState): boolean {
    const ta = currentTarget(a);
    const tb = currentTarget(b);
    return ta?.ideaId !== tb?.ideaId || ta?.cardId !== tb?.cardId || ta?.bridge !== tb?.bridge;
  }

  function questionOf(state: ReviewSessionState, card: Card, lapses: number, isNew: boolean, bridge: boolean) {
    return {
      form: card.form,
      prompt: card.prompt,
      ...(card.media.length > 0 ? { media: card.media } : {}),
      pace: bridge ? ("deep" as const) : state.p,
      ...(bridge ? { bridge: true } : {}),
      isNew,
      lapses,
      failuresInSession: bridge ? 0 : sessionFailures(state, currentIdeaId(sessionQueue(state)) ?? ""),
    };
  }

  function progressOf(state: ReviewSessionState) {
    return { answered: state.q.answered, remaining: state.q.pending.length + (state.b ? 1 : 0) };
  }

  /**
   * Carga la pregunta que toca. Si su idea ya no está activa (se archivó o borró en otra parte), la saca de la
   * sesión y pasa a la siguiente; si su tarjeta desapareció antes de preguntarla, usa otra de la misma idea.
   */
  async function nextQuestion(initial: ReviewSessionState) {
    let state = initial;
    const removed: RemovedQueueIdea[] = [];
    for (;;) {
      const target = currentTarget(state);
      if (!target) return { state, question: null, removed, item: undefined, card: undefined };
      const item = await store.getIdea(target.ideaId);
      if (!item || item.status !== "active") {
        const reason = !item ? "deleted" : item.status;
        if (target.bridge) {
          state = { ...state, b: undefined };
        } else {
          const reconciled = reconcileQueue(sessionQueue(state), (id) => (id === target.ideaId ? reason : "active"));
          removed.push(...reconciled.removed);
          state = withQueue(state, reconciled.queue);
        }
        continue;
      }
      let card = item.idea.cards.find((c) => c.id === target.cardId);
      if (!card) {
        card = item.idea.cards[0]!;
        state = target.bridge
          ? { ...state, b: [target.ideaId, card.id] }
          : { ...state, c: state.c.map(([id, c]) => [id, id === target.ideaId ? card!.id : c] as [string, string]) };
      }
      const lapses = await ideaFailures(target.ideaId);
      return { state, question: questionOf(state, card, lapses, item.state.phase === "new", target.bridge), removed, item, card };
    }
  }

  /**
   * La pregunta que toca ahora en una sesión guardada, sin su respuesta, para cuando el paso del token ya se
   * dio (un reintento, u otra conversación que se adelantó). Si al cargarla salta ideas, lo guarda (subiendo
   * `k` si cambia la pregunta actual, para que un token viejo no la revele ni la califique): la próxima
   * llamada tiene que ver la misma pregunta.
   */
  async function currentStep(state: ReviewSessionState, handle: SessionHandle, extra: Record<string, unknown>) {
    let current = state;
    let currentHandle = handle;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const loaded = await nextQuestion(current);
      if (sameSessionState(current, loaded.state)) {
        return json({
          ...extra,
          ...(loaded.removed.length > 0 ? { removedFromQueue: loaded.removed } : {}),
          session: loaded.question ? sessions.tokenFor(loaded.state, currentHandle) : null,
          sessionFinished: loaded.question === null,
          question: loaded.question,
          progress: progressOf(loaded.state),
        });
      }
      const movedHead = targetChanged(current, loaded.state);
      const next: ReviewSessionState = {
        ...loaded.state,
        r: movedHead ? false : loaded.state.r,
        k: movedHead ? loaded.state.k + 1 : loaded.state.k,
      };
      const token = await sessions.save(next, currentHandle);
      if (token !== null) {
        return json({
          ...extra,
          ...(loaded.removed.length > 0 ? { removedFromQueue: loaded.removed } : {}),
          session: loaded.question ? token : null,
          sessionFinished: loaded.question === null,
          question: loaded.question,
          progress: progressOf(next),
        });
      }
      const reopened = await sessions.open(sessions.tokenFor(current, currentHandle));
      if (reopened.kind === "invalid") return invalidSession();
      if (reopened.kind === "expired") return expiredSession();
      current = reopened.state;
      currentHandle = reopened.handle;
    }
    return fail("The review session kept changing in another conversation: try again.");
  }

  /** Tras perder una carrera al guardar: vuelve a leer la sesión y contesta con su paso actual. */
  async function afterConflict(token: string, extra: Record<string, unknown>) {
    const reopened = await sessions.open(token);
    if (reopened.kind === "invalid") return invalidSession();
    if (reopened.kind === "expired") return expiredSession();
    return currentStep(reopened.state, reopened.handle, extra);
  }

  /**
   * `submit_grade` sobre un paso que ya se calificó, aquí (un reintento) o en otra conversación. No guarda nada:
   * con la misma calificación es un duplicado, y con otra no pisa la guardada.
   */
  async function stepAlreadyGraded(state: ReviewSessionState, handle: SessionHandle, tokenStep: number, grade: Grade | undefined) {
    const reviewId = attemptReviewId(state.s, tokenStep);
    const since = handle.mode === "stored" ? handle.createdAt : undefined;
    const reviews = since && store.listReviewsSince ? await store.listReviewsSince(since) : await store.listReviews();
    const recorded = reviews.find((r) => r.id === reviewId);
    if (recorded && grade !== undefined && recorded.grade !== grade) {
      return fail(
        "This step of the session was already recorded with another grade, in this or another conversation, and it was not changed. " +
          (isSessionFinished(state)
            ? "The review session is finished."
            : `The review continues with session ${encodeSessionRef(state.s, state.k)}.`),
      );
    }
    return currentStep(state, handle, recorded ? { recorded: true, duplicate: true, reviewId } : { recorded: false, reason: "step_already_done" });
  }

  server.registerTool(
    "start_review",
    {
      title: "Start review (hidden answers)",
      description:
        'Starts a review session with hidden answers: returns only the first `question` (`prompt` and `media`) and an opaque `session`, without idea titles, answers or later cards. Same planning as the classic review session: `light` pace is short with a mental answer and may end with a bridge card in deep pace; `deep` pace varies forms with a written answer. Optional `minutes` (2, 5 or 10) or `allDue: true` (started due ideas only). When nothing is due, `empty` reports `scheduled`, `nextDue` and `inbox`.',
      inputSchema: GetReviewSessionSchema,
      _meta: apps.toolMeta("review"),
      annotations: {
        title: "Start review (hidden answers)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ notebookId, limit, pace, minutes, allDue }, ctx) => {
      const plan = await planReview({ notebookId, limit, pace, minutes, allDue });
      if ("error" in plan) return plan.error;
      const { ideas, planned, failuresByIdea } = plan;
      const totals =
        planned.totalDue !== undefined
          ? { totalDue: planned.totalDue, hasMoreDue: planned.hasMoreDue, estimatedMinutes: planned.estimatedMinutes }
          : {};
      const first = planned.items[0];
      if (!first) {
        return apps.reviewResult(ctx, { pace, session: null, sessionFinished: true, question: null, ...totals, empty: await whyEmpty(store, ideas, notebookId, allDue) });
      }
      const state: ReviewSessionState = {
        v: 1,
        s: newSessionId(),
        p: pace,
        q: { pending: planned.items.map((i) => i.entry.idea.id), failures: [], answered: 0 },
        c: planned.items.map((i) => [i.entry.idea.id, i.card.id] as [string, string]),
        ...(planned.bridge ? { b: [planned.bridge.entry.idea.id, planned.bridge.card.id] as [string, string] } : {}),
        r: false,
        k: 0,
      };
      const lapses = failuresByIdea.get(first.entry.idea.id) ?? 0;
      return apps.reviewResult(
        ctx,
        {
          pace,
          session: await sessions.begin(state),
          question: questionOf(state, first.card, lapses, first.entry.state.phase === "new", false),
          progress: progressOf(state),
          ...totals,
        },
        first.entry.idea.notebookId,
      );
    },
  );

  server.registerTool(
    "reveal_answer",
    {
      title: "Reveal answer",
      description:
        "Reveals the answer to the current question of a hidden-answer review session, for after the person has tried to answer: returns `answer` and `answerMedia`, the idea `title`, its `rubric` in deep pace or when the card has no answer of its own, and the updated `session` needed to record the grade. Records nothing.",
      inputSchema: RevealAnswerSchema,
      annotations: {
        title: "Reveal answer",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ session }) => {
      const opened = await sessions.open(session);
      if (opened.kind === "invalid") return invalidSession();
      if (opened.kind === "expired") return expiredSession();
      // Ese paso ya se calificó (quizá en otra conversación): no se enseña la respuesta de la pregunta siguiente.
      if (opened.kind === "moved") return currentStep(opened.state, opened.handle, { skipped: true, reason: "step_already_done" });
      const decoded = opened.state;
      const moved = { skipped: true, reason: "step_already_done" };
      // Si la idea de la pregunta dejó de estar activa, la sesión pasa a la siguiente sin revelar nada.
      const loaded = await nextQuestion(decoded);
      // También si la tarjeta preguntada ya no existe: la persona contestó a otra pregunta.
      const changed = targetChanged(decoded, loaded.state);
      if (!loaded.question || !loaded.item || !loaded.card) {
        const next: ReviewSessionState = { ...loaded.state, r: false, k: loaded.state.k + 1 };
        if ((await sessions.save(next, opened.handle)) === null) return afterConflict(session, moved);
        return json({ session: null, sessionFinished: true, question: null, ...(loaded.removed.length ? { removedFromQueue: loaded.removed } : {}) });
      }
      if (changed) {
        // Sube `k`: un token de otro chat que estaba viendo la pregunta anterior no debe revelar ni calificar la nueva.
        const next: ReviewSessionState = { ...loaded.state, r: false, k: loaded.state.k + 1 };
        const token = await sessions.save(next, opened.handle);
        if (token === null) return afterConflict(session, moved);
        return json({
          skipped: true,
          removedFromQueue: loaded.removed,
          session: token,
          question: loaded.question,
          progress: progressOf(next),
        });
      }
      const target = currentTarget(loaded.state)!;
      const { item, card } = loaded;
      const pace = target.bridge ? "deep" : loaded.state.p;
      const includeRubric = target.bridge || pace === "deep" || card.answer === undefined;
      const token = await sessions.save({ ...loaded.state, r: true }, opened.handle);
      if (token === null) return afterConflict(session, moved);
      return json({
        session: token,
        form: card.form,
        prompt: card.prompt,
        ...(card.answer !== undefined ? { answer: card.answer } : {}),
        ...(card.answerMedia?.length ? { answerMedia: card.answerMedia } : {}),
        title: item.idea.title,
        ...(includeRubric ? { rubric: item.idea.rubric } : {}),
      });
    },
  );

  const submitGradeTool = server.registerTool(
    "submit_grade",
    {
      title: "Submit grade",
      description:
        "Records the person's own grade for the current question of a hidden-answer review session once its answer has been revealed, reschedules the idea with FSRS and returns `feedback`, the next `question` and the updated `session` (`null` with `sessionFinished: true` at the end). The review id comes from the session, so a retry of the same step never records twice. In clients that support forms the person picks the grade in a form and `grade` is not used.",
      inputSchema: SubmitGradeSchema,
      annotations: {
        title: "Submit grade",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ session, grade, failureReason, confidence }, ctx) => {
      const opened = await sessions.open(session);
      if (opened.kind === "invalid") return invalidSession();
      if (opened.kind === "expired") return expiredSession();
      if (opened.kind === "moved") return stepAlreadyGraded(opened.state, opened.handle, opened.tokenStep, grade);
      const { state, handle } = opened;
      /** Otra petición calificó este paso mientras tanto: se contesta como a un paso ya calificado. */
      const lostRace = async (chosenGrade: Grade | undefined) => {
        const reopened = await sessions.open(session);
        if (reopened.kind === "invalid") return invalidSession();
        if (reopened.kind === "expired") return expiredSession();
        return stepAlreadyGraded(reopened.state, reopened.handle, state.k, chosenGrade);
      };
      if (!state.r) {
        return fail("The answer to this question has not been revealed yet: reveal it before recording the person's grade.");
      }
      const target = currentTarget(state);
      if (!target) return fail("This review session is already finished.");
      const item = await store.getIdea(target.ideaId);
      if (!item || item.status !== "active") {
        // La idea se archivó o borró después de enseñar la respuesta: no se guarda nada y la sesión sigue.
        const loaded = await nextQuestion({ ...state, r: false, k: state.k + 1 });
        const token = await sessions.save(loaded.state, handle);
        if (token === null) return lostRace(undefined);
        return json({
          recorded: false,
          ...(loaded.removed.length > 0 ? { removedFromQueue: loaded.removed } : {}),
          session: loaded.question ? token : null,
          sessionFinished: loaded.question === null,
          question: loaded.question,
          progress: progressOf(loaded.state),
        });
      }
      const asked = await personGrade(target.ideaId, target.bridge ? 0 : sessionFailures(state, target.ideaId), ctx, item);
      if (asked.kind === "ask") return asked.request;
      if (asked.kind === "declined") {
        return json({ recorded: false, reason: "person_did_not_grade", session, progress: progressOf(state) });
      }
      const chosen = asked.kind === "answered" ? asked.value : grade ? { grade, ...(failureReason ? { failureReason } : {}) } : undefined;
      if (!chosen) return fail("grade is required: it is the person's own grade after seeing the answer.");
      const card = item.idea.cards.find((c) => c.id === target.cardId);
      const outcome = await recordReview({
        reviewId: attemptReviewId(state.s, state.k),
        ideaId: target.ideaId,
        // Siempre la tarjeta preguntada: si se quitó después de enseñarla, el almacén aún conoce su forma.
        cardId: target.cardId,
        ...(card ? { form: card.form } : {}),
        pace: target.bridge ? "deep" : state.p,
        grade: chosen.grade,
        ...(chosen.failureReason ? { failureReason: chosen.failureReason } : {}),
        ...(confidence !== undefined ? { confidence } : {}),
        ...(target.bridge
          ? { bridge: true }
          : { queue: { pending: [...state.q.pending], failures: failuresRecord(state), answered: state.q.answered } }),
      });
      if (!outcome.ok && outcome.conflict) {
        // En una sesión guardada se sabe por dónde va: se dice con qué `session` sigue.
        if (handle.mode === "stored") return lostRace(chosen.grade);
        return fail(
          "This step of the session was already recorded with another grade. Continue with the `session` returned when it was recorded, or start a new review.",
        );
      }
      if (!outcome.ok) return outcome.error;
      const v = outcome.value as {
        recorded?: boolean;
        reviewId?: string;
        duplicate?: boolean;
        nextDue?: string;
        phase?: string;
        feedback?: unknown;
        repeatGap?: number;
        removedFromQueue?: RemovedQueueIdea[];
        queue?: { pending: string[]; failures?: Record<string, number>; answered: number };
      };
      // `k` avanza también si no se guardó nada: así un id nunca sirve para dos ideas.
      let next: ReviewSessionState = { ...state, r: false, k: state.k + 1 };
      if (target.bridge) next = { ...next, b: undefined };
      else if (v.queue) next = withQueue(next, { pending: v.queue.pending, failures: v.queue.failures ?? {}, answered: v.queue.answered });
      const loaded = await nextQuestion(next);
      const token = await sessions.save(loaded.state, handle);
      if (token === null) return lostRace(chosen.grade);
      const removed = [...(v.removedFromQueue ?? []), ...loaded.removed];
      return json({
        recorded: v.recorded !== false,
        ...(v.reviewId ? { reviewId: v.reviewId } : {}),
        ...(v.duplicate ? { duplicate: true } : {}),
        ...(v.nextDue ? { nextDue: v.nextDue, phase: v.phase } : {}),
        ...(v.feedback ? { feedback: v.feedback } : {}),
        ...(v.repeatGap ? { repeatGap: v.repeatGap } : {}),
        ...(removed.length > 0 ? { removedFromQueue: removed } : {}),
        session: loaded.question ? token : null,
        sessionFinished: loaded.question === null,
        question: loaded.question,
        progress: progressOf(loaded.state),
      });
    },
  );

  if (sessions.persistent) {
    server.registerTool(
      "resume_review",
      {
        title: "Resume review",
        description:
          "Resumes the most recent unfinished review session with hidden answers, including one started in another conversation or assistant. Returns its current `question` (`prompt` and `media`), an opaque `session`, `progress` and `startedAt`, without idea titles or answers. Ideas archived since then, or reviewed elsewhere after the session started, leave it (`removedFromQueue`). Sessions expire after a day without activity; with none open, `empty` says so.",
        inputSchema: ResumeReviewSchema,
        _meta: apps.toolMeta("review"),
        annotations: {
          title: "Resume review",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (_args, ctx) => {
        // Si otra conversación avanza la sesión mientras se pone al día, se vuelve a leer.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const open = await sessions.latestOpen();
          if (!open) return json({ session: null, sessionFinished: true, question: null, empty: { reason: "no_open_session" } });
          const reconciled = await reconcileForResume(store, open.state, open.handle.mode === "stored" ? open.handle.createdAt : now().toISOString());
          const loaded = await nextQuestion(reconciled.state);
          const changed = !sameSessionState(open.state, loaded.state);
          const movedHead = changed && targetChanged(open.state, loaded.state);
          // Si cambió la pregunta actual (p. ej. se archivó o repasó fuera), sube `k` y limpia `r` para que un token
          // viejo de otra conversación no revele ni califique la pregunta nueva por error.
          // Quien reanuda no ha visto la respuesta aunque otra conversación ya la revelara: tiene que revelarla antes
          // de calificar (y la otra conversación, si sigue, la vuelve a revelar).
          const next: ReviewSessionState = changed
            ? { ...loaded.state, r: false, k: movedHead ? loaded.state.k + 1 : loaded.state.k }
            : { ...open.state, r: false };
          const token =
            changed || open.state.r ? await sessions.save(next, open.handle) : sessions.tokenFor(open.state, open.handle);
          if (token === null) continue;
          const removed = [...reconciled.removed, ...loaded.removed];
          const removedField = removed.length > 0 ? { removedFromQueue: removed } : {};
          if (!loaded.question) {
            return json({ session: null, sessionFinished: true, question: null, ...removedField, empty: { reason: "nothing_left" } });
          }
          return apps.reviewResult(
            ctx,
            {
              resumed: true,
              pace: next.p,
              startedAt: open.handle.mode === "stored" ? open.handle.createdAt : null,
              session: token,
              question: loaded.question,
              progress: progressOf(next),
              ...removedField,
            },
            loaded.item?.idea.notebookId,
          );
        }
        return fail("The review session kept changing in another conversation: try again.");
      },
    );
  }

  server.registerTool(
    "get_stats",
    {
      title: "Stats",
      description: "Summary of progress, weekly review highlights, streak (if there is a time zone in the settings), retention and calibration. Progress counts the first review per active idea, form and local day over 30 days. Weekly covers the last 7 local days with difficulty and spaced success examples. Optional practice suggestions exclude ideas due today or overdue.",
      _meta: apps.toolMeta("progress"),
      annotations: {
        title: "Stats",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const [notebooks, ideas, reviews, settings, termReviews, paused] = await Promise.all([
        store.listNotebooks(),
        listOutlines(store),
        store.listReviews(),
        store.getSettings(),
        store.vocabulary?.listTermReviewDates() ?? [],
        pausedNotebooks(store),
      ]);
      const at = now();
      const existingIdeaIds = new Set(ideas.map((i) => i.idea.id));
      const liveReviews = reviews.filter((r) => existingIdeaIds.has(r.ideaId));
      const stats = function* () {
        const retentionAnalysis = yield* retentionSteps(liveReviews, at);
        yield;
        const streakNow = settings.timeZone ? streak([...reviews, ...termReviews], at, { timeZone: settings.timeZone }) : null;
        yield;
        const measured = learningProgress(ideas, reviews, at, settings.timeZone);
        // Lo respondido cuenta, pero la práctica no se sugiere de un cuaderno en pausa.
        const suggested = paused.size
          ? learningProgress(ideas.filter((i) => !paused.has(i.idea.notebookId)), reviews, at, settings.timeZone)
          : measured;
        const progress = measured && suggested && { ...measured, practiceIdeaId: suggested.practiceIdeaId, practiceForm: suggested.practiceForm };
        yield;
        const weekly = weeklySummary(ideas, liveReviews, at, { timeZone: settings.timeZone, spacedEvents: retentionAnalysis.events });
        yield;
        return {
          notebooks: notebooks.length,
          ideas: ideas.length,
          active: ideas.filter((i) => i.status === "active").length,
          inbox: ideas.filter((i) => i.status === "inbox").length,
          cards: ideas.reduce((n, i) => n + i.idea.cards.length, 0),
          reviews: reviews.length,
          streak: streakNow,
          progress,
          weekly,
          retention: retentionAnalysis.rate,
          calibration: calibration(reviews),
        };
      };
      return json(await run(stats()));
    },
  );

  registerVocabularyTools(server, store, now);

  if (mediaHost) {
    server.registerTool(
      "save_diagram",
      {
        title: "Save SVG diagram",
        description: "Validates, sanitizes and hosts an SVG diagram (up to 32 KiB) and returns a permanent HTTPS URL for `media` or `answerMedia` on a card. The SVG needs a numeric `viewBox`. Cards are shown on a dark background, so a transparent background and clean strokes in #8FD1C7, #FFB38A, #F3EBDD or #FFE08A stay legible. Scripts, event handlers, styles and external links are rejected.",
        inputSchema: SaveDiagramSchema,
        annotations: {
          title: "Save SVG diagram",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ svg, alt }) => {
        const checked = sanitizeSvg(svg);
        if (!checked.ok) return fail(checked.error);
        try {
          const stored = await mediaHost.saveSvg({ svg: checked.svg, svgText: checked.text, alt });
          return json({
            url: stored.url,
            mimeType: stored.mimeType,
            ...(alt ? { alt } : {}),
            ...(checked.text ? { textPreview: checked.text.slice(0, 200) } : {}),
          });
        } catch (err) {
          return fail(`Could not save the diagram: ${(err as Error).message}`);
        }
      },
    );

    if (mediaHost.createUploadLink) {
      const createLink = mediaHost.createUploadLink;
      server.registerTool(
        "create_image_upload_link",
        {
          title: "Create image upload link",
          description: "Creates a short-lived, single-use page where the person can paste or drop an image from the chat or their device (a photo, or an image generated or attached in the chat). Returns `uploadUrl`, the page for the person, and `mediaUrl`, the permanent URL the image has for `media` or `answerMedia` once it is uploaded.",
          inputSchema: CreateImageUploadLinkSchema,
          annotations: {
            title: "Create image upload link",
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false,
          },
        },
        async ({ alt, side }) => {
          try {
            const created = await createLink({ alt, side });
            return json({
              uploadUrl: created.uploadUrl,
              mediaUrl: created.mediaUrl,
              expiresAt: created.expiresAt,
              instructions:
                "Share `uploadUrl` with the person so they can paste or drop the image before it expires. Wait until they confirm it is uploaded before attaching `mediaUrl` to a card.",
            });
          } catch (err) {
            return fail(`Could not create an upload link: ${(err as Error).message}`);
          }
        },
      );
    }
  }

  apps.registerAppTools({ submitGrade: submitGradeTool, acceptIdeas: acceptIdeasTool, archiveIdeas: archiveIdeasTool });

  return server;
}
