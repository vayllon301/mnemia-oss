import type { Form, Media } from "@mnemia/format";
import { hasMoreWordsThan, normalizeForMatch } from "./text.js";

/**
 * Avisos sobre una propuesta de ideas antes de guardarla.
 *
 * Son señales baratas de los fallos que más se repiten cuando una IA propone ideas: ideas que son
 * listas, tarjetas que piden enumerar, respuestas que no caben en una calificación o que se reducen
 * a un sí/no o a elegir entre dos opciones del enunciado, imágenes de pregunta que revelan la
 * respuesta y lotes sin seleccionar. Hipótesis sin datos: los umbrales (3 puntos de rúbrica, 300
 * caracteres de respuesta, 10 ideas por lote) salen de revisar propuestas reales a mano, no de una
 * medición. Por eso son avisos que quien propone puede dar por revisados, y no reglas del formato.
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

function svgRevealsNormAnswer(text: string, normAns: string): boolean {
  const normText = normalizeForMatch(text);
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

/** Checks whether text inside a question-side diagram or alt description gives away the card's answer. */
export function svgRevealsAnswer(text: string, answer: string): boolean {
  return svgRevealsNormAnswer(text, normalizeForMatch(answer));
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
  return asksForListNfc(prompt.normalize("NFC"));
}

const YES_NO_ANSWERS = new Set([
  "yes",
  "no",
  "true",
  "false",
  "si",
  "verdadero",
  "falso",
  "cierto",
  "sim",
  "nao",
  "verdadeiro",
  "oui",
  "non",
  "vrai",
  "faux",
  "ja",
  "nein",
  "wahr",
  "falsch",
  "richtig",
]);

/** Checks whether the whole answer is just a bare yes/no or true/false token. */
export function isYesNoAnswer(answer: string): boolean {
  return YES_NO_ANSWERS.has(normalizeForMatch(answer));
}

/** Longer answers are never taken for one of the options in the question. */
const MAX_CHOICE_WORDS = 4;
const LEADING_ARTICLE = /^(?:a|an|the|el|la|un|una|um|uma|le|une|der|die|das|ein|eine) /;
const PORTUGUESE_CUE = /[ãõç]|(?<![\p{L}\p{N}])(?:é|em|onde|um|uma|qual|quais|nao|sao|voce|pelo|pela|dos|das)(?![\p{L}\p{N}])/iu;
const CHOICE_CONNECTOR_WITH_O = /(?<![\p{L}\p{N}])(?:or|o|ou|oder)(?![\p{L}\p{N}])/giu;
const CHOICE_CONNECTOR_NO_O = /(?<![\p{L}\p{N}])(?:or|ou|oder)(?![\p{L}\p{N}])/giu;

function isBinaryChoiceNorm(prompt: string, promptNfc: string, normAns: string): boolean {
  if (normAns.length < 2 || STOPWORDS.has(normAns)) return false;
  const ansWords = normAns.split(" ");
  if (ansWords.length > MAX_CHOICE_WORDS) return false;
  const stripped = normAns.replace(LEADING_ARTICLE, "");
  const ansForms = stripped !== normAns && stripped.length >= 2 && !STOPWORDS.has(stripped) ? [normAns, stripped] : [normAns];

  // «¿» solo se usa en español, donde «dos» es un número y «o» une las opciones.
  const connector = !promptNfc.includes("¿") && PORTUGUESE_CUE.test(promptNfc) ? CHOICE_CONNECTOR_NO_O : CHOICE_CONNECTOR_WITH_O;
  for (const clause of prompt.split(/[:;,.!?\n—–]+/)) {
    connector.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = connector.exec(clause)) !== null) {
      const left = normalizeForMatch(clause.slice(0, match.index));
      const right = normalizeForMatch(clause.slice(match.index + match[0].length));
      if (!left || !right) continue;
      if (right.split(" ").length > 4) continue;
      for (const form of ansForms) {
        if (left === form || left.endsWith(` ${form}`) || right === form || right.startsWith(`${form} `)) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Checks whether a card is a trivial binary choice ("A or B?") whose short answer just repeats one
 * of the two options from the prompt without explaining why.
 */
export function isBinaryChoicePrompt(prompt: string, answer: string): boolean {
  if (hasMoreWordsThan(answer, MAX_CHOICE_WORDS)) return false;
  return isBinaryChoiceNorm(prompt, prompt.normalize("NFC"), normalizeForMatch(answer));
}

const UNEVEN_SPACES = /[^\S ]| {2}/;

function asksForListNfc(promptNfc: string): boolean {
  const text = UNEVEN_SPACES.test(promptNfc) ? promptNfc.replace(/\s+/g, " ") : promptNfc;
  return ASKS_FOR_LIST.some((pattern) => pattern.test(text));
}

/** Checks a list of cards for quality and media-spoiler warnings (used by `add_ideas`, `add_cards`, and `update_idea`). */
export function cardWarnings(where: string, cards: readonly ProposedCard[], opts: ProposalWarningOptions = {}): string[] {
  const warnings: string[] = [];
  const normAnswers: (string | undefined)[] = new Array(cards.length);
  cards.forEach((card, cardIndex) => {
    const card_ = `${where}, card ${cardIndex + 1}`;
    const promptNfc = card.prompt.normalize("NFC");
    if (asksForListNfc(promptNfc)) {
      warnings.push(
        `${card_}: the question asks for a list ("${card.prompt}"). A list cannot be given a single grade: ` +
          "ask about one item, about the criterion that organizes them or about a concrete case.",
      );
    }
    if (card.answer !== undefined) {
      if (card.answer.length > MAX_ANSWER_LENGTH) {
        warnings.push(
          `${card_}: the answer has ${card.answer.length} characters (recommended maximum: ${MAX_ANSWER_LENGTH}). ` +
            "If it does not fit in a couple of sentences, the question asks for more than one thing.",
        );
      } else {
        const normAns = normalizeForMatch(card.answer);
        normAnswers[cardIndex] = normAns;
        if (YES_NO_ANSWERS.has(normAns) && !card.prompt.includes("`")) {
          warnings.push(
            `${card_}: the answer ("${card.answer}") is a bare yes/no or true/false. ` +
              "Rewrite the question so the person must recall the mechanism, reason or outcome instead of guessing a 50/50 choice. " +
              "If the token itself is the exact fact being asked (for example a code return value or a translation), resubmit with `warningsReviewed: true`.",
          );
        } else if (isBinaryChoiceNorm(card.prompt, promptNfc, normAns)) {
          warnings.push(
            `${card_}: the question gives away a binary choice ("${card.prompt}") whose answer just picks one option ("${card.answer}"). ` +
              "Remove the choices from the prompt or ask for the mechanism or reason.",
          );
        }
      }
    }
  });
  cards.forEach((card, cardIndex) => {
    if (!card.media?.length || !card.answer) return;
    const label = `${where}, card ${cardIndex + 1}`;
    const normAns = normAnswers[cardIndex] ?? normalizeForMatch(card.answer);
    for (const item of card.media) {
      const svgText = opts.svgTextByUrl?.get(item.url);
      if (svgText && svgRevealsNormAnswer(svgText, normAns)) {
        warnings.push(
          `${label}: the question diagram contains text that reveals the answer. ` +
            'Remove those labels from the question diagram, or put it in "answerMedia" so it appears only after the answer is revealed.',
        );
        break;
      }
      if (item.alt && svgRevealsNormAnswer(item.alt, normAns)) {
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

/** Fast short-circuiting check equivalent to `proposalWarnings([idea]).length > 0`. */
export function hasIdeaWarnings(idea: ProposedIdea): boolean {
  if (idea.rubric.length > MAX_RUBRIC_POINTS) return true;
  if (!idea.cards.some((c) => c.form === "recall")) return true;
  for (const card of idea.cards) {
    const promptNfc = card.prompt.normalize("NFC");
    if (asksForListNfc(promptNfc)) return true;
    if (card.answer !== undefined) {
      if (card.answer.length > MAX_ANSWER_LENGTH) return true;
      // A bare yes/no or one of two options is a short answer: the others need no folding.
      if (!hasMoreWordsThan(card.answer, MAX_CHOICE_WORDS)) {
        const normAns = normalizeForMatch(card.answer);
        if (YES_NO_ANSWERS.has(normAns) && !card.prompt.includes("`")) return true;
        if (isBinaryChoiceNorm(card.prompt, promptNfc, normAns)) return true;
      }
      if (card.media?.length) {
        const normAns = normalizeForMatch(card.answer);
        for (const item of card.media) {
          if (item.alt && svgRevealsNormAnswer(item.alt, normAns)) return true;
        }
      }
    }
  }
  return false;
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
      warnings.push(`${where}: it has no card in the "recall" form, which is used when first learning an idea and in the light pace.`);
    }
    warnings.push(...cardWarnings(where, idea.cards, opts));
  });
  return warnings;
}
