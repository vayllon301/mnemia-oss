import type { Form, Review } from "@mnemia/format";
import type { ScheduledIdea } from "./session.js";
import { calendarDay, startOfNextCalendarDay } from "./time.js";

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
  const dayOf = calendarDay(timeZone);
  const today = dayOf(now);
  const first = new Map<string, Review>();
  const active = new Map(ideas.filter(i => !i.status || i.status === "active").map(i => [i.idea.id, i.state]));
  const before = (a: Review, b: Review) => {
    const difference = Date.parse(a.reviewedAt) - Date.parse(b.reviewedAt);
    return difference < 0 || (difference === 0 && a.id < b.id);
  };
  for (const r of reviews) {
    const time = Date.parse(r.reviewedAt);
    if (!active.has(r.ideaId) || !Number.isFinite(time) || time > now.getTime() || time < now.getTime() - 32 * 86400000) continue;
    const day = dayOf(new Date(time));
    if (day < today - 29 || day > today) continue;
    const key = JSON.stringify([r.ideaId, r.form, day]);
    const previous = first.get(key);
    if (!previous || before(r, previous)) first.set(key, r);
  }

  const totals = new Map(forms.map(form => [form, { form, attempts: 0, again: 0 }]));
  const latestMiss = new Map<string, Review>();
  const missedDays = new Map<string, Set<number>>();
  for (const r of first.values()) {
    const row = totals.get(r.form)!;
    row.attempts++;
    if (r.grade !== "again") continue;
    row.again++;
    const days = missedDays.get(r.ideaId) ?? new Set<number>();
    days.add(dayOf(new Date(r.reviewedAt)));
    missedDays.set(r.ideaId, days);
    const last = latestMiss.get(r.ideaId);
    if (!last || before(last, r)) latestMiss.set(r.ideaId, r);
  }

  // Hipótesis de producto: ofrecer una sola práctica tras fallos en dos
  // días distintos, uno reciente. Reservar el día de vencimiento para el
  // repaso y excluir pasos cortos incluso cuando crucen la medianoche.
  const tomorrow = startOfNextCalendarDay(now, timeZone).getTime();
  let candidate: Review | undefined;
  for (const [id, days] of missedDays) {
    const last = latestMiss.get(id)!;
    const state = active.get(id)!;
    if (days.size < 2 || dayOf(new Date(last.reviewedAt)) < today - 6) continue;
    if (state.phase !== "review" || !(Date.parse(state.due) >= tomorrow)) continue;
    if (!candidate || before(candidate, last)) candidate = last;
  }
  return { byForm: [...totals.values()].filter(row => row.attempts > 0), practiceIdeaId: candidate?.ideaId ?? null };
}
