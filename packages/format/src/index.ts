/**
 * @mnemia/format — formato abierto de Mnemia.
 *
 * Es la "lingua franca" entre el servidor MCP, el backend, las apps y las
 * colecciones publicadas. Cualquiera debe poder leer y escribir datos de
 * Mnemia sin depender de nuestro código.
 *
 * Las fechas van siempre en UTC con `Z` (ISO 8601), sin desplazamiento horario
 * y con milisegundos como mucho.
 *
 * Vocabulario (código → producto): Notebook → cuaderno, Idea → idea,
 * Card → tarjeta, Form → forma, rubric → rúbrica, topics → temas,
 * Link → enlace, Review → repaso, Grade → calificación, Pace → ritmo,
 * Collection → colección.
 *
 * Los mensajes de validación van en inglés, como los de Zod: son para quien
 * programa. Las apps dicen los suyos en el idioma de la persona.
 */
import { z } from "zod";

/** Versión del formato. Súbela solo con cambios incompatibles. */
export const FORMAT_VERSION = 2 as const;

/**
 * Máximo de tarjetas guardadas por idea (mismo límite al crear, importar y editar).
 *
 * Nota de compatibilidad (`version: 2`): fijar este tope en 50 es un cambio
 * incompatible para archivos `version: 2` preexistentes que contuvieran alguna
 * idea con más de 50 tarjetas. Para recuperar una colección así, divide cada
 * idea afectada en dos o más ideas de como mucho 50 tarjetas (enlazándolas con
 * `related` o `contrast` si conviene) antes de validarla o importarla.
 */
export const MAX_CARDS_PER_IDEA = 50;

/** Longitud máxima (en unidades UTF-16) de cualquier identificador del formato. */
export const MAX_ID_LENGTH = 200;

/**
 * Comprueba que una cadena es texto Unicode bien formado (sin sustitutos UTF-16
 * sueltos como `\uD800` o `\uDFFF`), para que el mismo identificador nunca se
 * normalice ni colisione al pasar por UTF-8 (p. ej. SQLite sustituye sustitutos
 * sueltos por U+FFFD).
 */
export function isWellFormedUnicode(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/**
 * Comprueba que una cadena no contiene caracteres de control ASCII
 * (U+0000–U+001F ni U+007F), que rompen nombres de ruta o se truncan en NUL
 * al cruzar fronteras C (p. ej. SQLite en Node 22.13).
 */
export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export const Id = z
  .string()
  .min(1)
  .max(MAX_ID_LENGTH)
  .refine(
    (value) => isWellFormedUnicode(value) && !hasControlChars(value),
    "The id must be well-formed Unicode text without lone surrogates or control characters",
  );

/**
 * Fecha y hora en UTC. No admite más precisión que milisegundos: es lo que se
 * guarda, y dos repasos que solo difieran por debajo se ordenarían mal.
 */
export const Timestamp = z.iso
  .datetime()
  .refine((s) => !/\.\d{4,}/.test(s), "Timestamps allow millisecond precision at most");

/** Texto obligatorio: no vale vacío ni solo espacios. */
const Text = z.string().trim().min(1);

/** Texto opcional que nunca se guarda vacío: cadena vacía o solo espacios equivale a omitirlo. */
const OptionalNonEmptyText = z
  .string()
  .transform((s) => {
    const trimmed = s.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  })
  .optional();

/** De qué IA (o de dónde) salió la idea. */
export const SourceProvider = z.enum(["claude", "chatgpt", "gemini", "manual", "import"]);
export type SourceProvider = z.infer<typeof SourceProvider>;

export const Source = z.object({
  provider: SourceProvider,
  /** Id de la conversación en la IA de origen, si se conoce. */
  conversationId: z.string().optional(),
  /**
   * Título breve de la conversación, puesto por la IA. Las apps agrupan la
   * bandeja por conversación con él. Si llega vacío se quita.
   */
  conversationTitle: z
    .string()
    .trim()
    .max(200)
    .transform((s) => (s.length > 0 ? s : undefined))
    .optional(),
  /** Fragmento de la conversación del que se sacó la idea. */
  excerpt: z.string().max(4000).optional(),
  /** Si la idea se importó: de qué colección, en qué versión y qué idea era allí. */
  collection: z.object({ id: Id, version: z.number().int().positive(), ideaId: Id }).optional(),
});
export type Source = z.infer<typeof Source>;

/**
 * Formas de preguntar por una idea, de menos a más esfuerzo:
 * - recall: recordar el dato o la definición.
 * - explain: explicar el porqué o el cómo con tus palabras.
 * - apply: usar la idea en un caso concreto.
 * - connect: relacionarla con otra idea.
 * - tell: contarla entera, como a alguien que no la conoce.
 */
export const Form = z.enum(["recall", "explain", "apply", "connect", "tell"]);
export type Form = z.infer<typeof Form>;

/** Máximo de adjuntos multimedia por cara de una tarjeta (`media` y `answerMedia`). */
export const MAX_MEDIA_PER_CARD = 10;

export const Media = z.object({
  kind: z.enum(["image", "audio", "video"]),
  /** Solo https: las colecciones vienen de terceros y la URL acaba en una app. */
  url: z.url({ protocol: /^https$/ }),
  /** Texto alternativo o transcripción. */
  alt: z.string().optional(),
  /** Tipo MIME si se conoce (p. ej. `image/svg+xml` o `image/webp`). */
  mimeType: z.string().trim().min(1).max(100).optional(),
  /** Autoría o fuente del recurso (p. ej. "Museo del Prado / Wikimedia Commons"). */
  attribution: z.string().trim().min(1).max(300).optional(),
  /** Licencia del recurso (p. ej. "CC-BY-SA-4.0" o "Public domain"). */
  license: z.string().trim().min(1).max(100).optional(),
  durationSeconds: z.number().positive().optional(),
});
export type Media = z.infer<typeof Media>;

/** Una pregunta concreta sobre una idea, en una forma. */
export const Card = z.object({
  id: Id,
  form: Form,
  prompt: Text,
  /** Respuesta esperada a esta pregunta. Si falta, vale la rúbrica de la idea. */
  answer: Text.optional(),
  /** Medios que se muestran con la pregunta (nunca deben revelar la respuesta). */
  media: z.array(Media).max(MAX_MEDIA_PER_CARD).default([]),
  /**
   * Medios que solo se muestran al revelar la respuesta (p. ej. diagrama etiquetado).
   * Va en un campo aparte y no dentro de `media` para que clientes anteriores nunca lo
   * enseñen antes de recuperar la respuesta.
   */
  answerMedia: z
    .array(Media)
    .max(MAX_MEDIA_PER_CARD)
    .transform((items) => (items.length > 0 ? items : undefined))
    .optional(),
});
export type Card = z.infer<typeof Card>;

/**
 * Tipos de enlace entre ideas:
 * - prerequisite: la idea enlazada hace falta para entender esta.
 * - contrast: las dos ideas se confunden entre sí.
 * - related: tienen que ver, sin ser lo anterior.
 * `contrast` y `related` valen en los dos sentidos y se guardan en las dos
 * ideas, para que cada una diga sola con cuáles se relaciona; quien lee debe
 * aceptar también el que solo esté en una. Los prerrequisitos se guardan en
 * la idea que los necesita y no deben formar ciclos; no se valida, así que
 * quien lee debe tolerarlos.
 */
export const LinkType = z.enum(["prerequisite", "contrast", "related"]);
export type LinkType = z.infer<typeof LinkType>;

export const Link = z.object({ type: LinkType, ideaId: Id });
export type Link = z.infer<typeof Link>;

/** Tema en forma canónica (sin espacios alrededor, en minúsculas), para que "Célula" y "célula" sean el mismo. */
export const Topic = z.string().trim().toLowerCase().normalize("NFC").min(1);

const ideaContent = {
  id: Id,
  /** La idea dicha en una frase. Sirve para listarla y enlazarla. */
  title: Text,
  /** Puntos clave que debe tener una respuesta correcta. */
  rubric: z.array(Text).min(1),
  /** El porqué de la idea, para mostrarlo tras responder. Si llega vacío se quita. */
  explanation: OptionalNonEmptyText,
  /** Temas de los que trata; sirven para intercalar y para buscar ideas cercanas. */
  topics: z.array(Topic).default([]),
  links: z.array(Link).default([]),
  /** Tarjetas guardadas, con id único dentro de la idea (entre 1 y `MAX_CARDS_PER_IDEA`). Siempre hay al menos una, para poder preguntar sin IA. */
  cards: z.array(Card).min(1).max(MAX_CARDS_PER_IDEA),
};

/** Reglas que valen para cualquier idea: tarjetas con id único, enlaces sin repetir ni a sí misma y sin explicación vacía. */
function checkIdea(
  idea: { id: string; explanation?: string | undefined; cards: { id: string }[]; links: Link[] },
  ctx: z.RefinementCtx,
): void {
  if (idea.explanation === undefined) delete idea.explanation;
  const cards = new Set<string>();
  idea.cards.forEach((card, i) => {
    if ("answerMedia" in card && (card as { answerMedia?: unknown }).answerMedia === undefined) {
      delete (card as { answerMedia?: unknown }).answerMedia;
    }
    if (cards.has(card.id)) ctx.addIssue({ code: "custom", message: `Duplicate card id: ${card.id}`, path: ["cards", i, "id"] });
    cards.add(card.id);
  });
  const links = new Set<string>();
  idea.links.forEach((link, i) => {
    const key = `${link.type}:${link.ideaId}`;
    if (link.ideaId === idea.id) ctx.addIssue({ code: "custom", message: "An idea cannot link to itself", path: ["links", i] });
    if (links.has(key)) ctx.addIssue({ code: "custom", message: `Duplicate link: ${key}`, path: ["links", i] });
    links.add(key);
  });
}

/**
 * Contenido de una idea: lo que se comparte en una colección. No lleva el
 * cuaderno, las fechas ni el origen (que puede incluir fragmentos de
 * conversaciones privadas).
 */
export const IdeaContent = z.object(ideaContent).superRefine(checkIdea);
export type IdeaContent = z.infer<typeof IdeaContent>;

/** Una idea dentro del cuaderno de una persona. Es lo que se programa para repasar. */
export const Idea = z
  .object({
    ...ideaContent,
    notebookId: Id,
    source: Source.optional(),
    createdAt: Timestamp,
    updatedAt: Timestamp.optional(),
  })
  .superRefine(checkIdea);
export type Idea = z.infer<typeof Idea>;
export type IdeaInput = z.input<typeof Idea>;

/** Contenedor privado de las ideas de una persona. */
export const Notebook = z.object({
  id: Id,
  title: Text,
  description: z.string().optional(),
  /** Código BCP 47, por ejemplo "es" o "en-US". */
  language: z.string().default("en"),
  /**
   * URL de la imagen de portada (http o https). Es de la persona, no del
   * contenido: no pasa a las colecciones.
   */
  cover: z.url({ protocol: /^https?$/ }).optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp.optional(),
});
export type Notebook = z.infer<typeof Notebook>;

/** Lo que la persona decide tras responder: otra vez, difícil, bien, fácil. */
export const Grade = z.enum(["again", "hard", "good", "easy"]);
export type Grade = z.infer<typeof Grade>;

/** Ritmo de la sesión en la que se hizo el repaso. */
export const Pace = z.enum(["light", "deep"]);
export type Pace = z.infer<typeof Pace>;

/**
 * Situación de una idea para una persona: en la bandeja (pendiente de aceptar
 * o archivar), activa (entra en sesiones) o archivada (conserva su historial
 * pero no se repasa). Es progreso, no contenido: una colección no la lleva.
 */
export const IdeaStatus = z.enum(["inbox", "active", "archived"]);
export type IdeaStatus = z.infer<typeof IdeaStatus>;

/** Situación desde la que se archivó una idea: adónde vuelve al recuperarla. */
export const ArchivedFrom = z.enum(["inbox", "active"]);
export type ArchivedFrom = z.infer<typeof ArchivedFrom>;

/**
 * Compara dos cadenas por orden de punto de código Unicode (idéntico al orden
 * binario UTF-8 de SQLite). Evita la diferencia de `<` / `>` en JavaScript
 * (UTF-16) cuando hay caracteres fuera del plano básico (p. ej. `💡` frente a `Ｚ`).
 */
export function compareCodePoints(a: string, b: string): number {
  if (a === b) return 0;
  let i = 0;
  while (i < a.length && i < b.length) {
    const ca = a.codePointAt(i)!;
    const cb = b.codePointAt(i)!;
    if (ca !== cb) return ca - cb;
    i += ca > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

/** Orden canónico de repasos en todos los almacenes y en la reproducción del historial: `(reviewedAt, id)` por puntos de código. */
export function compareReviews(
  a: Pick<Review, "id" | "reviewedAt">,
  b: Pick<Review, "id" | "reviewedAt">,
): number {
  return new Date(a.reviewedAt).getTime() - new Date(b.reviewedAt).getTime() || compareCodePoints(a.id, b.id);
}

/** Una respuesta de la persona sobre una idea en un momento dado. */
export const Review = z.object({
  /** Id único del repaso: evita contar dos veces el mismo al sincronizar. */
  id: Id,
  ideaId: Id,
  /** Tarjeta guardada con la que se preguntó. Falta si la pregunta se creó en el momento. */
  cardId: Id.optional(),
  /** Forma en la que se preguntó. Si se usó una tarjeta guardada, es la suya. */
  form: Form,
  pace: Pace.optional(),
  grade: Grade,
  reviewedAt: Timestamp,
  /** Confianza declarada ANTES de ver la respuesta (0–1), para calibración. */
  confidence: z.number().min(0).max(1).optional(),
  durationMs: z.number().int().nonnegative().optional(),
});
export type Review = z.infer<typeof Review>;

/** Tarjeta retirada de una idea, con su forma inmutable y cuándo se retiró. */
export interface RetiredCard {
  form: Form;
  retiredAt: string;
}

/**
 * Comprueba que un repaso encaja con su idea y fija la forma. Con `cardId`,
 * la tarjeta debe ser de la idea (actual o retirada, cuya forma nunca cambia)
 * y la forma es la suya; sin `cardId` (la pregunta se creó en el momento) hay
 * que indicar la forma.
 */
export function alignReview<T extends { cardId?: string | undefined; form?: Form | undefined }>(
  idea: IdeaContent,
  review: T,
  retiredCards?: Readonly<Record<string, Form | RetiredCard>>,
): { ok: true; review: Omit<T, "form"> & { form: Form } } | { ok: false; reason: string } {
  if (review.cardId !== undefined) {
    const card = idea.cards.find((c) => c.id === review.cardId);
    if (card) return { ok: true, review: { ...review, form: card.form } };
    const retired =
      retiredCards && Object.hasOwn(retiredCards, review.cardId) ? retiredCards[review.cardId] : undefined;
    const retiredForm = typeof retired === "string" ? retired : retired?.form;
    if (retiredForm) return { ok: true, review: { ...review, form: retiredForm } };
    return { ok: false, reason: `Card ${review.cardId} does not belong to idea ${idea.id}` };
  }
  if (!review.form) return { ok: false, reason: "Provide the card (cardId) or the form (form) used to ask the question" };
  return { ok: true, review: { ...review, form: review.form } };
}

/** Datos de una colección: un conjunto de ideas publicado, con autor y versión. */
export const Collection = z.object({
  id: Id,
  title: Text,
  description: z.string().optional(),
  language: z.string().default("en"),
  author: z.string().optional(),
  /** Licencia SPDX del contenido, por ejemplo "CC-BY-4.0". */
  license: z.string().optional(),
  /** Versión de la colección; sube con cada publicación. */
  version: z.number().int().positive().default(1),
  createdAt: Timestamp,
  updatedAt: Timestamp.optional(),
});
export type Collection = z.infer<typeof Collection>;

/** Archivo portable de una colección: lo que se exporta, importa y publica. Sin progreso. */
export const CollectionFile = z
  .object({
    format: z.literal("mnemia.collection"),
    version: z.literal(FORMAT_VERSION),
    collection: Collection,
    ideas: z.array(IdeaContent),
  })
  .superRefine((file, ctx) => {
    const ids = new Set<string>();
    file.ideas.forEach((idea, i) => {
      if (ids.has(idea.id)) ctx.addIssue({ code: "custom", message: `Duplicate idea id: ${idea.id}`, path: ["ideas", i, "id"] });
      ids.add(idea.id);
    });
    file.ideas.forEach((idea, i) => {
      idea.links.forEach((link, j) => {
        if (!ids.has(link.ideaId)) {
          ctx.addIssue({
            code: "custom",
            message: `The link points to an idea that is not in the collection: ${link.ideaId}`,
            path: ["ideas", i, "links", j, "ideaId"],
          });
        }
      });
    });
  });
export type CollectionFile = z.infer<typeof CollectionFile>;

export function parseCollectionFile(data: unknown): CollectionFile {
  return CollectionFile.parse(data);
}

/**
 * Crea el archivo de una colección a partir de ideas (valen las de un
 * cuaderno: el cuaderno y el origen no pasan al archivo). Quita los enlaces a
 * ideas que quedan fuera, para que el archivo se entienda solo.
 */
export function createCollectionFile(collection: Collection, ideas: IdeaContent[]): CollectionFile {
  const ids = new Set(ideas.map((i) => i.id));
  return CollectionFile.parse({
    format: "mnemia.collection",
    version: FORMAT_VERSION,
    collection,
    ideas: ideas.map((idea) => ({ ...idea, links: idea.links.filter((l) => ids.has(l.ideaId) && l.ideaId !== idea.id) })),
  });
}
