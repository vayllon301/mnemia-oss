import { Form, type Card, type Idea, type IdeaStatus, type Pace, type Review } from "@mnemia/format";
import { estimateLightMinutes } from "./light.js";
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
  /**
   * Adelantar: si tras lo vencido y lo nuevo queda sitio, la sesión se completa
   * con ideas que todavía no tocan (ver `buildSession`). Por defecto, `false`.
   */
  ahead?: boolean;
}

/** Clave de agrupación para intercalar: primer tema, o el cuaderno. */
function topicOf(idea: Idea): string {
  return idea.topics[0] ?? `notebook:${idea.notebookId}`;
}

/**
 * Reparte las ideas por temas y las saca por turnos, de forma que dos ideas
 * seguidas rara vez sean del mismo tema.
 */
export function interleaveByTopic<T extends { idea: Idea }>(items: T[], limit = Infinity): T[] {
  const buckets = new Map<string, T[]>();
  for (const item of items) {
    const key = topicOf(item.idea);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(item);
    else buckets.set(key, [item]);
  }
  const queues = [...buckets.values()];
  const out: T[] = [];
  for (let round = 0; out.length < items.length && out.length < limit; round++) {
    for (const q of queues) {
      const next = q[round];
      if (next) out.push(next);
      if (out.length >= limit) break;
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
 *
 * Con `ahead`, el sitio que quede se completa con ideas activas ya empezadas
 * que todavía no tocan: se eligen las de menor probabilidad de recuerdo (o las
 * de fecha más cercana si no se pasa `retrievability`) y, como los otros
 * grupos, se intercalan por temas. Sirve para repasar un cuaderno cuando se
 * quiere y no solo cuando vence. Sus repasos son repasos corrientes: FSRS
 * cuenta el tiempo real desde el anterior, así que acertar algo que se
 * recuerda bien apenas mueve su estabilidad. Hipótesis sin datos de uso
 * detrás: van al final, para que nunca desplacen a lo que sí toca, y no entran
 * las ideas nuevas con fecha futura, cuya espera es deliberada.
 */
export function buildSession(items: ScheduledIdea[], now = new Date(), options: SessionOptions = {}): ScheduledIdea[] {
  const { due, fresh, early } = selectSession(items, now, options);
  return orderSession(due, fresh, early, options.interleave ?? true);
}

// El plan reserva la puente antes de ordenar las vencidas. La selección de
// nuevas sí necesita conocer todos los temas antes de aplicar ambos topes.
function selectSession(
  items: ScheduledIdea[],
  now: Date = new Date(),
  {
    limit = LIGHT_SESSION_SIZE,
    newLimit = DEFAULT_NEW_LIMIT,
    interleave = true,
    retrievability,
    ahead = false,
  }: SessionOptions,
) {
  const t = now.getTime();
  const dueAt = (i: ScheduledIdea) => new Date(i.state.due).getTime();
  const active = items.filter((i) => !i.status || i.status === "active");
  // A igual probabilidad de recuerdo, lo más atrasado primero.
  const due = active
    .filter((i) => i.state.phase !== "new" && dueAt(i) <= t)
    .map((item) => ({ item, key: retrievability ? retrievability(item.state, now) : dueAt(item) }))
    .sort((a, b) => a.key - b.key || dueAt(a.item) - dueAt(b.item))
    .map(({ item }) => item);
  const pickedDue = due.slice(0, limit);
  const slots = Math.min(newLimit, limit - pickedDue.length);
  const fresh = slots > 0 ? active.filter((i) => i.state.phase === "new" && dueAt(i) <= t) : [];
  const pickedFresh = interleave ? interleaveByTopic(fresh, slots) : fresh.slice(0, slots);
  const room = limit - pickedDue.length - pickedFresh.length;
  const pickedAhead =
    ahead && room > 0
      ? active
          .filter((i) => i.state.phase !== "new" && dueAt(i) > t)
          .map((item) => ({ item, key: retrievability ? retrievability(item.state, now) : dueAt(item) }))
          .sort((a, b) => a.key - b.key || dueAt(a.item) - dueAt(b.item))
          .slice(0, room)
          .map(({ item }) => item)
      : [];
  return { due: pickedDue, fresh: pickedFresh, early: pickedAhead };
}

function orderSession(due: ScheduledIdea[], fresh: ScheduledIdea[], early: ScheduledIdea[], interleave: boolean) {
  return interleave
    ? [...interleaveByTopic(due), ...fresh, ...interleaveByTopic(early)]
    : [...due, ...fresh, ...early];
}

/**
 * Elige con qué tarjeta guardada preguntar por una idea.
 *
 * - Mientras la idea no esté asentada (nueva, aprendiéndose o reaprendiéndose
 *   tras un fallo), se pregunta en forma `recall`, si la idea tiene alguna
 *   tarjeta así: fallar no debe llevar a una forma más difícil.
 * - En ritmo ligero con la idea asentada, se rota por las tarjetas de respuesta
 *   breve (`recall` y `apply`, ordenadas por la escalera), si las hay: así una
 *   sesión corta sigue respondiéndose en segundos sin repetir siempre la misma
 *   redacción ni limitarse a datos planos.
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
  let candidates: Card[];
  if (!settled && recall.length > 0) {
    candidates = recall;
  } else if (pace === "light") {
    const quick = idea.cards
      .filter((c) => c.form === "recall" || c.form === "apply")
      .sort((a, b) => ladder(a) - ladder(b));
    candidates = quick.length > 0 ? quick : [...idea.cards].sort((a, b) => ladder(a) - ladder(b));
  } else {
    candidates = [...idea.cards].sort((a, b) => ladder(a) - ladder(b));
  }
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

/**
 * Instante del repaso más reciente de la cuenta en o antes de `now`, o
 * `undefined` si todavía no hay ninguno. Sirve para decidir qué ideas vencidas
 * pueden reservarse como tarjeta puente sin atrapar ninguna sesión tras sesión.
 */
export function lastReviewedAt(
  reviews: Pick<Review, "reviewedAt">[],
  now: Date = new Date(),
): Date | undefined {
  const nowMs = now.getTime();
  let latest = -Infinity;
  for (const r of reviews) {
    const ms = new Date(r.reviewedAt).getTime();
    if (ms <= nowMs && ms > latest) latest = ms;
  }
  return Number.isFinite(latest) ? new Date(latest) : undefined;
}

function latestStateReviewMs(items: readonly ScheduledIdea[], nowMs: number): number | undefined {
  let latest = -Infinity;
  for (const item of items) {
    if (!item.state.lastReview) continue;
    const ms = new Date(item.state.lastReview).getTime();
    if (ms <= nowMs && ms > latest) latest = ms;
  }
  return Number.isFinite(latest) ? latest : undefined;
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
  /**
   * Instante del repaso más reciente de cualquier idea de la cuenta (ver
   * `lastReviewedAt`). Si se omite (`undefined`), se toma el `state.lastReview`
   * más reciente de las candidatas; `null` indica que no hay repasos previos.
   *
   * Hipótesis: solo se puede reservar como puente una idea cuyo vencimiento
   * (`state.due`) sea posterior a este instante. Si la persona ya repasó algo
   * estando la idea vencida (por ejemplo tras saltarla en la sesión anterior),
   * entra en `items` en forma `recall` y nunca queda atrapada sesión tras sesión.
   */
  lastReviewedAt?: Date | string | null;
}

/**
 * Tarjeta puente al final de una sesión ligera (ADR 0003): reserva una única
 * idea activa, vencida, asentada (`phase === "review"`), con evidencia de
 * acierto en `recall`, vencida después del último repaso de la cuenta y con
 * alguna tarjeta profunda (`explain`, `connect` o `tell`; o `apply` si no hay
 * ninguna de esas tres), para ofrecerla al final en ritmo profundo.
 *
 * Hipótesis sin datos de uso detrás:
 * - Elegir la candidata más estable (para subir el esfuerzo donde ya hay base),
 *   preferir las formas de respuesta elaborada (`explain`, `connect`, `tell`)
 *   porque `apply` ya rota en el propio ritmo ligero, y rotar por ellas en el
 *   orden de la escalera de formas.
 * - Reservarla fuera de `items` para que sea un único repaso de la idea en la
 *   sesión (si se acepta cuenta para FSRS según ADR 0001).
 * - Exigir `state.due > lastReviewedAt` para evitar estado adicional y que una
 *   puente saltada no vuelva a reservarse sesión tras sesión: en cuanto la
 *   persona repasa cualquier otra idea, la saltada deja de ser elegible como
 *   puente y entra en `items`.
 */
export function pickBridge(
  candidates: ScheduledIdea[],
  pace: Pace = "light",
  options?: BridgeOptions,
): BridgeSelection | undefined {
  if (pace !== "light" || candidates.length === 0 || !options) return undefined;
  const nowMs = (options.now ?? new Date()).getTime();
  const lastReviewMs =
    options.lastReviewedAt === null
      ? undefined
      : options.lastReviewedAt !== undefined
        ? new Date(options.lastReviewedAt).getTime()
        : latestStateReviewMs(candidates, nowMs);
  const ladder = (c: Card) => Form.options.indexOf(c.form);
  let best: { item: ScheduledIdea; deepCards: Card[]; hasWritten: boolean } | undefined;
  for (const item of candidates) {
    if (item.status && item.status !== "active") continue;
    if (item.state.phase !== "review") continue;
    const dueMs = new Date(item.state.due).getTime();
    if (dueMs > nowMs) continue;
    if (lastReviewMs !== undefined && dueMs <= lastReviewMs) continue;
    if (!options.recalledIds.has(item.idea.id)) continue;
    const writtenCards = item.idea.cards
      .filter((c) => c.form === "explain" || c.form === "connect" || c.form === "tell")
      .sort((a, b) => ladder(a) - ladder(b));
    const hasWritten = writtenCards.length > 0;
    const deepCards = hasWritten
      ? writtenCards
      : item.idea.cards.filter((c) => c.form === "apply").sort((a, b) => ladder(a) - ladder(b));
    if (deepCards.length === 0) continue;
    if (
      !best ||
      (hasWritten && !best.hasWritten) ||
      (hasWritten === best.hasWritten &&
        (item.state.stability > best.item.state.stability ||
          (item.state.stability === best.item.state.stability && item.state.reps > best.item.state.reps)))
    ) {
      best = { item, deepCards, hasWritten };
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
  /**
   * Instante del repaso más reciente de cualquier idea de la cuenta (ver
   * `lastReviewedAt`), para no reservar como puente ideas que ya estaban
   * vencidas cuando la persona repasó por última vez.
   */
  lastReviewedAt?: Date | string | null;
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

/** Tope de ideas de una sesión según su ritmo (ver `planSession`). */
function limitFor(pace: Pace, sessionSize: number, limit: number | undefined): number {
  return pace === "light"
    ? Math.min(limit ?? sessionSize, sessionSize, MAX_SESSION_LIMIT)
    : Math.min(limit ?? DEEP_SESSION_DEFAULT_LIMIT, MAX_SESSION_LIMIT);
}

/**
 * Arma la sesión completa con su ritmo, sus topes y (en ligero) su tarjeta
 * puente reservada fuera de `items`.
 *
 * - En `light`, el total de ideas es `min(limit, sessionSize)` (acotado por
 *   `MAX_SESSION_LIMIT`); se reserva la puente solo si queda al menos otra idea
 *   en `items` y si venció después del último repaso de la cuenta (hipótesis:
 *   así la sesión ligera nunca queda vacía ni atrapa una idea vencida sesión
 *   tras sesión cuando la persona salta la puente).
 * - En `deep`, el tope por defecto es `DEEP_SESSION_DEFAULT_LIMIT` (50) y el
 *   máximo `MAX_SESSION_LIMIT` (100), sin tarjeta puente.
 * - Con `ahead`, el sitio libre se completa con ideas que aún no tocan (ver
 *   `buildSession`) y no hay tarjeta puente: reservarla dejaría una idea
 *   vencida, quizá la única, como opcional detrás de lo adelantado.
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
    ahead = false,
    recalledIds,
    lastReviewedAt: lastReviewOpt,
  }: PlanSessionOptions = {},
): PlannedSession {
  const effectiveLimit = limitFor(pace, sessionSize, limit);

  const { due, fresh, early } = selectSession(items, now, {
    limit: effectiveLimit,
    newLimit,
    interleave,
    ahead,
    ...(retrievability ? { retrievability } : {}),
  });

  // Hipótesis: solo reservamos puente si hay al menos otra idea en `items` y la
  // candidata venció después del último repaso de la cuenta; si se salta tras
  // repasar otras ideas, en la siguiente sesión ya no se reserva y entra en `items`.
  const fallbackLastReviewMs = lastReviewOpt === undefined ? latestStateReviewMs(items, now.getTime()) : undefined;
  const effectiveLastReviewedAt =
    lastReviewOpt !== undefined ? lastReviewOpt : fallbackLastReviewMs !== undefined ? new Date(fallbackLastReviewMs) : null;

  const bridgePick =
    pace === "light" && !ahead && due.length + fresh.length >= 2 && recalledIds
      ? pickBridge(due, "light", { now, recalledIds, lastReviewedAt: effectiveLastReviewedAt })
      : undefined;

  const remainingDue = bridgePick ? due.filter((entry) => entry.idea.id !== bridgePick.item.idea.id) : due;
  const ordered = orderSession(remainingDue, fresh, early, interleave);

  return {
    items: ordered.map((entry) => ({ entry, card: pickCard(entry.idea, entry.state, pace) })),
    ...(bridgePick ? { bridge: { entry: bridgePick.item, card: bridgePick.card } } : {}),
  };
}

/** Lo que se ha practicado una idea: cuántas respuestas y cuándo fue la última. */
export interface PracticeRecord {
  count: number;
  lastAt: string;
}

export interface PracticeOptions {
  /** Ritmo elegido al empezar. Por defecto, `"light"`. */
  pace?: Pace;
  /** Tamaño de sesión ligera de los ajustes (por defecto `LIGHT_SESSION_SIZE`). */
  sessionSize?: number;
  limit?: number;
  /** Probabilidad de recordar una idea ahora (la del planificador). */
  retrievability?: (state: SchedulingState, now: Date) => number;
  /** Prácticas anteriores, por id de idea. */
  practiced?: ReadonlyMap<string, PracticeRecord>;
}

/**
 * Arma una práctica (ADR 0004): ideas activas cuando la persona quiera, toquen
 * o no, también las nuevas cuya primera fecha no ha llegado. Sus respuestas no
 * son repasos: quien la use no debe pasarlas a `stateAfterReview`.
 *
 * Como practicar no mueve el progreso, elegir solo por probabilidad de recuerdo
 * daría siempre las mismas ideas. Van primero las que nunca se han practicado y
 * luego las que hace más que se practicaron; a igualdad, las de menor
 * probabilidad de recuerdo. La tarjeta también rota con cada práctica. Es una
 * hipótesis sin datos de uso detrás. Los topes son los de `planSession`, sin
 * límite de nuevas ni tarjeta puente.
 */
export function planPractice(
  items: ScheduledIdea[],
  now: Date = new Date(),
  { pace = "light", sessionSize = LIGHT_SESSION_SIZE, limit, retrievability, practiced }: PracticeOptions = {},
): PlannedSessionItem[] {
  const picked = items
    .filter((i) => !i.status || i.status === "active")
    .map((item) => {
      const record = practiced?.get(item.idea.id);
      return {
        item,
        last: record ? new Date(record.lastAt).getTime() : 0,
        recall: retrievability ? retrievability(item.state, now) : 0,
      };
    })
    .sort((a, b) => a.last - b.last || a.recall - b.recall)
    .slice(0, limitFor(pace, sessionSize, limit))
    .map(({ item }) => item);
  return interleaveByTopic(picked).map((entry) => {
    const reps = entry.state.reps + (practiced?.get(entry.idea.id)?.count ?? 0);
    return { entry, card: pickCard(entry.idea, { ...entry.state, reps }, pace) };
  });
}

export interface SessionPreview {
  due: number;
  new: number;
  topics: string[];
  bridge: boolean;
  estimatedMinutes?: number;
}

export type NextSessions = Record<Pace, SessionPreview>;

/** Hoy cuenta la sesión sin la puente opcional. Se conserva la estimación
 * anterior con puente incluida para quienes aún muestran la cifra global. */
export function previewSessions(
  items: ScheduledIdea[],
  now: Date,
  options: Pick<PlanSessionOptions, "sessionSize" | "retrievability" | "recalledIds" | "lastReviewedAt">,
) {
  const ready = items.filter(i => (!i.status || i.status === "active") && new Date(i.state.due) <= now);
  const fresh = ready.filter(i => i.state.phase === "new").length;
  const preview = (pace: Pace): SessionPreview => {
    const plan = planSession(ready, now, { ...options, pace });
    const newCount = plan.items.filter(i => i.entry.state.phase === "new").length;
    const topics = new Set(plan.items.flatMap(i => i.entry.idea.topics.slice(0, 1)));
    return {
      due: plan.items.length - newCount,
      new: newCount,
      topics: [...topics].slice(0, 3),
      bridge: !!plan.bridge,
      ...(pace === "light" ? { estimatedMinutes: estimateLightMinutes(plan.items.length) } : {}),
    };
  };
  const light = preview("light");
  return {
    due: ready.length - fresh,
    new: fresh,
    next: { light, deep: preview("deep") },
    estimatedMinutes: estimateLightMinutes(light.due + light.new + Number(light.bridge)),
  };
}
