import type { Form, Review } from "@silgori/format";
import { compareCodePoints } from "./compare.js";
import { calendarDayMs } from "./time.js";

export const forms: Form[] = ["recall", "explain", "apply", "connect", "tell"];
export type DatedReview = { review: Review; time: number; day: number };

export const before = (a: DatedReview, b: DatedReview) =>
  a.time < b.time || (a.time === b.time && compareCodePoints(a.review.id, b.review.id) < 0);

/** Mismo primer intento por idea, forma y día local para Progreso y el resumen semanal. */
export function firstAttempts(
  active: ReadonlyMap<string, unknown>, reviews: readonly Review[], now: Date, timeZone: string, days: number,
) {
  const dayOf = calendarDayMs(timeZone);
  const nowMs = now.getTime();
  const today = dayOf(nowMs);
  const minMs = nowMs - (days + 2) * 86_400_000;
  const first = new Map<string, Map<Form, Map<number, DatedReview>>>();
  for (const r of reviews) {
    if (!active.has(r.ideaId)) continue;
    const time = Date.parse(r.reviewedAt);
    if (!Number.isFinite(time) || time > nowMs || time < minMs) continue;
    const day = dayOf(time);
    if (day < today - days + 1 || day > today) continue;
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

  return { first, today };
}
