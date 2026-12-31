import type { Review } from "@silgori/format";
import type { SchedulingState } from "./fsrs.js";
import type { ScheduledIdea } from "./session.js";
import { calendarDayMs, formatCalendarDay } from "./time.js";

const MS_PER_DAY = 86_400_000;

/** Cómo va un tema de un cuaderno, contando solo sus ideas activas. */
export interface TopicSummary {
  notebookId: string;
  /** Primer tema de las ideas (el mismo con el que se intercala); `null` para las que no tienen. */
  topic: string | null;
  /** Sin ningún repaso. */
  new: number;
  /** Aprendiéndose o reaprendiéndose tras un fallo. */
  learning: number;
  /** Asentadas (`phase === "review"`). */
  settled: number;
  /** De las ya empezadas, las que toca repasar ahora. */
  due: number;
  /** Media de la probabilidad de recordar ahora las ya empezadas; `null` si no hay ninguna. */
  recall: number | null;
}

/**
 * Resume las ideas activas por cuaderno y tema. Cada idea cuenta una sola vez,
 * en su primer tema, para que los temas sumen el total. Van primero los temas
 * con más ideas y, a igualdad, por orden alfabético.
 */
export function summarizeTopics(
  items: ScheduledIdea[],
  now: Date,
  { retrievability }: { retrievability: (state: SchedulingState, now: Date) => number },
): TopicSummary[] {
  const byNotebook = new Map<string, Map<string | null, TopicSummary & { sum: number }>>();
  const nowMs = now.getTime();
  for (const { idea, state, status } of items) {
    if (status && status !== "active") continue;
    const topic = idea.topics[0] ?? null;
    let byTopic = byNotebook.get(idea.notebookId);
    if (!byTopic) {
      byTopic = new Map();
      byNotebook.set(idea.notebookId, byTopic);
    }
    let group = byTopic.get(topic);
    if (!group) {
      group = { notebookId: idea.notebookId, topic, new: 0, learning: 0, settled: 0, due: 0, recall: null, sum: 0 };
      byTopic.set(topic, group);
    }
    if (state.phase === "new") {
      group.new += 1;
      continue;
    }
    if (state.phase === "review") group.settled += 1;
    else group.learning += 1;
    if (Date.parse(state.due) <= nowMs) group.due += 1;
    group.sum += retrievability(state, now);
  }
  const size = (g: TopicSummary) => g.new + g.learning + g.settled;
  const out: TopicSummary[] = [];
  for (const byTopic of byNotebook.values()) {
    for (const { sum, ...g } of byTopic.values()) {
      out.push({ ...g, recall: g.learning + g.settled > 0 ? sum / (g.learning + g.settled) : null });
    }
  }
  return out.sort((a, b) => size(b) - size(a) || (a.topic ?? "").localeCompare(b.topic ?? ""));
}

export interface DayDue {
  /** Fecha del calendario de la persona (`YYYY-MM-DD`). */
  date: string;
  ideas: number;
}

/**
 * Ideas ya empezadas que vencen en cada uno de los próximos `days` días del
 * calendario de la persona (por defecto 14), de hoy en adelante y con los ceros.
 * Hoy incluye lo atrasado. Cada idea cuenta una vez, en su próximo vencimiento:
 * es lo ya programado, no una previsión de los repasos que saldrán de esos. Las
 * nuevas no cuentan, porque cuándo se empiezan lo decide la persona.
 */
export function dueByDay(
  items: ScheduledIdea[],
  now: Date,
  { timeZone, days = 14 }: { timeZone: string; days?: number },
): DayDue[] {
  const dayOf = calendarDayMs(timeZone);
  const nowMs = now.getTime();
  const today = dayOf(nowMs);
  const counts = new Array<number>(days).fill(0);
  const minMs = nowMs - MS_PER_DAY;
  const maxMs = nowMs + (days + 2) * MS_PER_DAY;
  for (const { state, status } of items) {
    if ((status && status !== "active") || state.phase === "new") continue;
    const dueMs = Date.parse(state.due);
    if (dueMs > maxMs) continue;
    if (dueMs <= minMs) {
      if (days > 0) counts[0]! += 1;
      continue;
    }
    const offset = Math.max(0, dayOf(dueMs) - today);
    if (offset < days) counts[offset]! += 1;
  }
  return counts.map((ideas, i) => ({ date: formatCalendarDay(today + i), ideas }));
}

export interface HardIdea {
  ideaId: string;
  notebookId: string;
  title: string;
  /** Días distintos con algún fallo (`again`) dentro de la ventana. */
  failedDays: number;
}

/**
 * Ideas activas que más se resisten: falladas en al menos `minDays` días
 * distintos de los últimos `days`. Se cuentan días y no fallos porque una idea
 * fallada vuelve en la misma sesión hasta acertarla. Los umbrales (3 días, 90
 * días, 5 ideas) son una hipótesis: sirven para proponer reescribir la idea o
 * partirla, y no cambian su calendario.
 */
export function hardestIdeas(
  items: ScheduledIdea[],
  reviews: Pick<Review, "ideaId" | "grade" | "reviewedAt">[],
  now: Date,
  { timeZone, days = 90, minDays = 3, limit = 5 }: { timeZone: string; days?: number; minDays?: number; limit?: number },
): HardIdea[] {
  const dayOf = calendarDayMs(timeZone);
  const nowMs = now.getTime();
  const minMs = nowMs - (days + 2) * MS_PER_DAY;
  const firstDay = dayOf(nowMs) - (days - 1);
  const failed = new Map<string, Set<number>>();
  for (const r of reviews) {
    if (r.grade !== "again") continue;
    const atMs = Date.parse(r.reviewedAt);
    if (!Number.isFinite(atMs) || atMs > nowMs || atMs < minMs) continue;
    const day = dayOf(atMs);
    if (day < firstDay) continue;
    const set = failed.get(r.ideaId);
    if (set) set.add(day);
    else failed.set(r.ideaId, new Set([day]));
  }
  if (failed.size === 0) return [];
  const out: HardIdea[] = [];
  for (const { idea, status } of items) {
    if (status && status !== "active") continue;
    const failedDays = failed.get(idea.id)?.size ?? 0;
    if (failedDays >= minDays) {
      out.push({ ideaId: idea.id, notebookId: idea.notebookId, title: idea.title, failedDays });
    }
  }
  return out
    .sort((a, b) => b.failedDays - a.failedDays || a.title.localeCompare(b.title))
    .slice(0, limit);
}
