const MS_PER_DAY = 86_400_000;

/**
 * Comprueba si `timeZone` es una zona horaria IANA válida (por ejemplo
 * `"Europe/Madrid"` o `"UTC"`). Rechaza desplazamientos fijos (`"+02:00"`)
 * porque no reflejan cambios de hora.
 */
export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone || timeZone.trim() !== timeZone || /^[+-]/.test(timeZone)) return false;
  try {
    const resolved = new Intl.DateTimeFormat("en-CA", { timeZone }).resolvedOptions().timeZone;
    return Boolean(resolved) && !/^[+-]/.test(resolved);
  } catch {
    return false;
  }
}

/**
 * Número de día del calendario (días desde 1970-01-01) en el que cae un
 * instante en una zona horaria IANA. Es obligatoria: sin zona, `Intl` usaría
 * en silencio la del equipo que calcula.
 */
export function calendarDay(timeZone: string): (date: Date) => number {
  if (!timeZone) throw new TypeError("Falta la zona horaria de la persona (timeZone).");
  if (!isValidTimeZone(timeZone)) throw new RangeError(`Zona horaria IANA no válida: ${timeZone}`);
  const format = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  return (date) => {
    const parts = format.formatToParts(date);
    const part = (type: string) => Number(parts.find((p) => p.type === type)!.value);
    return Date.UTC(part("year"), part("month") - 1, part("day")) / MS_PER_DAY;
  };
}

/** Convierte un número de día del calendario en fecha ISO (`YYYY-MM-DD`). */
export function formatCalendarDay(dayNumber: number): string {
  return new Date(dayNumber * MS_PER_DAY).toISOString().slice(0, 10);
}

/**
 * Primer instante del día siguiente del calendario de `date` en `timeZone`.
 * Respeta cambios de hora de 23 o 25 horas y zonas que adelantan el reloj a
 * medianoche (como `America/Havana`).
 */
export function startOfNextCalendarDay(date: Date, timeZone: string): Date {
  const dayOf = calendarDay(timeZone);
  const targetDay = dayOf(date) + 1;
  // Todos los desfases IANA modernos van en segundos enteros; 36 h cubren cualquier día con cambio de hora.
  let lo = Math.floor(date.getTime() / 1000);
  let hi = lo + 36 * 3600;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (dayOf(new Date(mid * 1000)) >= targetDay) hi = mid;
    else lo = mid;
  }
  return new Date(hi * 1000);
}

/**
 * Fecha desde la que puede entrar en sesión una idea creada desde una
 * conversación (regla 5 de `docs/capa-aprendizaje.md`): al día siguiente de
 * crearse en el calendario de la persona. No es un intervalo de FSRS; FSRS
 * solo empieza tras el primer repaso.
 *
 * Si la persona aún no ha guardado zona horaria (`null`), se esperan 24 horas
 * completas desde la creación: usar medianoche UTC podría dejar la idea lista
 * pocos minutos después en América, rompiendo el espaciado inicial. En cuanto
 * la persona guarde su zona horaria, las ideas sin repasar se ajustan a su
 * medianoche local.
 */
export function firstReviewAt(createdAt: Date, timeZone: string | null): Date {
  return timeZone ? startOfNextCalendarDay(createdAt, timeZone) : new Date(createdAt.getTime() + MS_PER_DAY);
}
