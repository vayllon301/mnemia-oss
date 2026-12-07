import type { ReviewLog } from "@mnemia/format";

export interface CalibrationReport {
  /** Repasos con confianza declarada. */
  samples: number;
  /** Error cuadrático medio entre confianza y acierto (0 es perfecto). */
  brierScore: number;
  /** Confianza media menos acierto medio. Positivo: exceso de confianza. */
  overconfidence: number;
}

/**
 * Calibración (Make It Stick): compara lo que creías saber con lo que
 * de verdad recordaste. "again" cuenta como fallo; el resto, como acierto.
 */
export function calibration(logs: ReviewLog[]): CalibrationReport | null {
  const rated = logs.filter((l): l is ReviewLog & { confidence: number } => l.confidence !== undefined);
  if (rated.length === 0) return null;
  let brier = 0;
  let conf = 0;
  let hits = 0;
  for (const l of rated) {
    const hit = l.grade === "again" ? 0 : 1;
    brier += (l.confidence - hit) ** 2;
    conf += l.confidence;
    hits += hit;
  }
  const n = rated.length;
  return { samples: n, brierScore: brier / n, overconfidence: conf / n - hits / n };
}
