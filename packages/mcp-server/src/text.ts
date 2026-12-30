/**
 * Text folding shared by the health and proposal checks. Those checks read every card of an account, and
 * `normalize` plus Unicode regular expressions took most of their time, so common text goes through a
 * table with one entry per character. The table is filled from the reference expression itself, and any
 * text the table does not cover uses that expression.
 */

/** Characters whose folding never depends on their neighbours: Latin letters, punctuation and basic symbols. */
const foldsAlone = (code: number): boolean => code < 0x300 || (code >= 0x2000 && code < 0x2400);

const UNKNOWN = 0;
const DROPPED = 1;
const SEPARATOR = 2;
const UNSUPPORTED = 3;

/** Longer texts use the reference expression: no title, question or answer comes near this. */
const MAX_FAST_LENGTH = 4096;
const buffer = new Uint16Array(MAX_FAST_LENGTH);

/** Same result as `reference`, which must turn text into words joined by single spaces. */
function folder(reference: (text: string) => string): (text: string) => string {
  // One entry per character: what to do with it, or the character it becomes.
  const table = new Uint16Array(0x2400);
  const learn = (code: number): number => {
    const folded = reference(`a${String.fromCharCode(code)}a`);
    const middle = folded.slice(1, -1);
    const entry =
      folded === "aa" ? DROPPED : middle === " " ? SEPARATOR : middle.length === 1 ? middle.charCodeAt(0) : UNSUPPORTED;
    table[code] = entry;
    return entry;
  };
  return (text) => {
    const length = text.length;
    if (length > MAX_FAST_LENGTH) return reference(text);
    let size = 0;
    let gap = false;
    for (let i = 0; i < length; i += 1) {
      const code = text.charCodeAt(i);
      if (!foldsAlone(code)) return reference(text);
      let entry = table[code]!;
      if (entry === UNKNOWN) entry = learn(code);
      if (entry > UNSUPPORTED) {
        if (gap) {
          // A space never makes the text longer than it was: it stands for at least one separator.
          if (size > 0) buffer[size++] = 32;
          gap = false;
        }
        buffer[size++] = entry;
      } else if (entry === SEPARATOR) {
        gap = true;
      } else if (entry === UNSUPPORTED) {
        return reference(text);
      }
    }
    return String.fromCharCode.apply(null, buffer.subarray(0, size) as unknown as number[]);
  };
}

/** Lowercase words without accents, separated by one space. */
export const normalizeForMatch = folder((text) =>
  text
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim(),
);

/** `normalizeForMatch` that also keeps `+` and `#`, so "C", "C++" and "C#" stay different. */
export const normalizeText = folder((text) =>
  text
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}+#]+/gu, " ")
    .trim(),
);

/** Words to look a topic up: like `normalizeText`, but without compatibility forms ("²" is not "2"). */
export const topicWords = folder((text) =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}+#]+/gu, " ")
    .trim(),
);

// Already in NFC and with single spaces between words: only the case is left.
const NEEDS_CLEANING = /[^\x21-\x7e\u00a1-\u02ff\u2010-\u2027 ]| {2}|^ | $/;

/** The text ignoring case, spacing and how its accents are encoded. */
export function exactKey(text: string): string {
  if (!NEEDS_CLEANING.test(text)) return text.toLowerCase();
  // Not `replace`: V8 keeps its result as a chain of pieces, some 3 KB per key, and health checks hold one for every card.
  return text.trim().normalize("NFC").toLowerCase().split(/\s+/).join(" ");
}

const FIRST_WORDS = /(?:^| )[a-z0-9]/gi;

/**
 * Whether the folded text certainly has more than `max` words. It only counts words that start with a plain letter or
 * digit after a space, so `false` means "maybe": it spares folding long answers where only short ones matter.
 */
export function hasMoreWordsThan(text: string, max: number): boolean {
  FIRST_WORDS.lastIndex = 0;
  for (let words = 0; words <= max; words += 1) if (!FIRST_WORDS.test(text)) return false;
  return true;
}

/** El texto guardado que lee la IA, como mucho 300 caracteres sin partir ninguno. */
export const clip = (s: string): string => Array.from(s.slice(0, 600)).slice(0, 300).join("");
