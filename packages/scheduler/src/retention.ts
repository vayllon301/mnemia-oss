import type { Review } from "@mnemia/format";
import { createScheduler, newSchedulingState } from "./fsrs.js";

export interface RetentionOptions {
  /** Ventana hacia atrás desde `now`, en días. Por defecto, 30. */
  days?: number;
}

const MS_PER_DAY = 86_400_000;

/**
 * Retención real sobre ideas ya asentadas (`phase === "review"` en el momento
 * del repaso) en los últimos `days` días: proporción de respuestas que no son
 * `again`, comparable directamente con la retención objetivo de FSRS (0,90).
 *
 * Se evalúa el estado de la idea justo antes de cada repaso (repitiendo su
 * historial con FSRS) en lugar de mirar su fase actual: si se mirara la fase
 * actual, fallar una idea asentada la pasaría a `relearning` y haría
 * desaparecer el propio fallo de la medida. Devuelve `null` sin datos.
 */
export function retention(
  reviews: Pick<Review, "id" | "ideaId" | "grade" | "reviewedAt">[],
  now: Date = new Date(),
  { days = 30 }: RetentionOptions = {},
): number | null {
  if (reviews.length === 0) return null;
  const nowMs = now.getTime();
  const cutoff = nowMs - days * MS_PER_DAY;
  const byIdea = new Map<string, Pick<Review, "id" | "grade" | "reviewedAt">[]>();
  for (const r of reviews) {
    const list = byIdea.get(r.ideaId);
    if (list) list.push(r);
    else byIdea.set(r.ideaId, [r]);
  }
  const scheduler = createScheduler({ fuzz: false });
  let total = 0;
  let hits = 0;
  for (const list of byIdea.values()) {
    const ordered = list
      .map((r) => ({ id: r.id, grade: r.grade, at: new Date(r.reviewedAt).getTime() }))
      .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    let state = newSchedulingState(new Date(0));
    for (const r of ordered) {
      if (r.at > nowMs) continue;
      if (r.at >= cutoff && state.phase === "review") {
        total += 1;
        if (r.grade !== "again") hits += 1;
      }
      state = scheduler.review(state, r.grade, new Date(r.at));
    }
  }
  return total === 0 ? null : hits / total;
}
