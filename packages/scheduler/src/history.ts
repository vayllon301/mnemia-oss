import type { Review } from "@silgori/format";
import { compareCodePoints } from "./compare.js";
import {
  createEmptyCard,
  fromFsrs,
  getFsrsEngine,
  gradeToRating,
  newSchedulingState,
  type Scheduler,
  type SchedulingState,
} from "./fsrs.js";

type Reviewed = Pick<Review, "id" | "grade" | "reviewedAt">;

/**
 * Progreso de una idea tras repetir todos sus repasos por orden de fecha (y
 * de id si empatan), desde que se creó.
 */
export function replayReviews(scheduler: Scheduler, createdAt: Date, reviews: Reviewed[]): SchedulingState {
  const ordered = reviews
    .map((r) => ({ grade: r.grade, id: r.id, at: Date.parse(r.reviewedAt) }))
    .sort((a, b) => a.at - b.at || compareCodePoints(a.id, b.id));
  const engine = getFsrsEngine(scheduler);
  if (engine) {
    let card = createEmptyCard(createdAt);
    for (let i = 0; i < ordered.length; i++) {
      const r = ordered[i]!;
      card = engine.next(card, new Date(r.at), gradeToRating[r.grade]).card;
    }
    return fromFsrs(card);
  }
  let state = newSchedulingState(createdAt);
  for (let i = 0; i < ordered.length; i++) {
    const r = ordered[i]!;
    state = scheduler.review(state, r.grade, new Date(r.at));
  }
  return state;
}

/**
 * Progreso de una idea tras guardar `review`. Si es posterior al último
 * repaso aplicado, basta avanzar con FSRS. Si no (llegó tarde, empata en
 * fecha o el reloj retrocedió), se repite todo el historial, para que el
 * resultado no dependa del orden de llegada. `history` devuelve todos los
 * repasos de la idea, incluido `review`.
 */
export function stateAfterReview(
  scheduler: Scheduler,
  createdAt: Date,
  current: SchedulingState,
  review: Reviewed,
  history: () => Reviewed[],
): SchedulingState {
  const at = new Date(review.reviewedAt);
  const last = current.lastReview ? Date.parse(current.lastReview) : -Infinity;
  return at.getTime() > last
    ? scheduler.review(current, review.grade, at)
    : replayReviews(scheduler, createdAt, history());
}
