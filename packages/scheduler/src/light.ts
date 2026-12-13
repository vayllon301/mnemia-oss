import type { Grade } from "@mnemia/format";

/**
 * Ritmo ligero: respuesta mental y autoevaluación con dos botones,
 * «Otra vez» (again) y «Bien» (good), con acceso discreto a «Difícil» y
 * «Fácil». Ver docs/adr/0003-ritmos-ligero-y-profundo.md.
 */
export const LIGHT_PRIMARY_GRADES: readonly Grade[] = ["again", "good"];
export const LIGHT_SECONDARY_GRADES: readonly Grade[] = ["hard", "easy"];

/** Texto de cada calificación. */
export const GRADE_LABELS: Record<Grade, string> = {
  again: "Otra vez",
  hard: "Difícil",
  good: "Bien",
  easy: "Fácil",
};

export interface LightFeedback {
  /** La idea vuelve más tarde en esta misma sesión hasta acertarla. */
  repeatInSession: boolean;
  /** Pregunta de porqué: en ligero solo cuando la idea se ha fallado dos veces. */
  askWhy: boolean;
}

/**
 * Qué hace la sesión tras la calificación. `failures` es cuántas veces se ha
 * fallado la idea contando esta (en la sesión o en su historial, lo que sea
 * mayor). Los umbrales son valores de partida del diseño, sin estudio detrás:
 * hay que ajustarlos con datos de uso.
 */
export function lightFeedback(grade: Grade, failures = grade === "again" ? 1 : 0): LightFeedback {
  return {
    repeatInSession: grade === "again",
    askWhy: grade === "again" && failures >= 2,
  };
}

/**
 * Minutos estimados de una sesión ligera de `itemCount` ideas (~20 s por idea,
 * de modo que 15 ideas son unos 5 minutos, según `docs/capa-aprendizaje.md`).
 * Es un valor de partida del diseño, sin datos de uso detrás.
 */
export function estimateLightMinutes(itemCount: number): number {
  if (itemCount <= 0) return 0;
  return Math.ceil(itemCount / 3);
}

/** Ideas de una sesión corta: el tope por defecto, unos cinco minutos en ritmo ligero. */
export const LIGHT_SESSION_SIZE = 15;

/**
 * Tope por defecto de ideas nuevas en una sesión. Es una hipótesis de partida
 * sin datos de uso detrás: evita que las ideas nuevas inunden una sesión.
 */
export const DEFAULT_NEW_LIMIT = 10;

/**
 * Presupuestos diarios de referencia para ritmo ligero (~20 s por idea):
 * 5 min (15 ideas), 10 min (30 ideas) y 20 min (60 ideas).
 */
export const DAILY_BUDGET_PRESETS = [
  { minutes: 5, sessionSize: 15 },
  { minutes: 10, sessionSize: 30 },
  { minutes: 20, sessionSize: 60 },
] as const;

/**
 * Tope de ideas nuevas derivado del tamaño de sesión elegido (hipótesis sin
 * datos de uso detrás): 2/3 del tamaño de sesión, entre 1 y 30. Para el valor
 * por defecto (15 ideas, ~5 min) coincide con `DEFAULT_NEW_LIMIT` (10); para
 * 30 ideas (~10 min) son 20, y para 60 (~20 min) se acota a 30 para no disparar
 * la carga de repasos en los días siguientes.
 */
export function newLimitForSession(sessionSize: number): number {
  if (!Number.isFinite(sessionSize) || sessionSize <= 0) return DEFAULT_NEW_LIMIT;
  return Math.max(1, Math.min(30, Math.round((sessionSize * 2) / 3)));
}
