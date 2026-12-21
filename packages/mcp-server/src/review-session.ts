import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { Id, Pace } from "@mnemia/format";

/**
 * Estado de un repaso con la respuesta oculta. Solo lleva ids, nunca texto de tarjetas: la IA no ve la
 * respuesta ni la siguiente pregunta hasta que toca.
 *
 * Si el almacén guarda sesiones (`saveReviewSession`), el estado vive allí y la IA solo lleva un token corto
 * (`ms1.`) que lo nombra: así otra conversación u otro asistente puede retomarla. Si no, el estado entero va y
 * viene con la IA como `session` (`mr1.`), y el servidor sigue sin estado. Los dos tokens se aceptan siempre.
 *
 * El token `mr1.` no va firmado: todo lo que apunta se vuelve a comprobar contra el almacén de la cuenta, y
 * alterarlo solo puede afectar a las ideas propias, igual que llamar a `record_review` a mano.
 */
const MAX_SESSION_IDEAS = 200;

const PendingCard = z.tuple([Id, Id]);

/** Estado de la sesión en memoria, con ids. */
export interface ReviewSessionState {
  v: 1;
  /** Id de la sesión: junto a `k` da el id de cada repaso. */
  s: string;
  p: Pace;
  q: { pending: string[]; failures: [string, number][]; answered: number };
  /** Tarjeta elegida para cada idea de la sesión: una repetición pregunta con la misma. */
  c: [string, string][];
  /** Tarjeta puente del ritmo ligero, al final y fuera de la cola. */
  b?: [string, string] | undefined;
  /** Si la respuesta de la pregunta actual ya se enseñó. */
  r: boolean;
  /** Pasos de calificación de la sesión: numera el id del siguiente repaso. */
  k: number;
}

// En el token, la cola y los fallos apuntan por posición a `c`: cada id va una sola vez y el token
// mide la mitad, que la IA tiene que copiar entero en cada paso.
const Index = z.number().int().nonnegative().max(MAX_SESSION_IDEAS - 1);
const WireState = z.object({
  v: z.literal(1),
  s: z.string().min(8).max(64),
  p: Pace,
  q: z.object({
    pending: z.array(Index).max(MAX_SESSION_IDEAS * 4),
    failures: z.array(z.tuple([Index, z.number().int().nonnegative()])).max(MAX_SESSION_IDEAS),
    answered: z.number().int().nonnegative(),
  }),
  c: z.array(PendingCard).max(MAX_SESSION_IDEAS),
  b: PendingCard.optional(),
  r: z.boolean(),
  k: z.number().int().nonnegative(),
});

const PREFIX = "mr1.";

/** Estado en la forma compacta del token y de la fila guardada: la cola apunta por posición a `c`. */
export function sessionToWire(state: ReviewSessionState): Record<string, unknown> {
  const index = new Map(state.c.map(([ideaId], i) => [ideaId, i]));
  const at = (id: string) => {
    const i = index.get(id);
    if (i === undefined) throw new Error(`Idea ${id} has no card in the session`);
    return i;
  };
  return {
    v: state.v,
    s: state.s,
    p: state.p,
    q: {
      pending: state.q.pending.map(at),
      failures: state.q.failures.map(([id, n]) => [at(id), n]),
      answered: state.q.answered,
    },
    c: state.c,
    ...(state.b ? { b: state.b } : {}),
    r: state.r,
    k: state.k,
  };
}

/** Lee la forma compacta; `undefined` si no es válida (manipulada o de otra versión). */
export function sessionFromWire(raw: unknown): ReviewSessionState | undefined {
  const parsed = WireState.safeParse(raw);
  if (!parsed.success) return undefined;
  const { c } = parsed.data;
  // Cada idea pendiente tiene su tarjeta: si no, la sesión no sabría qué preguntar.
  const idOf = (i: number) => c[i]?.[0];
  const pending = parsed.data.q.pending.map(idOf);
  const failures = parsed.data.q.failures.map(([i, n]) => [idOf(i), n] as const);
  if (pending.some((id) => id === undefined) || failures.some(([id]) => id === undefined)) return undefined;
  if (new Set(c.map(([id]) => id)).size !== c.length) return undefined;
  return {
    ...parsed.data,
    q: {
      pending: pending as string[],
      failures: failures as [string, number][],
      answered: parsed.data.q.answered,
    },
  };
}

export function encodeSession(state: ReviewSessionState): string {
  return PREFIX + Buffer.from(JSON.stringify(sessionToWire(state)), "utf8").toString("base64url");
}

export function decodeSession(token: string): ReviewSessionState | undefined {
  if (!token.startsWith(PREFIX)) return undefined;
  try {
    return sessionFromWire(JSON.parse(Buffer.from(token.slice(PREFIX.length), "base64url").toString("utf8")) as unknown);
  } catch {
    return undefined;
  }
}

/**
 * Token corto de una sesión guardada en el almacén: `ms1.<id>.<paso>`. Solo la nombra; el estado se lee del
 * almacén de la cuenta que llama, así que el token de otra cuenta no encuentra nada. El paso es la versión que
 * vio quien lo tiene: si la sesión ya avanzó (en otra conversación u otro asistente), se nota y no se califica
 * dos veces ni se salta un paso.
 */
const REF_PREFIX = "ms1.";
const REF = /^ms1\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(0|[1-9]\d{0,8})$/;

export function encodeSessionRef(id: string, step: number): string {
  return `${REF_PREFIX}${id}.${step}`;
}

export function decodeSessionRef(token: string): { id: string; step: number } | undefined {
  const match = REF.exec(token);
  return match ? { id: match[1]!, step: Number(match[2]) } : undefined;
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

/** Fallos de una idea en la sesión, sin leer claves heredadas como `constructor`. */
export function sessionFailures(state: ReviewSessionState, ideaId: string): number {
  return state.q.failures.find(([id]) => id === ideaId)?.[1] ?? 0;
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
