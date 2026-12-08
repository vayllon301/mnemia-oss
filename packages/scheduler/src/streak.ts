import type { Review } from "@mnemia/format";

export interface StreakOptions {
  /**
   * Zona horaria de la persona (IANA, por ejemplo "Europe/Madrid"): decide en
   * qué día cae cada repaso. Es obligatoria: quien calcula suele ser un
   * servidor, y su zona no es la de la persona.
   */
  timeZone: string;
  /** Repasos que bastan para que un día cuente. */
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

/** Número de día del calendario (días desde 1970) en el que cae un instante en una zona horaria. */
function calendarDay(timeZone: string): (date: Date) => number {
  const format = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  return (date) => {
    const part = (type: string) => Number(format.formatToParts(date).find((p) => p.type === type)!.value);
    return Date.UTC(part("year"), part("month") - 1, part("day")) / 86_400_000;
  };
}

/**
 * Racha tolerante: cinco repasos bastan para que un día cuente y los días de
 * protección cubren un día sin repasar. Premia repasar, no acumular puntos.
 * Los repasos fechados después de `now` no cuentan. Los umbrales son valores
 * de partida del diseño, sin estudio detrás.
 */
export function streak(
  reviews: Pick<Review, "reviewedAt">[],
  now: Date,
  { timeZone, minReviews = 5, daysPerFreeze = 7, maxFreezes = 2 }: StreakOptions,
): Streak {
  // Sin zona, Intl usaría en silencio la del equipo que calcula.
  if (!timeZone) throw new TypeError("Falta la zona horaria de la persona (timeZone).");
  const dayOf = calendarDay(timeZone);
  const perDay = new Map<number, number>();
  for (const r of reviews) {
    const at = new Date(r.reviewedAt);
    if (at.getTime() > now.getTime()) continue;
    const day = dayOf(at);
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
