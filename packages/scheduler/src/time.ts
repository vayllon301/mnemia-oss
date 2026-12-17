const MS_PER_DAY = 86_400_000;
const MAX_TZ_CACHE = 128;
const MAX_DAY_WINDOWS = 4096;
const UTC_ZONES = new Set(["UTC", "Etc/UTC", "GMT", "Etc/GMT"]);

interface DayWindowCache {
  lastStartMs: number;
  lastEndMs: number;
  lastDay: number;
  lastOffsetMs: number;
  windows: Map<number, number>;
}

const validTimeZones = new Map<string, boolean>();
const dateTimeFormatCache = new Map<string, Intl.DateTimeFormat>();
const dayWindowCache = new Map<string, DayWindowCache>();

function setBounded<K, V>(cache: Map<K, V>, key: K, value: V, max = MAX_TZ_CACHE): void {
  if (cache.size >= max) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function getDateTimeFormat(timeZone: string): Intl.DateTimeFormat {
  let format = dateTimeFormatCache.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    setBounded(dateTimeFormatCache, timeZone, format);
  }
  return format;
}

function getDayWindowCache(timeZone: string): DayWindowCache {
  let cache = dayWindowCache.get(timeZone);
  if (!cache) {
    cache = {
      lastStartMs: Number.NaN,
      lastEndMs: Number.NaN,
      lastDay: 0,
      lastOffsetMs: 0,
      windows: new Map(),
    };
    setBounded(dayWindowCache, timeZone, cache);
  }
  return cache;
}

function localOfMs(format: Intl.DateTimeFormat, ms: number): { day: number; secsOfDay: number } {
  const str = format.format(ms);
  if (
    str.length === 20 &&
    str.charCodeAt(4) === 45 &&
    str.charCodeAt(7) === 45 &&
    str.charCodeAt(10) === 44 &&
    str.charCodeAt(11) === 32 &&
    str.charCodeAt(14) === 58 &&
    str.charCodeAt(17) === 58
  ) {
    const day = Date.UTC(Number(str.slice(0, 4)), Number(str.slice(5, 7)) - 1, Number(str.slice(8, 10))) / MS_PER_DAY;
    const secsOfDay = (Number(str.slice(12, 14)) % 24) * 3600 + Number(str.slice(15, 17)) * 60 + Number(str.slice(18, 20));
    return { day, secsOfDay };
  }
  const parts = format.formatToParts(ms);
  const part = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  const day = Date.UTC(part("year"), part("month") - 1, part("day")) / MS_PER_DAY;
  const secsOfDay = (part("hour") % 24) * 3600 + part("minute") * 60 + part("second");
  return { day, secsOfDay };
}

function utcCalendarDayMs(ms: number): number {
  if (!Number.isFinite(ms)) throw new RangeError("Invalid time value");
  return Math.floor(ms / MS_PER_DAY);
}

/**
 * Comprueba si `timeZone` es una zona horaria IANA válida (por ejemplo
 * `"Europe/Madrid"` o `"UTC"`). Rechaza desplazamientos fijos (`"+02:00"`)
 * porque no reflejan cambios de hora.
 */
export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone || timeZone.trim() !== timeZone || /^[+-]/.test(timeZone)) return false;
  const cached = validTimeZones.get(timeZone);
  if (cached !== undefined) return cached;
  let valid = false;
  try {
    const resolved = new Intl.DateTimeFormat("en-CA", { timeZone }).resolvedOptions().timeZone;
    valid = Boolean(resolved) && !/^[+-]/.test(resolved);
  } catch {
    valid = false;
  }
  setBounded(validTimeZones, timeZone, valid);
  return valid;
}

/**
 * Versión interna de `calendarDay` que opera sobre milisegundos desde época
 * para evitar instanciar `Date` por cada repaso en cálculos agregados.
 */
export function calendarDayMs(timeZone: string): (ms: number) => number {
  if (!timeZone) throw new TypeError("Falta la zona horaria de la persona (timeZone).");
  if (!isValidTimeZone(timeZone)) throw new RangeError(`Zona horaria IANA no válida: ${timeZone}`);
  if (UTC_ZONES.has(timeZone)) return utcCalendarDayMs;
  const format = getDateTimeFormat(timeZone);
  const cache = getDayWindowCache(timeZone);
  return (ms) => {
    if (!Number.isFinite(ms)) throw new RangeError("Invalid time value");
    if (ms >= cache.lastStartMs && ms < cache.lastEndMs) return cache.lastDay;
    if (cache.windows.size > 0) {
      const estDay = Math.floor((ms + cache.lastOffsetMs) / MS_PER_DAY);
      let startMs = cache.windows.get(estDay);
      if (startMs !== undefined && ms >= startMs && ms < startMs + MS_PER_DAY) {
        cache.lastStartMs = startMs;
        cache.lastEndMs = startMs + MS_PER_DAY;
        cache.lastDay = estDay;
        return estDay;
      }
      // Tras cruzar un cambio de hora (DST), `estDay` puede desviarse en ±1 cerca de medianoche.
      if (startMs !== undefined) {
        const adjDay = ms < startMs ? estDay - 1 : estDay + 1;
        startMs = cache.windows.get(adjDay);
        if (startMs !== undefined && ms >= startMs && ms < startMs + MS_PER_DAY) {
          cache.lastStartMs = startMs;
          cache.lastEndMs = startMs + MS_PER_DAY;
          cache.lastDay = adjDay;
          cache.lastOffsetMs = adjDay * MS_PER_DAY - startMs;
          return adjDay;
        }
      } else {
        for (const adjDay of [estDay - 1, estDay + 1]) {
          startMs = cache.windows.get(adjDay);
          if (startMs !== undefined && ms >= startMs && ms < startMs + MS_PER_DAY) {
            cache.lastStartMs = startMs;
            cache.lastEndMs = startMs + MS_PER_DAY;
            cache.lastDay = adjDay;
            cache.lastOffsetMs = adjDay * MS_PER_DAY - startMs;
            return adjDay;
          }
        }
      }
    }
    const { day, secsOfDay } = localOfMs(format, ms);
    const dayStartMs = Math.floor(ms / 1000) * 1000 - secsOfDay * 1000;
    const startLocal = localOfMs(format, dayStartMs);
    if (startLocal.day === day && startLocal.secsOfDay === 0) {
      const endLocal = localOfMs(format, dayStartMs + 86_399_000);
      if (endLocal.day === day && endLocal.secsOfDay === 86_399) {
        setBounded(cache.windows, day, dayStartMs, MAX_DAY_WINDOWS);
        cache.lastStartMs = dayStartMs;
        cache.lastEndMs = dayStartMs + MS_PER_DAY;
        cache.lastDay = day;
        cache.lastOffsetMs = day * MS_PER_DAY - dayStartMs;
      }
    }
    return day;
  };
}

/**
 * Número de día del calendario (días desde 1970-01-01) en el que cae un
 * instante en una zona horaria IANA. Es obligatoria: sin zona, `Intl` usaría
 * en silencio la del equipo que calcula.
 */
export function calendarDay(timeZone: string): (date: Date) => number {
  const dayOfMs = calendarDayMs(timeZone);
  return (date) => dayOfMs(date.getTime());
}

/** Convierte un número de día del calendario en fecha ISO (`YYYY-MM-DD`). */
export function formatCalendarDay(dayNumber: number): string {
  return new Date(dayNumber * MS_PER_DAY).toISOString().slice(0, 10);
}

/**
 * Primer instante del día siguiente del calendario de `date` en `timeZone`.
 * Respeta cambios de hora de 23 o 25 horas, zonas que adelantan el reloj a
 * medianoche (como `America/Havana`) y zonas donde la fecha local retrocede
 * tras cruzarla (como `America/Goose_Bay`, 1 nov 2009: 00:00–00:01 ADT →
 * 23:01 AST del 31 oct), devolviendo siempre la primera medianoche.
 */
export function startOfNextCalendarDay(date: Date, timeZone: string): Date {
  if (!timeZone) throw new TypeError("Falta la zona horaria de la persona (timeZone).");
  if (!isValidTimeZone(timeZone)) throw new RangeError(`Zona horaria IANA no válida: ${timeZone}`);
  const ms = date.getTime();
  if (!Number.isFinite(ms)) throw new RangeError("Invalid time value");
  if (UTC_ZONES.has(timeZone)) return new Date((Math.floor(ms / MS_PER_DAY) + 1) * MS_PER_DAY);
  const cache = dayWindowCache.get(timeZone);
  if (cache) {
    let hitDay: number | undefined;
    let hitStart: number | undefined;
    if (ms >= cache.lastStartMs && ms < cache.lastEndMs) {
      hitDay = cache.lastDay;
      hitStart = cache.lastStartMs;
    } else if (cache.windows.size > 0) {
      const estDay = Math.floor((ms + cache.lastOffsetMs) / MS_PER_DAY);
      const startMs = cache.windows.get(estDay);
      if (startMs !== undefined && ms >= startMs && ms < startMs + MS_PER_DAY) {
        hitDay = estDay;
        hitStart = startMs;
      }
    }
    if (hitDay !== undefined && hitStart !== undefined && cache.windows.get(hitDay + 1) === hitStart + MS_PER_DAY) {
      return new Date(hitStart + MS_PER_DAY);
    }
  }
  const format = getDateTimeFormat(timeZone);
  const local = (sec: number) => localOfMs(format, sec * 1000);

  let cur = Math.floor(ms / 1000);
  let nowLocal = local(cur);
  const targetDay = nowLocal.day + 1;

  // Avanzamos hacia la medianoche estimada según el reloj local vigente: así una
  // búsqueda binaria ciega no salta por encima de una ventana corta del día siguiente
  // seguida de un atraso horario que devuelve el calendario al día anterior.
  for (let i = 0; i < 8; i += 1) {
    const rem = 86_400 - nowLocal.secsOfDay;
    const candidate = cur + rem;
    const candLocal = local(candidate);
    if (candLocal.day < targetDay) {
      // Hubo un atraso horario antes de alcanzar el día siguiente: seguimos desde aquí.
      cur = candidate;
      nowLocal = candLocal;
      continue;
    }
    if (local(candidate - 1).day < targetDay) {
      return new Date(candidate * 1000);
    }
    // Hubo un adelanto horario antes de medianoche: retrocedemos para acotar la transición.
    let lo = cur;
    let hi = candidate;
    if (candLocal.day === targetDay && candLocal.secsOfDay > 0) {
      const approx = candidate - candLocal.secsOfDay;
      if (approx > cur) {
        const approxLocal = local(approx);
        if (approxLocal.day >= targetDay && local(approx - 1).day < targetDay) {
          return new Date(approx * 1000);
        }
        if (approxLocal.day < targetDay) lo = approx;
        else hi = approx;
      }
    }
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (local(mid).day >= targetDay) hi = mid;
      else lo = mid;
    }
    return new Date(hi * 1000);
  }
  throw new Error(`No se pudo calcular el inicio del día siguiente en ${timeZone}`);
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
