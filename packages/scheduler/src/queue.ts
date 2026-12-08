import type { Grade, IdeaStatus } from "@mnemia/format";
import { lightFeedback, type LightFeedback } from "./light.js";

/**
 * Cola de una sesión de repaso, serializable a JSON para poder guardarla y
 * retomarla.
 *
 * Aplica el reaprendizaje dentro de la sesión: una idea fallada vuelve más
 * tarde, con al menos `gap` ideas por medio, hasta que se acierta una vez. Si
 * quedan menos ideas pendientes que `gap`, vuelve al final, y si no queda
 * ninguna otra se repite enseguida: la sesión no se alarga con ideas ya
 * acertadas para hacer hueco. La cola solo decide el orden: no guarda repasos
 * ni toca el progreso.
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
  /** Ideas mínimas entre un fallo y su repetición, mientras queden tantas pendientes. */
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

export type QueueRemovalReason = "archived" | "inbox" | "deleted";

export interface RemovedQueueIdea {
  ideaId: string;
  reason: QueueRemovalReason;
}

export interface ReconciledQueue {
  queue: ReviewQueue;
  removed: RemovedQueueIdea[];
}

function cloneFailures(failures: Readonly<Record<string, number>>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(failures)) {
    Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/**
 * Reconcilia una cola de sesión con la situación actual de sus ideas: quita de
 * `pending` las que ya no estén activas (archivadas, devueltas a la bandeja o
 * borradas) y devuelve cuáles salieron y por qué, sin mutar la cola recibida.
 */
export function reconcileQueue(
  queue: ReviewQueue,
  statusOf: (ideaId: string) => IdeaStatus | "deleted",
): ReconciledQueue {
  const pending: string[] = [];
  const removed: RemovedQueueIdea[] = [];
  for (const ideaId of queue.pending) {
    const status = statusOf(ideaId);
    if (status === "active") {
      pending.push(ideaId);
    } else {
      removed.push({ ideaId, reason: status });
    }
  }
  return {
    queue: {
      pending,
      failures: cloneFailures(queue.failures),
      completed: [...queue.completed],
      answered: queue.answered,
    },
    removed,
  };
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
  const completed = [...queue.completed];
  // Un id puede llamarse como algo que ya tiene cualquier objeto ("constructor"): solo cuentan los fallos apuntados.
  const before = Object.hasOwn(queue.failures, ideaId) ? queue.failures[ideaId]! : 0;
  const sessionFailures = grade === "again" ? before + 1 : before;
  // Siempre una copia: la cola devuelta no comparte nada con la que se pasó.
  const failures = cloneFailures(queue.failures);
  if (grade === "again") {
    Object.defineProperty(failures, ideaId, {
      value: sessionFailures,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    rest.splice(Math.min(gap, rest.length), 0, ideaId);
  } else {
    completed.push(ideaId);
  }
  return {
    queue: { pending: rest, failures, completed, answered: queue.answered + 1 },
    feedback: lightFeedback(grade, Math.max(sessionFailures, historicFailures)),
  };
}
