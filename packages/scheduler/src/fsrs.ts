import {
  createEmptyCard,
  fsrs,
  generatorParameters,
  Rating,
  State,
  type Card as FsrsCard,
  type FSRS,
  type FSRSParameters,
  type Grade as FsrsGrade,
} from "ts-fsrs";
import type { Grade } from "@mnemia/format";

/**
 * Progreso de una persona con una idea, serializable a JSON. Se programa la
 * idea, no cada tarjeta: fallar en cualquier forma de preguntar cuenta para
 * la misma idea. Se guarda aparte del contenido: la misma idea de una
 * colección tiene un estado distinto para cada persona.
 */
export interface SchedulingState {
  due: string;
  stability: number;
  difficulty: number;
  scheduledDays: number;
  learningSteps: number;
  reps: number;
  lapses: number;
  phase: "new" | "learning" | "review" | "relearning";
  lastReview?: string;
}

export interface SchedulerOptions {
  /** Probabilidad de recordar objetivo en el momento del repaso (0.7–0.97). */
  desiredRetention?: number;
  maximumIntervalDays?: number;
  /** Añade algo de aleatoriedad a los intervalos para no agrupar repasos. */
  fuzz?: boolean;
}

export const gradeToRating: Record<Grade, FsrsGrade> = {
  again: Rating.Again,
  hard: Rating.Hard,
  good: Rating.Good,
  easy: Rating.Easy,
};

const stateToPhase: Record<State, SchedulingState["phase"]> = {
  [State.New]: "new",
  [State.Learning]: "learning",
  [State.Review]: "review",
  [State.Relearning]: "relearning",
};
const phaseToState: Record<SchedulingState["phase"], State> = {
  new: State.New,
  learning: State.Learning,
  review: State.Review,
  relearning: State.Relearning,
};

export function createFsrsEngine(options: SchedulerOptions = {}): FSRS {
  const params: FSRSParameters = generatorParameters({
    request_retention: options.desiredRetention ?? 0.9,
    maximum_interval: options.maximumIntervalDays ?? 36_500,
    enable_fuzz: options.fuzz ?? true,
  });
  return fsrs(params);
}

export const defaultFsrsEngine: FSRS = createFsrsEngine();
const schedulerEngines = new WeakMap<object, FSRS>();

export function getFsrsEngine(scheduler: Scheduler): FSRS | undefined {
  return schedulerEngines.get(scheduler);
}

export { createEmptyCard, State as FsrsState };

function toFsrs(s: SchedulingState, now: Date): FsrsCard {
  const last = s.lastReview ? new Date(s.lastReview) : undefined;
  return {
    due: new Date(s.due),
    stability: s.stability,
    difficulty: s.difficulty,
    elapsed_days: last ? Math.max(0, Math.floor((now.getTime() - last.getTime()) / 86_400_000)) : 0,
    scheduled_days: s.scheduledDays,
    learning_steps: s.learningSteps,
    reps: s.reps,
    lapses: s.lapses,
    state: phaseToState[s.phase],
    ...(last ? { last_review: last } : {}),
  };
}

export function fromFsrs(c: FsrsCard): SchedulingState {
  return {
    due: c.due.toISOString(),
    stability: c.stability,
    difficulty: c.difficulty,
    scheduledDays: c.scheduled_days,
    learningSteps: c.learning_steps,
    reps: c.reps,
    lapses: c.lapses,
    phase: stateToPhase[c.state],
    ...(c.last_review ? { lastReview: c.last_review.toISOString() } : {}),
  };
}

export function newSchedulingState(now: Date = new Date()): SchedulingState {
  return fromFsrs(createEmptyCard(now));
}

export function createScheduler(options: SchedulerOptions = {}) {
  const hasCustomOptions =
    options.desiredRetention !== undefined ||
    options.maximumIntervalDays !== undefined ||
    options.fuzz !== undefined;
  const engine = hasCustomOptions ? createFsrsEngine(options) : defaultFsrsEngine;

  const scheduler = {
    /** Aplica una respuesta y devuelve el nuevo estado. */
    review(state: SchedulingState, grade: Grade, now: Date = new Date()): SchedulingState {
      return fromFsrs(engine.next(toFsrs(state, now), now, gradeToRating[grade]).card);
    },
    /**
     * Probabilidad estimada de recordar la idea ahora mismo (0–1): la curva de
     * olvido de FSRS con el tiempo exacto desde el último repaso. La función
     * equivalente de ts-fsrs cuenta días enteros, así que da 1 a todo lo
     * repasado en las últimas 24 horas, también a lo recién fallado.
     */
    retrievability(state: SchedulingState, now: Date = new Date()): number {
      if (state.phase === "new" || !state.lastReview) return 0;
      const days = Math.max(0, now.getTime() - new Date(state.lastReview).getTime()) / 86_400_000;
      return engine.forgetting_curve(days, state.stability);
    },
    /** Próxima fecha para cada respuesta posible, para mostrarla en los botones. */
    preview(state: SchedulingState, now: Date = new Date()): Record<Grade, string> {
      const card = toFsrs(state, now);
      const out = {} as Record<Grade, string>;
      for (const g of Object.keys(gradeToRating) as Grade[]) {
        out[g] = engine.next(card, now, gradeToRating[g]).card.due.toISOString();
      }
      return out;
    },
  };
  schedulerEngines.set(scheduler, engine);
  return scheduler;
}

export type Scheduler = ReturnType<typeof createScheduler>;
