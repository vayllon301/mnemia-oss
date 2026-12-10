import type { Form, Media } from "@mnemia/format";

/**
 * Avisos sobre una propuesta de ideas antes de guardarla.
 *
 * Son señales baratas de los fallos que más se repiten cuando una IA propone ideas: ideas que son
 * listas, tarjetas que piden enumerar, respuestas que no caben en una calificación, imágenes de
 * pregunta que revelan la respuesta y lotes sin seleccionar. Hipótesis sin datos: los umbrales
 * (3 puntos de rúbrica, 300 caracteres de respuesta, 10 ideas por lote) salen de revisar propuestas
 * reales a mano, no de una medición. Por eso son avisos que quien propone puede dar por revisados,
 * y no reglas del formato.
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
  media?: readonly Pick<Media, "url" | "alt">[] | undefined;
}

export interface ProposedIdea {
  title: string;
  rubric: readonly string[];
  cards: readonly ProposedCard[];
}

export interface ProposalWarningOptions {
  /** Visible text extracted from hosted SVG diagrams by URL, to catch prompt spoilers. */
  svgTextByUrl?: ReadonlyMap<string, string> | undefined;
}

function normalizeForMatch(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const STOPWORDS = new Set([
  "para",
  "como",
  "porque",
  "cuando",
  "donde",
  "sobre",
  "entre",
  "desde",
  "hasta",
  "esta",
  "este",
  "esto",
  "esos",
  "esas",
  "unos",
  "unas",
  "pero",
  "sino",
  "solo",
  "mas",
  "menos",
  "muy",
  "cada",
  "todo",
  "toda",
  "todos",
  "todas",
  "that",
  "this",
  "with",
  "from",
  "into",
  "when",
  "where",
  "what",
  "which",
  "have",
  "does",
  "they",
  "them",
  "their",
  "than",
  "then",
  "only",
  "also",
  "more",
  "most",
  "some",
  "such",
  "the",
  "and",
  "for",
  "are",
  "was",
  "los",
  "las",
  "una",
  "uno",
  "del",
  "con",
  "por",
  "que",
  "les",
  "des",
  "une",
  "der",
  "die",
  "das",
  "den",
  "dem",
  "ein",
  "eine",
  "dos",
  "das",
  "uma",
]);

/** Checks whether text inside a question-side diagram or alt description gives away the card's answer. */
export function svgRevealsAnswer(text: string, answer: string): boolean {
  const normText = normalizeForMatch(text);
  const normAns = normalizeForMatch(answer);
  if (!normText || normAns.length < 2) return false;
  const words = new Set(normText.split(" "));
  // Short exact-word answers (e.g. "ATP", "CO2", "DNA") match as whole tokens.
  if (normAns.length < 4) {
    return !STOPWORDS.has(normAns) && words.has(normAns);
  }
  if (` ${normText} `.includes(` ${normAns} `)) return true;
  const tokens = [...new Set(normAns.split(" ").filter((w) => w.length >= 3 && !STOPWORDS.has(w)))];
  if (tokens.length === 0 || tokens.length > 4) return false;
  return tokens.every((w) => words.has(w));
}

/** Checks a list of cards for prompt-side media spoiler warnings (used by `add_ideas`, `add_cards`, and `update_idea`). */
export function mediaSpoilerWarnings(
  where: string,
  cards: readonly ProposedCard[],
  svgTextByUrl?: ReadonlyMap<string, string>,
): string[] {
  const warnings: string[] = [];
  cards.forEach((card, cardIndex) => {
    if (!card.media?.length || !card.answer) return;
    const label = `${where}, card ${cardIndex + 1}`;
    for (const item of card.media) {
      const svgText = svgTextByUrl?.get(item.url);
      if (svgText && svgRevealsAnswer(svgText, card.answer)) {
        warnings.push(
          `${label}: the question diagram contains text that reveals the answer. ` +
            'Remove those labels from the question diagram, or put it in "answerMedia" so it appears only after the answer is revealed.',
        );
        break;
      }
      if (item.alt && svgRevealsAnswer(item.alt, card.answer)) {
        warnings.push(
          `${label}: the question image alt text ("${item.alt}") reveals the answer. ` +
            'Describe the image without naming the answer, or move it to "answerMedia".',
        );
        break;
      }
    }
  });
  return warnings;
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

export function proposalWarnings(ideas: readonly ProposedIdea[], opts: ProposalWarningOptions = {}): string[] {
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
    warnings.push(...mediaSpoilerWarnings(where, idea.cards, opts.svgTextByUrl));
  });
  return warnings;
}
