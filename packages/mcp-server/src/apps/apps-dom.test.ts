import { describe, expect, it } from "vitest";
import { memoryStore } from "../store.js";
import { APP_URIS } from "./index.js";
import { openApp } from "./fake-host.js";
import { CLOROPLASTO, connectClient, MITOCONDRIA, RIBOSOMA, SECRETS, seededStore } from "./test-support.js";

// Las páginas corren en happy-dom con un anfitrión de mentira que pasa sus llamadas a un servidor de Silgori real.

describe("app de repaso", () => {
  it("hace un repaso entero: revela, califica, repite lo fallado, pide el motivo y resume sin contar respuestas al modelo", async () => {
    const { store, clock } = await seededStore();
    const { client, close } = await connectClient(store, { ui: true, server: { now: () => clock.now } });
    const app = await openApp({ client, uri: APP_URIS.review, tool: { name: "start_review" } });

    const firstPrompt = await app.waitFor(() => app.doc.getElementById("prompt")?.textContent, "first question");
    expect(app.log.initialize).toMatchObject({ protocolVersion: "2026-01-26", appInfo: { name: "silgori-review" }, appCapabilities: { availableDisplayModes: ["inline"] } });
    expect(app.doc.documentElement.getAttribute("lang")).toBe("es");
    expect(app.doc.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(app.text()).toContain("1 de 2");
    expect(app.text()).not.toMatch(/ATP|El cloroplasto,/);
    // Al abrirse, el modelo sabe que la vista está a la vista, sin la pregunta.
    await app.waitFor(() => app.log.modelContext.length > 0, "opening context");
    expect(app.log.modelContext[0]!.content![0]!.text).toContain("review view is open");

    let step = 0;
    let reasonAsked = false;
    for (;;) {
      const next = await app.waitFor(() => app.doc.getElementById("done") ?? app.button("Mostrar respuesta"), "next step");
      if ("id" in next && next.id === "done") break;
      const prompt = app.doc.getElementById("prompt")!.textContent;
      await app.click("Mostrar respuesta");
      await app.waitFor(() => app.doc.querySelector("[data-grade]:not([disabled])"), "grade buttons");
      const answer = app.doc.getElementById("answer")!.textContent!;
      expect(answer).toMatch(prompt === MITOCONDRIA.cards[0]!.prompt ? /ATP, mediante la respiración celular/ : /El cloroplasto, en la fotosíntesis/);
      step += 1;
      if (step === 1) {
        await app.click("Otra vez");
      } else if (prompt === firstPrompt && !reasonAsked) {
        // Segundo fallo de la misma idea en la sesión: se ofrece decir por qué, sin obligar.
        reasonAsked = true;
        await app.click("Otra vez");
        await app.waitFor(() => app.button("Guardar sin motivo"), "reason choices");
        expect(app.text()).toContain("¿Por qué? (opcional)");
        await app.click("Lo había olvidado");
      } else {
        app.keydown("3"); // «Bien» con el teclado
      }
      if (step === 1) await app.waitFor(() => app.text().includes("Volverá en esta sesión."), "repeat notice");
    }

    expect(reasonAsked).toBe(true);
    expect(app.text()).toContain("Sesión terminada.");
    expect(app.text()).toContain(firstPrompt);
    const reviews = await store.listReviews();
    expect(reviews.filter((r) => r.grade === "again")).toHaveLength(2);
    expect(reviews.find((r) => r.failureReason)?.failureReason).toBe("forgot");
    expect(reviews.every((r) => r.pace === "light" && r.form === "recall")).toBe(true);

    // Lo que ve el modelo: cuántos y qué posiciones fallaron, nunca preguntas ni respuestas.
    const summary = await app.waitFor(() => app.log.modelContext.find((m) => m.content?.[0]?.text.includes("finished")), "summary context");
    expect(summary.structuredContent).toMatchObject({ reviewed: reviews.length, grades: { again: 2 }, missedPositions: [1, expect.any(Number)], finished: true });
    const forModel = app.modelText();
    for (const secret of SECRETS) expect(forModel).not.toContain(secret);
    expect(forModel).not.toContain("¿");
    // Solo la app llama a las herramientas de la vista.
    expect(new Set(app.log.toolCalls.map((c) => c.name))).toEqual(new Set(["reveal_answer", "app_submit_grade"]));
    expect(app.log.sizes.at(-1)).toMatchObject({ height: 323 });
    await app.close();
    await close();
  });

  it("en ritmo profundo pide la respuesta escrita, que no sale de la página, y enseña la rúbrica", async () => {
    const { store, clock } = await seededStore();
    const { client, close } = await connectClient(store, { ui: true, server: { now: () => clock.now } });
    const app = await openApp({ client, uri: APP_URIS.review, tool: { name: "start_review", arguments: { pace: "deep" } } });
    const area = await app.waitFor(() => app.doc.getElementById("typed") as unknown as { value: string; dispatchEvent(event: never): boolean } | null, "textarea");
    expect(app.text()).toContain("Tu respuesta (escríbela o piénsala)");
    area.value = "Mi intento privado";
    area.dispatchEvent(new app.win.Event("input", { bubbles: true }) as never);
    await app.click("Mostrar respuesta");
    await app.waitFor(() => app.doc.querySelector("[data-grade]:not([disabled])"), "grades");
    expect(app.text()).toContain("Mi intento privado");
    expect(app.text()).toContain("Lo que debe tener una buena respuesta:");
    await app.click("Fácil");
    await app.waitFor(() => app.button("Mostrar respuesta"), "second question");
    expect(JSON.stringify(app.log.toolCalls)).not.toContain("Mi intento privado");
    expect(app.modelText()).not.toContain("Mi intento privado");
    expect((await store.listReviews())[0]).toMatchObject({ grade: "easy", pace: "deep" });
    // «Terminar aquí» cierra la sesión y le dice al modelo cuántas quedaron.
    await app.click("Terminar aquí");
    await app.waitFor(() => app.text().includes("Sesión terminada aquí"), "early finish");
    const last = await app.waitFor(() => app.log.modelContext.find((m) => m.content?.[0]?.text.includes("stopped")), "context");
    expect(last.structuredContent).toMatchObject({ reviewed: 1, finished: false, left: 1 });
    await app.close();
    await close();
  });

  it("usa el idioma y el tema del anfitrión", async () => {
    const { store, clock } = await seededStore();
    const { client, close } = await connectClient(store, { ui: true, server: { now: () => clock.now } });
    const app = await openApp({ client, uri: APP_URIS.review, tool: { name: "start_review" }, hostContext: { theme: "light", locale: "de-DE" } });
    await app.waitFor(() => app.button("Antwort anzeigen"), "German button");
    expect(app.doc.documentElement.getAttribute("data-theme")).toBe("light");
    expect(app.doc.documentElement.getAttribute("lang")).toBe("de");
    await app.close();
    await close();
  });

  it("sin idioma del anfitrión usa el del cuaderno, y sin ninguno, inglés", async () => {
    const { store, clock } = await seededStore();
    const { client, close } = await connectClient(store, { ui: true, server: { now: () => clock.now } });
    const es = await openApp({ client, uri: APP_URIS.review, tool: { name: "start_review" }, hostContext: { locale: undefined } });
    await es.waitFor(() => es.button("Mostrar respuesta"), "Spanish from the notebook");
    await es.close();
    await close();

    const empty = await connectClient(memoryStore(), { ui: true });
    const en = await openApp({ client: empty.client, uri: APP_URIS.review, tool: { name: "start_review" }, hostContext: { locale: "ja-JP" } });
    await en.waitFor(() => en.text().includes("Nothing to review right now"), "English empty state");
    await en.close();
    await empty.close();
  });

  it("si otra conversación retoma la sesión después de revelar aquí, la calificación se guarda igual", async () => {
    const { store, clock } = await seededStore();
    const { client, close } = await connectClient(store, { ui: true, server: { now: () => clock.now } });
    const other = await connectClient(store, { server: { now: () => clock.now } });
    const app = await openApp({ client, uri: APP_URIS.review, tool: { name: "start_review" } });
    await app.click("Mostrar respuesta");
    await app.waitFor(() => app.button("Bien"), "grades");
    await other.tool("resume_review");
    await app.click("Bien");
    await app.waitFor(() => app.text().includes("2 de 2"), "second question");
    expect(await store.listReviews()).toHaveLength(1);
    await app.close();
    await other.close();
    await close();
  });

  it("si la pregunta ya se calificó en otra conversación, lo dice y sigue con la siguiente", async () => {
    const { store, clock } = await seededStore();
    const { client, close } = await connectClient(store, { ui: true, server: { now: () => clock.now } });
    const other = await connectClient(store, { server: { now: () => clock.now } });
    const app = await openApp({ client, uri: APP_URIS.review, tool: { name: "start_review" }, hostContext: { safeAreaInsets: { top: 10, right: 0, bottom: 34, left: 0 } } });
    await app.waitFor(() => app.button("Mostrar respuesta"), "first question");
    const { session } = (await other.tool("resume_review")).data;
    await other.tool("reveal_answer", { session });
    await other.tool("submit_grade", { session, grade: "good" });
    await app.click("Mostrar respuesta");
    await app.waitFor(() => app.text().includes("Este repaso ha avanzado en otra conversación."), "moved notice");
    expect(app.text()).toContain("2 de 2");
    // El alto que se pide al anfitrión incluye sus márgenes seguros.
    expect(app.log.sizes.at(-1)).toMatchObject({ height: 367 });
    await app.close();
    await other.close();
    await close();
  });
});

describe("app de repaso, calificada distinto en otra conversación", () => {
  it("vale la primera calificación y la vista sigue con la siguiente pregunta", async () => {
    const { store, clock } = await seededStore();
    const { client, close } = await connectClient(store, { ui: true, server: { now: () => clock.now } });
    const other = await connectClient(store, { server: { now: () => clock.now } });
    const app = await openApp({ client, uri: APP_URIS.review, tool: { name: "start_review" } });
    await app.click("Mostrar respuesta");
    await app.waitFor(() => app.button("Bien"), "grades");
    const { session } = (await other.tool("resume_review")).data;
    await other.tool("reveal_answer", { session });
    await other.tool("submit_grade", { session, grade: "good" });
    await app.click("Otra vez");
    await app.waitFor(() => app.text().includes("Este repaso ha avanzado en otra conversación."), "moved notice");
    expect(app.text()).toContain("2 de 2");
    expect((await store.listReviews()).map((r) => r.grade)).toEqual(["good"]);
    await app.close();
    await other.close();
    await close();
  });
});

describe("app de la bandeja", () => {
  it("acepta y archiva lo que marca la persona y vuelve a enseñar lo que cambió en otra parte", async () => {
    const { store, clock, inboxIds } = await seededStore({ inbox: true });
    const { client, tool, close } = await connectClient(store, { ui: true, server: { now: () => clock.now } });
    const app = await openApp({ client, uri: APP_URIS.inbox, tool: { name: "list_inbox" } });
    await app.waitFor(() => app.doc.querySelectorAll("input[type=checkbox]").length === 4, "three ideas and select all");
    expect(app.text()).toContain("Biología");
    expect(app.text()).toContain("Orgánulos");
    expect(app.text()).toContain(RIBOSOMA.cards[0]!.prompt);
    expect(app.text()).toContain(RIBOSOMA.cards[0]!.answer!);
    expect(app.text()).toContain("Sin respuesta propia: vale la rúbrica.");
    // Nada se escribe sin que la persona marque y pulse.
    expect(app.button("Aceptar seleccionadas")).toBeUndefined();

    const tick = (index: number) => (app.doc.getElementById(`pick-${index}`) as unknown as { click(): void }).click();
    tick(0);
    await app.click("Aceptar seleccionadas");
    await app.waitFor(() => app.text().includes("1 aceptada"), "accepted");
    expect((await store.getIdea(inboxIds[0]!))!.status).toBe("active");

    // Otra sesión cambia la segunda mientras la persona decide.
    const [second] = (await tool("get_ideas", { ideaIds: [inboxIds[1]] })).data.ideas;
    await tool("update_idea", { ideaId: second.id, title: "Las crestas mitocondriales amplían la membrana interna", expectedUpdatedAt: second.updatedAt, warningsReviewed: true });
    tick(0);
    tick(1);
    await app.click("Archivar seleccionadas");
    await app.waitFor(() => app.text().includes("Ha cambiado en otra parte"), "stale notice");
    expect(app.text()).toContain("Las crestas mitocondriales amplían la membrana interna");
    expect((await store.getIdea(inboxIds[1]!))!.status).toBe("inbox");
    expect((await store.getIdea(inboxIds[2]!))!.status).toBe("archived");

    tick(0);
    await app.click("Archivar seleccionadas");
    await app.waitFor(() => app.text().includes("La bandeja está vacía"), "empty inbox");
    expect((await store.getIdea(inboxIds[1]!))!.status).toBe("archived");
    expect(app.text()).toContain("1 aceptada · 2 archivadas");
    // La vista avisa a la IA después de pintar: el mensaje puede llegar más tarde que el texto.
    const last = await app.waitFor(() => app.log.modelContext.find((m) => m.content?.[0]?.text.includes("archived 2 ")), "final context");
    expect(last.content![0]!.text).toContain("accepted 1 idea(s)");
    expect(last.structuredContent).toMatchObject({ accepted: [inboxIds[0]], archived: [inboxIds[2], inboxIds[1]], stillInInbox: [] });
    await app.close();
    await close();
  });

  it("enseña con sus tarjetas las ideas que acaba de proponer la IA", async () => {
    const { store, clock, notebook } = await seededStore();
    const { client, close } = await connectClient(store, { ui: true, server: { now: () => clock.now } });
    const app = await openApp({
      client,
      uri: APP_URIS.inbox,
      tool: { name: "add_ideas", arguments: { notebookId: notebook.id, provider: "claude", conversationTitle: "Traducción", ideas: [RIBOSOMA] } },
    });
    await app.waitFor(() => app.text().includes(RIBOSOMA.title), "proposed idea");
    expect(app.text()).toContain("Traducción");
    expect(app.text()).toContain("Primer repaso:");
    expect(app.log.toolCalls.map((c) => c.name)).toContain("get_ideas");
    await app.close();

    // Si la propuesta tenía avisos, no se guardó nada y la vista lo dice.
    const bad = await openApp({
      client,
      uri: APP_URIS.inbox,
      tool: { name: "add_ideas", arguments: { notebookId: notebook.id, ideas: [{ ...CLOROPLASTO, title: "Duplicada", cards: [{ prompt: "¿Es el cloroplasto un orgánulo?", answer: "Sí" }] }] } },
    });
    await bad.waitFor(() => bad.text().includes("No se ha guardado nada."), "nothing saved");
    await bad.close();
    await close();
  });

  it("si una idea marcada ya salió de la bandeja en otra sesión, la refresca y la marca como ya no disponible", async () => {
    const { store, clock, inboxIds } = await seededStore({ inbox: true });
    const { client, tool, close } = await connectClient(store, { ui: true, server: { now: () => clock.now } });
    const app = await openApp({ client, uri: APP_URIS.inbox, tool: { name: "list_inbox" } });
    await app.waitFor(() => app.doc.querySelectorAll("input[type=checkbox]").length === 4, "inbox loaded");

    // Otra sesión acepta la primera idea antes de que la persona pulse en la vista.
    await tool("accept_ideas", { ideaIds: [inboxIds[0]] });
    (app.doc.getElementById("pick-0") as unknown as { click(): void }).click();
    await app.click("Aceptar seleccionadas");
    await app.waitFor(() => app.text().includes("Ya no está en la bandeja."), "gone notice");
    const box = app.doc.getElementById("pick-0") as unknown as { checked: boolean; disabled: boolean };
    expect(box.checked).toBe(false);
    expect(box.disabled).toBe(true);
    await app.close();
    await close();
  });

  it("guarda por tandas una selección grande y, al vaciar la lista, trae las que quedaban", async () => {
    const { store, clock, notebook } = await seededStore();
    const { client, tool, close } = await connectClient(store, { ui: true, server: { now: () => clock.now } });
    for (const n of [100, 30]) {
      const ideas = Array.from({ length: n }, (_, i) => ({ ...RIBOSOMA, title: `Idea ${n}-${i}` }));
      await tool("add_ideas", { notebookId: notebook.id, ideas, warningsReviewed: true });
    }
    const app = await openApp({ client, uri: APP_URIS.inbox, tool: { name: "list_inbox", arguments: { limit: 120 } } });
    const all = await app.waitFor(() => app.doc.getElementById("pick-all") as unknown as { click(): void } | null, "select all");
    expect(app.text()).toContain("Y 10 más en la bandeja.");
    all.click();
    await app.click("Aceptar seleccionadas");
    await app.waitFor(() => app.text().includes("120 aceptadas"), "accepted in batches");
    expect(app.doc.querySelectorAll("input[type=checkbox]")).toHaveLength(11);
    expect(app.text()).not.toContain("más en la bandeja");
    expect(app.text()).not.toContain("La bandeja está vacía");
    expect((await tool("list_inbox")).data.total).toBe(10);
    await app.close();
    await close();
  });

  it("sin idioma del anfitrión usa el del cuaderno aunque no se guarde nada o la bandeja esté vacía", async () => {
    const { store, clock, notebook } = await seededStore();
    const { client, close } = await connectClient(store, { ui: true, server: { now: () => clock.now } });
    const hostContext = { locale: undefined };
    const blocked = { name: "add_ideas", arguments: { notebookId: notebook.id, ideas: [CLOROPLASTO] } };
    const bad = await openApp({ client, uri: APP_URIS.inbox, tool: blocked, hostContext });
    await bad.waitFor(() => bad.text().includes("No se ha guardado nada."), "nothing saved");
    await bad.close();
    const empty = await openApp({ client, uri: APP_URIS.inbox, tool: { name: "list_inbox" }, hostContext });
    await empty.waitFor(() => empty.text().includes("La bandeja está vacía"), "empty inbox");
    await empty.close();
    await close();
  });
});

describe("app de progreso", () => {
  it("pinta las medidas reales de get_stats", async () => {
    const { store, clock, activeIds } = await seededStore();
    const { client, tool, close } = await connectClient(store, { ui: true, server: { now: () => clock.now } });
    for (const ideaId of activeIds) await tool("record_review", { ideaId, form: "recall", grade: ideaId === activeIds[0] ? "again" : "good" });
    const app = await openApp({ client, uri: APP_URIS.progress, tool: { name: "get_stats" } });
    await app.waitFor(() => app.text().includes("Racha"), "stats");
    expect(app.text()).toContain("1 día");
    expect(app.text()).toContain("Hoy ya cuenta");
    expect(app.text()).toContain("Ideas activas2");
    expect(app.text()).toContain("Repasos2");
    expect(app.text()).toContain("Días con repasos: 1 de 7");
    expect(app.text()).toContain("Intentos: 2 · Otra vez: 1");
    expect(app.doc.querySelectorAll("svg.bar")).toHaveLength(1);
    await app.close();
    await close();
  });

  it("usa el idioma del cuaderno si no tenemos el del anfitrión", async () => {
    const { store } = await seededStore();
    const { client, close } = await connectClient(store, { ui: true });
    const app = await openApp({ client, uri: APP_URIS.progress, tool: { name: "get_stats" }, hostContext: { locale: "it-IT" } });
    await app.waitFor(() => app.text().includes("Tu progreso"), "Spanish from the notebook");
    await app.close();
    await close();
  });

  it("pide practicar la idea sugerida con un mensaje de la persona", async () => {
    const { client, close } = await connectClient(memoryStore(), { ui: true });
    const stats = {
      notebooks: 1, ideas: 3, active: 3, inbox: 0, cards: 3, reviews: 9, retention: 0.86, calibration: null,
      streak: { days: 4, todayDone: false, remainingToday: 1, freezes: 1 },
      progress: { byForm: [{ form: "recall", attempts: 6, again: 2 }, { form: "apply", attempts: 3, again: 0 }], practiceIdeaId: "idea-1", practiceForm: "apply" },
      weekly: { from: "2026-12-14", to: "2026-12-20", daysActive: 3, attempts: 9, again: 2, byForm: [], spacedSuccesses: 2, difficulties: [{ ideaId: "idea-1", notebookId: "n", title: "Idea difícil", form: "recall", reviewId: "r", reviewedAt: "2026-12-19T10:00:00.000Z", misses: 2 }], successes: [] },
    };
    const app = await openApp({
      client,
      uri: APP_URIS.progress,
      result: { content: [{ type: "text", text: JSON.stringify(stats) }] },
      hostContext: { locale: "fr-FR", theme: "light" },
    });
    await app.waitFor(() => app.button("Travailler cette idée"), "practice button");
    expect(app.text()).toContain("86");
    expect(app.text()).toContain("4 jours");
    expect(app.text()).toContain("Encore 1 révision pour aujourd’hui");
    expect(app.text()).toContain("Idea difícil");
    expect(app.doc.querySelectorAll("svg.bar")).toHaveLength(2);
    await app.click("Travailler cette idée");
    await app.waitFor(() => app.text().includes("Message envoyé."), "sent");
    expect(app.log.messages).toEqual([{ role: "user", content: [{ type: "text", text: "Je voudrais m’entraîner sur l’idée que Silgori me suggère." }] }]);
    await app.close();
    await close();
  });
});
