import { Form, type Card, type Idea, type Pace } from "@mnemia/format";
import type { SchedulingState } from "./fsrs.js";

/** Una idea con el progreso de una persona. */
export interface ScheduledIdea {
  idea: Idea;
  state: SchedulingState;
}

export interface SessionOptions {
  /** Máximo de ideas en la sesión. */
  limit?: number;
  /** Máximo de ideas nuevas por sesión. */
  newLimit?: number;
  /**
   * Intercalado (Make It Stick): mezclar temas en vez de repasarlos en
   * bloque. Mejora la discriminación entre ideas parecidas.
   */
  interleave?: boolean;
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
 * Construye la sesión de repaso de hoy: primero las ideas vencidas (lo más
 * atrasado primero) y luego algunas nuevas, hasta `limit`. Cada grupo se
 * intercala por temas por separado, para que quien corte la sesión a medias
 * haya visto antes lo vencido.
 */
export function buildSession(
  items: ScheduledIdea[],
  now: Date = new Date(),
  { limit = 50, newLimit = 10, interleave = true }: SessionOptions = {},
): ScheduledIdea[] {
  const t = now.getTime();
  const due = items
    .filter((i) => i.state.phase !== "new" && new Date(i.state.due).getTime() <= t)
    .sort((a, b) => new Date(a.state.due).getTime() - new Date(b.state.due).getTime());
  const fresh = items.filter((i) => i.state.phase === "new").slice(0, newLimit);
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
