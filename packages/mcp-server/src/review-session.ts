import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { Id, Pace } from "@mnemia/format";

/**
 * Estado de un repaso con la respuesta oculta. Va y viene con la IA como `session`, así el servidor sigue
 * sin estado y la sesión sobrevive a reinicios y despliegues. Solo lleva ids, nunca texto de tarjetas: la IA
 * no ve la respuesta ni la siguiente pregunta hasta que toca.
 *
 * No va firmado: todo lo que apunta se vuelve a comprobar contra el almacén de la cuenta, y alterarlo solo
 * puede afectar a las ideas propias, igual que llamar a `record_review` a mano.
 */
const MAX_SESSION_IDEAS = 200;

const PendingCard = z.tuple([Id, Id]);

const ReviewSessionState = z.object({
  v: z.literal(1),
  /** Id de la sesión: junto a `k` da el id de cada repaso. */
  s: z.string().min(8).max(64),
  p: Pace,
  q: z.object({
    pending: z.array(Id).max(MAX_SESSION_IDEAS * 4),
    failures: z.array(z.tuple([Id, z.number().int().nonnegative()])).max(MAX_SESSION_IDEAS),
    answered: z.number().int().nonnegative(),
  }),
  /** Tarjeta elegida para cada idea de la sesión: una repetición pregunta con la misma. */
  c: z.array(PendingCard).max(MAX_SESSION_IDEAS),
  /** Tarjeta puente del ritmo ligero, al final y fuera de la cola. */
  b: PendingCard.optional(),
  /** Si la respuesta de la pregunta actual ya se enseñó. */
  r: z.boolean(),
  /** Repasos intentados en la sesión: numera el id del siguiente. */
  k: z.number().int().nonnegative(),
});
export type ReviewSessionState = z.infer<typeof ReviewSessionState>;

const PREFIX = "mr1.";

export function encodeSession(state: ReviewSessionState): string {
  return PREFIX + Buffer.from(JSON.stringify(state), "utf8").toString("base64url");
}

export function decodeSession(token: string): ReviewSessionState | undefined {
  if (!token.startsWith(PREFIX)) return undefined;
  try {
    const raw = JSON.parse(Buffer.from(token.slice(PREFIX.length), "base64url").toString("utf8")) as unknown;
    const parsed = ReviewSessionState.safeParse(raw);
    if (!parsed.success) return undefined;
    const cards = new Set(parsed.data.c.map(([ideaId]) => ideaId));
    // Cada idea pendiente tiene su tarjeta: si no, la sesión no sabría qué preguntar.
    if (!parsed.data.q.pending.every((id) => cards.has(id))) return undefined;
    return parsed.data;
  } catch {
    return undefined;
  }
}

export function newSessionId(): string {
  return randomUUID();
}

/**
 * Id del repaso número `attempt` de la sesión, con forma de UUID. Lo calcula el servidor: un reintento de la
 * misma calificación por un fallo de red da el mismo id y el almacén no lo guarda dos veces.
 */
export function attemptReviewId(sessionId: string, attempt: number): string {
  const h = createHash("sha256").update(`mnemia-review:${sessionId}:${attempt}`).digest("hex");
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function cardFor(state: ReviewSessionState, ideaId: string): string | undefined {
  return state.c.find(([id]) => id === ideaId)?.[1];
}

export function failuresRecord(state: ReviewSessionState): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of state.q.failures) {
    Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

export function failuresPairs(failures: Readonly<Record<string, number>>): [string, number][] {
  return Object.entries(failures);
}
