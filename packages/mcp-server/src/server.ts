import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  alignReview,
  Card,
  Form,
  Grade,
  Id,
  Idea,
  LinkType,
  Pace,
  SourceProvider,
  Topic,
  Notebook,
  type Review,
} from "@mnemia/format";
import { buildSession, calibration, newSchedulingState, pickCard } from "@mnemia/scheduler";
import type { Store } from "./store.js";

export const SERVER_NAME = "mnemia";
export const SERVER_VERSION = "0.2.0";

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const fail = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });

const unknownNotebook = (id: string) =>
  fail(`No existe el cuaderno ${id}. Hace falta su id, no su título: usa list_notebooks o create_notebook.`);

/** Guía para que la IA saque buenas ideas de la conversación. */
export const EXTRACT_IDEAS_GUIDE = `Convierte lo aprendido en esta conversación en ideas de Mnemia.
Sigue los principios de "Make It Stick":
- Una idea es una cosa que la persona quiere recordar. Si la misma respuesta vale para dos preguntas, es la
  misma idea: no la dupliques (mira antes list_ideas).
- "title": la idea dicha en una frase. "rubric": de 1 a 4 puntos clave que debe tener una respuesta correcta.
- "cards": una o más preguntas sobre la idea, cada una en una forma. Pon primero una de forma "recall" (recordar)
  y añade otras cuando aporten: "explain" (explicar el porqué), "apply" (usarla en un caso concreto),
  "connect" (relacionarla con otra idea) o "tell" (contarla entera). Pregunta para recuperar, no para reconocer.
- "explanation": el porqué de la idea con un ejemplo concreto, en pocas frases.
- "topics": de 1 a 3 temas, para que el repaso pueda intercalarlos.
- "excerpt": la frase de la conversación de la que sale la idea.
Muestra las ideas a la persona antes de guardarlas con add_ideas: ninguna se guarda sin que la vea.
Después enlázalas con link_ideas cuando una haga falta para entender otra o cuando dos se confundan.`;

export interface MnemiaServerOptions {
  /** Reloj inyectable para pruebas. */
  now?: () => Date;
}

// Mismas reglas que el formato: lo que entra por aquí tiene que poder exportarse después.
const CardInput = Card.pick({ prompt: true }).extend({
  form: Form.default("recall"),
  answer: Card.shape.answer.describe("Respuesta esperada; si falta, vale la rúbrica de la idea"),
});

export function createMnemiaServer(store: Store, opts: MnemiaServerOptions = {}) {
  const now = opts.now ?? (() => new Date());
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerPrompt(
    "extract_ideas",
    { title: "Sacar ideas de la conversación", description: "Guía para convertir la conversación en ideas para repasar" },
    () => ({ messages: [{ role: "user", content: { type: "text", text: EXTRACT_IDEAS_GUIDE } }] }),
  );

  server.registerTool(
    "create_notebook",
    {
      title: "Crear cuaderno",
      description: "Crea un cuaderno: el contenedor de las ideas de la persona. Puede tratar varios temas.",
      inputSchema: { title: Notebook.shape.title, description: z.string().optional(), language: z.string().default("es") },
      annotations: {
        title: "Crear cuaderno",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, description, language }) => {
      const notebook: Notebook = {
        id: randomUUID(),
        title,
        ...(description ? { description } : {}),
        language,
        createdAt: now().toISOString(),
      };
      await store.createNotebook(notebook);
      return json(notebook);
    },
  );

  server.registerTool(
    "list_notebooks",
    {
      title: "Listar cuadernos",
      description: "Lista los cuadernos con cuántas ideas tienen y cuántas tocan hoy.",
      inputSchema: {},
      annotations: {
        title: "Listar cuadernos",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const [notebooks, ideas] = await Promise.all([store.listNotebooks(), store.listIdeas()]);
      const t = now().getTime();
      return json(
        notebooks.map((n) => {
          const own = ideas.filter((i) => i.idea.notebookId === n.id);
          const due = own.filter((i) => i.state.phase !== "new" && new Date(i.state.due).getTime() <= t).length;
          const fresh = own.filter((i) => i.state.phase === "new").length;
          return { id: n.id, title: n.title, ideas: own.length, due, new: fresh };
        }),
      );
    },
  );

  server.registerTool(
    "list_ideas",
    {
      title: "Listar ideas",
      description:
        "Lista las ideas guardadas (sin las preguntas), para no duplicarlas y para enlazarlas. Se puede filtrar por cuaderno y por tema.",
      inputSchema: { notebookId: Id.optional(), topic: Topic.optional() },
      annotations: {
        title: "Listar ideas",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ notebookId, topic }) => {
      if (notebookId && !(await store.getNotebook(notebookId))) return unknownNotebook(notebookId);
      const ideas = await store.listIdeas(notebookId);
      return json(
        ideas
          .filter(({ idea }) => !topic || idea.topics.includes(topic))
          .map(({ idea, state }) => ({
            id: idea.id,
            notebookId: idea.notebookId,
            title: idea.title,
            topics: idea.topics,
            forms: idea.cards.map((c) => c.form),
            links: idea.links,
            phase: state.phase,
            due: state.due,
          })),
      );
    },
  );

  server.registerTool(
    "add_ideas",
    {
      title: "Añadir ideas",
      description: `Guarda ideas en un cuaderno, cada una con sus tarjetas. ${EXTRACT_IDEAS_GUIDE}`,
      inputSchema: {
        notebookId: z.string(),
        provider: SourceProvider.default("manual").describe("IA desde la que se crean las ideas"),
        ideas: z
          .array(
            z.object({
              title: z.string().min(1),
              rubric: z.array(z.string().min(1)).min(1),
              explanation: z.string().optional(),
              topics: z.array(Topic).default([]),
              excerpt: z.string().max(4000).optional(),
              cards: z.array(CardInput).min(1).max(20),
            }),
          )
          .min(1)
          .max(100),
      },
      annotations: {
        title: "Añadir ideas",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ notebookId, provider, ideas }) => {
      if (!(await store.getNotebook(notebookId))) return unknownNotebook(notebookId);
      const at = now();
      const created = ideas.map(({ excerpt, cards, ...i }) => ({
        idea: Idea.parse({
          ...i,
          id: randomUUID(),
          notebookId,
          cards: cards.map((c) => ({ ...c, id: randomUUID() })),
          source: { provider, ...(excerpt ? { excerpt } : {}) },
          createdAt: at.toISOString(),
        }),
        state: newSchedulingState(at),
      }));
      await store.addIdeas(created);
      return json({ added: created.length, ids: created.map((c) => c.idea.id) });
    },
  );

  server.registerTool(
    "add_cards",
    {
      title: "Añadir tarjetas a una idea",
      description:
        "Añade a una idea que ya existe más formas de preguntar por ella. No cambia su progreso: se sigue programando la idea.",
      inputSchema: { ideaId: z.string(), cards: z.array(CardInput).min(1).max(20) },
      annotations: {
        title: "Añadir tarjetas a una idea",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ ideaId, cards }) => {
      const added = cards.map((c) => Card.parse({ ...c, id: randomUUID() }));
      const total = await store.updateIdeas([ideaId], (found) => {
        const idea = found.get(ideaId);
        if (!idea) return { save: new Map(), result: undefined };
        const updated = { ...idea, cards: [...idea.cards, ...added], updatedAt: now().toISOString() };
        return { save: new Map([[ideaId, updated]]), result: updated.cards.length };
      });
      if (total === undefined) return fail(`No existe la idea ${ideaId}.`);
      return json({ ideaId, added: added.length, ids: added.map((c) => c.id), cards: total });
    },
  );

  server.registerTool(
    "link_ideas",
    {
      title: "Enlazar ideas",
      description:
        'Crea enlaces entre ideas, aunque estén en cuadernos distintos. "prerequisite": `to` hace falta para entender ' +
        '`from` (no puede ir en los dos sentidos). "contrast": las dos se confunden entre sí. "related": tienen que ' +
        "ver, sin ser lo anterior. Contraste y relacionada valen en los dos sentidos.",
      inputSchema: {
        links: z
          .array(
            z.object({
              from: z.string().describe("Id de la idea que enlaza. En un prerrequisito, la que NECESITA a la otra"),
              to: z.string().describe("Id de la idea enlazada. En un prerrequisito, la que hay que saber ANTES"),
              type: LinkType,
            }),
          )
          .min(1)
          .max(100),
      },
      annotations: {
        title: "Enlazar ideas",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ links }) => {
      if (links.some((l) => l.from === l.to)) return fail("Una idea no se puede enlazar consigo misma.");
      const ids = [...new Set(links.flatMap((l) => [l.from, l.to]))];
      // Todo en una sola operación del almacén: dos llamadas a la vez no duplican un enlace.
      const outcome = await store.updateIdeas<{ error: string } | { linked: number }>(ids, (found) => {
        const missing = ids.filter((id) => !found.has(id));
        if (missing.length > 0) return { save: new Map(), result: { error: `No existen estas ideas: ${missing.join(", ")}.` } };
        const changed = new Map<string, Idea>();
        const current = (id: string) => changed.get(id) ?? found.get(id)!;
        const has = (id: string, type: LinkType, to: string) =>
          current(id).links.some((l) => l.type === type && l.ideaId === to);
        /** Añade el enlace a `id` si no lo tiene. */
        const add = (id: string, type: LinkType, to: string) => {
          if (has(id, type, to)) return;
          const idea = current(id);
          changed.set(id, { ...idea, links: [...idea.links, { type, ideaId: to }], updatedAt: now().toISOString() });
        };
        let linked = 0;
        for (const { from, to, type } of links) {
          if (type === "prerequisite" && has(to, type, from)) {
            return { save: new Map(), result: { error: `${from} ya es prerrequisito de ${to}: no puede serlo también al revés.` } };
          }
          const existed = has(from, type, to) || (type !== "prerequisite" && has(to, type, from));
          add(from, type, to);
          // Contraste y relacionada se guardan en las dos ideas: cada una dice sola con cuáles se relaciona.
          if (type !== "prerequisite") add(to, type, from);
          if (!existed) linked += 1;
        }
        return { save: changed, result: { linked } };
      });
      if ("error" in outcome) return fail(outcome.error);
      return json({ linked: outcome.linked, alreadyLinked: links.length - outcome.linked });
    },
  );

  server.registerTool(
    "get_review_session",
    {
      title: "Sesión de repaso",
      description:
        "Devuelve las ideas que tocan ahora, intercaladas por tema, cada una con la tarjeta con la que preguntar. " +
        "Muestra solo la pregunta, deja que la persona responda (y si quieres, que diga su confianza de 0 a 1) antes " +
        "de enseñar la respuesta, y luego llama a record_review con el ideaId, el card.id y el pace de la sesión. " +
        "Ritmo `light`: recordar, respuesta mental y pocos " +
        "minutos. Ritmo `deep`: cambia la forma de preguntar y pide una respuesta escrita; puedes crear tú una " +
        "pregunta nueva sobre la idea y comparar la respuesta con su rúbrica.",
      inputSchema: {
        notebookId: Id.optional(),
        limit: z.number().int().min(1).max(100).default(20),
        pace: Pace.default("light"),
      },
      annotations: {
        title: "Sesión de repaso",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ notebookId, limit, pace }) => {
      if (notebookId && !(await store.getNotebook(notebookId))) return unknownNotebook(notebookId);
      const session = buildSession(await store.listIdeas(notebookId), now(), { limit });
      return json(
        session.map(({ idea, state }) => {
          const card = pickCard(idea, state, pace);
          return {
            ideaId: idea.id,
            title: idea.title,
            rubric: idea.rubric,
            explanation: idea.explanation,
            card: { id: card.id, form: card.form, prompt: card.prompt, answer: card.answer, media: card.media },
            pace,
            isNew: state.phase === "new",
          };
        }),
      );
    },
  );

  server.registerTool(
    "record_review",
    {
      title: "Registrar repaso",
      description:
        "Registra cómo le fue a la persona con una idea y la reprograma con FSRS. La calificación la decide la persona.",
      inputSchema: {
        ideaId: z.string(),
        cardId: Id.optional().describe("Tarjeta con la que se preguntó; omítelo si creaste tú la pregunta"),
        form: Form.optional().describe("Forma en la que se preguntó; obligatoria si no se usó una tarjeta guardada"),
        pace: Pace.optional().describe("Ritmo de la sesión en la que se preguntó"),
        grade: Grade.describe("again: no la sabía; hard: con esfuerzo; good: bien; easy: sin pensar"),
        confidence: z.number().min(0).max(1).optional().describe("Confianza declarada antes de ver la respuesta, de 0 a 1"),
      },
      annotations: {
        title: "Registrar repaso",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ ideaId, cardId, form, pace, grade, confidence }) => {
      const current = await store.getIdea(ideaId);
      if (!current) return fail(`No existe la idea ${ideaId}.`);
      const aligned = alignReview(current.idea, { ...(cardId ? { cardId } : {}), ...(form ? { form } : {}) });
      if (!aligned.ok) return fail(`${aligned.reason}.`);
      const review: Review = {
        id: randomUUID(),
        ideaId,
        ...aligned.review,
        ...(pace ? { pace } : {}),
        grade,
        reviewedAt: now().toISOString(),
        ...(confidence !== undefined ? { confidence } : {}),
      };
      const state = await store.review(review);
      if (!state) return fail(`No existe la idea ${ideaId}.`);
      return json({ ideaId, nextDue: state.due, phase: state.phase });
    },
  );

  server.registerTool(
    "get_stats",
    {
      title: "Estadísticas",
      description: "Resumen del progreso y de la calibración (confianza frente a acierto).",
      inputSchema: {},
      annotations: {
        title: "Estadísticas",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const [notebooks, ideas, reviews] = await Promise.all([store.listNotebooks(), store.listIdeas(), store.listReviews()]);
      return json({
        notebooks: notebooks.length,
        ideas: ideas.length,
        cards: ideas.reduce((n, i) => n + i.idea.cards.length, 0),
        reviews: reviews.length,
        calibration: calibration(reviews),
      });
    },
  );

  return server;
}
