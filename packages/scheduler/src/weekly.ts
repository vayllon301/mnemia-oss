import type { FailureReason, Form, Grade, Review } from "@silgori/format";
import { before, firstAttempts, forms, type DatedReview } from "./attempts.js";
import { compareCodePoints } from "./compare.js";
import type { Scheduler } from "./fsrs.js";
import { analyzeRetention, type RetentionReviewInput, type SpacedReviewEvent } from "./retention.js";
import type { ScheduledIdea } from "./session.js";
import { calendarDayMs, formatCalendarDay } from "./time.js";

const DEFAULT_EXAMPLE_LIMIT = 5;

export interface WeeklyDifficultyExample {
  ideaId: string;
  notebookId: string;
  title: string;
  form: Form;
  reviewId: string;
  reviewedAt: string;
  misses: number;
  failureReason?: FailureReason;
  /** Si se indicó en otro intento de la misma forma, su identificador. */
  reasonReviewId?: string;
}

export interface WeeklySpacedSuccessExample {
  ideaId: string;
  notebookId: string;
  title: string;
  form?: Form;
  reviewId: string;
  reviewedAt: string;
  grade: Exclude<Grade, "again">;
  elapsedDays: number;
}

export interface WeeklySummary {
  /** Primer día local incluido (`today - 6`, `YYYY-MM-DD`). */
  from: string;
  /** Último día local incluido (`today`, `YYYY-MM-DD`). */
  to: string;
  /** Días locales distintos con al menos un primer intento sobre ideas activas. */
  daysActive: number;
  /** Primeros intentos (idea + forma + día local) sobre ideas activas. */
  attempts: number;
  /** Primeros intentos fallados (`again`) sobre ideas activas. */
  again: number;
  byForm: { form: Form; attempts: number; again: number }[];
  /** Recuperaciones espaciadas acertadas de ideas activas en la ventana (misma regla que retención). */
  spacedSuccesses: number;
  /** Ejemplos recientes de dificultad en la semana (ideas activas, acotados). */
  difficulties: WeeklyDifficultyExample[];
  /** Ejemplos de aciertos espaciados en la semana (asentadas, >=24h, en vencimiento o después). */
  successes: WeeklySpacedSuccessExample[];
}

export interface WeeklySummaryOptions {
  timeZone?: string | null;
  /** Eventos ya calculados por `analyzeRetention` para no repetir el historial FSRS. */
  spacedEvents?: readonly SpacedReviewEvent[];
  /** Historial para reproducir FSRS si no se pasan `spacedEvents`. */
  retentionReviews?: readonly RetentionReviewInput[];
  scheduler?: Scheduler;
  /** Máximo de ejemplos por lista (`difficulties` y `successes`). Por defecto 5. */
  limit?: number;
}

/**
 * Resumen semanal de los últimos 7 días locales hasta hoy (`[today - 6, today]`),
 * o `null` sin zona horaria.
 *
 * - Solo cuenta ideas activas (ni bandeja, ni archivadas, ni borradas).
 * - Cuenta primeros intentos por `(ideaId, form, día local)`, igual que
 *   `learningProgress`, para no inflar con reintentos dentro del mismo día.
 * - Los aciertos espaciados salen de la misma reproducción FSRS que `retention`
 *   (idea asentada, `>= 24 h` desde el repaso anterior, hecho en su vencimiento
 *   o después, excluyendo práctica y repasos adelantados).
 * - Nunca expone fragmentos de conversación, tarjetas ni rúbricas.
 */
export function weeklySummary(
  ideas: readonly ScheduledIdea[],
  reviews: readonly Review[],
  now: Date,
  options: WeeklySummaryOptions = {},
): WeeklySummary | null {
  const { timeZone, limit = DEFAULT_EXAMPLE_LIMIT } = options;
  if (!timeZone) return null;

  const dayOf = calendarDayMs(timeZone);
  const nowMs = now.getTime();
  const active = new Map<string, ScheduledIdea>();
  for (const item of ideas) {
    if (!item.status || item.status === "active") active.set(item.idea.id, item);
  }

  const { first, today } = firstAttempts(active, reviews, now, timeZone, 7);
  const firstDay = today - 6;
  const totals = new Map(forms.map((form) => [form, { form, attempts: 0, again: 0 }]));
  const activeDays = new Set<number>();
  let attempts = 0;
  let again = 0;
  const diffByIdea = new Map<string, { misses: number; latest: DatedReview }>();

  for (const [ideaId, byForm] of first) {
    for (const byDay of byForm.values()) {
      for (const entry of byDay.values()) {
        const r = entry.review;
        activeDays.add(entry.day);
        attempts += 1;
        const row = totals.get(r.form)!;
        row.attempts += 1;
        if (r.grade !== "again") continue;
        again += 1;
        row.again += 1;
        const cur = diffByIdea.get(ideaId);
        if (!cur) {
          diffByIdea.set(ideaId, { misses: 1, latest: entry });
        } else {
          cur.misses += 1;
          if (before(cur.latest, entry)) cur.latest = entry;
        }
      }
    }
  }

  // El motivo puede llegar al fallar de nuevo en la misma sesión. Conservar
  // su procedencia sin sumar el reintento a los primeros intentos del día.
  const reasonByIdea = new Map<string, DatedReview>();
  for (const r of reviews) {
    if (!r.failureReason || r.grade !== "again" || diffByIdea.get(r.ideaId)?.latest.review.form !== r.form) continue;
    const time = Date.parse(r.reviewedAt);
    if (!Number.isFinite(time) || time > nowMs) continue;
    const day = dayOf(time);
    if (day < firstDay || day > today) continue;
    const entry = { review: r, time, day };
    const previous = reasonByIdea.get(r.ideaId);
    if (!previous || before(previous, entry)) reasonByIdea.set(r.ideaId, entry);
  }

  const difficulties: WeeklyDifficultyExample[] = [...diffByIdea.entries()]
    .sort(([, a], [, b]) =>
      b.misses - a.misses || b.latest.time - a.latest.time || compareCodePoints(b.latest.review.id, a.latest.review.id),
    )
    .slice(0, Math.max(0, limit))
    .map(([ideaId, { misses, latest }]) => {
      const { idea } = active.get(ideaId)!;
      const reason = reasonByIdea.get(ideaId)?.review;
      return {
        ideaId,
        notebookId: idea.notebookId,
        title: idea.title,
        form: latest.review.form,
        reviewId: latest.review.id,
        reviewedAt: latest.review.reviewedAt,
        misses,
        ...(reason?.failureReason ? { failureReason: reason.failureReason } : {}),
        ...(reason && reason.id !== latest.review.id ? { reasonReviewId: reason.id } : {}),
      };
    });

  const spacedEvents =
    options.spacedEvents ??
    analyzeRetention(options.retentionReviews ?? reviews, now, { days: 9, ...(options.scheduler ? { scheduler: options.scheduler } : {}) })
      .events;

  let spacedSuccesses = 0;
  const bestSuccessByIdea = new Map<string, { event: SpacedReviewEvent; time: number }>();
  for (const event of spacedEvents) {
    if (!event.hit || !active.has(event.ideaId)) continue;
    const time = Date.parse(event.reviewedAt);
    if (!Number.isFinite(time) || time > nowMs) continue;
    const day = dayOf(time);
    if (day < firstDay || day > today) continue;
    spacedSuccesses += 1;
    const prev = bestSuccessByIdea.get(event.ideaId);
    if (
      !prev ||
      event.elapsedDays > prev.event.elapsedDays ||
      (event.elapsedDays === prev.event.elapsedDays &&
        (time > prev.time || (time === prev.time && compareCodePoints(event.id, prev.event.id) > 0)))
    ) {
      bestSuccessByIdea.set(event.ideaId, { event, time });
    }
  }

  const successes: WeeklySpacedSuccessExample[] = [...bestSuccessByIdea.entries()]
    .sort(([, a], [, b]) =>
      b.event.elapsedDays - a.event.elapsedDays ||
      b.time - a.time ||
      compareCodePoints(b.event.id, a.event.id),
    )
    .slice(0, Math.max(0, limit))
    .map(([ideaId, { event }]) => {
      const { idea } = active.get(ideaId)!;
      return {
        ideaId,
        notebookId: idea.notebookId,
        title: idea.title,
        ...(event.form !== undefined ? { form: event.form } : {}),
        reviewId: event.id,
        reviewedAt: event.reviewedAt,
        grade: event.grade as Exclude<Grade, "again">,
        elapsedDays: event.elapsedDays,
      };
    });

  return {
    from: formatCalendarDay(firstDay),
    to: formatCalendarDay(today),
    daysActive: activeDays.size,
    attempts,
    again,
    byForm: [...totals.values()].filter((row) => row.attempts > 0),
    spacedSuccesses,
    difficulties,
    successes,
  };
}
