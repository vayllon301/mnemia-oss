import type { Form, Review } from "@mnemia/format";
import type { ScheduledIdea } from "./session.js";
import { calendarDayMs, startOfNextCalendarDay } from "./time.js";

export interface LearningProgress {
  byForm: { form: Form; attempts: number; again: number }[];
  practiceIdeaId: string | null;
}

const forms: Form[] = ["recall", "explain", "apply", "connect", "tell"];

/**
 * Observaciones, no una estimación de dominio. Un primer intento diario por
 * idea y forma evita dar más peso a los reintentos. Sin zona no inventamos
 * el día. La fuente son repasos ya admitidos, nunca respuestas de práctica.
 */
export function learningProgress(
  ideas: readonly ScheduledIdea[], reviews: readonly Review[], now: Date, timeZone?: string | null,
): LearningProgress | null {
  if (!timeZone) return null;
  const dayOf = calendarDayMs(timeZone);
  const nowMs = now.getTime();
  const today = dayOf(nowMs);
  const minMs = nowMs - 32 * 86_400_000;
  type DatedReview = { review: Review; time: number; day: number };
  const first = new Map<string, Map<Form, Map<number, DatedReview>>>();
  const active = new Map<string, ScheduledIdea["state"]>();
  for (const i of ideas) {
    if (!i.status || i.status === "active") active.set(i.idea.id, i.state);
  }
  const before = (a: DatedReview, b: DatedReview) =>
    a.time < b.time || (a.time === b.time && a.review.id < b.review.id);
  for (const r of reviews) {
    if (!active.has(r.ideaId)) continue;
    const time = Date.parse(r.reviewedAt);
    if (!Number.isFinite(time) || time > nowMs || time < minMs) continue;
    const day = dayOf(time);
    if (day < today - 29 || day > today) continue;
    let byForm = first.get(r.ideaId);
    if (!byForm) {
      byForm = new Map();
      first.set(r.ideaId, byForm);
    }
    let byDay = byForm.get(r.form);
    if (!byDay) {
      byDay = new Map();
      byForm.set(r.form, byDay);
    }
    const entry: DatedReview = { review: r, time, day };
    const previous = byDay.get(day);
    if (!previous || before(entry, previous)) byDay.set(day, entry);
  }

  const totals = new Map(forms.map(form => [form, { form, attempts: 0, again: 0 }]));
  const latestMiss = new Map<string, DatedReview>();
  const missedDays = new Map<string, Set<number>>();
  for (const byForm of first.values()) {
    for (const byDay of byForm.values()) {
      for (const entry of byDay.values()) {
        const r = entry.review;
        const row = totals.get(r.form)!;
        row.attempts++;
        if (r.grade !== "again") continue;
        row.again++;
        let days = missedDays.get(r.ideaId);
        if (!days) {
          days = new Set<number>();
          missedDays.set(r.ideaId, days);
        }
        days.add(entry.day);
        const last = latestMiss.get(r.ideaId);
        if (!last || before(last, entry)) latestMiss.set(r.ideaId, entry);
      }
    }
  }

  // Hipótesis de producto: ofrecer una sola práctica tras fallos en dos
  // días distintos, uno reciente. Reservar el día de vencimiento para el
  // repaso y excluir pasos cortos incluso cuando crucen la medianoche.
  let candidate: DatedReview | undefined;
  if (missedDays.size > 0) {
    const tomorrow = startOfNextCalendarDay(now, timeZone).getTime();
    for (const [id, days] of missedDays) {
      const last = latestMiss.get(id)!;
      const state = active.get(id)!;
      if (days.size < 2 || last.day < today - 6) continue;
      if (state.phase !== "review" || !(Date.parse(state.due) >= tomorrow)) continue;
      if (!candidate || before(candidate, last)) candidate = last;
    }
  }
  return { byForm: [...totals.values()].filter(row => row.attempts > 0), practiceIdeaId: candidate?.review.ideaId ?? null };
}
