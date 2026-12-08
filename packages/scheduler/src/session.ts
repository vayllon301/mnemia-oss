import { Form, type Card, type Idea, type Pace } from "@mnemia/format";
import type { SchedulingState } from "./fsrs.js";

/** Una idea con el progreso de una persona. */
export interface ScheduledIdea {
  idea: Idea;
  state: SchedulingState;
}

/** Ideas de una sesión corta: el tope por defecto, unos cinco minutos en ritmo ligero. */
export const LIGHT_SESSION_SIZE = 15;

export interface SessionOptions {
  /** Máximo de ideas en la sesión. Por defecto, `LIGHT_SESSION_SIZE`. */
  limit?: number;
  /** Máximo de ideas nuevas por sesión. */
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
 * atrasado) y luego algunas nuevas, hasta `limit`. Una idea nueva solo entra
 * cuando ha llegado su fecha. Cada grupo se intercala por temas por separado,
 * para que quien corte la sesión a medias haya visto antes lo vencido.
 */
export function buildSession(
  items: ScheduledIdea[],
  now: Date = new Date(),
  { limit = LIGHT_SESSION_SIZE, newLimit = 10, interleave = true, retrievability }: SessionOptions = {},
): ScheduledIdea[] {
  const t = now.getTime();
  const dueAt = (i: ScheduledIdea) => new Date(i.state.due).getTime();
  const key = new Map(
    items
      .filter((i) => i.state.phase !== "new" && dueAt(i) <= t)
      .map((i) => [i, retrievability ? retrievability(i.state, now) : dueAt(i)] as const),
  );
  // A igual probabilidad de recuerdo, lo más atrasado primero.
  const due = [...key.keys()].sort((a, b) => key.get(a)! - key.get(b)! || dueAt(a) - dueAt(b));
  const fresh = items.filter((i) => i.state.phase === "new" && dueAt(i) <= t).slice(0, newLimit);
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
