import type { Card } from "@mnemia/format";
import type { SchedulingState } from "./fsrs.js";

export interface ScheduledCard {
  card: Card;
  state: SchedulingState;
}

export interface SessionOptions {
  /** Máximo de tarjetas en la sesión. */
  limit?: number;
  /** Máximo de tarjetas nuevas por sesión. */
  newLimit?: number;
  /**
   * Intercalado (Make It Stick): mezclar conceptos en vez de repasarlos en
   * bloque. Mejora la discriminación entre ideas parecidas.
   */
  interleave?: boolean;
}

/** Clave de agrupación para intercalar: primer concepto, o el mazo. */
function topicOf(card: Card): string {
  return card.concepts[0] ?? `deck:${card.deckId}`;
}

/**
 * Reparte las tarjetas por temas y las saca por turnos, de forma que dos
 * tarjetas seguidas rara vez sean del mismo tema.
 */
export function interleaveByTopic<T extends { card: Card }>(items: T[]): T[] {
  const buckets = new Map<string, T[]>();
  for (const item of items) {
    const key = topicOf(item.card);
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
 * Construye la sesión de repaso de hoy: primero lo vencido (lo más atrasado
 * primero), luego algunas nuevas, todo intercalado por temas.
 */
export function buildSession(
  items: ScheduledCard[],
  now: Date = new Date(),
  { limit = 50, newLimit = 10, interleave = true }: SessionOptions = {},
): ScheduledCard[] {
  const t = now.getTime();
  const due = items
    .filter((i) => i.state.phase !== "new" && new Date(i.state.due).getTime() <= t)
    .sort((a, b) => new Date(a.state.due).getTime() - new Date(b.state.due).getTime());
  const fresh = items.filter((i) => i.state.phase === "new").slice(0, newLimit);
  const picked = [...due, ...fresh].slice(0, limit);
  return interleave ? interleaveByTopic(picked) : picked;
}
