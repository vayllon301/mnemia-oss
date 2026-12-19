import type { Review } from "@mnemia/format";
import { compareCodePoints } from "./compare.js";
import {
  createEmptyCard,
  defaultFsrsEngine,
  FsrsState,
  getFsrsEngine,
  gradeToRating,
  newSchedulingState,
  type Scheduler,
} from "./fsrs.js";

export interface RetentionOptions {
  /** Ventana hacia atrás desde `now`, en días. Por defecto, 30. */
  days?: number;
  /**
   * Planificador usado para repetir el historial y conocer el `due` previo a
   * cada repaso. Por defecto, `createScheduler()` (con el mismo ajuste que los
   * almacenes, para que el `due` reproducido coincida con el programado).
   */
  scheduler?: Scheduler;
}

export type RetentionReviewInput = Pick<Review, "id" | "ideaId" | "grade" | "reviewedAt"> & {
  form?: Review["form"];
};

export interface SpacedReviewEvent {
  id: string;
  ideaId: string;
  grade: Review["grade"];
  reviewedAt: string;
  form?: Review["form"];
  /** Días completos transcurridos desde el repaso anterior de la idea (`>= 1`). */
  elapsedDays: number;
  hit: boolean;
}

export interface RetentionAnalysis {
  rate: number | null;
  total: number;
  hits: number;
  events: SpacedReviewEvent[];
}

const MS_PER_DAY = 86_400_000;

/**
 * Reproduce el historial con FSRS una sola vez y devuelve tanto la tasa de
 * retención en recuperaciones espaciadas como los eventos que cualificaron
 * (idea asentada, `>= 24 h` desde el repaso anterior y hecho en su vencimiento
 * o después). Compartido entre `retention` y el resumen semanal (`weeklySummary`).
 */
export function analyzeRetention(
  reviews: readonly RetentionReviewInput[],
  now: Date = new Date(),
  { days = 30, scheduler }: RetentionOptions = {},
): RetentionAnalysis {
  if (reviews.length === 0) return { rate: null, total: 0, hits: 0, events: [] };
  const nowMs = now.getTime();
  const cutoff = nowMs - days * MS_PER_DAY;
  const inWindowIds = new Set<string>();
  for (const r of reviews) {
    if (inWindowIds.has(r.ideaId)) continue;
    const at = Date.parse(r.reviewedAt);
    if (at >= cutoff && at <= nowMs) inWindowIds.add(r.ideaId);
  }
  if (inWindowIds.size === 0) return { rate: null, total: 0, hits: 0, events: [] };
  const byIdea = new Map<string, RetentionReviewInput[]>();
  for (const r of reviews) {
    if (!inWindowIds.has(r.ideaId)) continue;
    const list = byIdea.get(r.ideaId);
    if (list) list.push(r);
    else byIdea.set(r.ideaId, [r]);
  }
  const fsrsEngine = scheduler ? getFsrsEngine(scheduler) : defaultFsrsEngine;
  let total = 0;
  let hits = 0;
  const events: SpacedReviewEvent[] = [];
  for (const list of byIdea.values()) {
    if (list.length < 2) continue;
    const ordered: { id: string; ideaId: string; grade: Review["grade"]; reviewedAt: string; form?: Review["form"]; at: number }[] = [];
    let sorted = true;
    let prevAt = -Infinity;
    let prevId = "";
    for (let i = 0; i < list.length; i++) {
      const r = list[i]!;
      const at = Date.parse(r.reviewedAt);
      if (at > nowMs) continue;
      if (ordered.length > 0 && (at < prevAt || (at === prevAt && compareCodePoints(r.id, prevId) < 0))) {
        sorted = false;
      }
      ordered.push({
        id: r.id,
        ideaId: r.ideaId,
        grade: r.grade,
        reviewedAt: r.reviewedAt,
        ...(r.form !== undefined ? { form: r.form } : {}),
        at,
      });
      prevAt = at;
      prevId = r.id;
    }
    if (ordered.length < 2) continue;
    if (!sorted) {
      ordered.sort((a, b) => a.at - b.at || compareCodePoints(a.id, b.id));
    }
    if (fsrsEngine) {
      let card = createEmptyCard(new Date(0));
      for (let i = 0; i < ordered.length; i++) {
        const r = ordered[i]!;
        const elapsedMs = card.last_review ? r.at - card.last_review.getTime() : 0;
        const dueMs = card.due.getTime();
        // Hipótesis: un repaso solo cuenta para retención si la idea ya había vencido (`r.at >= dueMs`).
        if (r.at >= cutoff && card.state === FsrsState.Review && elapsedMs >= MS_PER_DAY && r.at >= dueMs) {
          const hit = r.grade !== "again";
          total += 1;
          if (hit) hits += 1;
          events.push({
            id: r.id,
            ideaId: r.ideaId,
            grade: r.grade,
            reviewedAt: r.reviewedAt,
            ...(r.form !== undefined ? { form: r.form } : {}),
            elapsedDays: Math.floor(elapsedMs / MS_PER_DAY),
            hit,
          });
        }
        if (i + 1 < ordered.length) {
          card = fsrsEngine.next(card, new Date(r.at), gradeToRating[r.grade]).card;
        }
      }
    } else {
      let state = newSchedulingState(new Date(0));
      for (let i = 0; i < ordered.length; i++) {
        const r = ordered[i]!;
        const elapsedMs = state.lastReview ? r.at - Date.parse(state.lastReview) : 0;
        const dueMs = Date.parse(state.due);
        // Hipótesis: un repaso solo cuenta para retención si la idea ya había vencido (`r.at >= dueMs`).
        if (r.at >= cutoff && state.phase === "review" && elapsedMs >= MS_PER_DAY && r.at >= dueMs) {
          const hit = r.grade !== "again";
          total += 1;
          if (hit) hits += 1;
          events.push({
            id: r.id,
            ideaId: r.ideaId,
            grade: r.grade,
            reviewedAt: r.reviewedAt,
            ...(r.form !== undefined ? { form: r.form } : {}),
            elapsedDays: Math.floor(elapsedMs / MS_PER_DAY),
            hit,
          });
        }
        if (i + 1 < ordered.length) {
          state = scheduler!.review(state, r.grade, new Date(r.at));
        }
      }
    }
  }
  return { rate: total === 0 ? null : hits / total, total, hits, events };
}

/**
 * Retención real sobre recuperaciones espaciadas en los últimos `days` días
 * (por defecto 30). Devuelve `null` si no hay datos en la ventana.
 *
 * - **Denominador (hipótesis práctica):** repasos fechados dentro de
 *   `[now - days, now]` en los que la idea estaba ya asentada
 *   (`phase === "review"`) justo antes del repaso, había pasado al menos un día
 *   completo (`>= 24 h`) desde su repaso anterior **y** el repaso se hizo en su
 *   vencimiento o después (`reviewedAt >= due` previo). Excluye aprendizaje,
 *   reaprendizaje, repreguntas en el mismo día y repasos adelantados de ideas
 *   que todavía no habían vencido (hipótesis: sin exigir vencimiento, repasar
 *   a diario una idea con vencimiento lejano infla artificialmente la medida).
 * - **Numerador:** los repasos del denominador con calificación distinta de
 *   `again` (`hard`, `good` o `easy`).
 *
 * Es un indicador práctico de retención en repasos espaciados, no comparable
 * directamente con el objetivo de 0,90 de FSRS (que mide la probabilidad de
 * recuerdo en el instante exacto de vencimiento y con tarjetas de forma fija).
 *
 * Se evalúa el estado de la idea justo antes de cada repaso (repitiendo su
 * historial con FSRS) para que un fallo que pase la idea a `relearning` no
 * desaparezca de la medida. Las ideas sin ningún repaso en la ventana se
 * saltan antes de repetir su historial.
 */
export function retention(
  reviews: readonly RetentionReviewInput[],
  now: Date = new Date(),
  options: RetentionOptions = {},
): number | null {
  return analyzeRetention(reviews, now, options).rate;
}
