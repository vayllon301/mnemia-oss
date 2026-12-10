import { randomUUID } from "node:crypto";
import { McpServer, ProtocolError, ProtocolErrorCode, type ServerExtension } from "@modelcontextprotocol/server";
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
  MAX_MEDIA_PER_CARD,
  Media,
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
import {
  ALLOWED_IMAGE_MIMES,
  MCP_FILES_EXTENSION_ID,
  sanitizeSvg,
  searchWikimediaImages,
  type MediaHost,
  type MediaUploadFileMeta,
} from "./media.js";
import { FORMS_NEEDING_ANSWER, mediaSpoilerWarnings, proposalWarnings } from "./proposal.js";
import { matchesExpectedUpdatedAt, nextUpdatedAt, type Store, type StoredIdea, type StoreReviewInput } from "./store.js";

export const SERVER_NAME = "mnemia";
/** La misma versión que `package.json` (lo comprueba una prueba). */
export const SERVER_VERSION = "0.7.0";

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const fail = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });

const unknownNotebook = (id: string) =>
  fail(`Notebook ${id} does not exist. Pass its id, not its title: use list_notebooks or create_notebook.`);

// Todo lo que lee la IA va en inglés, sea cual sea el idioma de la persona. Por eso dice en qué idioma hablarle y
// en cuál escribir lo que se guarda: sin ello, la IA tiende a escribir en el de las instrucciones.
/** Guía para que la IA saque buenas ideas de la conversación. */
export const EXTRACT_IDEAS_GUIDE = `Turn what was learned in this conversation into Mnemia ideas.
Follow "Make It Stick": people learn by recalling an idea, not by recognizing it.

Language
- This guide is in English, but it does not set the language you use. Talk to the person in their own language.
- Write everything you save (titles, rubrics, explanations, topics and cards) in the language of the notebook:
  its "language" in list_notebooks or, if the ideas it already has are in another language, the language of those ideas. For a new
  notebook, use the language of the conversation and pass its code to create_notebook.

What to propose
- Few and good: what the person did not know, found hard to understand or said they want to remember. Between 3 and
  10 per conversation is normal. Leave out trivial things, what they already knew and facts people look up (isolated
  figures, catalogs). Say what you left out; if the person asks for more, add it.
- An idea is ONE thing. If answering it means enumerating (types, steps, advantages), do not make a "list the N"
  card: make one idea for each item worth remembering, or one about the criterion that organizes them, and link
  them.
- Do not create duplicates: check list_ideas first.

Each idea
- "title": the idea as a complete statement in one sentence ("X does Y because Z"), not a label ("Types of X").
- "rubric": 1 to 3 points that a correct answer must have. If it needs more, it is several ideas.
- "explanation": the reason behind the idea with a concrete example, in a few sentences.
- "topics": 1 to 3 topics, so that reviews can interleave them.
- "excerpt": the sentence in the conversation that the idea comes from, as it was written.

Each card ("cards")
- Put first a card in the "recall" form whose answer is the idea in the title. Add another, in a different form,
  only if it contributes something: "explain" (explain the reason), "apply" (use it in a concrete case with data,
  other than the example in the explanation), "connect" (relate it to another idea) or "tell" (tell the whole idea).
- The question makes sense on its own, without the conversation in view, has a single correct answer and does not
  give it away in its wording. A case or a "why" is better than "define X".
- "answer": the answer to THAT question, in one or two sentences. It is required in "recall" and "apply"; in the
  other forms, include it if the rubric does not answer that question. Everything the question asks for is in the
  answer, and the answer contains nothing that the question does not ask for.
- "media" and "answerMedia" (optional): attach images or diagrams ONLY when the visual is part of the question or
  clarifies a structure, mechanism or visual identification (never decorative filler). "media" is shown WITH the
  question and must NEVER contain text, labels or alt descriptions that give away the answer; "answerMedia" is shown
  ONLY after the person answers. For diagrams, make an unlabeled SVG for "media" and a labeled SVG for "answerMedia",
  or put an explanatory diagram in "answerMedia" only. When media tools are available: use save_diagram for SVGs
  (transparent background, required viewBox, clean strokes in #8FD1C7, #FFB38A, #F3EBDD and #FFE08A); use
  search_reference_images + import_image_url for real open-license photos (keep attribution and license); use
  upload_image, import_chat_image or create_image_upload_link for images generated or attached in the chat.

Example
- Bad: title "Types of hazards in a pipelined processor"; card "List and define the three types".
- Good: title "There is a data hazard when an instruction needs a result that an earlier one has not written yet";
  "recall": "What has to happen between two instructions for there to be a data hazard?", with its answer;
  "apply": "add x1,x2,x3 and then sub x4,x1,x5, without forwarding: which hazard is there, and why?", with its
  answer.

How to save them
- "conversationTitle" (in add_ideas): a short title for the conversation, 2 to 6 words in the person's language (for
  example "Photosynthesis and respiration"). The inbox groups ideas by conversation with it: use the same title in
  every add_ideas call of the same conversation.
- Save each idea in the notebook for its subject (list_notebooks); if none fits, suggest creating one.
Show the ideas to the person before saving them with add_ideas. add_ideas checks the proposal: if it returns
warnings, it has saved nothing; fix what they point out and call it again. Ideas go to the inbox for the person to
accept (accept_ideas) or archive (archive_ideas), and their first review is from the next day on.
Then link them with link_ideas only when one is needed to understand another ("prerequisite") or when two are easily
confused ("contrast"); use "related" sparingly. A pair is either contrast or related, not both.`;

/** Lo que la IA lee al conectarse, antes de ver ninguna herramienta. */
export const SERVER_INSTRUCTIONS = `Mnemia stores the ideas a person wants to remember and asks about them with spaced repetition.
- Language: these instructions and the tools are in English, but that does not set the language you use. Always talk
  to the person in their own language. Write ideas and cards in the language of the notebook (its "language" in
  list_notebooks or, if the ideas it already has are in another language, the language of those ideas) and, for a new notebook, in the
  language of the conversation.
- Propose ideas: when the person asks for it, or at the end of a conversation in which they learned something, offer
  to save what is worth keeping. Follow the guide in add_ideas: few ideas, one thing per idea and every card with
  its answer. Always show them the proposal before saving it; nothing becomes active until they accept it.
- Improve existing ideas: read them in full with get_ideas and correct them with update_idea, following the same
  guide. Show the person the change before saving it. The idea keeps its progress.
- Review: get_review_session and record_review. Show only the question, wait for their answer and then show the
  correct one. The person decides the grade.
- Notebooks and ideas are referred to by id: start with list_notebooks.`;

export interface MnemiaServerOptions {
  /** Reloj inyectable para pruebas. */
  now?: () => Date;
  /** Optional media storage adapter (R2/S3 or cloud API); omitted in offline local stdio mode. */
  media?: MediaHost;
}

// Mismas reglas que el formato: lo que entra por aquí tiene que poder exportarse después.
// Una unión, y no una comprobación aparte, para que el esquema que ve la IA diga cuándo hace falta `answer`.
const ANSWER_HELP = "Answer to this question, in one or two sentences";
const PromptMediaInput = z
  .array(Media)
  .max(MAX_MEDIA_PER_CARD)
  .describe("Question-side HTTPS images or diagrams shown before reveal; must never reveal the answer");
const AnswerMediaInput = z
  .array(Media)
  .max(MAX_MEDIA_PER_CARD)
  .describe("Answer-side HTTPS images or diagrams shown only after the person answers (e.g. labeled diagram)");
const CardNeedingAnswer = Card.pick({ prompt: true }).extend({
  form: Form.extract(FORMS_NEEDING_ANSWER),
  answer: Card.shape.answer.unwrap().describe(`${ANSWER_HELP}. Required in this form`),
  media: PromptMediaInput.optional(),
  answerMedia: AnswerMediaInput.optional(),
});
const CardOtherForm = Card.pick({ prompt: true }).extend({
  form: Form.exclude(FORMS_NEEDING_ANSWER),
  answer: Card.shape.answer.describe(`${ANSWER_HELP}. Include it if the idea's rubric does not answer this question`),
  media: PromptMediaInput.optional(),
  answerMedia: AnswerMediaInput.optional(),
});
const CardInput = z.union(
  [CardNeedingAnswer.extend({ form: Form.extract(FORMS_NEEDING_ANSWER).default("recall") }), CardOtherForm],
  {
    error:
      'Invalid card: it needs a "prompt" with text, a known form and, if that is "recall" (the default form) or "apply", its answer in "answer"',
  },
);

// Al editar, una tarjeta que solo trae su `id` se queda como está (también las que no tienen respuesta
// propia, que se crean así en la app). La que trae texto dice su forma, que en una tarjeta que ya existe
// no cambia, y sustituye a la guardada.
const CardKeptId = Id.optional().describe(
  "Id of the existing card (from get_ideas) to keep it with this text; without it, a new card is created",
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
      id: Id.describe("Id of a card of the idea that stays as it is"),
      form: Absent,
      prompt: Absent,
      answer: Absent,
      media: PromptMediaInput.optional(),
      answerMedia: AnswerMediaInput.optional(),
    }),
    CardNeedingAnswer.extend({ id: CardKeptId }).strict(),
    CardOtherForm.extend({ id: CardKeptId }).strict(),
  ],
  {
    error:
      'Invalid card: either just its "id" to leave it as it is, or a "prompt" with text, its form in "form" and, if that is "recall" or "apply", its answer in "answer"',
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
    `Nothing was saved. Fix the proposal and call ${tool} again:\n` +
      warnings.map((w) => `- ${w}`).join("\n") +
      "\nIf a warning that does not apply remains after fixing it, repeat the call with `warningsReviewed: true`.",
  );

const WarningsReviewed = z
  .boolean()
  .default(false)
  .describe(
    "Set it to true only when retrying, after fixing what the warnings of the previous call pointed out: it saves the proposal even if a warning that does not apply remains",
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

const TimeZoneInput = z.string().refine(isValidTimeZone, "Invalid IANA time zone");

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
    card: {
      id: card.id,
      form: card.form,
      prompt: card.prompt,
      answer: card.answer,
      media: card.media,
      ...(card.answerMedia?.length ? { answerMedia: card.answerMedia } : {}),
    },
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

// Loose runtime schema for ChatGPT `openai/fileParams`: tolerates extra keys or null optional fields,
// while `tools/list` middleware advertises OpenAI's exact four-field strict schema for Scan Tools.
const OpenAIFileRuntimeSchema = z.object({
  download_url: z.string().min(1),
  file_id: z.string().min(1),
  mime_type: z.string().nullish(),
  file_name: z.string().nullish(),
});

const OPENAI_FILE_JSON_SCHEMA = {
  type: "object",
  description: "Image file passed by the chat host",
  properties: {
    download_url: { type: "string" },
    file_id: { type: "string" },
    mime_type: { type: "string" },
    file_name: { type: "string" },
  },
  required: ["download_url", "file_id"],
  additionalProperties: false,
};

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

async function missingHostedUrls(mediaHost: MediaHost | undefined, urls: readonly string[]): Promise<string[]> {
  if (!mediaHost?.verifyOwnedUrls || urls.length === 0) return [];
  return await mediaHost.verifyOwnedUrls(urls);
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
            inputSchema: z.object({
              file: UploadFileRuntimeSchema.omit({ data: true }).describe(`Image file up to ${maxMb} MiB`),
              alt: z.string().trim().max(400).optional().describe("Short accessible alt text for the image"),
            }),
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

      // Emits the exact literal `x-mcp-file` JSON Schema expected by Claude and marks cacheScope private when account-gated.
      ctx.use("tools/list", async (request, context, next) => {
        const result = (await next(request, context)) as { tools?: Record<string, unknown>[] } & Record<string, unknown>;
        if (!Array.isArray(result.tools)) return result;
        const tools = result.tools.map((tool) => {
          if (tool.name !== "upload_image") return tool;
          return {
            ...tool,
            inputSchema: {
              type: "object",
              properties: {
                file: {
                  type: "object",
                  description: `An image (PNG, JPEG, WebP, GIF or SVG) of up to ${maxMb} MiB.`,
                  "x-mcp-file": {
                    accept: [...ALLOWED_IMAGE_MIMES],
                    maxSize: fileUpload.maxSizeBytes,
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
            },
          };
        });
        return {
          ...result,
          tools,
          ...(fileUpload.privateToolList ? { cacheScope: "private" as const } : {}),
        };
      });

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
          const parsed = z
            .object({
              file: UploadFileRuntimeSchema,
              alt: z.string().trim().max(400).optional(),
            })
            .safeParse(rawArgs);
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
  const mediaHost = opts.media;
  const scheduler = createScheduler();
  const extensions: ServerExtension[] = mediaHost?.fileUpload ? [createFilesExtension(mediaHost.fileUpload)] : [];
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions: SERVER_INSTRUCTIONS,
      ...(extensions.length > 0 ? { extensions } : {}),
    },
  );

  if (mediaHost) {
    // Rewrites `import_chat_image`'s listed schema to OpenAI's exact four-field `openai/fileParams` shape.
    server.server.use("tools/list", async (request, context, next) => {
      const result = (await next(request, context)) as { tools?: Record<string, unknown>[] } & Record<string, unknown>;
      if (!Array.isArray(result.tools)) return result;
      return {
        ...result,
        tools: result.tools.map((tool) => {
          if (tool.name !== "import_chat_image") return tool;
          const schema = tool.inputSchema as { properties?: Record<string, unknown> } | undefined;
          if (!schema?.properties) return tool;
          return {
            ...tool,
            inputSchema: {
              ...schema,
              properties: { ...schema.properties, image: OPENAI_FILE_JSON_SCHEMA },
            },
          };
        }),
      };
    });
  }

  server.registerPrompt(
    "extract_ideas",
    { title: "Extract ideas from the conversation", description: "Guide to turn the conversation into ideas to review" },
    () => ({ messages: [{ role: "user", content: { type: "text", text: EXTRACT_IDEAS_GUIDE } }] }),
  );

  server.registerTool(
    "create_notebook",
    {
      title: "Create notebook",
      description:
        "Creates a notebook: the container for the person's ideas. It can cover several topics. " +
        "Write its title and description in the language the person is learning in, and pass that language in `language`.",
      inputSchema: {
        title: Notebook.shape.title,
        description: z.string().optional(),
        language: z
          .string()
          .trim()
          .min(1)
          .describe(
            'BCP 47 code of the language the person is learning in (the language of the conversation, not of these instructions), for example "en", "es", "pt-BR", "fr" or "de". The ideas in the notebook are written in it',
          ),
      },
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
      description: "Lists the notebooks with the language their ideas are written in (`language`), how many active ideas they have, how many are due today and how many are waiting in the inbox.",
      inputSchema: {},
      annotations: {
        title: "List notebooks",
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
          return { id: n.id, title: n.title, language: n.language, ideas: active.length, due, new: fresh, inbox };
        }),
      );
    },
  );

  server.registerTool(
    "list_ideas",
    {
      title: "List ideas",
      description:
        "Lists the saved ideas (without the questions), to avoid duplicates and to link them. It can be filtered by notebook, topic and status.",
      inputSchema: { notebookId: Id.optional(), topic: Topic.optional(), status: IdeaStatus.optional() },
      annotations: {
        title: "List ideas",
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
      title: "View full ideas",
      description:
        "Returns full ideas by id (list_ideas gives the ids): rubric, explanation, cards with their id and answer, links, " +
        "status and version (`updatedAt`, or `null` if it has not been edited yet). Use it to check them and correct them " +
        "with update_idea. Do not use it for reviews: it shows the answers.",
      inputSchema: { ideaIds: z.array(Id).min(1).max(50) },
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
      title: "Add ideas",
      description: `Saves ideas in the inbox of a notebook, each with its cards. ${EXTRACT_IDEAS_GUIDE}`,
      inputSchema: {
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
      const missingUrls = await missingHostedUrls(mediaHost, allUrls);
      if (missingUrls.length > 0) {
        return fail(
          `These Mnemia media URLs have not been uploaded yet or do not exist: ${missingUrls.join(", ")}. ` +
            "Upload the image first (or wait for the person to complete the upload link) before saving the idea.",
        );
      }
      const svgTextByUrl = warningsReviewed ? undefined : await resolveSvgTexts(mediaHost, promptUrls);
      const warnings = warningsReviewed ? [] : proposalWarnings(ideas, { svgTextByUrl });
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
        if (err instanceof Error && err.message === `Notebook ${notebookId} does not exist`) {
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
      title: "View inbox",
      description:
        "Shows the ideas waiting in the inbox in order of arrival, with their rubric, cards and version (`updatedAt`, or `null` if it has not been edited yet), so that the person decides which to accept (accept_ideas) and which to archive (archive_ideas). Pass those versions in `expectedUpdatedAt` when accepting or archiving, so that a proposal changed in another session is not activated or archived unseen.",
      inputSchema: { notebookId: Id.optional() },
      annotations: {
        title: "View inbox",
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
      title: "Accept ideas from the inbox",
      description:
        "Accepts ideas from the inbox so that they become active and enter future review sessions. Call it only after the person has seen and approved them. Pass `expectedUpdatedAt` with a map from each id in `ideaIds` to the `updatedAt` seen in `list_inbox` (`null` if it had none): if one changed in another session, it is not accepted and comes back in `stale`, to be shown again before accepting it.",
      inputSchema: {
        ideaIds: z.array(Id).min(1).max(100),
        expectedUpdatedAt: ExpectedUpdatedAtMap.optional().describe(
          "Optional map `id -> updatedAt | null` with the version seen in list_inbox (if passed, it must cover every id in ideaIds)",
        ),
      },
      annotations: {
        title: "Accept ideas from the inbox",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ ideaIds, expectedUpdatedAt }) => {
      const missing = missingExpectedVersions(ideaIds, expectedUpdatedAt);
      if (missing.length > 0) {
        return fail(`expectedUpdatedAt is missing for these ideas: ${missing.join(", ")}.`);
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
      title: "Archive ideas",
      description:
        "Archives ideas (from the inbox or active) so that they do not enter sessions. They keep their history if they already had reviews. Call it only after the person has asked for it or confirmed it. When archiving proposals seen in `list_inbox`, pass `expectedUpdatedAt` (with the `updatedAt` seen, or `null` if it had none) and `expectedStatus: \"inbox\"`: if the content of one changed or it already left the inbox in another session, it is not archived and comes back in `stale`.",
      inputSchema: {
        ideaIds: z.array(Id).min(1).max(100),
        expectedUpdatedAt: ExpectedUpdatedAtMap.optional().describe(
          "Optional map `id -> updatedAt | null` with the version seen (if passed, it must cover every id in ideaIds)",
        ),
        expectedStatus: ArchivedFrom.optional().describe(
          'Status expected before archiving ("inbox" or "active"); an idea that already has another status comes back in `stale` without being archived',
        ),
      },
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
      description:
        "Restores archived ideas, returning each one to the status it was archived from (`active` if it had already been accepted, `inbox` if it was archived from the inbox). Returns `restored` and `status`, which says where each idea went back to. Call it only after the person has asked for it or confirmed it.",
      inputSchema: { ideaIds: z.array(Id).min(1).max(100) },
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
        "Returns the person's current settings: IANA time zone (`timeZone`, needed for the streak and for the first review on the next day) and light session size (`sessionSize`).",
      inputSchema: {},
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
      inputSchema: {
        timeZone: TimeZoneInput.nullable().optional().describe('IANA time zone (e.g. "Europe/Madrid") or null'),
        sessionSize: z.number().int().min(1).max(100).optional().describe("Ideas per light session (1 to 100)"),
      },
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
      description:
        `Adds more ways of asking about an existing idea (at most ${MAX_CARDS_PER_IDEA} cards per idea in total). It does not change its progress: what is scheduled is still the idea. ` +
        'Each question makes sense on its own and has a single correct answer; "recall" and "apply" carry their `answer`. ' +
        'Never put images that reveal the answer in `media`: use `answerMedia` for post-reveal visuals. Write the cards in the language of the idea.',
      inputSchema: {
        ideaId: Id,
        cards: z.array(CardInput).min(1).max(MAX_CARDS_PER_IDEA),
        warningsReviewed: WarningsReviewed,
      },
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
      const missingUrls = await missingHostedUrls(mediaHost, allUrls);
      if (missingUrls.length > 0) {
        return fail(
          `These Mnemia media URLs have not been uploaded yet or do not exist: ${missingUrls.join(", ")}. ` +
            "Upload the image first before adding cards.",
        );
      }
      if (!warningsReviewed && promptUrls.length > 0) {
        const svgTextByUrl = await resolveSvgTexts(mediaHost, promptUrls);
        const warnings = mediaSpoilerWarnings(`Idea ${ideaId}`, cards, svgTextByUrl);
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
      description:
        "Corrects an existing idea: its title, rubric, explanation, topics or cards. Whatever you do not pass stays as it " +
        "is, and the idea keeps its progress and its links. Read it first with get_ideas, follow the guide in add_ideas, " +
        "keep the language the idea is written in unless the person asks to change it, show the person how it was and how " +
        "it will be, and call this only once they approve it. Always pass the version you read in `expectedUpdatedAt`: if " +
        "the idea changed in the meantime, nothing is saved; read it again and show the change again. `cards` replaces the " +
        "whole list: a card with only its `id` stays as it is; one with its `id` and text is kept with that text (which " +
        "replaces it entirely: repeat its `answer` if it had one and you want to keep it); cards without an `id` are created " +
        "and missing ones are retired. If an idea combines several things, leave just one in it and propose the others with " +
        "add_ideas. It checks the result just like add_ideas: if it returns warnings, it has saved nothing.",
      inputSchema: {
        ideaId: Id,
        title: z.string().min(1).optional(),
        rubric: z.array(z.string().min(1)).min(1).max(MAX_RUBRIC_POINTS).optional(),
        explanation: z.string().nullable().optional().describe("The reason behind the idea; null removes it"),
        topics: z.array(Topic).max(MAX_TOPICS).optional(),
        cards: z.array(CardEditInput).min(1).max(MAX_CARDS_PER_IDEA).optional(),
        expectedUpdatedAt: Timestamp.nullable()
          .optional()
          .describe(
            "Version of the idea seen in get_ideas (`updatedAt`, or null if it had none): if the idea changed afterwards, nothing is saved. Required when changing the cards",
          ),
        warningsReviewed: WarningsReviewed,
      },
      annotations: {
        title: "Correct an idea",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ ideaId, title, rubric, explanation, topics, cards, expectedUpdatedAt, warningsReviewed }) => {
      if ([title, rubric, explanation, topics, cards].every((field) => field === undefined)) {
        return fail("There is nothing to change: pass title, rubric, explanation, topics or cards.");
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
        const missingUrls = await missingHostedUrls(mediaHost, allUrls);
        if (missingUrls.length > 0) {
          return fail(
            `These Mnemia media URLs have not been uploaded yet or do not exist: ${missingUrls.join(", ")}. ` +
              "Upload the image first before saving the idea.",
          );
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
                ? { form: input.form, prompt: input.prompt, ...(input.answer !== undefined ? { answer: input.answer } : {}) }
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
      inputSchema: {
        links: z
          .array(
            z.object({
              from: Id.describe("Id of the idea that has the link. In a prerequisite, the one that NEEDS the other"),
              to: Id.describe("Id of the linked idea. In a prerequisite, the one to know FIRST"),
              type: LinkType,
            }),
          )
          .min(1)
          .max(100),
      },
      annotations: {
        title: "Link ideas",
        readOnlyHint: false,
        destructiveHint: false,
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
      description:
        "Removes links between ideas, with the same `from`, `to` and `type` they were created with in link_ideas (get_ideas " +
        'or list_ideas give them). "contrast" and "related" are removed from both ideas. Call it only after the person has ' +
        "asked for it or confirmed it.",
      inputSchema: {
        links: z
          .array(
            z.object({
              from: Id.describe("Id of the idea that has the link. In a prerequisite, the one that NEEDS the other"),
              to: Id.describe("Id of the linked idea"),
              type: LinkType,
            }),
          )
          .min(1)
          .max(100),
      },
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

  server.registerTool(
    "get_review_session",
    {
      title: "Review session",
      description:
        "Returns the active ideas that are due now, ordered by probability of recall and interleaved by topic, " +
        "each with its card, the initial session queue (`queue`) and (in `light` pace) an optional bridge card (`bridge`) " +
        "kept out of `items` and `queue`, only for ideas settled in recall that became due after the account's last review " +
        "(if the person accepts it, call record_review with `pace: \"deep\"`, `bridge: true` and no `queue`: it is a single review and the session " +
        "ends once it is saved, also with `again`; if they review other ideas and skip it, " +
        "it stays due, is not kept as a bridge again and will move to `items` in the `recall` form when its turn comes by probability of recall). " +
        "Show only the question (and `card.media`, if any), let the person answer (and, if you like, state their confidence from 0 to 1) before " +
        "showing the answer (and `card.answerMedia`, if any — NEVER show `card.answerMedia` before they answer), and then call record_review with ideaId, card.id, pace and the queue (`queue`). " +
        "Talk to the person in their own language, and ask each question in the language of its card. " +
        "The queue is reconciled at every step with the ideas that are still active: if one was archived or deleted mid-session, it leaves on its own and the response says which one and why. " +
        "Follow the `feedback` from record_review (repeat what was missed, show the explanation or ask for the reason). " +
        "`light` pace: recall, a mental answer and a few minutes (limit: the lower of `limit` and `sessionSize` in the settings). " +
        "`deep` pace: the form of the question changes and you ask for a written answer (50 ideas by default, 100 at most); " +
        "you can create a new question about the idea yourself and compare the answer with its rubric. " +
        "If nothing is due, `items` is empty and `empty` says why: active ideas waiting for their date (`scheduled`), " +
        "when the first one is due (`nextDue`) and ideas in the inbox not accepted yet (`inbox`). Tell the person.",
      inputSchema: {
        notebookId: Id.optional(),
        limit: z.number().int().min(1).max(100).optional(),
        pace: Pace.default("light"),
      },
      annotations: {
        title: "Review session",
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
      title: "Record review",
      description:
        "Records how the person did with an active idea and reschedules it with FSRS. The person decides the grade. " +
        "An idea that is in the inbox, archived or deleted does not accept reviews. " +
        "Takes an optional `reviewId` for retries: it must be an identifier unique to each review (for example a UUID), never a counter such as r1 or r2. " +
        "Repeating the same review (same `reviewId`, same idea, same card or form and same grade) saves nothing and returns `duplicate: true` with the original `reviewedAt`; " +
        "the `feedback` in that response is computed from the state of the idea at that moment and the `bridge` passed in the call. " +
        "If the `reviewId` was already used for a different review, it fails and you have to use a new one. An earlier failure (for example, an idea in the inbox, archived or too early) does not stay blocked if its status changes later or its date arrives. " +
        "If you pass `queue`, it is first reconciled with the ideas that are still active (removing those archived, deleted or returned to the inbox and reporting them in `removedFromQueue`), its head must match `ideaId`, and the updated queue and the next idea are returned. " +
        "When the answer is to the bridge card offered at the end of a light session, pass `bridge: true` (and `pace: \"deep\"` or no `pace`, never `pace: \"light\"`, and no `queue`): it is a single review, `repeatInSession` is always `false` and the session ends (`sessionFinished: true`), also with `again`. " +
        "Returns `feedback` to guide what comes next: if `showExplanation` is true, show the explanation; if `repeatInSession` " +
        "is true, ask about the idea again later in this session (with about 3 ideas in between) until they get it right; if `askWhy` " +
        "is true, ask the person to explain the reason.",
      inputSchema: {
        reviewId: Id.optional().describe("Id unique to each review (for example a UUID, never a counter such as r1/r2) for idempotent retries"),
        ideaId: Id,
        cardId: Id.optional().describe("Card used to ask the question; leave it out if you created the question yourself"),
        form: Form.optional().describe("Form the question was asked in; required if no saved card was used"),
        pace: Pace.optional().describe("Pace of the session the question was asked in"),
        grade: Grade.describe("The person's own grade. again: did not know it; hard: with effort; good: well; easy: without thinking"),
        confidence: z.number().min(0).max(1).optional().describe("Confidence stated before seeing the answer, from 0 to 1"),
        queue: QueueInput.optional().describe("Session queue returned by get_review_session or by the previous review"),
        bridge: z
          .boolean()
          .optional()
          .describe("Marks this review as the answer to the bridge card of a light session (a single review; it ends the session, also with again)"),
      },
      annotations: {
        title: "Record review",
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
          'The bridge card always uses the deep pace: pass `pace: "deep"` or leave `pace` out (not `pace: "light"`).',
        );
      }
      if (isBridge && queue !== undefined && !isFinished(queue)) {
        return fail(
          "The bridge card goes at the end of the session and outside the queue: leave `queue` out or finish the pending ideas first.",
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
        return fail(
          `The reviewId ${review.id} was already used for another review (idea ${outcome.existingIdeaId}, ${outcome.existingReviewedAt}): use a new, unique reviewId (for example a UUID).`,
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
      title: "Stats",
      description: "Summary of progress, streak (if there is a time zone in the settings), retention and calibration.",
      inputSchema: {},
      annotations: {
        title: "Stats",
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

  if (mediaHost) {
    server.registerTool(
      "search_reference_images",
      {
        title: "Search reference photos",
        description:
          "Searches Wikimedia Commons for real open-license photos and illustrations (art, anatomy, geography, biology, architecture, history). " +
          "Returns verified URLs with attribution and license so you never guess image URLs from memory. " +
          "Import the chosen result with import_image_url so it is hosted permanently before attaching it to a card.",
        inputSchema: {
          query: z.string().trim().min(1).max(200).describe("Search query (English terms usually return the best coverage on Wikimedia Commons)"),
          limit: z.number().int().min(1).max(10).default(5).describe("Maximum results to return (1 to 10)"),
        },
        annotations: {
          title: "Search reference photos",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ query, limit }) => {
        try {
          const search = mediaHost.searchReferenceImages ?? ((q: string, n: number) => searchWikimediaImages(q, n));
          const results = await search(query, limit);
          return json({ query, results });
        } catch (err) {
          return fail(`Could not search reference images: ${(err as Error).message}`);
        }
      },
    );

    server.registerTool(
      "save_diagram",
      {
        title: "Save SVG diagram",
        description:
          "Validates, sanitizes and hosts an SVG diagram (up to 32 KiB) and returns a permanent HTTPS URL for `media` or `answerMedia` on a card. " +
          "The SVG must have a numeric `viewBox`, transparent background and clean strokes legible on a dark background (#8FD1C7, #FFB38A, #F3EBDD, #FFE08A). " +
          "Scripts, event handlers, styles and external links are rejected. For question diagrams (`media`), omit labels that give away the answer and create a second labeled SVG for `answerMedia`.",
        inputSchema: {
          svg: z.string().min(1).describe('Complete SVG markup starting with <svg viewBox="...">'),
          alt: z.string().trim().max(400).optional().describe("Short accessible description of the diagram"),
        },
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

    server.registerTool(
      "import_image_url",
      {
        title: "Import image from URL",
        description:
          "Downloads a public HTTPS image (for example, one picked from search_reference_images), checks its bytes and dimensions, and hosts it permanently in Mnemia. " +
          "Returns the permanent URL ready for `media` or `answerMedia` along with its attribution and license.",
        inputSchema: {
          url: z.url({ protocol: /^https$/ }).describe("Direct HTTPS URL of the image (PNG, JPEG, WebP, GIF or SVG)"),
          alt: z.string().trim().max(400).optional().describe("Short accessible alt text"),
          attribution: z.string().trim().min(1).max(300).optional().describe("Author or source credit"),
          license: z.string().trim().min(1).max(100).optional().describe("Open license (e.g. CC-BY-SA-4.0 or Public domain)"),
        },
        annotations: {
          title: "Import image from URL",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ url, alt, attribution, license }) => {
        try {
          const stored = await mediaHost.importFromUrl({ url, alt, attribution, license, source: "url" });
          return json({
            url: stored.url,
            mimeType: stored.mimeType,
            ...(alt ? { alt } : {}),
            ...(stored.attribution ?? attribution ? { attribution: stored.attribution ?? attribution } : {}),
            ...(stored.license ?? license ? { license: stored.license ?? license } : {}),
          });
        } catch (err) {
          return fail(`Could not import the image: ${(err as Error).message}`);
        }
      },
    );

    server.registerTool(
      "import_chat_image",
      {
        title: "Import chat image",
        description:
          "Imports an image generated or attached in the conversation (on hosts that pass file references to connectors, such as ChatGPT) " +
          "and hosts it permanently in Mnemia, returning a permanent HTTPS URL ready for `media` or `answerMedia`.",
        inputSchema: z.object({
          image: OpenAIFileRuntimeSchema.describe("Image file passed by the chat host"),
          alt: z.string().trim().max(400).optional().describe("Short accessible alt text"),
        }),
        annotations: {
          title: "Import chat image",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
        _meta: {
          "openai/fileParams": ["image"],
        },
      },
      async ({ image, alt }) => {
        if (!image.download_url.startsWith("https://")) {
          return fail("The host did not provide a downloadable HTTPS URL for the image. Retry once or use create_image_upload_link.");
        }
        try {
          const stored = await mediaHost.importFromUrl({ url: image.download_url, alt, source: "chatgpt_file" });
          return json({
            url: stored.url,
            mimeType: stored.mimeType,
            ...(alt ? { alt } : {}),
          });
        } catch (err) {
          // Never repeat `download_url`, which carries temporary bearer credentials.
          return fail(`Could not import the chat image: ${(err as Error).message}`);
        }
      },
    );

    if (mediaHost.createUploadLink) {
      const createLink = mediaHost.createUploadLink;
      server.registerTool(
        "create_image_upload_link",
        {
          title: "Create image upload link",
          description:
            "Creates a short-lived single-use link where the person can paste or drop an image from the chat or their device " +
            "(useful on hosts without binary MCP file uploads, such as the Gemini web app). " +
            "Returns `uploadUrl` (share it with the person to upload the image) and `mediaUrl` (the permanent URL to use in `media` or `answerMedia` once they confirm the upload).",
          inputSchema: {
            alt: z.string().trim().max(400).optional().describe("Intended accessible alt text for the image"),
            side: z.enum(["prompt", "answer"]).optional().describe('Which side of the card the image is for ("prompt" or "answer")'),
          },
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

  return server;
}
