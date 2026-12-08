import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Card, CardKind, Grade, SourceProvider, type Deck } from "@mnemia/format";
import { buildSession, calibration, createScheduler, newSchedulingState } from "@mnemia/scheduler";
import type { Store } from "./store.js";

export const SERVER_NAME = "mnemia";
export const SERVER_VERSION = "0.1.0";

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const fail = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });

/** Guía para que la IA saque buenas tarjetas de la conversación. */
export const EXTRACT_CARDS_GUIDE = `Convierte lo aprendido en esta conversación en tarjetas de Mnemia.
Sigue los principios de "Make It Stick":
- Una idea por tarjeta. Pregunta para recuperar, no para reconocer.
- Mezcla tipos: "basic" para datos, "explain" para porqués y mecanismos (elaboración),
  "free_recall" para resumir un tema con tus palabras (generación), "cloze" con {{c1::...}} para definiciones.
- Añade "explanation" con el porqué de la respuesta y un ejemplo concreto.
- Etiqueta "concepts" con 1 a 3 conceptos para que el repaso pueda intercalar temas.
- Incluye en "excerpt" la frase de la conversación de la que sale cada tarjeta.
Muestra las tarjetas a la persona antes de guardarlas con add_cards.`;

export interface MnemiaServerOptions {
  /** Reloj inyectable para pruebas. */
  now?: () => Date;
}

export function createMnemiaServer(store: Store, opts: MnemiaServerOptions = {}) {
  const now = opts.now ?? (() => new Date());
  const scheduler = createScheduler();
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerPrompt(
    "extract_cards",
    { title: "Sacar tarjetas de la conversación", description: "Guía para convertir la conversación en tarjetas de repaso" },
    () => ({ messages: [{ role: "user", content: { type: "text", text: EXTRACT_CARDS_GUIDE } }] }),
  );

  server.registerTool(
    "create_deck",
    {
      title: "Crear mazo",
      description: "Crea un mazo de tarjetas para un tema.",
      inputSchema: { title: z.string().min(1), description: z.string().optional(), language: z.string().default("es") },
    },
    async ({ title, description, language }) => {
      const deck: Deck = {
        id: randomUUID(),
        title,
        ...(description ? { description } : {}),
        language,
        tags: [],
        createdAt: now().toISOString(),
      };
      await store.createDeck(deck);
      return json(deck);
    },
  );

  server.registerTool(
    "list_decks",
    { title: "Listar mazos", description: "Lista los mazos con cuántas tarjetas tienen y cuántas tocan hoy.", inputSchema: {} },
    async () => {
      const [decks, cards] = await Promise.all([store.listDecks(), store.listCards()]);
      const t = now().getTime();
      return json(
        decks.map((d) => {
          const own = cards.filter((c) => c.card.deckId === d.id);
          const due = own.filter((c) => c.state.phase !== "new" && new Date(c.state.due).getTime() <= t).length;
          const fresh = own.filter((c) => c.state.phase === "new").length;
          return { id: d.id, title: d.title, cards: own.length, due, new: fresh };
        }),
      );
    },
  );

  server.registerTool(
    "add_cards",
    {
      title: "Añadir tarjetas",
      description: `Guarda tarjetas en un mazo. ${EXTRACT_CARDS_GUIDE}`,
      inputSchema: {
        deckId: z.string(),
        provider: SourceProvider.default("manual").describe("IA desde la que se crean las tarjetas"),
        cards: z
          .array(
            z.object({
              kind: CardKind.default("basic"),
              prompt: z.string().min(1),
              answer: z.string().min(1),
              explanation: z.string().optional(),
              concepts: z.array(z.string()).default([]),
              tags: z.array(z.string()).default([]),
              excerpt: z.string().max(4000).optional(),
            }),
          )
          .min(1)
          .max(100),
      },
    },
    async ({ deckId, provider, cards }) => {
      if (!(await store.getDeck(deckId))) return fail(`No existe el mazo ${deckId}. Usa list_decks o create_deck.`);
      const at = now();
      const created = cards.map(({ excerpt, ...c }) => ({
        card: Card.parse({
          ...c,
          id: randomUUID(),
          deckId,
          source: { provider, ...(excerpt ? { excerpt } : {}) },
          createdAt: at.toISOString(),
        }),
        state: newSchedulingState(at),
      }));
      await store.addCards(created);
      return json({ added: created.length, ids: created.map((c) => c.card.id) });
    },
  );

  server.registerTool(
    "get_review_session",
    {
      title: "Sesión de repaso",
      description:
        "Devuelve las tarjetas que tocan ahora, intercaladas por tema. Muestra solo la pregunta, deja que la persona " +
        "responda (y si quieres, que diga su confianza de 0 a 1) antes de enseñar la respuesta, y luego llama a grade_card.",
      inputSchema: { deckId: z.string().optional(), limit: z.number().int().min(1).max(100).default(20) },
    },
    async ({ deckId, limit }) => {
      const session = buildSession(await store.listCards(deckId), now(), { limit });
      return json(
        session.map(({ card, state }) => ({
          id: card.id,
          kind: card.kind,
          prompt: card.prompt,
          answer: card.answer,
          explanation: card.explanation,
          isNew: state.phase === "new",
        })),
      );
    },
  );

  server.registerTool(
    "grade_card",
    {
      title: "Calificar respuesta",
      description: "Registra cómo le fue a la persona con una tarjeta y la reprograma con FSRS.",
      inputSchema: {
        cardId: z.string(),
        grade: Grade.describe("again: no la sabía; hard: con esfuerzo; good: bien; easy: sin pensar"),
        confidence: z.number().min(0).max(1).optional().describe("Confianza declarada antes de ver la respuesta"),
      },
    },
    async ({ cardId, grade, confidence }) => {
      const at = now();
      const log = {
        id: randomUUID(),
        cardId,
        grade,
        reviewedAt: at.toISOString(),
        ...(confidence !== undefined ? { confidence } : {}),
      };
      const state = await store.review(log, (current) => scheduler.review(current, grade, at));
      if (!state) return fail(`No existe la tarjeta ${cardId}.`);
      return json({ cardId, nextDue: state.due, phase: state.phase });
    },
  );

  server.registerTool(
    "get_stats",
    { title: "Estadísticas", description: "Resumen del progreso y de la calibración (confianza frente a acierto).", inputSchema: {} },
    async () => {
      const [decks, cards, logs] = await Promise.all([store.listDecks(), store.listCards(), store.listLogs()]);
      return json({ decks: decks.length, cards: cards.length, reviews: logs.length, calibration: calibration(logs) });
    },
  );

  return server;
}
