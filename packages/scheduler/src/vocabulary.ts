import type { Grade, Term, TermPrompt } from "@mnemia/format";
import { compareCodePoints } from "./compare.js";
import type { SchedulingState } from "./fsrs.js";

/**
 * Repaso de vocabulario: términos sueltos (una palabra o unas siglas y su
 * significado), siempre aparte de las ideas. El calendario es el de FSRS sin
 * modificar, uno por término; aquí solo se elige qué se pregunta y en qué sentido.
 */
export interface ScheduledTerm {
  term: Term;
  state: SchedulingState;
  /** Último repaso del término, si lo hay: decide en qué sentido toca preguntar. */
  last?: { prompt: TermPrompt; grade: Grade } | undefined;
}

export interface PlannedTerm<T extends ScheduledTerm = ScheduledTerm> {
  entry: T;
  prompt: TermPrompt;
}

/** Términos de una sesión: unos dos minutos. Valor de partida, sin estudio detrás. */
export const VOCABULARY_SESSION_SIZE = 20;
/** Términos nuevos por sesión, para que un vocabulario recién importado no se coma los que ya tocan. Valor de partida. */
export const VOCABULARY_NEW_LIMIT = 10;

/**
 * Sentido de la siguiente pregunta. Se empieza por el término, que es lo más
 * fácil, y se alterna; tras un «Otra vez» se repite el mismo. Es una hipótesis:
 * los dos sentidos comparten calendario.
 */
export function nextTermPrompt(last: ScheduledTerm["last"]): TermPrompt {
  if (!last) return "term";
  if (last.grade === "again") return last.prompt;
  return last.prompt === "term" ? "meaning" : "term";
}

const isDue = (state: SchedulingState, nowMs: number) => Date.parse(state.due) <= nowMs;

/** Cuántos términos ya empezados tocan (`due`) y cuántos nuevos se pueden empezar (`new`). Los de solo consulta no cuentan. */
export function vocabularyCounts(entries: readonly ScheduledTerm[], now: Date): { due: number; new: number } {
  const nowMs = now.getTime();
  const counts = { due: 0, new: 0 };
  for (const { term, state } of entries) {
    if (!term.review || !isDue(state, nowMs)) continue;
    if (state.phase === "new") counts.new += 1;
    else counts.due += 1;
  }
  return counts;
}

/** Términos que tendría ahora la sesión de repaso con estas cuentas (ver `planVocabulary`). */
export const vocabularySessionSize = ({ due, new: fresh }: { due: number; new: number }): number =>
  Math.min(VOCABULARY_SESSION_SIZE, due + Math.min(VOCABULARY_NEW_LIMIT, fresh));

/** Copia barajada (Fisher-Yates). */
function shuffled<T>(entries: readonly T[], random: () => number): T[] {
  const out = [...entries];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Reparte los términos para que dos del mismo cuaderno vayan seguidos solo si no hay de otro (intercalado). */
function interleave<T extends ScheduledTerm>(entries: readonly T[]): T[] {
  const byNotebook = new Map<string, T[]>();
  for (const e of entries) {
    const own = byNotebook.get(e.term.notebookId);
    if (own) own.push(e);
    else byNotebook.set(e.term.notebookId, [e]);
  }
  const lists = [...byNotebook.values()];
  const out: T[] = [];
  for (let i = 0; out.length < entries.length; i += 1) {
    for (const list of lists) if (i < list.length) out.push(list[i]!);
  }
  return out;
}

/**
 * Términos de una sesión. Al repasar, primero los empezados que tocan, del más
 * atrasado al que menos, y luego los nuevos. Con `practice` valen todos los que se
 * repasan, toquen o no, elegidos al azar y en un sentido al azar si ya se han visto:
 * esas respuestas no son repasos y no dejan rastro con el que rotar, así que otro
 * orden daría siempre los mismos.
 */
export function planVocabulary<T extends ScheduledTerm>(
  entries: readonly T[],
  now: Date,
  {
    practice = false,
    limit = VOCABULARY_SESSION_SIZE,
    newLimit = VOCABULARY_NEW_LIMIT,
    random = Math.random,
  }: { practice?: boolean; limit?: number; newLimit?: number; random?: () => number } = {},
): PlannedTerm<T>[] {
  const nowMs = now.getTime();
  const by = (key: (e: T) => string) => (a: T, b: T) => {
    const x = key(a);
    const y = key(b);
    return x < y ? -1 : x > y ? 1 : compareCodePoints(a.term.id, b.term.id);
  };
  const reviewed = entries.filter((e) => e.term.review);
  if (practice) {
    return interleave(shuffled(reviewed, random).slice(0, limit)).map((entry) => ({ entry, prompt: entry.last && random() < 0.5 ? "meaning" : "term" }));
  }
  const ready = reviewed.filter((e) => isDue(e.state, nowMs));
  const started = ready
    .filter((e) => e.state.phase !== "new")
    .sort(by((e) => e.state.due))
    .slice(0, limit);
  const fresh = ready
    .filter((e) => e.state.phase === "new")
    .sort(by((e) => e.term.createdAt))
    .slice(0, Math.min(newLimit, limit - started.length));
  return interleave([...started, ...fresh]).map((entry) => ({ entry, prompt: nextTermPrompt(entry.last) }));
}

/**
 * Si un repaso de este término puede contar en `at`. Uno asentado que aún no toca,
 * no: eso es practicar. Los que se están aprendiendo sí, porque un fallo se repite
 * en la misma sesión, antes de su fecha.
 */
export function termReviewCounts(state: SchedulingState, at: string): boolean {
  if (isDue(state, Date.parse(at))) return true;
  return state.phase === "learning" || state.phase === "relearning";
}
