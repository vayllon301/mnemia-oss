import type { Form, Review } from "@mnemia/format";
import type { ScheduledIdea } from "./session.js";
import { before, firstAttempts, forms, type DatedReview } from "./attempts.js";
import { startOfNextCalendarDay } from "./time.js";

export interface LearningProgress {
  byForm: { form: Form; attempts: number; again: number }[];
  practiceIdeaId: string | null;
  practiceForm: Form | null;
}

/**
 * Observaciones, no una estimación de dominio. Un primer intento diario por
 * idea y forma evita dar más peso a los reintentos. Sin zona no inventamos
 * el día. La fuente son repasos ya admitidos, nunca respuestas de práctica.
 */
export function learningProgress(
  ideas: readonly ScheduledIdea[], reviews: readonly Review[], now: Date, timeZone?: string | null,
): LearningProgress | null {
  if (!timeZone) return null;
  const active = new Map<string, ScheduledIdea["state"]>();
  for (const i of ideas) {
    if (!i.status || i.status === "active") active.set(i.idea.id, i.state);
  }
  const { first, today } = firstAttempts(active, reviews, now, timeZone, 30);
  const totals = new Map(forms.map(form => [form, { form, attempts: 0, again: 0 }]));
  // Hipótesis de producto: ofrecer una sola práctica tras fallos de primer
  // intento en la MISMA idea y forma en al menos dos días locales distintos,
  // uno reciente. Reservar el día de vencimiento para el repaso y excluir
  // pasos cortos incluso cuando crucen la medianoche.
  let candidate: DatedReview | undefined;
  const tomorrow = startOfNextCalendarDay(now, timeZone).getTime();
  for (const [ideaId, byForm] of first) {
    const state = active.get(ideaId)!;
    const eligibleState = state.phase === "review" && Date.parse(state.due) >= tomorrow;
    for (const byDay of byForm.values()) {
      let missedDayCount = 0;
      let lastMiss: DatedReview | undefined;
      for (const entry of byDay.values()) {
        const r = entry.review;
        const row = totals.get(r.form)!;
        row.attempts++;
        if (r.grade !== "again") continue;
        row.again++;
        missedDayCount++;
        if (!lastMiss || before(lastMiss, entry)) lastMiss = entry;
      }
      if (!eligibleState || missedDayCount < 2 || !lastMiss || lastMiss.day < today - 6) continue;
      if (!candidate || before(candidate, lastMiss)) candidate = lastMiss;
    }
  }
  return {
    byForm: [...totals.values()].filter(row => row.attempts > 0),
    practiceIdeaId: candidate?.review.ideaId ?? null,
    practiceForm: candidate?.review.form ?? null,
  };
}

/** Ideas con fallos iniciales de una misma forma en dos días locales distintos.
 * Para revisar el contenido no exigimos que la idea esté asentada o venza mañana. */
export function repeatedFirstMisses(
  active: ReadonlyMap<string, unknown>, reviews: readonly Review[], now: Date, timeZone: string,
): Set<string> {
  const { first } = firstAttempts(active, reviews, now, timeZone, 30);
  const recurring = new Set<string>();
  for (const [ideaId, byForm] of first) {
    for (const byDay of byForm.values()) {
      let misses = 0;
      for (const { review } of byDay.values()) {
        if (review.grade === "again" && ++misses >= 2) {
          recurring.add(ideaId);
          break;
        }
      }
      if (recurring.has(ideaId)) break;
    }
  }
  return recurring;
}
