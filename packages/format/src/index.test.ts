import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as constants from "./constants.js";
import {
  Card,
  Collection,
  FailureReason,
  Id,
  Idea,
  IdeaStatus,
  MAX_CARDS_PER_IDEA,
  MAX_ID_LENGTH,
  MAX_MEDIA_PER_CARD,
  Notebook,
  Review,
  Topic,
  alignReview,
  compareCodePoints,
  compareReviews,
  createCollectionFile,
  hasControlChars,
  isWellFormedUnicode,
  parseCollectionFile,
  type IdeaContent,
} from "./index.js";

const now = "2026-12-07T09:00:00.000Z";
const idea = (id: string, extra: Partial<IdeaContent> = {}): IdeaContent => ({
  id,
  title: `Idea ${id}`,
  rubric: ["punto clave"],
  topics: [],
  links: [],
  cards: [{ id: `${id}-c1`, form: "recall", prompt: "¿?", answer: "respuesta", media: [] }],
  ...extra,
});
const collection = { id: "col", title: "Mates", language: "es", version: 1, createdAt: now };

describe("formato", () => {
  it("rellena valores por defecto en una idea", () => {
    const parsed = Idea.parse({
      id: "i1",
      notebookId: "n1",
      title: "2 + 2 son 4",
      rubric: ["4"],
      cards: [{ id: "c1", form: "recall", prompt: "¿2+2?" }],
      createdAt: now,
    });
    expect(parsed.topics).toEqual([]);
    expect(parsed.links).toEqual([]);
    expect(parsed.cards[0]?.media).toEqual([]);
  });

  it("el cuaderno admite una portada http(s) y el origen un título de conversación que no se guarda vacío", () => {
    const base = { id: "n1", title: "Arte", createdAt: now };
    expect(Notebook.parse({ ...base, cover: "https://api.example/v1/covers/abc" }).cover).toBe("https://api.example/v1/covers/abc");
    expect(Notebook.safeParse({ ...base, cover: "javascript:alert(1)" }).success).toBe(false);
    expect(Notebook.safeParse({ ...base, cover: "data:image/png;base64,AAAA" }).success).toBe(false);
    const withSource = (conversationTitle: string) =>
      Idea.parse({ ...idea("i1"), notebookId: "n1", createdAt: now, source: { provider: "claude", conversationTitle } }).source;
    expect(withSource("  Fotosíntesis ")?.conversationTitle).toBe("Fotosíntesis");
    expect(withSource("   ")?.conversationTitle).toBeUndefined();
    expect(Idea.safeParse({ ...idea("i1"), notebookId: "n1", createdAt: now, source: { provider: "claude", conversationTitle: "x".repeat(201) } }).success).toBe(false);
  });

  it("sin idioma, un cuaderno o una colección están en inglés; el que se indica se respeta", () => {
    const notebook = { id: "n1", title: "Arte", createdAt: now };
    const { language, ...withoutLanguage } = collection;
    expect(Notebook.parse(notebook).language).toBe("en");
    expect(Notebook.parse({ ...notebook, language: "pt-BR" }).language).toBe("pt-BR");
    expect(Collection.parse(withoutLanguage).language).toBe("en");
    expect(Collection.parse({ ...withoutLanguage, language }).language).toBe("es");
  });

  it("los temas se guardan en forma canónica", () => {
    const parsed = Idea.parse({
      id: "i1",
      notebookId: "n1",
      title: "t",
      rubric: ["x"],
      topics: ["  Célula ", "FOTOSÍNTESIS"],
      cards: [{ id: "c1", form: "recall", prompt: "¿?" }],
      createdAt: now,
    });
    expect(parsed.topics).toEqual(["célula", "fotosíntesis"]);
    // Volver a normalizar no cambia nada: lo que se guarda se encuentra con lo que se escribió.
    const caron = "J\u030C";
    expect(Topic.parse(Topic.parse(caron))).toBe(Topic.parse(caron));
  });

  it("las fechas van en UTC y con milisegundos como mucho; los textos no pueden ser solo espacios", () => {
    const review = (reviewedAt: string) =>
      Review.safeParse({ id: "r", ideaId: "i", form: "recall", grade: "good", reviewedAt }).success;
    expect(["2026-12-07T09:00:00Z", "2026-12-07T09:00:00.5Z", "2026-12-07T09:00:00.123Z"].every(review)).toBe(true);
    expect(["2026-12-07T09:00:00.0001Z", "2026-12-07T09:00:00+02:00", "2026-02-30T09:00:00Z"].some(review)).toBe(false);
    expect(Card.safeParse({ id: "c", form: "recall", prompt: "   " }).success).toBe(false);
    expect(Card.parse({ id: "c", form: "recall", prompt: " ¿? " }).prompt).toBe("¿?");
    expect(Notebook.safeParse({ id: "n", title: "  ", createdAt: now }).success).toBe(false);
    expect(Collection.parse({ ...collection, title: " Mates " }).title).toBe("Mates");
  });

  it("rechaza tarjetas con el id repetido, enlaces repetidos o a la propia idea, y medios que no sean https", () => {
    const base = { id: "i1", notebookId: "n1", title: "t", rubric: ["x"], createdAt: now };
    const card = { id: "c1", form: "recall", prompt: "¿?" };
    expect(() => Idea.parse({ ...base, cards: [card, card] })).toThrow(/Duplicate card id/);
    const link = { type: "related", ideaId: "i2" };
    expect(() => Idea.parse({ ...base, cards: [card], links: [link, link] })).toThrow(/Duplicate link/);
    expect(() => Idea.parse({ ...base, cards: [card], links: [{ type: "related", ideaId: "i1" }] })).toThrow(/cannot link to itself/);
    const media = (url: string) => Card.safeParse({ ...card, media: [{ kind: "image", url }] }).success;
    expect(media("https://ejemplo.org/foto.png")).toBe(true);
    expect(["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "http://ejemplo.org/a.png"].some(media)).toBe(false);
    // Metadatos opcionales de medios y `answerMedia` separado (nunca se guarda vacío).
    const rich = Card.parse({
      ...card,
      media: [{ kind: "image", url: "https://media.mnemia.app/m/unlabeled", alt: "Unlabeled", mimeType: " image/svg+xml " }],
      answerMedia: [
        {
          kind: "image",
          url: "https://media.mnemia.app/m/labeled",
          alt: "Labeled",
          mimeType: " image/svg+xml ",
          attribution: " Wikimedia Commons ",
          license: " CC-BY-SA-4.0 ",
        },
      ],
    });
    expect(rich.media[0]).toEqual({
      kind: "image",
      url: "https://media.mnemia.app/m/unlabeled",
      alt: "Unlabeled",
      mimeType: "image/svg+xml",
    });
    expect(rich.answerMedia).toEqual([
      {
        kind: "image",
        url: "https://media.mnemia.app/m/labeled",
        alt: "Labeled",
        mimeType: "image/svg+xml",
        attribution: "Wikimedia Commons",
        license: "CC-BY-SA-4.0",
      },
    ]);
    const emptyAnswer = Idea.parse({ ...base, cards: [{ ...card, answerMedia: [] }] });
    expect("answerMedia" in emptyAnswer.cards[0]!).toBe(false);
    const manyMedia = Array.from({ length: MAX_MEDIA_PER_CARD + 1 }, (_, i) => ({
      kind: "image" as const,
      url: `https://ejemplo.org/${i}.png`,
    }));
    expect(Card.safeParse({ ...card, media: manyMedia.slice(0, MAX_MEDIA_PER_CARD) }).success).toBe(true);
    expect(Card.safeParse({ ...card, media: manyMedia }).success).toBe(false);
    expect(Card.safeParse({ ...card, answerMedia: manyMedia }).success).toBe(false);
  });

  it("una idea necesita rúbrica y al menos una tarjeta", () => {
    const base = { id: "i1", notebookId: "n1", title: "t", createdAt: now };
    const card = { id: "c1", form: "recall", prompt: "¿?" };
    expect(() => Idea.parse({ ...base, rubric: [], cards: [card] })).toThrow();
    expect(() => Idea.parse({ ...base, rubric: ["x"], cards: [] })).toThrow();
  });

  it("ida y vuelta de un archivo de colección", () => {
    const file = createCollectionFile(collection, [
      idea("a", { links: [{ type: "contrast", ideaId: "b" }], topics: ["suma"] }),
      idea("b"),
    ]);
    expect(parseCollectionFile(JSON.parse(JSON.stringify(file)))).toEqual(file);
  });

  it("al crear la colección quita los enlaces a ideas de fuera", () => {
    const file = createCollectionFile(collection, [
      idea("a", { links: [{ type: "prerequisite", ideaId: "fuera" }, { type: "related", ideaId: "b" }] }),
      idea("b"),
    ]);
    expect(file.ideas[0]?.links).toEqual([{ type: "related", ideaId: "b" }]);
  });

  it("la colección no lleva el cuaderno, las fechas ni el origen de las ideas", () => {
    const private_ = Idea.parse({
      ...idea("a"),
      notebookId: "n1",
      source: { provider: "claude", conversationId: "conv", excerpt: "frase privada" },
      createdAt: "2026-11-01T08:00:00.000Z",
      updatedAt: "2026-11-02T08:00:00.000Z",
    });
    const file = createCollectionFile(collection, [private_]);
    expect(JSON.stringify(file.ideas)).not.toMatch(/notebookId|source|privada|conv|2026-11/);
    // Un archivo ajeno que los traiga se lee igual, sin conservarlos.
    const parsed = parseCollectionFile({ ...file, ideas: [private_] });
    expect(parsed).toEqual(file);
  });

  it("un repaso lleva la forma de su tarjeta, o la que se indique si no hay tarjeta", () => {
    const i = idea("a", { cards: [{ id: "c1", form: "explain", prompt: "¿?", media: [] }] });
    expect(alignReview(i, { cardId: "c1", form: "tell" as const })).toEqual({ ok: true, review: { cardId: "c1", form: "explain" } });
    expect(alignReview(i, { cardId: "c1" })).toEqual({ ok: true, review: { cardId: "c1", form: "explain" } });
    expect(alignReview(i, { form: "apply" as const })).toEqual({ ok: true, review: { form: "apply" } });
    expect(alignReview(i, { cardId: "de-otra" }).ok).toBe(false);
    expect(alignReview(i, {}).ok).toBe(false);
  });

  it("acepta un repaso de una tarjeta retirada conservando su forma original", () => {
    const i = idea("a", { cards: [{ id: "c2", form: "apply", prompt: "¿?", media: [] }] });
    const retired = JSON.parse('{"c1":"recall","__proto__":"explain"}') as Record<string, "recall" | "explain">;
    expect(alignReview(i, { cardId: "c1", form: "tell" as const }, retired)).toEqual({
      ok: true,
      review: { cardId: "c1", form: "recall" },
    });
    expect(alignReview(i, { cardId: "c1" }, retired)).toEqual({
      ok: true,
      review: { cardId: "c1", form: "recall" },
    });
    expect(alignReview(i, { cardId: "__proto__" }, retired)).toEqual({
      ok: true,
      review: { cardId: "__proto__", form: "explain" },
    });
    // También acepta tarjetas retiradas con fecha de retirada (`RetiredCard`).
    const retiredWithDates = JSON.parse(
      '{"c1":{"form":"recall","retiredAt":"2026-12-01T09:00:00.000Z"},"__proto__":{"form":"explain","retiredAt":"2026-12-01T09:00:00.000Z"}}',
    ) as Record<string, { form: "recall" | "explain"; retiredAt: string }>;
    expect(alignReview(i, { cardId: "c1", form: "tell" as const }, retiredWithDates)).toEqual({
      ok: true,
      review: { cardId: "c1", form: "recall" },
    });
    expect(alignReview(i, { cardId: "__proto__" }, retiredWithDates)).toEqual({
      ok: true,
      review: { cardId: "__proto__", form: "explain" },
    });
    expect(alignReview(i, { cardId: "constructor" }, retiredWithDates).ok).toBe(false);
    // Una clave del prototipo que no es propia no cuenta como tarjeta retirada.
    expect(alignReview(i, { cardId: "constructor" }, retired).ok).toBe(false);
    expect(alignReview(i, { cardId: "de-otra" }, retired).ok).toBe(false);
  });

  it("rechaza colecciones con ids repetidos o enlaces rotos", () => {
    const file = { format: "mnemia.collection", version: 2, collection };
    expect(() => parseCollectionFile({ ...file, ideas: [idea("a"), idea("a")] })).toThrow();
    expect(() =>
      parseCollectionFile({ ...file, ideas: [idea("a", { links: [{ type: "related", ideaId: "x" }] })] }),
    ).toThrow();
  });

  it("valida la situación de la idea y no la incluye en colecciones", () => {
    expect(["inbox", "active", "archived"].every((s) => IdeaStatus.safeParse(s).success)).toBe(true);
    expect(IdeaStatus.safeParse("deleted").success).toBe(false);
    const file = createCollectionFile(collection, [idea("a")]);
    expect("status" in file.ideas[0]!).toBe(false);
  });

  it("fija un único límite de 50 tarjetas por idea y nunca guarda explicación vacía", () => {
    expect(MAX_CARDS_PER_IDEA).toBe(50);
    const mkCards = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ id: `c-${i}`, form: "recall" as const, prompt: `¿${i}?` }));
    const base = { id: "i1", notebookId: "n1", title: "t", rubric: ["x"], createdAt: now };

    expect(Idea.safeParse({ ...base, cards: mkCards(50) }).success).toBe(true);
    expect(Idea.safeParse({ ...base, cards: mkCards(51) }).success).toBe(false);
    expect(() =>
      parseCollectionFile({
        format: "mnemia.collection",
        version: 2,
        collection,
        ideas: [{ id: "a", title: "t", rubric: ["x"], cards: mkCards(51) }],
      }),
    ).toThrow();

    // Compatibilidad con colecciones e ideas anteriores que aún lleven `explanation`: se descarta sin fallar.
    const legacyExpl = Idea.parse({ ...base, cards: mkCards(1), explanation: "porque sí" });
    expect("explanation" in legacyExpl).toBe(false);
    const colLegacy = parseCollectionFile({
      format: "mnemia.collection",
      version: 2,
      collection,
      ideas: [{ id: "a", title: "t", rubric: ["x"], explanation: "antes", cards: mkCards(1) }],
    });
    expect("explanation" in colLegacy.ideas[0]!).toBe(false);
  });

  it("desempata ids de repasos por orden de punto de código Unicode (fuera del plano básico)", () => {
    // En UTF-16 `"💡" < "Ｚ"` (0xD83D < 0xFF3A), pero por punto de código / UTF-8 `Ｚ` (U+FF3A) va antes que `💡` (U+1F4A1).
    expect("💡" < "Ｚ").toBe(true);
    expect(compareCodePoints("Ｚ", "💡")).toBeLessThan(0);
    expect(compareCodePoints("💡", "Ｚ")).toBeGreaterThan(0);
    const reviews = [
      { id: "💡", reviewedAt: now },
      { id: "Ｚ", reviewedAt: now },
      { id: "a", reviewedAt: now },
    ];
    expect([...reviews].sort(compareReviews).map((r) => r.id)).toEqual(["a", "Ｚ", "💡"]);
  });

  it("compareReviews ordena fechas UTC canónicas de 24 caracteres y también longitudes variables", () => {
    const canonical = [
      { id: "r3", reviewedAt: "2026-12-07T09:00:00.500Z" },
      { id: "r1", reviewedAt: "2026-12-07T09:00:00.000Z" },
      { id: "r2", reviewedAt: "2026-12-07T09:00:00.123Z" },
      { id: "r0", reviewedAt: "2025-12-31T23:59:59.999Z" },
    ];
    expect([...canonical].sort(compareReviews).map((r) => r.id)).toEqual(["r0", "r1", "r2", "r3"]);

    // Fechas válidas con distinta precisión (sin milisegundos o con 1 dígito): el orden lexicográfico fallaría ('Z' > '.').
    const variable = [
      { id: "r500", reviewedAt: "2026-12-07T09:00:00.5Z" },
      { id: "r123", reviewedAt: "2026-12-07T09:00:00.123Z" },
      { id: "r0b", reviewedAt: "2026-12-07T09:00:00.000Z" },
      { id: "r0a", reviewedAt: "2026-12-07T09:00:00Z" },
    ];
    expect([...variable].sort(compareReviews).map((r) => r.id)).toEqual(["r0a", "r0b", "r123", "r500"]);
    expect(
      compareReviews(
        { id: "a", reviewedAt: "2026-12-07T09:00:00Z" },
        { id: "b", reviewedAt: "2026-12-07T09:00:00.000Z" },
      ),
    ).toBeLessThan(0);
    expect(
      compareReviews(
        { id: "a", reviewedAt: "2026-12-07T09:00:00Z" },
        { id: "b", reviewedAt: "2026-12-07T09:00:00.123Z" },
      ),
    ).toBeLessThan(0);
    expect(
      compareReviews(
        { id: "a", reviewedAt: "2026-12-07T09:00:00.5Z" },
        { id: "b", reviewedAt: "2026-12-07T09:00:00.123Z" },
      ),
    ).toBeGreaterThan(0);
  });

  it("limita los identificadores a 200 caracteres y rechaza sustitutos UTF-16 sueltos", () => {
    expect(MAX_ID_LENGTH).toBe(200);
    expect(Id.safeParse("a".repeat(200)).success).toBe(true);
    expect(Id.safeParse("a".repeat(201)).success).toBe(false);
    // Pares válidos fuera del plano básico sí se admiten.
    expect(Id.safeParse("idea-💡-ok").success).toBe(true);
    expect(isWellFormedUnicode("💡")).toBe(true);
    // Sustitutos UTF-16 sueltos y caracteres de control ASCII (U+0000–U+001F y U+007F) se rechazan.
    for (const bad of [
      "\ud800",
      "\ud801",
      "\udfff",
      "a\ud800b",
      "a\udc00b",
      "\udc00\ud800",
      "a\u0000b",
      "\u0000",
      "a\nb",
      "a\rb",
      "a\tb",
      "a\u001fb",
      "a\u007fb",
    ]) {
      expect(Id.safeParse(bad).success).toBe(false);
      expect(Review.safeParse({ id: bad, ideaId: "i1", form: "recall", grade: "good", reviewedAt: now }).success).toBe(
        false,
      );
    }
    expect(hasControlChars("a\u0000b")).toBe(true);
    expect(hasControlChars("a\u007fb")).toBe(true);
    expect(hasControlChars("idea-normal-123")).toBe(false);
    expect(isWellFormedUnicode("\ud800")).toBe(false);
  });

  it("el punto de entrada constants expone las constantes y validadores sin importar zod", () => {
    expect(constants.FORMAT_VERSION).toBe(2);
    expect(constants.MAX_CARDS_PER_IDEA).toBe(MAX_CARDS_PER_IDEA);
    expect(constants.MAX_ID_LENGTH).toBe(MAX_ID_LENGTH);
    expect(constants.MAX_MEDIA_PER_CARD).toBe(MAX_MEDIA_PER_CARD);
    expect(constants.isWellFormedUnicode("💡")).toBe(true);
    expect(constants.isWellFormedUnicode("\ud800")).toBe(false);
    expect(constants.hasControlChars("ok")).toBe(false);
    expect(constants.hasControlChars("a\u0000b")).toBe(true);

    const here = dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(join(here, "constants.ts"), "utf8");
    expect(src).not.toMatch(/\bzod\b/);
    const distDir = join(here, "..", "dist");
    const distEntry = join(distDir, "constants.js");
    if (existsSync(distEntry)) {
      const entryCode = readFileSync(distEntry, "utf8");
      expect(entryCode).not.toMatch(/from\s+["']zod["']/);
      for (const m of entryCode.matchAll(/from\s+["'](\.\/[^"']+)["']/g)) {
        const chunkCode = readFileSync(join(distDir, m[1]!), "utf8");
        expect(chunkCode).not.toMatch(/from\s+["']zod["']/);
      }
    }
  });

  it("admite failureReason cerrado solo cuando grade es again", () => {
    const base = { id: "r1", ideaId: "i1", form: "recall" as const, reviewedAt: now };
    for (const reason of ["forgot", "confused", "could_not_apply", "did_not_understand", "unclear_card"] as const) {
      expect(FailureReason.parse(reason)).toBe(reason);
      expect(Review.parse({ ...base, grade: "again", failureReason: reason }).failureReason).toBe(reason);
      for (const grade of ["hard", "good", "easy"] as const) {
        expect(Review.safeParse({ ...base, grade, failureReason: reason }).success).toBe(false);
      }
    }
    expect(Review.safeParse({ ...base, grade: "again", failureReason: "other" }).success).toBe(false);
    expect(Review.parse({ ...base, grade: "again" }).failureReason).toBeUndefined();
  });
});
