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
  /** La explicación se despliega sola tras un fallo o un acierto con esfuerzo; si no, queda a un toque. */
  showExplanation: boolean;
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
    showExplanation: grade === "again" || grade === "hard",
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
