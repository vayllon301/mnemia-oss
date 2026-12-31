import { describe, expect, it } from "vitest";
import { FailureReason, Grade } from "@silgori/format";
import { memoryStore } from "../store.js";
import { APP_ONLY_TOOLS, APP_URIS, MCP_APP_MIME, VIEW_META_KEY } from "./index.js";
import { APP_LANGUAGES, APP_TEXTS } from "./i18n.js";
import { INBOX_SCRIPT } from "./inbox.js";
import { PROGRESS_SCRIPT } from "./progress.js";
import { REVIEW_SCRIPT } from "./review.js";
import { appDocument } from "./runtime.js";
import { connectClient, SECRETS, seededStore } from "./test-support.js";

type ToolEntry = { name: string; _meta?: Record<string, unknown> };

describe("recursos de las apps", () => {
  it("lista y sirve las tres páginas como recursos ui:// con su tipo y su CSP", async () => {
    const { client, close } = await connectClient(memoryStore(), { ui: true });
    const { resources } = await client.listResources();
    const apps = resources.filter((r) => r.uri.startsWith("ui://"));
    expect(apps.map((r) => r.uri).sort()).toEqual(Object.values(APP_URIS).sort());
    expect(apps.every((r) => r.mimeType === MCP_APP_MIME)).toBe(true);
    // Los clientes conservan estas direcciones al actualizar el conector.
    for (const uri of ["ui://silgori/review.html", "ui://silgori/inbox.html", "ui://silgori/progress.html"]) {
      const { contents } = await client.readResource({ uri });
      const [page] = contents as { uri: string; mimeType: string; text: string; _meta?: Record<string, unknown> }[];
      expect(page).toMatchObject({ uri, mimeType: MCP_APP_MIME });
      expect(page!.text).toMatch(/^<!doctype html>/);
      // Sin orígenes de medios configurados no se declara ninguno: el anfitrión aplica la CSP más estricta.
      expect(page!._meta).toEqual({ ui: { prefersBorder: true }, "openai/widgetPrefersBorder": true });
      // Página autónoma: nada externo que cargar.
      expect(page!.text).not.toMatch(/<link\b|\ssrc=["']https?:|@import|url\(\s*["']?https?:/i);
    }
    await close();
  });

  it("declara en la CSP los orígenes de las imágenes configurados y descarta los que no son https", async () => {
    const { client, close } = await connectClient(memoryStore(), {
      ui: true,
      server: { apps: { mediaOrigins: ["https://media.silgori.test", "http://insecure.test", "https://media.silgori.test/path", "nope"] } },
    });
    const { contents } = await client.readResource({ uri: APP_URIS.review });
    expect((contents[0] as { _meta?: unknown })._meta).toMatchObject({
      ui: { prefersBorder: true, csp: { resourceDomains: ["https://media.silgori.test"] } },
      "openai/widgetCSP": { resource_domains: ["https://media.silgori.test"] },
    });
    await close();
  });

  it("sin apps (apps: false) no hay recursos ni _meta de interfaz", async () => {
    const { client, close } = await connectClient(memoryStore(), { ui: true, server: { apps: false } });
    const { tools } = await client.listTools();
    expect(tools.some((t) => (APP_ONLY_TOOLS as readonly string[]).includes(t.name))).toBe(false);
    expect(tools.find((t) => t.name === "start_review")?._meta).toBeUndefined();
    expect((await client.listResources()).resources.filter((r) => r.uri.startsWith("ui://"))).toEqual([]);
    await close();
  });
});

describe("herramientas enlazadas y herramientas de la app según el cliente", () => {
  const linked = { start_review: APP_URIS.review, list_inbox: APP_URIS.inbox, add_ideas: APP_URIS.inbox, get_stats: APP_URIS.progress };

  it("con MCP Apps declarado: enlaza las páginas y lista las herramientas solo para la app", async () => {
    const { client, close } = await connectClient(memoryStore(), { ui: true });
    const { tools } = (await client.listTools()) as { tools: ToolEntry[] };
    for (const [name, uri] of Object.entries(linked)) {
      expect(tools.find((t) => t.name === name)?._meta, name).toEqual({ ui: { resourceUri: uri }, "ui/resourceUri": uri, "openai/outputTemplate": uri });
    }
    for (const name of APP_ONLY_TOOLS) {
      expect(tools.find((t) => t.name === name)?._meta, name).toMatchObject({ ui: { visibility: ["app"] }, "openai/visibility": "private" });
    }
    await close();
  });

  it("en 2026-07-28 sin MCP Apps: ni herramientas de la app ni _meta de interfaz, y llamarlas falla", async () => {
    const { client, call, close } = await connectClient(memoryStore());
    const { tools } = (await client.listTools()) as { tools: ToolEntry[] };
    expect(tools.map((t) => t.name)).not.toContain("app_submit_grade");
    for (const name of Object.keys(linked)) expect(tools.find((t) => t.name === name)?._meta, name).toBeUndefined();
    const hidden = await call("app_accept_ideas", { ideas: [{ id: "x", updatedAt: null }] });
    expect(hidden).toMatchObject({ isError: true, content: [{ text: "Tool app_accept_ideas not found" }] });
    await close();
  });

  it("protocolo anterior sin estado: no se sabe qué declaró, así que se listan (no pueden más que record_review)", async () => {
    const { client, close } = await connectClient(memoryStore(), { mode: "stateless" });
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const name of APP_ONLY_TOOLS) expect(names).toContain(name);
    await close();
  });

  it("protocolo anterior con conexión: se decide por lo que declaró en initialize", async () => {
    const without = await connectClient(memoryStore(), { mode: "stateful" });
    expect((await without.client.listTools()).tools.map((t) => t.name)).not.toContain("app_submit_grade");
    await without.close();
    const withUi = await connectClient(memoryStore(), { mode: "stateful", ui: true });
    expect((await withUi.client.listTools()).tools.map((t) => t.name)).toContain("app_submit_grade");
    await withUi.close();
  });
});

describe("start_review con la vista", () => {
  const textOf = (r: { content: unknown }) => (r.content as { type: string; text: string }[]).map((c) => c.text).join("\n");

  it("con MCP Apps: la vista recibe la pregunta y la sesión; el modelo, solo cómo funciona y el progreso", async () => {
    const { store, clock } = await seededStore();
    const { call, close } = await connectClient(store, { ui: true, server: { now: () => clock.now } });
    const r = (await call("start_review")) as { content: unknown; structuredContent?: Record<string, unknown> };
    const forModel = textOf(r);
    expect(forModel).toContain("interactive view");
    expect(forModel).not.toMatch(/m[rs]1\./);
    expect(forModel).not.toContain("¿Qu");
    for (const secret of SECRETS) expect(forModel).not.toContain(secret);
    expect(JSON.parse((r.content as { text: string }[])[1]!.text)).toMatchObject({ pace: "light", progress: { answered: 0, remaining: 2 } });
    expect(r.structuredContent).toMatchObject({ pace: "light", language: "es", progress: { answered: 0, remaining: 2 } });
    // La sesión y la pregunta van solo a la vista ("_meta"): hay clientes que pasan "structuredContent" al modelo.
    expect(r.structuredContent).not.toHaveProperty("session");
    expect(r.structuredContent).not.toHaveProperty("question");
    const forView = (r as { _meta?: Record<string, { session: string; question: { prompt: string } }> })._meta![VIEW_META_KEY]!;
    expect(forView.session).toMatch(/^m[rs]1\./);
    expect(forView.question.prompt).toMatch(/\?$/);
    // La vista tampoco recibe respuestas: las pide al revelar.
    for (const secret of SECRETS) expect(JSON.stringify([r.structuredContent, forView])).not.toContain(secret);
    await close();
  });

  it("sin saber si hay vista: el texto de siempre, sin respuestas, y una nota para no preguntar dos veces", async () => {
    const { store, clock } = await seededStore();
    const { call, close } = await connectClient(store, { mode: "stateless", server: { now: () => clock.now } });
    const r = (await call("start_review")) as { content: unknown; structuredContent?: Record<string, unknown> };
    const [first, note] = r.content as { text: string }[];
    expect(JSON.parse(first!.text)).toMatchObject({ session: expect.stringMatching(/^m[rs]1\./), question: { prompt: expect.any(String) } });
    expect(note!.text).toContain("If that view is shown");
    for (const secret of SECRETS) expect(textOf(r)).not.toContain(secret);
    expect(r.structuredContent).toMatchObject({ language: "es" });
    await close();
  });

  it("sin MCP Apps: el resultado de siempre, sin datos para una vista", async () => {
    const { store, clock } = await seededStore();
    const { call, close } = await connectClient(store, { server: { now: () => clock.now } });
    const r = (await call("start_review")) as { content: unknown; structuredContent?: unknown };
    // Sin vista no hay datos para ella; la salida estructurada (si el cliente la admite) es la de siempre.
    expect(r.structuredContent ?? {}).not.toHaveProperty("language");
    expect((r.content as unknown[]).length).toBe(1);
    await close();
  });

  it("sin nada que repasar, la vista y el modelo reciben el motivo", async () => {
    const { call, close } = await connectClient(memoryStore(), { ui: true });
    const r = (await call("start_review")) as { content: unknown; structuredContent?: Record<string, unknown> };
    expect(r.structuredContent).toMatchObject({ session: null, empty: { scheduled: 0, inbox: 0 } });
    expect(JSON.parse((r.content as { text: string }[])[0]!.text)).toMatchObject({ empty: { scheduled: 0 } });
    await close();
  });
});

describe("herramientas de la app: la pulsación de la persona es la decisión", () => {
  it("app_submit_grade guarda la calificación de la vista sin abrir el formulario", async () => {
    const { store, clock } = await seededStore();
    const { call, tool, forms, close } = await connectClient(store, {
      ui: true,
      form: () => ({ action: "accept", content: { grade: "again" } }),
      server: { now: () => clock.now },
    });
    const started = (await call("start_review")) as { _meta: Record<string, { session: string }> };
    const revealed = (await tool("reveal_answer", { session: started._meta[VIEW_META_KEY]!.session })).data;
    const graded = await tool("app_submit_grade", { session: revealed.session, grade: "good" });
    expect(graded.isError).toBe(false);
    expect(graded.data).toMatchObject({ recorded: true, progress: { answered: 1, remaining: 1 } });
    expect(forms).toHaveLength(0);
    expect((await store.listReviews()).map((r) => r.grade)).toEqual(["good"]);
    // Igual que submit_grade: sin revelar antes no se califica.
    const early = await tool("app_submit_grade", { session: graded.data.session, grade: "good" });
    expect(early.isError).toBe(true);
    // Y submit_grade sigue preguntando a la persona en su formulario.
    const next = (await tool("reveal_answer", { session: graded.data.session })).data;
    await tool("submit_grade", { session: next.session, grade: "easy" });
    expect(forms).toHaveLength(1);
    expect((await store.listReviews()).map((r) => r.grade).sort()).toEqual(["again", "good"]);
    await close();
  });

  it("app_accept_ideas acepta lo marcado y devuelve en stale lo que cambió desde que la vista lo cargó", async () => {
    const { store, clock } = await seededStore({ inbox: true });
    const { tool, forms, close } = await connectClient(store, {
      ui: true,
      form: () => ({ action: "accept", content: { ideas: [] } }),
      server: { now: () => clock.now },
    });
    const listed = (await tool("list_inbox")).data.ideas as { id: string; updatedAt: string | null }[];
    const [a, b] = listed;
    // Otra sesión cambia b mientras la persona decide.
    const [full] = (await tool("get_ideas", { ideaIds: [b!.id] })).data.ideas;
    await tool("update_idea", { ideaId: b!.id, title: full.title + " (revisada)", expectedUpdatedAt: full.updatedAt, warningsReviewed: true });
    const accepted = await tool("app_accept_ideas", { ideas: [a, b].map((i) => ({ id: i!.id, updatedAt: i!.updatedAt })) });
    expect(accepted.data).toMatchObject({ accepted: [a!.id], stale: [b!.id] });
    expect(forms).toHaveLength(0);
    expect((await store.getIdea(a!.id))!.status).toBe("active");
    expect((await store.getIdea(b!.id))!.status).toBe("inbox");
    await close();
  });

  it("app_archive_ideas solo archiva ideas que siguen en la bandeja", async () => {
    const { store, clock, inboxIds, activeIds } = await seededStore({ inbox: true });
    const { tool, close } = await connectClient(store, { ui: true, server: { now: () => clock.now } });
    const r = await tool("app_archive_ideas", { ideas: [{ id: inboxIds[2], updatedAt: null }, { id: activeIds[0], updatedAt: null }] });
    expect(r.data).toMatchObject({ archived: [inboxIds[2]], stale: [activeIds[0]] });
    expect((await store.getIdea(activeIds[0]!))!.status).toBe("active");
    await close();
  });
});

describe("textos de las apps", () => {
  it("tienen los cinco idiomas, sin huecos", () => {
    for (const [key, row] of Object.entries(APP_TEXTS)) {
      for (const lang of APP_LANGUAGES) expect(row[lang]?.trim(), `${key} [${lang}]`).toBeTruthy();
      // Un plural tiene sus dos formas en todos los idiomas.
      const plural = key.includes("|");
      for (const lang of APP_LANGUAGES) expect(row[lang].includes("|"), `${key} [${lang}]`).toBe(plural);
    }
  });

  it("cada texto que usan las páginas está en la tabla", () => {
    const used = new Set<string>();
    for (const script of [REVIEW_SCRIPT, INBOX_SCRIPT, PROGRESS_SCRIPT]) {
      for (const m of script.matchAll(/\bt\("((?:[^"\\]|\\.)*)"/g)) if (!/^(grade|reason):$/.test(m[1]!)) used.add(m[1]!);
      // Los nombres de las formas llegan a `t` por el mapa FORMS de cada página.
      for (const m of script.match(/var FORMS = .*/)![0].matchAll(/"([^"]+)"/g)) used.add(m[1]!);
    }
    for (const g of Grade.options) used.add(`grade:${g}`);
    for (const r of FailureReason.options) used.add(`reason:${r}`);
    expect([...used].filter((k) => !(k in APP_TEXTS))).toEqual([]);
  });

  it("las páginas no interpretan datos como HTML", () => {
    for (const script of [REVIEW_SCRIPT, INBOX_SCRIPT, PROGRESS_SCRIPT]) {
      expect(script).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
    }
    const html = appDocument({ name: "review", title: "t", version: "1", script: REVIEW_SCRIPT });
    expect(html).not.toMatch(/innerHTML\s*=/);
    // Solo cierran los <script> propios.
    expect(html.match(/<\/script>/g)).toHaveLength(3);
  });
});
