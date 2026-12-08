import { Form, type Card, type Idea, type IdeaStatus, type Pace, type Review } from "@mnemia/format";
import type { SchedulingState } from "./fsrs.js";

/** Una idea con el progreso de una persona. */
export interface ScheduledIdea {
  idea: Idea;
  state: SchedulingState;
  /** Situación de la idea; si se omite en llamadas puras al planificador, se asume activa. */
  status?: IdeaStatus;
}

/** Ideas de una sesión corta: el tope por defecto, unos cinco minutos en ritmo ligero. */
export const LIGHT_SESSION_SIZE = 15;

/**
 * Tope por defecto de ideas nuevas en una sesión. Es una hipótesis de partida
 * sin datos de uso detrás: evita que las ideas nuevas inunden una sesión.
 */
export const DEFAULT_NEW_LIMIT = 10;

/**
 * Tope por defecto de ideas en una respuesta de sesión profunda. El ritmo
 * profundo no tiene tope corto de hábito, pero una respuesta acotada evita
 * devolver cientos de ideas de golpe; el número es una hipótesis inicial.
 */
export const DEEP_SESSION_DEFAULT_LIMIT = 50;

/** Máximo absoluto de ideas por sesión que devuelve el planificador en una llamada. */
export const MAX_SESSION_LIMIT = 100;

export interface SessionOptions {
  /** Máximo de ideas en la sesión. Por defecto, `LIGHT_SESSION_SIZE`. */
  limit?: number;
  /** Máximo de ideas nuevas por sesión (hipótesis inicial: `DEFAULT_NEW_LIMIT` = 10). */
  newLimit?: number;
  /**
   * Intercalado (Make It Stick): mezclar temas en vez de repasarlos en
   * bloque. Mejora la discriminación entre ideas parecidas.
   */
  interleave?: boolean;
  /**
   * Probabilidad de recordar una idea ahora (la del planificador). Si se pasa,
   * lo vencido se ordena por ella, de menor a mayor: con retraso, lo que no
   * cabe en la sesión es lo que mejor se recuerda.
   */
  retrievability?: (state: SchedulingState, now: Date) => number;
}

/** Clave de agrupación para intercalar: primer tema, o el cuaderno. */
function topicOf(idea: Idea): string {
  return idea.topics[0] ?? `notebook:${idea.notebookId}`;
}

/**
 * Reparte las ideas por temas y las saca por turnos, de forma que dos ideas
 * seguidas rara vez sean del mismo tema.
 */
export function interleaveByTopic<T extends { idea: Idea }>(items: T[]): T[] {
  const buckets = new Map<string, T[]>();
  for (const item of items) {
    const key = topicOf(item.idea);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(item);
    else buckets.set(key, [item]);
  }
  const queues = [...buckets.values()];
  const out: T[] = [];
  while (out.length < items.length) {
    for (const q of queues) {
      const next = q.shift();
      if (next) out.push(next);
    }
  }
  return out;
}

/**
 * Construye la sesión de repaso de ahora: primero las ideas vencidas (las de
 * menor probabilidad de recuerdo si se pasa `retrievability`; si no, lo más
 * atrasado) y luego algunas nuevas (hasta `newLimit`, hipótesis inicial de 10),
 * hasta `limit`. Una idea nueva solo entra cuando ha llegado su fecha. Cada
 * grupo se intercala por temas por separado, para que quien corte la sesión a
 * medias haya visto antes lo vencido.
 */
export function buildSession(
  items: ScheduledIdea[],
  now: Date = new Date(),
  { limit = LIGHT_SESSION_SIZE, newLimit = DEFAULT_NEW_LIMIT, interleave = true, retrievability }: SessionOptions = {},
): ScheduledIdea[] {
  const t = now.getTime();
  const dueAt = (i: ScheduledIdea) => new Date(i.state.due).getTime();
  const active = items.filter((i) => !i.status || i.status === "active");
  // A igual probabilidad de recuerdo, lo más atrasado primero.
  const due = active
    .filter((i) => i.state.phase !== "new" && dueAt(i) <= t)
    .map((item) => ({ item, key: retrievability ? retrievability(item.state, now) : dueAt(item) }))
    .sort((a, b) => a.key - b.key || dueAt(a.item) - dueAt(b.item))
    .map(({ item }) => item);
  const fresh = active.filter((i) => i.state.phase === "new" && dueAt(i) <= t).slice(0, newLimit);
  const pickedDue = due.slice(0, limit);
  const pickedFresh = fresh.slice(0, limit - pickedDue.length);
  return interleave ? [...interleaveByTopic(pickedDue), ...interleaveByTopic(pickedFresh)] : [...pickedDue, ...pickedFresh];
}

/**
 * Elige con qué tarjeta guardada preguntar por una idea.
 *
 * - En ritmo ligero, o mientras la idea no esté asentada (nueva, aprendiéndose
 *   o reaprendiéndose tras un fallo), se pregunta en forma `recall`, si la
 *   idea tiene alguna tarjeta así: fallar no debe llevar a una forma más difícil.
 * - En ritmo profundo con la idea asentada, se rota por todas las tarjetas, de
 *   la forma más sencilla a la más exigente.
 *
 * Dentro de las candidatas se rota con cada repaso, para que la misma idea no
 * se pregunte siempre igual. Es una hipótesis sencilla: todavía no hay datos
 * para decidir qué forma conviene según lo asentada que esté la idea.
 */
export function pickCard(idea: Idea, state: SchedulingState, pace: Pace = "light"): Card {
  const recall = idea.cards.filter((c) => c.form === "recall");
  const settled = state.phase === "review";
  const ladder = (c: Card) => Form.options.indexOf(c.form);
  const candidates =
    (pace === "light" || !settled) && recall.length > 0 ? recall : [...idea.cards].sort((a, b) => ladder(a) - ladder(b));
  // El formato garantiza al menos una tarjeta por idea.
  return candidates[state.reps % candidates.length]!;
}

/**
 * Ids de ideas con evidencia de recuperación en forma `recall`: al menos un
 * repaso no futuro con `form === "recall"` y calificación distinta de `again`.
 */
export function recalledIdeaIds(
  reviews: Pick<Review, "ideaId" | "form" | "grade" | "reviewedAt">[],
  now: Date = new Date(),
): Set<string> {
  const nowMs = now.getTime();
  const ids = new Set<string>();
  for (const r of reviews) {
    if (r.form === "recall" && r.grade !== "again" && new Date(r.reviewedAt).getTime() <= nowMs) {
      ids.add(r.ideaId);
    }
  }
  return ids;
}

export interface BridgeSelection {
  item: ScheduledIdea;
  card: Card;
}

export interface BridgeOptions {
  /** Instante actual, para exigir que la idea esté vencida. */
  now?: Date;
  /**
   * Ids de ideas con evidencia de recuperación en `recall` (ver `recalledIdeaIds`).
   * No basta con que la idea esté en fase `review`: tiene que haber acertado
   * alguna vez una tarjeta de recordar.
   */
  recalledIds: ReadonlySet<string>;
}

/**
 * Tarjeta puente al final de una sesión ligera (ADR 0003): reserva una única
 * idea activa, vencida, asentada (`phase === "review"`), con evidencia de
 * acierto en `recall` y alguna tarjeta profunda (`explain`, `apply`, `connect`
 * o `tell`), para ofrecerla al final en lugar de su tarjeta de recordar.
 *
 * Hipótesis sin datos de uso detrás: elegir la candidata más estable (para
 * subir el esfuerzo donde ya hay base), rotar por sus tarjetas profundas en el
 * orden de la escalera de formas y reservarla fuera de `items` para que sea un
 * único repaso de la idea en la sesión (si se acepta cuenta para FSRS como
 * cualquier otro según ADR 0001; si se salta, sigue vencida para la siguiente
 * sesión).
 */
export function pickBridge(
  candidates: ScheduledIdea[],
  pace: Pace = "light",
  options?: BridgeOptions,
): BridgeSelection | undefined {
  if (pace !== "light" || candidates.length === 0 || !options) return undefined;
  const nowMs = (options.now ?? new Date()).getTime();
  const ladder = (c: Card) => Form.options.indexOf(c.form);
  let best: { item: ScheduledIdea; deepCards: Card[] } | undefined;
  for (const item of candidates) {
    if (item.status && item.status !== "active") continue;
    if (item.state.phase !== "review") continue;
    if (new Date(item.state.due).getTime() > nowMs) continue;
    if (!options.recalledIds.has(item.idea.id)) continue;
    const deepCards = item.idea.cards.filter((c) => c.form !== "recall").sort((a, b) => ladder(a) - ladder(b));
    if (deepCards.length === 0) continue;
    if (
      !best ||
      item.state.stability > best.item.state.stability ||
      (item.state.stability === best.item.state.stability && item.state.reps > best.item.state.reps)
    ) {
      best = { item, deepCards };
    }
  }
  if (!best) return undefined;
  return {
    item: best.item,
    // En `review`, `reps` es al menos 1: empezar en 0 hace que la primera puente sea la forma más cercana (`explain`).
    card: best.deepCards[Math.max(0, best.item.state.reps - 1) % best.deepCards.length]!,
  };
}

export interface PlanSessionOptions extends SessionOptions {
  /** Ritmo elegido al empezar la sesión. Por defecto, `"light"`. */
  pace?: Pace;
  /** Tamaño de sesión ligera de los ajustes (por defecto `LIGHT_SESSION_SIZE`). */
  sessionSize?: number;
  /** Ideas con evidencia de recuperación en `recall`, para reservar tarjeta puente en ligero. */
  recalledIds?: ReadonlySet<string>;
}

export interface PlannedSessionItem {
  entry: ScheduledIdea;
  card: Card;
}

export interface PlannedSession {
  items: PlannedSessionItem[];
  /** Solo en ligero: idea reservada fuera de `items` y ofrecida al final con tarjeta profunda. */
  bridge?: PlannedSessionItem;
}

/**
 * Arma la sesión completa con su ritmo, sus topes y (en ligero) su tarjeta
 * puente reservada fuera de `items`.
 *
 * - En `light`, el total de ideas es `min(limit, sessionSize)` (acotado por
 *   `MAX_SESSION_LIMIT`); se reserva la puente solo si queda al menos otra idea
 *   en `items` (hipótesis: así la sesión ligera nunca queda vacía ni atrapa una
 *   sola idea vencida si la persona salta la puente).
 * - En `deep`, el tope por defecto es `DEEP_SESSION_DEFAULT_LIMIT` (50) y el
 *   máximo `MAX_SESSION_LIMIT` (100), sin tarjeta puente.
 */
export function planSession(
  items: ScheduledIdea[],
  now: Date = new Date(),
  {
    pace = "light",
    sessionSize = LIGHT_SESSION_SIZE,
    limit,
    newLimit = DEFAULT_NEW_LIMIT,
    interleave = true,
    retrievability,
    recalledIds,
  }: PlanSessionOptions = {},
): PlannedSession {
  const effectiveLimit =
    pace === "light"
      ? Math.min(limit ?? sessionSize, sessionSize, MAX_SESSION_LIMIT)
      : Math.min(limit ?? DEEP_SESSION_DEFAULT_LIMIT, MAX_SESSION_LIMIT);

  const picked = buildSession(items, now, {
    limit: effectiveLimit,
    newLimit,
    interleave: false,
    ...(retrievability ? { retrievability } : {}),
  });

  // Hipótesis: solo reservamos puente si hay al menos otra idea en `items`, para
  // que al saltarla siga vencida y entre en `items` en la siguiente sesión.
  const bridgePick =
    pace === "light" && picked.length >= 2 && recalledIds
      ? pickBridge(picked, "light", { now, recalledIds })
      : undefined;

  const remaining = bridgePick ? picked.filter((entry) => entry.idea.id !== bridgePick.item.idea.id) : picked;
  const due = remaining.filter((entry) => entry.state.phase !== "new");
  const fresh = remaining.filter((entry) => entry.state.phase === "new");
  const ordered = interleave ? [...interleaveByTopic(due), ...interleaveByTopic(fresh)] : [...due, ...fresh];

  return {
    items: ordered.map((entry) => ({ entry, card: pickCard(entry.idea, entry.state, pace) })),
    ...(bridgePick ? { bridge: { entry: bridgePick.item, card: bridgePick.card } } : {}),
  };
}
