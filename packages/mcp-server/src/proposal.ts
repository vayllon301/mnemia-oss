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

/**
 * Cómo se pide una lista en cada idioma. Son listas cerradas a propósito: en otro idioma, o ante la duda, no avisa.
 * Cada idioma casa sus verbos solo con sus números, porque las palabras se pisan: «dos» es un número en español y
 * una contracción en portugués («Cite o papel dos plasmídeos»).
 */
interface ListWording {
  /** Siempre piden una lista («Enumera…»). */
  always: string;
  /** «Lista los…» la pide si sigue un determinante o un número («Lista enlazada: …» no es una orden). */
  list: string;
  determiner: string;
  /** «Nombra…» o «¿Cuáles son…?» valen para una sola cosa: solo cuentan si enseguida dicen cuántas. */
  name: string;
  /** Lo que puede ir entre el verbo y el número: «Nombra y define los tres…». */
  and: string;
  lead: string;
  number: string;
}

const WORDINGS: readonly ListWording[] = [
  {
    always: "enumerate",
    list: "list",
    determiner: "the|all|at least",
    name: "name|what are|which are",
    and: "and",
    lead: "the|all|all the|each of the|any|at least",
    number: "two|three|four|five|six|seven|eight|nine|ten",
  },
  {
    always: "enumera|enumere",
    list: "lista|liste",
    determiner: "los|las|todos|todas|al menos",
    name: "nombra|nombre|cita|cite|menciona|mencione|cu[aá]les son",
    and: "y|e",
    lead: "los|las|al menos|por lo menos",
    number: "dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez",
  },
  {
    always: "enumere",
    list: "liste",
    determiner: "os|as|todos|todas|pelo menos|ao menos",
    name: "nomeie|cite|mencione|quais s[aã]o",
    and: "e",
    lead: "os|as|pelo menos|ao menos",
    number: "dois|duas|tr[eê]s|quatro|cinco|seis|sete|oito|nove|dez",
  },
  {
    always: "[eé]num[eè]re|[eé]num[eé]rez",
    list: "listez?",
    determiner: "les|tous|toutes|au moins",
    name: "nommez?|citez?|mentionnez?|quels sont|quelles sont",
    and: "et",
    lead: "les|au moins",
    number: "deux|trois|quatre|cinq|six|sept|huit|neuf|dix",
  },
  {
    // «Zähle … auf»: el verbo es separable y sin su «auf» al final de la frase significa contar.
    always: String.raw`z[aä]hlen?(?= [^.:;!?]* auf(?: und | *[.,:;!?]| *$))`,
    list: "liste|listen sie",
    determiner: "die|alle|mindestens",
    name: "nenne|nennen sie|was sind|wie lauten|wie hei(?:ß|ss)en|welche|welche sind|welches sind",
    and: "und",
    lead: "die|alle|mindestens",
    number: "zwei|drei|vier|f[uü]nf|sechs|sieben|acht|neun|zehn",
  },
];

// `\b` solo entiende letras sin acento: el final de palabra se mira con clases Unicode.
const START = String.raw`^[\s¿¡"'«»„“”‘’(]*`;
const END = String.raw`(?![\p{L}\p{N}])`;
/** Una o dos cifras delante de una palabra («3 tipos»): ni años, ni porcentajes, ni fórmulas. */
const DIGITS = String.raw`(?:[2-9]|[1-9]\d)(?= \p{L})`;

const ASKS_FOR_LIST = WORDINGS.map(({ always, list, determiner, name, and, lead, number }) => {
  const quantity = `(?:${number}|${DIGITS})`;
  const named = String.raw`(?:${name})(?: (?:${and})(?: \p{L}+){1,2})?(?: (?:${lead}))? ${quantity}`;
  return new RegExp(`${START}(?:(?:${always})|(?:${list}) (?:${determiner}|${quantity})|${named})${END}`, "iu");
});

export function asksForList(prompt: string): boolean {
  const text = prompt.normalize("NFC").replace(/\s+/g, " ");
  return ASKS_FOR_LIST.some((pattern) => pattern.test(text));
}

export function proposalWarnings(ideas: readonly ProposedIdea[]): string[] {
  const warnings: string[] = [];
  if (ideas.length > MAX_IDEAS_PER_PROPOSAL) {
    warnings.push(
      `These are ${ideas.length} ideas at once (${MAX_IDEAS_PER_PROPOSAL} or fewer is normal). Leave out trivial things and what the person already knew, ` +
        "or confirm that they have seen them all and want them.",
    );
  }
  ideas.forEach((idea, index) => {
    const where = `Idea ${index + 1} ("${idea.title}")`;
    if (idea.rubric.length > MAX_RUBRIC_POINTS) {
      warnings.push(
        `${where}: the rubric has ${idea.rubric.length} points (recommended maximum: ${MAX_RUBRIC_POINTS}). ` +
          "It is probably several ideas: split them and link them.",
      );
    }
    if (!idea.cards.some((c) => c.form === "recall")) {
      warnings.push(`${where}: it has no card in the "recall" form, which is the one the light pace uses.`);
    }
    const seen = new Set<Form>();
    const repeated = new Set<Form>();
    for (const card of idea.cards) (seen.has(card.form) ? repeated : seen).add(card.form);
    if (repeated.size > 0) {
      warnings.push(
        `${where}: there is more than one card in the form ${[...repeated].map((f) => `"${f}"`).join(", ")}. ` +
          "When proposing an idea, each card has a different form.",
      );
    }
    idea.cards.forEach((card, cardIndex) => {
      const card_ = `${where}, card ${cardIndex + 1}`;
      if (asksForList(card.prompt)) {
        warnings.push(
          `${card_}: the question asks for a list ("${card.prompt}"). A list cannot be given a single grade: ` +
            "ask about one item, about the criterion that organizes them or about a concrete case.",
        );
      }
      if (card.answer !== undefined && card.answer.length > MAX_ANSWER_LENGTH) {
        warnings.push(
          `${card_}: the answer has ${card.answer.length} characters (recommended maximum: ${MAX_ANSWER_LENGTH}). ` +
            "If it does not fit in a couple of sentences, the question asks for more than one thing.",
        );
      }
    });
  });
  return warnings;
}
