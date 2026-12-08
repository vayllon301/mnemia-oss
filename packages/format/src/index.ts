/**
 * @mnemia/format — formato abierto de tarjetas y mazos.
 *
 * Es la "lingua franca" entre el servidor MCP, el backend, la app móvil y,
 * más adelante, el marketplace. Cualquiera debe poder leer y escribir mazos
 * de Mnemia sin depender de nuestro código.
 */
import { z } from "zod";

/** Versión del formato. Súbela solo con cambios incompatibles. */
export const FORMAT_VERSION = 1 as const;

export const Id = z.string().min(1);

/** De qué IA (o de dónde) salió la tarjeta. */
export const SourceProvider = z.enum(["claude", "chatgpt", "gemini", "manual", "import"]);
export type SourceProvider = z.infer<typeof SourceProvider>;

export const CardSource = z.object({
  provider: SourceProvider,
  /** Id de la conversación en la IA de origen, si se conoce. */
  conversationId: z.string().optional(),
  /** Fragmento de la conversación del que se sacó la tarjeta. */
  excerpt: z.string().max(4000).optional(),
});
export type CardSource = z.infer<typeof CardSource>;

/**
 * Tipos de tarjeta, pensados desde "Make It Stick":
 * - basic: pregunta → respuesta (práctica de recuperación).
 * - cloze: completar huecos con la sintaxis {{c1::texto}}.
 * - free_recall: escribir todo lo que recuerdas de un concepto (generación).
 * - explain: explicar el porqué o el cómo con tus palabras (elaboración).
 */
export const CardKind = z.enum(["basic", "cloze", "free_recall", "explain"]);
export type CardKind = z.infer<typeof CardKind>;

export const Media = z.object({
  kind: z.enum(["image", "audio", "video"]),
  url: z.string().url(),
  /** Texto alternativo o transcripción. */
  alt: z.string().optional(),
  durationSeconds: z.number().positive().optional(),
});
export type Media = z.infer<typeof Media>;

export const Card = z.object({
  id: Id,
  deckId: Id,
  kind: CardKind,
  prompt: z.string().min(1),
  answer: z.string().min(1),
  /** Explicación de la respuesta que se muestra tras contestar. */
  explanation: z.string().optional(),
  media: z.array(Media).default([]),
  /** Conceptos que toca la tarjeta; sirven para intercalar temas. */
  concepts: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  source: CardSource.optional(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime().optional(),
});
export type Card = z.infer<typeof Card>;
export type CardInput = z.input<typeof Card>;

export const Deck = z.object({
  id: Id,
  title: z.string().min(1),
  description: z.string().optional(),
  /** Código BCP 47, por ejemplo "es" o "en-US". */
  language: z.string().default("es"),
  author: z.string().optional(),
  /** Licencia SPDX del contenido del mazo, por ejemplo "CC-BY-4.0". */
  license: z.string().optional(),
  tags: z.array(z.string()).default([]),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime().optional(),
});
export type Deck = z.infer<typeof Deck>;

/** Lo que la persona dice tras responder: falló, le costó, bien, fácil. */
export const Grade = z.enum(["again", "hard", "good", "easy"]);
export type Grade = z.infer<typeof Grade>;

export const ReviewLog = z.object({
  /**
   * Id único del repaso. Opcional por compatibilidad; quien sincroniza lo
   * necesita para no contar dos veces el mismo repaso.
   */
  id: Id.optional(),
  cardId: Id,
  grade: Grade,
  reviewedAt: z.iso.datetime(),
  /** Confianza declarada ANTES de ver la respuesta (0–1), para calibración. */
  confidence: z.number().min(0).max(1).optional(),
  durationMs: z.number().int().nonnegative().optional(),
});
export type ReviewLog = z.infer<typeof ReviewLog>;

/** Archivo portable de un mazo: lo que se exporta, importa y vende. */
export const DeckFile = z.object({
  format: z.literal("mnemia.deck"),
  version: z.literal(FORMAT_VERSION),
  deck: Deck,
  cards: z.array(Card),
});
export type DeckFile = z.infer<typeof DeckFile>;

export function parseDeckFile(data: unknown): DeckFile {
  return DeckFile.parse(data);
}

export function createDeckFile(deck: Deck, cards: Card[]): DeckFile {
  return DeckFile.parse({ format: "mnemia.deck", version: FORMAT_VERSION, deck, cards });
}
