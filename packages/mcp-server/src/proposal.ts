import type { Form } from "@mnemia/format";

/**
 * Avisos sobre una propuesta de ideas antes de guardarla.
 *
 * Son señales baratas de los fallos que más se repiten cuando una IA propone ideas: ideas que son
 * listas, tarjetas que piden enumerar, respuestas que no caben en una calificación y lotes sin
 * seleccionar. Hipótesis sin datos: los umbrales (3 puntos de rúbrica, 300 caracteres de respuesta,
 * 10 ideas por lote) salen de revisar propuestas reales a mano, no de una medición. Por eso son
 * avisos que quien propone puede dar por revisados, y no reglas del formato.
 */

export const MAX_RUBRIC_POINTS = 3;
export const MAX_ANSWER_LENGTH = 300;
export const MAX_IDEAS_PER_PROPOSAL = 10;

/** Formas cuya pregunta tiene una respuesta concreta: la rúbrica de la idea no la sustituye. */
export const FORMS_NEEDING_ANSWER: readonly Form[] = ["recall", "apply"];

export interface ProposedCard {
  form: Form;
  prompt: string;
  answer?: string | undefined;
}

export interface ProposedIdea {
  title: string;
  rubric: readonly string[];
  cards: readonly ProposedCard[];
}

// Lista cerrada a propósito, en español y en inglés: ante la duda, no avisa.
const START = String.raw`^[\s¿¡"'«(]*`;
const QUANTITY = String.raw`(?:dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|two|three|four|five|six|seven|eight|nine|ten|\d+)`;
/** «Enumera…» siempre pide una lista. */
const ALWAYS_ENUMERATES = new RegExp(String.raw`${START}(?:enumera|enumerate)\b`, "i");
/** «Lista los…» la pide si sigue un determinante («Lista enlazada: …» no es una orden). */
const LIST_VERB = new RegExp(String.raw`${START}(?:lista|list)\s+(?:los|las|todos|todas|the|all|${QUANTITY})\b`, "i");
/** «Nombra…» o «¿Cuáles son…?» valen para una sola cosa: solo cuentan si la pregunta dice cuántas. */
const MAYBE_ENUMERATES = new RegExp(String.raw`${START}(?:nombra|cita|menciona|cu[aá]les\s+son|name|what\s+are|which\s+are)\b`, "i");
const HAS_QUANTITY = new RegExp(String.raw`(?<![\p{L}\p{N}])${QUANTITY}(?![\p{L}\p{N}])`, "iu");

export function asksForList(prompt: string): boolean {
  return (
    ALWAYS_ENUMERATES.test(prompt) || LIST_VERB.test(prompt) || (MAYBE_ENUMERATES.test(prompt) && HAS_QUANTITY.test(prompt))
  );
}

export function proposalWarnings(ideas: readonly ProposedIdea[]): string[] {
  const warnings: string[] = [];
  if (ideas.length > MAX_IDEAS_PER_PROPOSAL) {
    warnings.push(
      `Son ${ideas.length} ideas de una vez (lo normal son ${MAX_IDEAS_PER_PROPOSAL} o menos). Quita lo trivial y lo que la persona ya sabía, ` +
        "o confirma que las ha visto todas y las quiere.",
    );
  }
  ideas.forEach((idea, index) => {
    const where = `Idea ${index + 1} («${idea.title}»)`;
    if (idea.rubric.length > MAX_RUBRIC_POINTS) {
      warnings.push(
        `${where}: la rúbrica tiene ${idea.rubric.length} puntos (máximo recomendado, ${MAX_RUBRIC_POINTS}). ` +
          "Seguramente son varias ideas: sepáralas y enlázalas.",
      );
    }
    if (!idea.cards.some((c) => c.form === "recall")) {
      warnings.push(`${where}: falta una tarjeta de forma "recall", que es la que usa el ritmo ligero.`);
    }
    const seen = new Set<Form>();
    const repeated = new Set<Form>();
    for (const card of idea.cards) (seen.has(card.form) ? repeated : seen).add(card.form);
    if (repeated.size > 0) {
      warnings.push(
        `${where}: hay más de una tarjeta de forma ${[...repeated].map((f) => `"${f}"`).join(", ")}. ` +
          "Al proponer una idea, cada tarjeta va en una forma distinta.",
      );
    }
    idea.cards.forEach((card, cardIndex) => {
      const card_ = `${where}, tarjeta ${cardIndex + 1}`;
      if (asksForList(card.prompt)) {
        warnings.push(
          `${card_}: la pregunta pide enumerar («${card.prompt}»). Una lista no se puede calificar con una sola nota: ` +
            "pregunta por un elemento, por el criterio que los ordena o por un caso concreto.",
        );
      }
      if (card.answer !== undefined && card.answer.length > MAX_ANSWER_LENGTH) {
        warnings.push(
          `${card_}: la respuesta tiene ${card.answer.length} caracteres (máximo recomendado, ${MAX_ANSWER_LENGTH}). ` +
            "Si no cabe en un par de frases, la pregunta pide más de una cosa.",
        );
      }
    });
  });
  return warnings;
}
