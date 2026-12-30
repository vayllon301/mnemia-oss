import type { Card, Form, Idea, IdeaStatus, Pace, Review } from "@mnemia/format";
import {
  DAILY_BUDGET_PRESETS,
  DEFAULT_NEW_LIMIT,
  LIGHT_SESSION_SIZE,
  estimateLightMinutes,
  newLimitForSession,
} from "./light.js";
import type { SchedulingState } from "./fsrs.js";

export { DAILY_BUDGET_PRESETS, DEFAULT_NEW_LIMIT, LIGHT_SESSION_SIZE, newLimitForSession };

/** Una idea con el progreso de una persona. */
export interface ScheduledIdea {
  idea: Idea;
  state: SchedulingState;
  /** Situación de la idea; si se omite en llamadas puras al planificador, se asume activa. */
  status?: IdeaStatus;
}

/**
 * Tope por defecto de ideas en una respuesta de sesión profunda. El ritmo
 * profundo no tiene tope corto de hábito, pero una respuesta acotada evita
 * devolver cientos de ideas de golpe; el número es una hipótesis inicial.
 */
export const DEEP_SESSION_DEFAULT_LIMIT = 50;

/** Máximo absoluto de ideas por sesión que devuelve el planificador en una llamada. */
export const MAX_SESSION_LIMIT = 100;

/** Presupuestos de tiempo explícitos (en minutos) admitidos por sesión de repaso. */
export const SESSION_MINUTE_BUDGETS = [2, 5, 10, 20] as const;
export type SessionMinutes = (typeof SESSION_MINUTE_BUDGETS)[number];

/** Rango válido de duración de un repaso para estimar tiempos por ritmo: 1 s a 300 s. */
export const MIN_VALID_DURATION_MS = 1_000;
export const MAX_VALID_DURATION_MS = 300_000;

/** Máximo de repasos recientes considerados al estimar la duración mediana y los reintentos. */
export const RECENT_DURATION_SAMPLE_LIMIT = 200;

/**
 * Hipótesis sin datos de uso detrás para presupuestos de tiempo por ritmo:
 * - Prior de duración por idea: 20 s en ritmo ligero (alineado con `estimateLightMinutes`)
 *   y 60 s en ritmo profundo (respuesta escrita y formas más exigentes).
 * - Contracción empírica (peso de prior = 10 muestras) sobre la mediana robusta de duraciones
 *   válidas (`1 s..300 s`) de los últimos 200 repasos de la cuenta, filtrando por ritmo, para que pocas muestras
 *   o pausas largas no disparen el presupuesto.
 * - Sobrecoste acotado por reintentos dentro de la sesión: si una idea se falla (`again`) vuelve
 *   más tarde en la cola; estimamos la tasa reciente de fallos contraída a 0 (peso 10) y acotamos
 *   el recargo a +50 % (`MAX_RETRY_OVERHEAD = 0.5`) para no vaciar la sesión con rachas malas.
 */
const PRIOR_SECONDS_PER_IDEA: Record<Pace, number> = {
  light: 20,
  deep: 60,
};
const DURATION_PRIOR_WEIGHT = 10;
const MISS_PRIOR_WEIGHT = 10;
const MAX_RETRY_OVERHEAD = 0.5;

export type DurationReviewSample = Pick<Review, "pace" | "grade" | "durationMs" | "reviewedAt">;

/** Comprueba si `minutes` es uno de los presupuestos explícitos admitidos (`2`, `5`, `10` o `20`). */
export function isSessionMinutes(value: number): value is SessionMinutes {
  return (SESSION_MINUTE_BUDGETS as readonly number[]).includes(value);
}

/**
 * Estima segundos efectivos por idea para `pace` usando la mediana robusta de duraciones válidas
 * (`1 s..300 s`) en los últimos 200 repasos de la cuenta, filtrando por ritmo, contraída hacia el prior del ritmo
 * (20 s ligero, 60 s profundo), más un recargo acotado por reintentos de fallos (`again`).
 */
export function estimateSecondsPerIdea(
  pace: Pace,
  recentReviews: readonly DurationReviewSample[] = [],
  now: Date = new Date(),
): number {
  const priorSec = PRIOR_SECONDS_PER_IDEA[pace];
  if (recentReviews.length === 0) return priorSec;
  const nowMs = now.getTime();
  // Si llegan más de 200 repasos (por ejemplo, de un almacén en memoria), quedarnos con los 200 más recientes <= now.
  let pool: readonly DurationReviewSample[];
  if (recentReviews.length > RECENT_DURATION_SAMPLE_LIMIT) {
    const dated: { review: DurationReviewSample; at: number }[] = [];
    for (const r of recentReviews) {
      const at = Date.parse(r.reviewedAt);
      if (Number.isFinite(at) && at <= nowMs) dated.push({ review: r, at });
    }
    dated.sort((a, b) => b.at - a.at);
    pool = dated.slice(0, RECENT_DURATION_SAMPLE_LIMIT).map((d) => d.review);
  } else {
    pool = recentReviews;
  }

  const durationsSec: number[] = [];
  let paceTotal = 0;
  let paceMisses = 0;
  for (const r of pool) {
    const at = Date.parse(r.reviewedAt);
    if (!Number.isFinite(at) || at > nowMs) continue;
    if (r.pace !== pace) continue;
    paceTotal += 1;
    if (r.grade === "again") paceMisses += 1;
    if (
      r.durationMs !== undefined &&
      Number.isFinite(r.durationMs) &&
      r.durationMs >= MIN_VALID_DURATION_MS &&
      r.durationMs <= MAX_VALID_DURATION_MS
    ) {
      durationsSec.push(r.durationMs / 1000);
    }
  }

  let baseSec = priorSec;
  const n = durationsSec.length;
  if (n > 0) {
    durationsSec.sort((a, b) => a - b);
    const mid = Math.floor(n / 2);
    const medianSec = n % 2 === 1 ? durationsSec[mid]! : (durationsSec[mid - 1]! + durationsSec[mid]!) / 2;
    baseSec = (n * medianSec + DURATION_PRIOR_WEIGHT * priorSec) / (n + DURATION_PRIOR_WEIGHT);
  }

  const shrunkMissRate = paceTotal > 0 ? paceMisses / (paceTotal + MISS_PRIOR_WEIGHT) : 0;
  const retryOverhead = Math.min(MAX_RETRY_OVERHEAD, shrunkMissRate);
  return baseSec * (1 + retryOverhead);
}

/**
 * Minutos estimados para una sesión de `itemCount` ideas en `pace`, usando `estimateSecondsPerIdea`.
 */
export function estimateSessionMinutes(
  itemCount: number,
  pace: Pace,
  recentReviews: readonly DurationReviewSample[] = [],
  now: Date = new Date(),
): number {
  if (itemCount <= 0) return 0;
  const secPerIdea = estimateSecondsPerIdea(pace, recentReviews, now);
  return Math.ceil((itemCount * secPerIdea) / 60);
}

/**
 * Cuántas ideas caben en un presupuesto explícito de `minutes` (2, 5, 10 o 20) para `pace`.
 * Siempre devuelve al menos 1 (para evitar sesiones vacías cuando hay ideas listas) y como mucho `MAX_SESSION_LIMIT` (100).
 */
export function sessionBudgetLimit(
  minutes: SessionMinutes,
  pace: Pace,
  recentReviews: readonly DurationReviewSample[] = [],
  now: Date = new Date(),
): number {
  const secPerIdea = estimateSecondsPerIdea(pace, recentReviews, now);
  const raw = Math.floor((minutes * 60) / secPerIdea);
  return Math.max(1, Math.min(MAX_SESSION_LIMIT, raw));
}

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
  /**
   * Usar enlaces activos de comprensión (ritmo profundo, docs/capa-aprendizaje.md):
   * bloques de contraste para ideas enlazadas con `contrast` y retroceso a
   * prerrequisitos activos cuando una idea vencida se resiste. Por defecto, `false`
   * en `buildSession`; `planSession` lo activa en ritmo `"deep"`.
   */
  useLinks?: boolean;
  /**
   * Recibe las ideas vencidas ya elegidas antes de que se miren sus tarjetas, temas y enlaces: quien los lea bajo
   * demanda puede leerlos juntos en vez de uno a uno. No cambia lo que se elige.
   */
  onPicked?: (items: readonly ScheduledIdea[]) => void;
}

/** Clave de agrupación para intercalar: primer tema, o el cuaderno. */
function topicOf(idea: Idea): string {
  return idea.topics[0] ?? `notebook:${idea.notebookId}`;
}

/** Reparte los elementos por clave y los saca por turnos, de forma que dos seguidos rara vez tengan la misma. */
export function interleaveBy<T>(items: readonly T[], keyOf: (item: T) => string, limit = Infinity): T[] {
  const buckets = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(item);
    else buckets.set(key, [item]);
  }
  let active = [...buckets.values()];
  const out: T[] = [];
  for (let round = 0; active.length > 0 && out.length < limit; round++) {
    const nextActive: T[][] = [];
    for (const q of active) {
      out.push(q[round]!);
      if (out.length >= limit) return out;
      if (round + 1 < q.length) nextActive.push(q);
    }
    active = nextActive;
  }
  return out;
}

/** `interleaveBy` por el tema de cada idea. */
export function interleaveByTopic<T extends { idea: Idea }>(items: T[], limit?: number): T[] {
  return interleaveBy(items, (item) => topicOf(item.idea), limit);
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
  const { due, fresh, early, prereqBefore } = selectSession(items, now, options);
  return orderSession(due, fresh, early, options.interleave ?? true, options.useLinks ?? false, prereqBefore);
}

const FORM_ORDER: Record<Form, number> = {
  recall: 0,
  explain: 1,
  apply: 2,
  connect: 3,
  tell: 4,
};

/** Idea vencida que se resiste: reaprendiéndose o con dos o más fallos previos. */
function isStruggling(item: ScheduledIdea): boolean {
  return item.state.phase === "relearning" || item.state.lapses >= 2;
}

function attachPrerequisites(
  pickedDue: ScheduledIdea[],
  activeById: ReadonlyMap<string, ScheduledIdea>,
  limit: number,
  nowMs: number,
  dueOnly = false,
): Map<string, string[]> {
  // Retroceso a prerrequisitos (solo con `useLinks`, ritmo profundo): si una
  // idea vencida se resiste y tiene un prerrequisito activo listo (no nuevo con
  // fecha futura), se trae a la sesión justo antes para comprobar la base.
  // Con `dueOnly` (`allDue`), no se añaden ideas no vencidas ni nuevas: solo se
  // respeta el orden de prerrequisitos que ya estén entre las vencidas.
  const prereqBefore = new Map<string, string[]>();
  if (pickedDue.length === 0) return prereqBefore;
  const dueIds = new Set(pickedDue.map((i) => i.idea.id));
  const pinnedIds = new Set<string>();
  for (const item of [...pickedDue]) {
    if (!isStruggling(item)) continue;
    for (const link of item.idea.links) {
      if (link.type !== "prerequisite" || link.ideaId === item.idea.id) continue;
      const prereq = activeById.get(link.ideaId);
      if (!prereq) continue;
      // Respetar siempre la espera deliberada de ideas nuevas con fecha futura.
      if (prereq.state.phase === "new" && Date.parse(prereq.state.due) > nowMs) continue;
      if (dueOnly && !dueIds.has(prereq.idea.id)) continue;
      const list = prereqBefore.get(item.idea.id) ?? [];
      if (!list.includes(prereq.idea.id)) list.push(prereq.idea.id);
      prereqBefore.set(item.idea.id, list);
      pinnedIds.add(item.idea.id);
      pinnedIds.add(prereq.idea.id);
      if (dueIds.has(prereq.idea.id)) continue;
      if (pickedDue.length < limit) {
        pickedDue.push(prereq);
        dueIds.add(prereq.idea.id);
      } else {
        // Sustituir la última idea no comprometida del final (menor prioridad).
        let dropIndex = -1;
        for (let idx = pickedDue.length - 1; idx >= 0; idx--) {
          const candidate = pickedDue[idx]!;
          if (!pinnedIds.has(candidate.idea.id) && !isStruggling(candidate)) {
            dropIndex = idx;
            break;
          }
        }
        if (dropIndex >= 0) {
          dueIds.delete(pickedDue[dropIndex]!.idea.id);
          pickedDue.splice(dropIndex, 1);
          pickedDue.push(prereq);
          dueIds.add(prereq.idea.id);
        }
      }
    }
  }
  return prereqBefore;
}

function hasUnstartedPrereq(item: ScheduledIdea, activeById: ReadonlyMap<string, ScheduledIdea>): boolean {
  return item.idea.links.some((l) => {
    if (l.type !== "prerequisite" || l.ideaId === item.idea.id) return false;
    const prereq = activeById.get(l.ideaId);
    return prereq !== undefined && prereq.state.phase === "new";
  });
}

// El plan reserva la puente antes de ordenar las vencidas. La selección de
// nuevas sí necesita conocer todos los temas y prerrequisitos antes de aplicar ambos topes.
function selectSession(
  items: ScheduledIdea[],
  now: Date = new Date(),
  {
    limit = LIGHT_SESSION_SIZE,
    newLimit = DEFAULT_NEW_LIMIT,
    interleave = true,
    retrievability,
    ahead = false,
    useLinks = false,
    onPicked,
  }: SessionOptions,
  dueOnly = false,
) {
  const t = now.getTime();
  const dueAt = (i: ScheduledIdea) => Date.parse(i.state.due);
  const active = items.filter((i) => !i.status || i.status === "active");
  let activeById: Map<string, ScheduledIdea> | undefined;
  const getActiveById = () => (activeById ??= new Map(active.map((i) => [i.idea.id, i])));
  // A igual probabilidad de recuerdo, lo más atrasado primero.
  const dueEntries: { item: ScheduledIdea; dueMs: number; key: number }[] = [];
  for (const item of active) {
    if (item.state.phase === "new") continue;
    const dueMs = dueAt(item);
    if (dueMs <= t) {
      dueEntries.push({ item, dueMs, key: retrievability ? retrievability(item.state, now) : dueMs });
    }
  }
  dueEntries.sort((a, b) => a.key - b.key || a.dueMs - b.dueMs);
  const totalDue = dueEntries.length;
  const pickedDue = dueEntries.slice(0, limit).map(({ item }) => item);
  onPicked?.(pickedDue);

  const prereqBefore = useLinks
    ? attachPrerequisites(pickedDue, getActiveById(), limit, t, dueOnly)
    : new Map<string, string[]>();

  const pickedIds = new Set(pickedDue.map((i) => i.idea.id));
  const slots = dueOnly ? 0 : Math.min(newLimit, Math.max(0, limit - pickedDue.length));
  const fresh =
    slots > 0 ? active.filter((i) => i.state.phase === "new" && dueAt(i) <= t && !pickedIds.has(i.idea.id)) : [];
  // Prerrequisitos al introducir nuevas: una idea nueva cuyo prerrequisito activo
  // aún está sin empezar (`phase === "new"`) espera detrás de las que ya tienen base.
  // Si todas quedaran bloqueadas (por ejemplo por un ciclo), se relaja para no atascar la sesión.
  const readyFresh = fresh.length > 0 ? fresh.filter((item) => !hasUnstartedPrereq(item, getActiveById())) : fresh;
  const freshPool = readyFresh.length > 0 ? readyFresh : fresh;
  const pickedFresh = interleave ? interleaveByTopic(freshPool, slots) : freshPool.slice(0, slots);
  for (const item of pickedFresh) pickedIds.add(item.idea.id);

  const room = dueOnly ? 0 : Math.max(0, limit - pickedDue.length - pickedFresh.length);
  let pickedAhead: ScheduledIdea[] = [];
  if (ahead && room > 0) {
    const aheadEntries: { item: ScheduledIdea; dueMs: number; key: number }[] = [];
    for (const item of active) {
      if (item.state.phase === "new" || pickedIds.has(item.idea.id)) continue;
      const dueMs = dueAt(item);
      if (dueMs > t) {
        aheadEntries.push({ item, dueMs, key: retrievability ? retrievability(item.state, now) : dueMs });
      }
    }
    aheadEntries.sort((a, b) => a.key - b.key || a.dueMs - b.dueMs);
    pickedAhead = aheadEntries.slice(0, room).map(({ item }) => item);
  }
  return { due: pickedDue, fresh: pickedFresh, early: pickedAhead, prereqBefore, totalDue };
}

/**
 * Ordena las ideas vencidas con enlaces activos (ritmo profundo):
 * 1. Empareja ideas enlazadas con `contrast` (en cualquiera de los dos sentidos)
 *    para entrenar la discriminación entre ellas.
 * 2. Coloca cualquier prerrequisito traído por retroceso justo antes de la idea
 *    que se resiste (tolerando ciclos si los hubiera).
 */
function orderWithLinks(items: ScheduledIdea[], prereqBefore: ReadonlyMap<string, string[]>): ScheduledIdea[] {
  if (items.length <= 1) return items;
  const byId = new Map(items.map((i) => [i.idea.id, i]));
  const contrasts = new Map<string, string[]>();
  const addContrast = (a: string, b: string) => {
    if (a === b || !byId.has(a) || !byId.has(b)) return;
    const list = contrasts.get(a) ?? [];
    if (!list.includes(b)) list.push(b);
    contrasts.set(a, list);
  };
  for (const item of items) {
    for (const link of item.idea.links) {
      if (link.type === "contrast") {
        addContrast(item.idea.id, link.ideaId);
        addContrast(link.ideaId, item.idea.id);
      }
    }
  }

  // 1. Emparejar contrastes manteniendo el orden relativo del resto.
  const paired: ScheduledIdea[] = [];
  const placed = new Set<string>();
  for (const item of items) {
    if (placed.has(item.idea.id)) continue;
    placed.add(item.idea.id);
    paired.push(item);
    for (const partnerId of contrasts.get(item.idea.id) ?? []) {
      if (placed.has(partnerId)) continue;
      // No adelantar un dependiente antes de su prerrequisito si todavía falta colocarlo.
      const needed = prereqBefore.get(partnerId) ?? [];
      if (needed.some((p) => byId.has(p) && !placed.has(p))) continue;
      const partner = byId.get(partnerId);
      if (partner) {
        placed.add(partnerId);
        paired.push(partner);
      }
    }
  }

  if (prereqBefore.size === 0) return paired;

  // 2. Garantizar que cada prerrequisito de retroceso aparece antes de la idea que lo necesita.
  const out: ScheduledIdea[] = [];
  const emitted = new Set<string>();
  const visiting = new Set<string>();
  const emit = (item: ScheduledIdea) => {
    const id = item.idea.id;
    if (emitted.has(id) || visiting.has(id)) return;
    visiting.add(id);
    for (const prereqId of prereqBefore.get(id) ?? []) {
      const prereq = byId.get(prereqId);
      if (prereq && !emitted.has(prereqId) && !visiting.has(prereqId)) emit(prereq);
    }
    visiting.delete(id);
    emitted.add(id);
    out.push(item);
  };
  for (const item of paired) emit(item);
  return out;
}

function orderSession(
  due: ScheduledIdea[],
  fresh: ScheduledIdea[],
  early: ScheduledIdea[],
  interleave: boolean,
  useLinks = false,
  prereqBefore: ReadonlyMap<string, string[]> = new Map(),
) {
  const orderedDue = interleave ? interleaveByTopic(due) : [...due];
  const finalDue = useLinks ? orderWithLinks(orderedDue, prereqBefore) : orderedDue;
  const orderedEarly = interleave ? interleaveByTopic(early) : [...early];
  return [...finalDue, ...fresh, ...orderedEarly];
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
  if (idea.cards.length === 1) return idea.cards[0]!;
  const settled = state.phase === "review";
  const ladder = (c: Card) => FORM_ORDER[c.form];
  let candidates: Card[];
  if (!settled) {
    const recall = idea.cards.filter((c) => c.form === "recall");
    if (recall.length > 0) {
      return recall[state.reps % recall.length]!;
    }
  }
  if (pace === "light") {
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
    if (r.form === "recall" && r.grade !== "again" && Date.parse(r.reviewedAt) <= nowMs) {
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
    const ms = Date.parse(r.reviewedAt);
    if (ms <= nowMs && ms > latest) latest = ms;
  }
  return Number.isFinite(latest) ? new Date(latest) : undefined;
}

function latestStateReviewMs(items: readonly ScheduledIdea[], nowMs: number): number | undefined {
  let latest = -Infinity;
  for (const item of items) {
    if (!item.state.lastReview) continue;
    const ms = Date.parse(item.state.lastReview);
    if (ms <= nowMs && ms > latest) latest = ms;
  }
  return Number.isFinite(latest) ? latest : undefined;
}

/**
 * Ideas con evidencia de recuperación en `recall`. Solo se pregunta por las candidatas a puente, así que en vez de un
 * conjunto con todas puede ser quien lo consulte una a una.
 */
export type RecalledIds = Pick<ReadonlySet<string>, "has">;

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
  recalledIds: RecalledIds;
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
  const ladder = (c: Card) => FORM_ORDER[c.form];
  let best: { item: ScheduledIdea; deepCards: Card[]; hasWritten: boolean } | undefined;
  for (const item of candidates) {
    if (item.status && item.status !== "active") continue;
    if (item.state.phase !== "review") continue;
    const dueMs = Date.parse(item.state.due);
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
  recalledIds?: RecalledIds;
  /**
   * Instante del repaso más reciente de cualquier idea de la cuenta (ver
   * `lastReviewedAt`), para no reservar como puente ideas que ya estaban
   * vencidas cuando la persona repasó por última vez.
   */
  lastReviewedAt?: Date | string | null;
  /**
   * Presupuesto explícito de tiempo en minutos (`2`, `5`, `10` o `20`). Ignora `sessionSize`,
   * acotado por `MAX_SESSION_LIMIT` (100). Incompatible con `allDue`, `limit` y `ahead`.
   */
  minutes?: SessionMinutes;
  /**
   * Cuando es `true`, devuelve solo ideas ya empezadas y vencidas (sin nuevas ni adelantadas),
   * ignorando `sessionSize`, hasta `MAX_SESSION_LIMIT` (100). Incompatible con `minutes`, `limit` y `ahead`.
   */
  allDue?: boolean;
  /** Repasos recientes (hasta 200) para estimar la duración mediana por ritmo y el recargo por fallos. */
  recentReviews?: readonly DurationReviewSample[];
}

export interface PlannedSessionItem {
  entry: ScheduledIdea;
  card: Card;
}

export interface PlannedSession {
  items: PlannedSessionItem[];
  /** Solo en ligero: idea reservada fuera de `items` y ofrecida al final con tarjeta profunda. */
  bridge?: PlannedSessionItem;
  /** Solo con presupuesto explícito (`minutes` o `allDue`): total de ideas ya empezadas y vencidas en el ámbito. */
  totalDue?: number;
  /** Solo con presupuesto explícito (`minutes` o `allDue`): cierto si quedaron ideas vencidas fuera de esta sesión. */
  hasMoreDue?: boolean;
  /** Solo con presupuesto explícito (`minutes` o `allDue`): duración estimada de esta sesión en minutos. */
  estimatedMinutes?: number;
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
 * - Con `minutes` (`2`, `5`, `10` o `20`) o `allDue: true`, se ignora `sessionSize`
 *   (siempre acotado por `MAX_SESSION_LIMIT`), se añaden `totalDue`, `hasMoreDue`
 *   y `estimatedMinutes` y se rechazan conflictos con `limit`, `ahead` o entre sí.
 */
export function planSession(
  items: ScheduledIdea[],
  now: Date = new Date(),
  {
    pace = "light",
    sessionSize = LIGHT_SESSION_SIZE,
    limit,
    newLimit,
    interleave = true,
    retrievability,
    ahead = false,
    useLinks,
    onPicked,
    recalledIds,
    lastReviewedAt: lastReviewOpt,
    minutes,
    allDue = false,
    recentReviews,
  }: PlanSessionOptions = {},
): PlannedSession {
  if (minutes !== undefined && !isSessionMinutes(minutes)) {
    throw new RangeError("minutes must be 2, 5, 10, or 20");
  }
  if (minutes !== undefined && allDue) {
    throw new RangeError("minutes and allDue cannot be combined");
  }
  const hasExplicitBudget = minutes !== undefined || allDue;
  if (hasExplicitBudget && limit !== undefined) {
    throw new RangeError("minutes and allDue cannot be combined with limit");
  }
  if (hasExplicitBudget && ahead) {
    throw new RangeError("minutes and allDue cannot be combined with ahead");
  }

  const effectiveLimit = allDue
    ? MAX_SESSION_LIMIT
    : minutes !== undefined
      ? sessionBudgetLimit(minutes, pace, recentReviews ?? [], now)
      : limitFor(pace, sessionSize, limit);
  const effectiveNewLimit = allDue
    ? 0
    : newLimit ?? newLimitForSession(minutes !== undefined ? effectiveLimit : sessionSize);
  const effectiveUseLinks = useLinks ?? pace === "deep";

  const { due, fresh, early, prereqBefore, totalDue } = selectSession(
    items,
    now,
    {
      limit: effectiveLimit,
      newLimit: effectiveNewLimit,
      interleave,
      ahead,
      useLinks: effectiveUseLinks,
      ...(retrievability ? { retrievability } : {}),
      ...(onPicked ? { onPicked } : {}),
    },
    allDue,
  );

  // Hipótesis: solo reservamos puente si hay al menos otra idea en `items` y la
  // candidata venció después del último repaso de la cuenta; si se salta tras
  // repasar otras ideas, en la siguiente sesión ya no se reserva y entra en `items`.
  let bridgePick: BridgeSelection | undefined;
  if (pace === "light" && !hasExplicitBudget && !ahead && due.length + fresh.length >= 2 && recalledIds) {
    const fallbackLastReviewMs = lastReviewOpt === undefined ? latestStateReviewMs(items, now.getTime()) : undefined;
    const effectiveLastReviewedAt =
      lastReviewOpt !== undefined ? lastReviewOpt : fallbackLastReviewMs !== undefined ? new Date(fallbackLastReviewMs) : null;
    bridgePick = pickBridge(due, "light", { now, recalledIds, lastReviewedAt: effectiveLastReviewedAt });
  }

  const remainingDue = bridgePick ? due.filter((entry) => entry.idea.id !== bridgePick.item.idea.id) : due;
  const ordered = orderSession(remainingDue, fresh, early, interleave, effectiveUseLinks, prereqBefore);
  const plannedItems = ordered.map((entry) => ({ entry, card: pickCard(entry.idea, entry.state, pace) }));

  if (!hasExplicitBudget) {
    return {
      items: plannedItems,
      ...(bridgePick ? { bridge: { entry: bridgePick.item, card: bridgePick.card } } : {}),
    };
  }

  // Un presupuesto explícito reserva todo el tiempo para las preguntas del ritmo
  // elegido. Una puente opcional podría dejar una vencida fuera de «todas».
  const includedDue = plannedItems.filter(({ entry }) =>
    entry.state.phase !== "new" && Date.parse(entry.state.due) <= now.getTime(),
  ).length;
  return {
    items: plannedItems,
    totalDue,
    hasMoreDue: totalDue > includedDue,
    estimatedMinutes: estimateSessionMinutes(plannedItems.length, pace, recentReviews ?? [], now),
  };
}

/** Lo que se ha practicado una idea: cuántas respuestas y cuándo fue la última. */
export interface PracticeRecord {
  count: number;
  lastAt: string;
}

/** Idea sugerida que debe abrir la práctica apuntando a la forma que se resistió. */
export interface PracticeTarget {
  ideaId: string;
  /** Forma objetivo (incluidas formas profundas); si la idea no tiene tarjeta en esa forma, cae a `pickCard`. */
  form?: Form;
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
  /**
   * Idea prioritaria (por ejemplo la sugerida por `learningProgress`): va primera y apunta
   * a su forma fallada rotando entre sus tarjetas disponibles, sin forzar al resto de ideas.
   */
  target?: PracticeTarget;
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
  { pace = "light", sessionSize = LIGHT_SESSION_SIZE, limit, retrievability, practiced, target }: PracticeOptions = {},
): PlannedSessionItem[] {
  const effectiveLimit = limitFor(pace, sessionSize, limit);
  const active = items.filter((i) => !i.status || i.status === "active");
  const targetItem = target ? active.find((i) => i.idea.id === target.ideaId) : undefined;
  const pool = targetItem ? active.filter((i) => i.idea.id !== targetItem.idea.id) : active;
  const restLimit = targetItem ? Math.max(0, effectiveLimit - 1) : effectiveLimit;

  const pickedRest = pool
    .map((item) => {
      const record = practiced?.get(item.idea.id);
      return {
        item,
        last: record ? Date.parse(record.lastAt) : 0,
        recall: retrievability ? retrievability(item.state, now) : 0,
      };
    })
    .sort((a, b) => a.last - b.last || a.recall - b.recall)
    .slice(0, restLimit)
    .map(({ item }) => item);

  const ordered = targetItem && effectiveLimit > 0 ? [targetItem, ...interleaveByTopic(pickedRest)] : interleaveByTopic(pickedRest);
  return ordered.map((entry) => {
    const reps = entry.state.reps + (practiced?.get(entry.idea.id)?.count ?? 0);
    if (targetItem && entry.idea.id === targetItem.idea.id && target?.form) {
      const matching = entry.idea.cards.filter((c) => c.form === target.form);
      if (matching.length > 0) {
        return { entry, card: matching[reps % matching.length]! };
      }
    }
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

function firstTopics(first: ScheduledIdea[], second: ScheduledIdea[]): string[] {
  const out: string[] = [];
  for (const list of [first, second]) {
    for (const item of list) {
      const topic = item.idea.topics[0];
      if (topic !== undefined && !out.includes(topic)) {
        out.push(topic);
        if (out.length === 3) return out;
      }
    }
  }
  return out;
}

/** Hoy cuenta la sesión sin la puente opcional. Se conserva la estimación
 * anterior con puente incluida para quienes aún muestran la cifra global. */
export function previewSessions(
  items: ScheduledIdea[],
  now: Date,
  options: Pick<PlanSessionOptions, "sessionSize" | "retrievability" | "recalledIds" | "lastReviewedAt" | "onPicked">,
) {
  const t = now.getTime();
  const sessionSize = options.sessionSize ?? LIGHT_SESSION_SIZE;
  const effectiveNewLimit = newLimitForSession(sessionSize);
  const lightLimit = limitFor("light", sessionSize, undefined);
  const deepLimit = limitFor("deep", sessionSize, undefined);

  const activeById = new Map<string, ScheduledIdea>();
  const dueEntries: { item: ScheduledIdea; dueMs: number; key: number }[] = [];
  const allReadyFresh: ScheduledIdea[] = [];
  const needFallbackLastReview = options.lastReviewedAt === undefined;
  let latestActiveReviewMs = -Infinity;

  for (const item of items) {
    if (item.status && item.status !== "active") continue;
    activeById.set(item.idea.id, item);
    if (needFallbackLastReview && item.state.lastReview) {
      const ms = Date.parse(item.state.lastReview);
      if (ms <= t && ms > latestActiveReviewMs) latestActiveReviewMs = ms;
    }
    const dueMs = Date.parse(item.state.due);
    if (dueMs > t) continue;
    if (item.state.phase === "new") {
      allReadyFresh.push(item);
    } else {
      dueEntries.push({
        item,
        dueMs,
        key: options.retrievability ? options.retrievability(item.state, now) : dueMs,
      });
    }
  }

  dueEntries.sort((a, b) => a.key - b.key || a.dueMs - b.dueMs);
  options.onPicked?.(dueEntries.slice(0, Math.max(lightLimit, deepLimit)).map(({ item }) => item));

  const unblockedFresh =
    allReadyFresh.length > 0 ? allReadyFresh.filter((item) => !hasUnstartedPrereq(item, activeById)) : [];
  const baseFreshPool = unblockedFresh.length > 0 ? unblockedFresh : allReadyFresh;

  // Ritmo ligero
  const lightDue = dueEntries.slice(0, lightLimit).map(({ item }) => item);
  const lightSlots = Math.min(effectiveNewLimit, Math.max(0, lightLimit - lightDue.length));
  const lightFresh = lightSlots > 0 ? interleaveByTopic(baseFreshPool, lightSlots) : [];
  const effectiveLastReviewedAt =
    options.lastReviewedAt !== undefined
      ? options.lastReviewedAt
      : Number.isFinite(latestActiveReviewMs)
        ? new Date(latestActiveReviewMs)
        : null;
  const bridgePick =
    lightDue.length + lightFresh.length >= 2 && options.recalledIds
      ? pickBridge(lightDue, "light", { now, recalledIds: options.recalledIds, lastReviewedAt: effectiveLastReviewedAt })
      : undefined;
  const lightRemainingDue = bridgePick ? lightDue.filter((entry) => entry.idea.id !== bridgePick.item.idea.id) : lightDue;
  const lightOrderedDue = interleaveByTopic(lightRemainingDue);
  const lightCount = lightOrderedDue.length + lightFresh.length;
  const light: SessionPreview = {
    due: lightOrderedDue.length,
    new: lightFresh.length,
    topics: firstTopics(lightOrderedDue, lightFresh),
    bridge: !!bridgePick,
    estimatedMinutes: estimateLightMinutes(lightCount),
  };

  // Ritmo profundo
  const deepDue = dueEntries.slice(0, deepLimit).map(({ item }) => item);
  const prereqBefore = attachPrerequisites(deepDue, activeById, deepLimit, t);
  const deepSlots = Math.min(effectiveNewLimit, Math.max(0, deepLimit - deepDue.length));
  let deepFresh: ScheduledIdea[] = [];
  if (deepSlots > 0) {
    if (prereqBefore.size > 0) {
      const deepPickedIds = new Set(deepDue.map((i) => i.idea.id));
      const deepUnblocked = unblockedFresh.filter((i) => !deepPickedIds.has(i.idea.id));
      const deepFreshPool =
        deepUnblocked.length > 0 ? deepUnblocked : allReadyFresh.filter((i) => !deepPickedIds.has(i.idea.id));
      deepFresh = interleaveByTopic(deepFreshPool, deepSlots);
    } else {
      deepFresh = interleaveByTopic(baseFreshPool, deepSlots);
    }
  }
  const deepOrderedDue = orderWithLinks(interleaveByTopic(deepDue), prereqBefore);
  let pulledNew = 0;
  if (prereqBefore.size > 0) {
    for (const item of deepOrderedDue) {
      if (item.state.phase === "new") pulledNew += 1;
    }
  }
  const deepNewCount = pulledNew + deepFresh.length;
  const deep: SessionPreview = {
    due: deepOrderedDue.length + deepFresh.length - deepNewCount,
    new: deepNewCount,
    topics: firstTopics(deepOrderedDue, deepFresh),
    bridge: false,
  };

  return {
    due: dueEntries.length,
    new: allReadyFresh.length,
    next: { light, deep },
    estimatedMinutes: estimateLightMinutes(light.due + light.new + Number(light.bridge)),
  };
}
