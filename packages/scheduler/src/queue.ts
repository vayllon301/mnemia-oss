import type { Grade } from "@mnemia/format";
import { lightFeedback, type LightFeedback } from "./light.js";

/**
 * Cola de una sesión de repaso, serializable a JSON para poder guardarla y
 * retomarla.
 *
 * Aplica el reaprendizaje dentro de la sesión: una idea fallada vuelve más
 * tarde, con al menos `gap` ideas por medio, hasta que se acierta una vez. La
 * cola solo decide el orden: no guarda repasos ni toca el progreso.
 */
export interface ReviewQueue {
  /** Ideas pendientes, por id; la primera es la actual. */
  pending: string[];
  /** Fallos de cada idea en esta sesión. */
  failures: Record<string, number>;
  /** Ideas ya acertadas en esta sesión. */
  completed: string[];
  /** Respuestas dadas en total, contando las repeticiones. */
  answered: number;
}

export interface QueueOptions {
  /** Ideas mínimas entre un fallo y su repetición. */
  gap?: number;
}

export function createQueue(ideaIds: string[]): ReviewQueue {
  return { pending: [...new Set(ideaIds)], failures: {}, completed: [], answered: 0 };
}

export function currentIdeaId(queue: ReviewQueue): string | undefined {
  return queue.pending[0];
}

export function isFinished(queue: ReviewQueue): boolean {
  return queue.pending.length === 0;
}

/** Ideas que faltan por acertar (distintas), para mostrar el progreso. */
export function remaining(queue: ReviewQueue): number {
  return queue.pending.length;
}

export interface QueueAnswer {
  queue: ReviewQueue;
  feedback: LightFeedback;
}

/**
 * Registra la respuesta a la idea actual y devuelve la cola siguiente (la que
 * se pasa no cambia). `historicFailures` son los fallos de la idea en todo su
 * historial, contando este; con los de la sesión decide la pregunta de porqué.
 */
export function answerCurrent(
  queue: ReviewQueue,
  ideaId: string,
  grade: Grade,
  { gap = 3 }: QueueOptions = {},
  historicFailures = 0,
): QueueAnswer {
  if (queue.pending[0] !== ideaId) {
    throw new Error(`La idea ${ideaId} no es la que toca ahora en la sesión.`);
  }
  const rest = queue.pending.slice(1);
  const failures = { ...queue.failures };
  const completed = [...queue.completed];
  if (grade === "again") {
    failures[ideaId] = (failures[ideaId] ?? 0) + 1;
    rest.splice(Math.min(gap, rest.length), 0, ideaId);
  } else {
    completed.push(ideaId);
  }
  const totalFailures = Math.max(failures[ideaId] ?? 0, historicFailures);
  return {
    queue: { pending: rest, failures, completed, answered: queue.answered + 1 },
    feedback: lightFeedback(grade, totalFailures),
  };
}
