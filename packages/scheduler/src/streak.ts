import type { Review } from "@mnemia/format";
import { calendarDay, formatCalendarDay } from "./time.js";

const MS_PER_DAY = 86_400_000;

export interface StreakOptions {
  /**
   * Zona horaria de la persona (IANA, por ejemplo "Europe/Madrid"): decide en
   * qué día cae cada repaso. Es obligatoria: quien calcula suele ser un
   * servidor, y su zona no es la de la persona.
   */
  timeZone: string;
  /** Repasos que bastan para que un día cuente. Por defecto, uno. */
  minReviews?: number;
  /** Se gana un día de protección por cada tantos días activos. */
  daysPerFreeze?: number;
  /** Días de protección que se pueden acumular. */
  maxFreezes?: number;
}

export interface Streak {
  /** Días activos seguidos, contando hoy si ya cuenta y sin contar los protegidos. */
  days: number;
  /** Si hoy ya cuenta. */
  todayDone: boolean;
  /** Repasos que faltan hoy para mantenerla. */
  remainingToday: number;
  /** Días de protección disponibles. */
  freezes: number;
}

export interface DayReviews {
  /** Fecha del calendario de la persona (`YYYY-MM-DD`). */
  date: string;
  reviews: number;
}

/**
 * Repasos hechos en cada uno de los últimos `days` días del calendario de la
 * persona (por defecto 90), de más antiguo a hoy, incluyendo los días con cero.
 * Los repasos fechados después de `now` no cuentan.
 */
export function reviewsByDay(
  reviews: Pick<Review, "reviewedAt">[],
  now: Date,
  { timeZone, days = 90 }: { timeZone: string; days?: number },
): DayReviews[] {
  const dayOf = calendarDay(timeZone);
  const perDay = new Map<number, number>();
  const nowMs = now.getTime();
  const minMs = nowMs - (days + 2) * MS_PER_DAY;
  for (const r of reviews) {
    const atMs = Date.parse(r.reviewedAt);
    if (!Number.isFinite(atMs) || atMs < minMs || atMs > nowMs) continue;
    const day = dayOf(new Date(atMs));
    perDay.set(day, (perDay.get(day) ?? 0) + 1);
  }
  const today = dayOf(now);
  const out: DayReviews[] = [];
  for (let d = today - (days - 1); d <= today; d += 1) {
    out.push({ date: formatCalendarDay(d), reviews: perDay.get(d) ?? 0 });
  }
  return out;
}

/**
 * Racha tolerante: un repaso basta para que un día cuente y los días de
 * protección cubren un día sin repasar. Premia repasar, no acumular puntos.
 * Los repasos fechados después de `now` no cuentan. Los umbrales son valores
 * de partida del diseño, sin estudio detrás.
 *
 * El día cuenta con un solo repaso porque FSRS decide cuántas ideas tocan: con
 * un cuaderno pequeño hay días en que solo vence una o dos, y quien las repasa
 * todas ha hecho lo que tocaba. Con un mínimo mayor (fueron cinco) esos días
 * rompían la racha sin que la persona pudiera evitarlo.
 *
 * Limitación conocida: la racha se recalcula entera con la zona horaria actual
 * (`timeZone`) en lugar de congelar el día local de cada repaso pasado, así que
 * quien viaje al oeste puede perder días ya ganados si sus repasos anteriores
 * cruzan la medianoche al reevaluarlos en la nueva zona.
 */
export function streak(
  reviews: Pick<Review, "reviewedAt">[],
  now: Date,
  { timeZone, minReviews = 1, daysPerFreeze = 7, maxFreezes = 2 }: StreakOptions,
): Streak {
  const dayOf = calendarDay(timeZone);
  const perDay = new Map<number, number>();
  const nowMs = now.getTime();
  for (const r of reviews) {
    const atMs = Date.parse(r.reviewedAt);
    if (atMs > nowMs) continue;
    const day = dayOf(new Date(atMs));
    perDay.set(day, (perDay.get(day) ?? 0) + 1);
  }
  const today = dayOf(now);
  const todayCount = perDay.get(today) ?? 0;
  const activeDays = [...perDay.entries()]
    .filter(([, n]) => n >= minReviews)
    .map(([day]) => day)
    .sort((a, b) => a - b);

  let days = 0;
  let freezes = 0;
  let earnedSince = 0;
  let prev: number | undefined;
  const miss = (missed: number) => {
    if (missed > freezes) {
      days = 0;
      freezes = 0;
      earnedSince = 0;
    } else {
      freezes -= missed;
    }
  };
  for (const day of activeDays) {
    if (prev !== undefined) miss(day - prev - 1);
    days += 1;
    earnedSince += 1;
    if (earnedSince >= daysPerFreeze) {
      earnedSince = 0;
      freezes = Math.min(maxFreezes, freezes + 1);
    }
    prev = day;
  }
  // Días perdidos entre el último día activo y ayer; hoy todavía no se ha perdido.
  if (prev !== undefined && prev < today) miss(today - prev - 1);
  return {
    days,
    todayDone: todayCount >= minReviews,
    remainingToday: Math.max(0, minReviews - todayCount),
    freezes,
  };
}
