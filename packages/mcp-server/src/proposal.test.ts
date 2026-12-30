import { describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  asksForList,
  isBinaryChoicePrompt,
  isYesNoAnswer,
  MAX_ANSWER_LENGTH,
  MAX_IDEAS_PER_PROPOSAL,
  proposalWarnings,
  type ProposedIdea,
} from "./proposal.js";
import { createMnemiaServer, EXTRACT_IDEAS_GUIDE, SERVER_INSTRUCTIONS, serverInstructions } from "./server.js";
import { memoryStore } from "./store.js";

const good: ProposedIdea = {
  title: "Hay un riesgo de datos cuando una instrucción necesita un resultado que otra anterior aún no ha escrito",
  rubric: ["Depende de un resultado anterior", "Que todavía no está escrito"],
  cards: [
    { form: "recall", prompt: "¿Qué tiene que pasar entre dos instrucciones para que haya un riesgo de datos?", answer: "Que la segunda lea lo que la primera aún no ha escrito." },
    { form: "apply", prompt: "add x1,x2,x3 y después sub x4,x1,x5, sin anticipación: ¿qué riesgo hay?", answer: "De datos: sub lee x1 antes de que add lo escriba." },
  ],
};

async function connect() {
  const store = memoryStore();
  const handler = createMcpHandler(() => createMnemiaServer(store, { now: () => new Date("2026-12-07T09:00:00.000Z") }), {
    responseMode: "auto",
  });
  const transport = new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  const client = new Client({ name: "test", version: "0.0.0" }, { versionNegotiation: { mode: "auto" } });
  await client.connect(transport);
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { type: string; text: string }[])[0]!.text;
    return { isError: r.isError === true, data: r.isError ? text : JSON.parse(text) };
  };
  const notebook = (await tool("create_notebook", { title: "Arquitectura", language: "es" })).data as { id: string };
  return { client, tool, store, notebook };
}

describe("avisos de una propuesta", () => {
  it("no avisa de una idea bien hecha", () => {
    expect(proposalWarnings([good])).toEqual([]);
  });

  it("admite varias tarjetas de la misma forma para variar el ángulo en ritmo ligero", () => {
    expect(
      proposalWarnings([
        {
          ...good,
          cards: [
            good.cards[0]!,
            { form: "recall", prompt: "¿Por qué la segunda instrucción lee un valor obsoleto en un riesgo de datos?", answer: "Porque la primera todavía no ha escrito su resultado en el registro." },
            good.cards[1]!,
          ],
        },
      ]),
    ).toEqual([]);
  });

  it("avisa de rúbricas largas, falta de recordar, listas, respuestas largas, sí/no y elecciones binarias", () => {
    const warnings = proposalWarnings([
      { ...good, rubric: ["a", "b", "c", "d"] },
      { ...good, cards: [{ form: "explain", prompt: "¿Por qué?" }] },
      { ...good, cards: [{ form: "recall", prompt: "List the addressing modes.", answer: "…" }] },
      { ...good, cards: [{ form: "recall", prompt: "¿Enumera los tres tipos de riesgo?", answer: "…" }] },
      { ...good, cards: [{ form: "recall", prompt: "¿Qué es?", answer: "x".repeat(MAX_ANSWER_LENGTH + 1) }] },
      { ...good, cards: [{ form: "recall", prompt: "¿Un riesgo de datos ocurre en lectura tras escritura?", answer: "Sí." }] },
      { ...good, cards: [{ form: "recall", prompt: "What strengthens a memory more: rereading it or recalling it?", answer: "Recalling it." }] },
    ]);
    expect(warnings).toHaveLength(7);
    expect(warnings[0]).toMatch(/^Idea 1 .*rubric has 4 points/);
    expect(warnings[1]).toMatch(/^Idea 2 .*no card in the "recall" form/);
    expect(warnings[2]).toMatch(/^Idea 3 .*asks for a list/);
    expect(warnings[3]).toMatch(/^Idea 4 .*asks for a list/);
    expect(warnings[4]).toMatch(/^Idea 5 .*answer has 301 characters/);
    expect(warnings[5]).toMatch(/^Idea 6 .*bare yes\/no/);
    expect(warnings[6]).toMatch(/^Idea 7 .*binary choice/);
  });

  it("detecta respuestas sí/no y elecciones binarias sin falsos positivos cuando se explica el porqué", () => {
    for (const ans of ["Yes.", "no", "Sí", "True", "Falso.", "Sim!", "Não", "Oui", "Non", "Ja", "Nein", "Richtig"]) {
      expect(isYesNoAnswer(ans), ans).toBe(true);
    }
    expect(isYesNoAnswer("Yes, because the membrane blocks the solute.")).toBe(false);
    expect(isYesNoAnswer("ATP")).toBe(false);

    expect(isBinaryChoicePrompt("Does osmosis move water or solute?", "Water.")).toBe(true);
    expect(isBinaryChoicePrompt("Is HTTP stateful or stateless?", "Stateless.")).toBe(true);
    expect(isBinaryChoicePrompt("TCP or UDP: which guarantees ordered delivery?", "TCP")).toBe(true);
    expect(isBinaryChoicePrompt("¿Qué consume más memoria: un proceso o un hilo?", "Un proceso.")).toBe(true);
    expect(isBinaryChoicePrompt("A memória é volátil ou persistente?", "Volátil.")).toBe(true);
    expect(isBinaryChoicePrompt("¿Cuál de los dos protocolos garantiza el orden: TCP o UDP?", "TCP")).toBe(true);
    expect(isBinaryChoicePrompt("Ist TCP zustandslos oder zustandsbehaftet?", "Zustandsbehaftet.")).toBe(true);

    // No avisa si la respuesta explica el porqué, si no elige una opción del enunciado, o con el artículo "o" en portugués.
    expect(
      isBinaryChoicePrompt(
        "Does a B-tree index speed up reads or writes, and why?",
        "Reads; writes slow down because each change must also update the index tree.",
      ),
    ).toBe(false);
    expect(isBinaryChoicePrompt("What happens when a cache read misses or hits?", "On a miss it fetches from lower memory.")).toBe(false);
    expect(isBinaryChoicePrompt("Qual molécula é o ATP?", "ATP")).toBe(false);
    expect(isBinaryChoicePrompt("O que é o ribossomo?", "Ribossomo.")).toBe(false);

    // No avisa en respuestas de código con comillas invertidas cuando el valor literal es true/false.
    expect(
      proposalWarnings([
        { ...good, cards: [{ form: "recall", prompt: "What does `Boolean('0')` return in JavaScript?", answer: "true" }] },
      ]),
    ).toEqual([]);
  });

  it("no toma por enumeración una pregunta que solo contiene el verbo, y avisa de un lote grande", () => {
    expect(proposalWarnings([{ ...good, cards: [{ ...good.cards[0]!, prompt: "¿Qué lista usa el planificador?" }] }])).toEqual([]);
    expect(proposalWarnings([{ ...good, cards: [{ ...good.cards[0]!, prompt: "Namespaces: ¿para qué sirven?" }] }])).toEqual([]);
    const many = Array.from({ length: MAX_IDEAS_PER_PROPOSAL + 1 }, () => good);
    expect(proposalWarnings(many)).toHaveLength(1);
    expect(proposalWarnings(many.slice(1))).toEqual([]);
  });
});

describe("compatibilidad con tarjetas antiguas de término clave", () => {
  it.each([
    ["What is the property called by which performing an operation several times leaves the same state as performing it once?", "Idempotence (idempotency)."],
    ["¿Cómo se llama la propiedad por la que hacer una operación una o varias veces deja el mismo estado?", "Idempotencia."],
    ["Como se chama a propriedade pela qual repetir uma operação deixa o mesmo estado?", "Idempotência."],
    ["Comment appelle-t-on la propriété selon laquelle répéter une opération laisse le même état ?", "L'idempotence."],
    ["Wie heißt die Eigenschaft, dass eine wiederholte Operation denselben Zustand hinterlässt?", "Idempotenz."],
  ])("no avisa al preguntar por el nombre: %s", (prompt, answer) => {
    expect(proposalWarnings([{ ...good, cards: [...good.cards, { form: "recall", prompt, answer }] }])).toEqual([]);
  });
});

describe("preguntas que piden una lista", () => {
  it.each([
    "List the addressing modes.",
    "List four static ways of handling branch hazards.",
    "Enumera los tipos de riesgo.",
    "¿Enumera y define los tipos de riesgo?",
    "Lista los modos de direccionamiento.",
    "Name the four classes of ISA by operand storage.",
    "Name and define the three classes of pipeline hazards.",
    "¿Cuáles son los tres tipos de riesgo?",
    "What are the 3 Cs of cache misses?",
    "Nombra dos ventajas de los registros.",
    "Name at least three advantages of caching.",
    "Name each of the three branches of government.",
    "Name and briefly define all four stages.",
    "“List all the stages of mitosis.”",
    "Cite dos causas de la guerra.",
    "Enumere as fases da mitose.",
    "Liste os tipos de memória.",
    "Cite três vantagens do cache.",
    "Quais são as duas condições para a convergência?",
    "Nomeie e explique os 3 tipos de rocha.",
    "Énumère les phases de la mitose.",
    "E\u0301nume\u0301rez les phases de la mitose.",
    "Listez les types de mémoire.",
    "Quelles sont les trois lois de Newton ?",
    "Citez au moins deux causes de la crise.",
    "Zähle die Phasen der Mitose auf.",
    "Zählen Sie die Phasen auf und erklären Sie eine.",
    "Liste die Speicherarten auf.",
    "Nenne drei Vorteile von Caches.",
    "Wie heißen die fünf größten Seen?",
    "Was sind die 3 Arten von Gestein?",
    "„Welche zwei Bedingungen braucht die Konvergenz?“",
  ])("avisa: %s", (prompt) => expect(asksForList(prompt)).toBe(true));

  it.each([
    "Name the capital of France.",
    "Nombra el orgánulo que hace la fotosíntesis.",
    "¿Cuáles son las consecuencias de un fallo de caché?",
    "What are precise exceptions?",
    "Lista enlazada: ¿cuánto cuesta insertar al principio?",
    "List comprehension: what does it return?",
    "¿Qué lista usa el planificador?",
    "Namespaces: ¿para qué sirven?",
    "¿Cuántos ciclos cuesta un salto tomado que se resuelve en EX?",
    "What are the consequences of the 1929 crash?",
    "What are the symptoms of type 2 diabetes?",
    "What are 10% of the users seeing?",
    "List as a data type: when is it better than a tuple?",
    "Cite o papel dos plasmídeos na resistência a antibióticos.",
    "Mencione o efeito dos juros altos no investimento.",
    "Quais são as consequências de uma falha de cache?",
    "Lista encadeada: quanto custa inserir no início?",
    "Liste chaînée : combien coûte une insertion au début ?",
    "Cite un exemple de pont neuf.",
    "Nomme l'organite qui fait la photosynthèse.",
    "Quelles sont les conséquences d'un défaut de cache ?",
    "Zähle die Elektronen auf der äußeren Schale: wie viele hat Kohlenstoff?",
    "Liste, die sich selbst enthält: ist das möglich?",
    "Nenne das Organell, das die Photosynthese macht.",
    "Was sind die Vorteile beim Sieben von Mehl?",
    "Welche Achtung verlangt Kant?",
    "Nimm acht: was bedeutet das?",
    "Elenca i tre tipi di roccia.",
  ])("no avisa: %s", (prompt) => expect(asksForList(prompt)).toBe(false));
});

describe("add_ideas revisa la propuesta", () => {
  it("el esquema publicado dice que recordar y aplicar llevan respuesta", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    for (const name of ["add_ideas", "add_cards"]) {
      const schema = tools.find((t) => t.name === name)!.inputSchema as any;
      const cards = name === "add_ideas" ? schema.properties.ideas.items.properties.cards : schema.properties.cards;
      const cardSchema = cards.items;
      expect(cardSchema.anyOf).toBeUndefined();
      expect(cardSchema.type).toBe("object");
      expect(cardSchema.required).toEqual(["prompt"]);
      expect(cardSchema.properties.form).toMatchObject({
        enum: ["recall", "explain", "apply", "connect", "tell"],
        default: "recall",
      });
      expect(cardSchema.properties.answer.description).toContain("recall");
      expect(cardSchema.properties.answer.description).toContain("apply");
    }
  });

  it("da instrucciones al conectarse y caben bajo el corte de 4096 caracteres de Claude", async () => {
    const { client } = await connect();
    expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
    expect(client.getInstructions()).toContain("Never record practice as a review");
    expect(client.getInstructions()).toContain("start_review");
    for (const vocabulary of [false, true]) {
      for (const personalized of [false, true]) {
        const text = serverInstructions({ vocabulary, personalized });
        expect(text.length).toBeLessThanOrEqual(4096);
        expect(text).not.toMatch(/\n(?!- )|undefined|false/);
      }
    }
  });

  it("guarda una dependencia del sector con dos preguntas abiertas y un solo progreso", async () => {
    const { tool, notebook } = await connect();
    const map = {
      title: "Los diseñadores que externalizan la fabricación de chips dependen de la capacidad de sus proveedores.",
      rubric: ["Distingue diseño y fabricación", "Identifica el límite de capacidad compartida"],
      cards: [
        {
          form: "recall",
          prompt: "Una empresa sin fábrica ya ha verificado el diseño de un chip. ¿Qué puede retrasar la producción aunque tenga todos los materiales?",
          answer: "Necesita que el fabricante tenga capacidad disponible para producirlo.",
        },
        {
          form: "apply",
          prompt: "Dos empresas encargan chips a la misma fábrica, que trabaja al límite. Si una consigue más turnos, ¿qué riesgo corre la otra y por qué?",
          answer: "Puede retrasarse su pedido porque ambas compiten por los mismos turnos de fabricación.",
        },
      ],
    };
    const saved = await tool("add_ideas", { notebookId: notebook.id, ideas: [map] });
    expect(saved.data.ids).toHaveLength(1);
    expect((await tool("list_inbox")).data.ideas).toMatchObject([map]);
  });

  it("exige respuesta en recordar y aplicar, y no en las demás formas", async () => {
    const { tool, notebook } = await connect();
    const sinRespuesta = await tool("add_ideas", {
      notebookId: notebook.id,
      ideas: [{ ...good, cards: [{ form: "recall", prompt: "¿Qué es un riesgo de datos?" }] }],
    });
    expect(sinRespuesta.isError).toBe(true);
    expect(sinRespuesta.data).toContain('"answer"');
    expect((await tool("add_cards", { ideaId: "x", cards: [{ form: "apply", prompt: "¿Caso?" }] })).data).toContain('"answer"');
    const ok = await tool("add_ideas", {
      notebookId: notebook.id,
      ideas: [{ ...good, cards: [...good.cards, { form: "explain", prompt: "¿Por qué no basta con esperar un ciclo?" }] }],
    });
    expect(ok.isError).toBe(false);
    expect(ok.data.added).toBe(1);
  });

  it("con avisos no guarda nada, y guarda al reintentar con los avisos revisados", async () => {
    const { tool, notebook } = await connect();
    const lista = { ...good, cards: [{ form: "recall", prompt: "Enumera los tres tipos de riesgo.", answer: "Estructural, de datos y de control." }] };
    const first = await tool("add_ideas", { notebookId: notebook.id, ideas: [good, lista] });
    expect(first.isError).toBe(true);
    expect(first.data).toContain("Nothing was saved");
    expect(first.data).toContain("Idea 2");
    expect(first.data).not.toContain("Idea 1");
    expect((await tool("list_inbox")).data.ideas).toEqual([]);
    const second = await tool("add_ideas", { notebookId: notebook.id, ideas: [good, lista], warningsReviewed: true });
    expect(second.isError).toBe(false);
    expect((await tool("list_inbox")).data.ideas).toHaveLength(2);

    // add_cards también revisa la calidad de las tarjetas añadidas.
    const ideaId = second.data.ids[0] as string;
    const badCard = await tool("add_cards", {
      ideaId,
      cards: [{ form: "recall", prompt: "Is a data hazard caused by RAW?", answer: "Yes." }],
    });
    expect(badCard.isError).toBe(true);
    expect(badCard.data).toContain("bare yes/no");
    const overridden = await tool("add_cards", {
      ideaId,
      cards: [{ form: "recall", prompt: "Is a data hazard caused by RAW?", answer: "Yes." }],
      warningsReviewed: true,
    });
    expect(overridden.isError).toBe(false);
  });
});

describe("link_ideas: una pareja es contraste o relacionada, no las dos", () => {
  async function pair() {
    const ctx = await connect();
    const { ids } = (await ctx.tool("add_ideas", { notebookId: ctx.notebook.id, ideas: [good, { ...good, title: "Otra idea" }] })).data;
    const [a, b] = ids as [string, string];
    const links = async (id: string) =>
      ((await ctx.tool("list_ideas")).data as { id: string; links: unknown[] }[]).find((i) => i.id === id)!.links;
    return { ...ctx, a, b, links };
  }

  it("relacionada no se añade si ya hay contraste, en la misma llamada o en otra", async () => {
    const { tool, a, b, links } = await pair();
    const both = await tool("link_ideas", {
      links: [
        { from: a, to: b, type: "contrast" },
        { from: b, to: a, type: "related" },
      ],
    });
    expect(both.data).toEqual({ linked: 1, alreadyLinked: 1 });
    expect(await links(a)).toEqual([{ type: "contrast", ideaId: b }]);
    expect((await tool("link_ideas", { links: [{ from: a, to: b, type: "related" }] })).data).toEqual({ linked: 0, alreadyLinked: 1 });
    expect(await links(a)).toEqual([{ type: "contrast", ideaId: b }]);
    expect(await links(b)).toEqual([{ type: "contrast", ideaId: a }]);
  });

  it("cuenta igual si en la misma llamada relacionada va antes que contraste, y no toca los prerrequisitos", async () => {
    const { tool, a, b, links } = await pair();
    const both = await tool("link_ideas", {
      links: [
        { from: a, to: b, type: "related" },
        { from: b, to: a, type: "contrast" },
        { from: a, to: b, type: "prerequisite" },
      ],
    });
    expect(both.data).toEqual({ linked: 2, alreadyLinked: 1 });
    expect(await links(a)).toEqual([
      { type: "contrast", ideaId: b },
      { type: "prerequisite", ideaId: b },
    ]);
    expect(await links(b)).toEqual([{ type: "contrast", ideaId: a }]);
  });

  it("contraste sustituye a relacionada en las dos ideas", async () => {
    const { tool, a, b, links } = await pair();
    await tool("link_ideas", { links: [{ from: a, to: b, type: "related" }] });
    expect((await tool("link_ideas", { links: [{ from: b, to: a, type: "contrast" }] })).data).toEqual({ linked: 1, alreadyLinked: 0 });
    expect(await links(a)).toEqual([{ type: "contrast", ideaId: b }]);
    expect(await links(b)).toEqual([{ type: "contrast", ideaId: a }]);
  });
});
