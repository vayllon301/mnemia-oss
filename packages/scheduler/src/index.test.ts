import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Idea } from "@mnemia/format";
import {
  buildSession,
  calendarDay,
  calibration,
  createScheduler,
  DAILY_BUDGET_PRESETS,
  formatCalendarDay,
  newLimitForSession,
  newSchedulingState,
  pickCard,
  planPractice,
  planSession,
  previewSessions,
  replayReviews,
  stateAfterReview,
} from "./index.js";

const now = new Date("2026-12-07T09:00:00.000Z");
const idea = (id: string, topic: string, forms: Idea["cards"][number]["form"][] = ["recall"]): Idea => ({
  id,
  notebookId: "n1",
  title: id,
  rubric: [id],
  topics: [topic],
  links: [],
  cards: forms.map((form, i) => ({ id: `${id}-${i}`, form, prompt: `${id} ${form}`, media: [] })),
  createdAt: now.toISOString(),
});

describe("planificador", () => {
  const scheduler = createScheduler({ fuzz: false });

  it("una idea nueva contestada 'good' avanza y se programa en el futuro", () => {
    const next = scheduler.review(newSchedulingState(now), "good", now);
    expect(next.reps).toBe(1);
    expect(new Date(next.due).getTime()).toBeGreaterThan(now.getTime());
  });

  it("'easy' programa más lejos que 'again'", () => {
    const p = scheduler.preview(newSchedulingState(now), now);
    expect(new Date(p.easy).getTime()).toBeGreaterThan(new Date(p.again).getTime());
  });

  it("intercala por tema", () => {
    const items = ["a1", "a2", "b1", "b2"].map((id) => ({ idea: idea(id, id[0]!), state: newSchedulingState(now) }));
    const order = buildSession(items, now).map((i) => i.idea.id);
    expect(order).toEqual(["a1", "b1", "a2", "b2"]);
  });

  it("elige nuevas por turnos antes de aplicar ambos topes, incluso al reservar la puente", () => {
    const items = [...Array.from({ length: 20 }, (_, i) => "a" + i), "b0", "b1", "c0"]
      .map((id) => ({ idea: idea(id, id[0]!), state: newSchedulingState(now) }));
    const expected = ["a0", "b0", "c0", "a1", "b1"];
    expect(buildSession(items, now, { newLimit: 5 }).map(i => i.idea.id)).toEqual(expected);
    for (const pace of ["light", "deep"] as const) {
      const plan = planSession(items, now, { pace, limit: 5 });
      expect(plan.items.map(i => i.entry.idea.id)).toEqual(expected);
      expect(planSession(items, now, { pace, interleave: false, limit: 2 }).items.map(i => i.entry.idea.id))
        .toEqual(["a0", "a1"]);
    }
  });

  it("la sesión trae lo vencido antes que lo nuevo y respeta los límites", () => {
    const seen = scheduler.review(newSchedulingState(now), "good", now);
    const later = new Date(new Date(seen.due).getTime() + 1000);
    const items = [
      { idea: idea("nueva1", "t"), state: newSchedulingState(now) },
      { idea: idea("nueva2", "t"), state: newSchedulingState(now) },
      { idea: idea("vencida", "t"), state: seen },
    ];
    expect(buildSession(items, later, { newLimit: 1 }).map((i) => i.idea.id)).toEqual(["vencida", "nueva1"]);
    expect(buildSession(items, now, { newLimit: 0 })).toEqual([]);
    // Aunque sea de otro tema, lo nuevo no se cuela entre lo vencido.
    const mixed = [
      { idea: idea("vencida1", "a"), state: seen },
      { idea: idea("vencida2", "a"), state: seen },
      { idea: idea("nueva", "b"), state: newSchedulingState(now) },
    ];
    expect(buildSession(mixed, later).map((i) => i.idea.id)).toEqual(["vencida1", "vencida2", "nueva"]);
    expect(buildSession(mixed, later, { limit: 2 }).map((i) => i.idea.id)).toEqual(["vencida1", "vencida2"]);
  });

  it("adelantar completa la sesión con lo que aún no toca, lo más flojo primero y al final", () => {
    const seen = scheduler.review(newSchedulingState(now), "good", now);
    const firm = scheduler.review(newSchedulingState(now), "easy", now);
    const dueAt = new Date(new Date(seen.due).getTime() + 1000);
    // `firme` se repasó con `easy`: en `dueAt` aún no toca y se recuerda mejor que `floja`.
    const floja = scheduler.review(seen, "good", dueAt);
    const items = [
      { idea: idea("firme", "a"), state: firm },
      { idea: idea("floja", "a"), state: floja },
      { idea: idea("vencida", "a"), state: seen },
      { idea: idea("nueva", "a"), state: newSchedulingState(now) },
      { idea: idea("nueva-futura", "a"), state: newSchedulingState(new Date(dueAt.getTime() + 86_400_000)) },
      { idea: idea("archivada", "a"), state: firm, status: "archived" as const },
    ];
    const at = new Date(dueAt.getTime() + 3_600_000);
    expect(new Date(firm.due).getTime()).toBeGreaterThan(at.getTime());
    expect(new Date(floja.due).getTime()).toBeGreaterThan(at.getTime());
    const opts = { retrievability: scheduler.retrievability };
    // Sin adelantar, solo lo que toca.
    expect(buildSession(items, at, opts).map((i) => i.idea.id)).toEqual(["vencida", "nueva"]);
    const ahead = buildSession(items, at, { ...opts, ahead: true }).map((i) => i.idea.id);
    expect(ahead.slice(0, 2)).toEqual(["vencida", "nueva"]);
    expect([...ahead.slice(2)].sort()).toEqual(["firme", "floja"]);
    const [first, second] = ahead.slice(2).map((id) => items.find((i) => i.idea.id === id)!);
    expect(scheduler.retrievability(first!.state, at)).toBeLessThanOrEqual(scheduler.retrievability(second!.state, at));
    // Lo adelantado nunca desplaza a lo que toca ni salta el tope.
    expect(buildSession(items, at, { ...opts, ahead: true, limit: 2 }).map((i) => i.idea.id)).toEqual(["vencida", "nueva"]);
    expect(buildSession(items, at, { ...opts, ahead: true, limit: 3 })).toHaveLength(3);
    // `planSession` mantiene el orden por grupos.
    const planned = planSession(items, at, { ...opts, ahead: true, recalledIds: new Set(["firme", "floja"]) });
    expect(planned.items.map((i) => i.entry.idea.id)).toEqual(ahead);
    // Adelantando no hay puente: la única vencida y asentada sigue la primera, no opcional al final.
    const settled = scheduler.review(scheduler.review(newSchedulingState(now), "easy", now), "good", new Date(now.getTime() + 30 * 86_400_000));
    const later = new Date(new Date(settled.due).getTime() + 1000);
    const pair = [
      { idea: idea("asentada", "a", ["recall", "explain"]), state: settled },
      { idea: idea("temprana", "b"), state: scheduler.review(settled, "good", later) },
    ];
    const bridgeOpts = { ...opts, recalledIds: new Set(["asentada"]), lastReviewedAt: null };
    const withAhead = planSession(pair, later, { ...bridgeOpts, ahead: true });
    expect(withAhead.bridge).toBeUndefined();
    expect(withAhead.items.map((i) => i.entry.idea.id)).toEqual(["asentada", "temprana"]);
  });

  it("practicar admite cualquier idea activa, también la nueva con fecha futura, y rota con cada práctica", () => {
    const seen = scheduler.review(newSchedulingState(now), "good", now);
    const at = new Date(now.getTime() + 60_000);
    const items = [
      { idea: idea("vista", "a"), state: seen },
      { idea: idea("nueva-futura", "a", ["recall", "recall"]), state: newSchedulingState(new Date(now.getTime() + 86_400_000)) },
      { idea: idea("archivada", "a"), state: seen, status: "archived" as const },
      { idea: idea("bandeja", "a"), state: newSchedulingState(now), status: "inbox" as const },
    ];
    const opts = { retrievability: scheduler.retrievability };
    expect(buildSession(items, at, { ...opts, ahead: true }).map((i) => i.idea.id)).toEqual(["vista"]);
    const ids = (o: Parameters<typeof planPractice>[2]) => planPractice(items, at, { ...opts, ...o }).map((i) => i.entry.idea.id);
    // Lo que peor se recuerda primero.
    expect(ids({})).toEqual(["nueva-futura", "vista"]);
    expect(ids({ limit: 1 })).toEqual(["nueva-futura"]);
    expect(ids({ sessionSize: 1, limit: 5 })).toEqual(["nueva-futura"]);
    // Ya practicada: le toca a la otra, y al volver a salir pregunta con su siguiente tarjeta.
    const practiced = new Map([["nueva-futura", { count: 1, lastAt: at.toISOString() }]]);
    expect(ids({ practiced, limit: 1 })).toEqual(["vista"]);
    const again = planPractice(items, at, { ...opts, practiced });
    expect(again.map((i) => i.card.id)).toEqual(["vista-0", "nueva-futura-1"]);
    // El estado que se devuelve es el de la idea, sin tocar.
    expect(again[1]!.entry).toBe(items[1]);
  });

  it("en ligero usa recordar sin asentar y rota recordar y aplicar al asentarse; en profundo rota por todas", () => {
    // Las tarjetas vienen desordenadas: se recorren de la forma más sencilla a la más exigente.
    const i = idea("x", "t", ["apply", "recall", "explain"]);
    const at = (reps: number, phase: "new" | "learning" | "review" | "relearning" = "review") => ({
      ...newSchedulingState(now),
      reps,
      phase,
    });
    // Ya asentada: en ligero rota entre recall y apply (sin explain); en profundo rota por todas.
    expect([0, 1, 2, 3].map((r) => pickCard(i, at(r), "light").form)).toEqual(["recall", "apply", "recall", "apply"]);
    expect([0, 1, 2, 3].map((r) => pickCard(i, at(r), "deep").form)).toEqual(["recall", "explain", "apply", "recall"]);
    // Con varias tarjetas de recordar, también rota entre ellas en ligero.
    const twoRecall = idea("r2", "t", ["recall", "recall", "explain"]);
    expect([0, 1, 2].map((r) => pickCard(twoRecall, at(r), "light").id)).toEqual(["r2-0", "r2-1", "r2-0"]);
    // Sin asentar (nueva, o tras fallarla) se sigue en recordar en ambos ritmos.
    expect(pickCard(i, at(0, "new"), "light").form).toBe("recall");
    expect(pickCard(i, at(1, "learning"), "light").form).toBe("recall");
    expect(pickCard(i, at(5, "relearning"), "light").form).toBe("recall");
    expect(pickCard(i, at(0, "new"), "deep").form).toBe("recall");
    expect(pickCard(i, at(1, "learning"), "deep").form).toBe("recall");
    expect(pickCard(i, at(5, "relearning"), "deep").form).toBe("recall");
    // Sin tarjeta de recordar ni aplicar, el ritmo ligero usa las que haya.
    expect(pickCard(idea("y", "t", ["explain"]), at(5), "light").form).toBe("explain");
  });

  it("el progreso no depende del orden en que llegan los repasos", () => {
    const reviews = [
      { id: "a", grade: "good" as const, reviewedAt: "2026-12-10T09:00:00Z" },
      { id: "b", grade: "again" as const, reviewedAt: "2026-12-10T09:00:00.500Z" },
      { id: "c", grade: "hard" as const, reviewedAt: "2026-12-10T09:00:00.500Z" },
      { id: "d", grade: "good" as const, reviewedAt: "2026-12-09T23:58:00.000Z" },
    ];
    const arrive = (order: number[]) => {
      const seen: typeof reviews = [];
      let state = newSchedulingState(now);
      for (const i of order) {
        seen.push(reviews[i]!);
        state = stateAfterReview(scheduler, now, state, reviews[i]!, () => seen);
      }
      return state;
    };
    const expected = replayReviews(scheduler, now, reviews);
    expect(expected).toMatchObject({ reps: 4, lastReview: "2026-12-10T09:00:00.500Z" });
    // "d" es anterior a los demás: llega tarde, como tras corregirse un reloj adelantado.
    for (const order of [[3, 0, 1, 2], [0, 1, 2, 3], [2, 1, 0, 3], [1, 3, 2, 0]]) {
      expect(arrive(order)).toEqual(expected);
    }

    // Empate en la misma fecha con ids fuera del plano básico (`💡` y `Ｚ`): desempata por punto de código (`Ｚ` antes que `💡`).
    const sameTs = "2026-12-10T09:00:00.000Z";
    const expectedTie = scheduler.review(
      scheduler.review(newSchedulingState(now), "again", new Date(sameTs)),
      "easy",
      new Date(sameTs),
    );
    const wrongUtf16Order = scheduler.review(
      scheduler.review(newSchedulingState(now), "easy", new Date(sameTs)),
      "again",
      new Date(sameTs),
    );
    expect(expectedTie).not.toEqual(wrongUtf16Order);
    expect(
      replayReviews(scheduler, now, [
        { id: "💡", grade: "easy", reviewedAt: sameTs },
        { id: "Ｚ", grade: "again", reviewedAt: sameTs },
      ]),
    ).toEqual(expectedTie);
  });

  it("calcula la calibración", () => {
    const r = calibration([
      { id: "r1", ideaId: "i", form: "recall", grade: "again", reviewedAt: now.toISOString(), confidence: 1 },
      { id: "r2", ideaId: "i", form: "recall", grade: "good", reviewedAt: now.toISOString(), confidence: 1 },
    ]);
    expect(r?.overconfidence).toBeCloseTo(0.5);
  });

  it("escala el límite de nuevas según el tamaño de sesión elegido", () => {
    expect(DAILY_BUDGET_PRESETS.map((p) => [p.minutes, p.sessionSize, newLimitForSession(p.sessionSize)])).toEqual([
      [5, 15, 10],
      [10, 30, 20],
      [20, 60, 30],
    ]);
    const items = Array.from({ length: 40 }, (_, i) => ({
      idea: idea(`n${i}`, `t${i % 4}`),
      state: newSchedulingState(now),
    }));
    expect(planSession(items, now, { pace: "light", sessionSize: 15 }).items).toHaveLength(10);
    expect(planSession(items, now, { pace: "light", sessionSize: 30 }).items).toHaveLength(20);
    expect(planSession(items, now, { pace: "light", sessionSize: 60 }).items).toHaveLength(30);
    expect(previewSessions(items, now, { sessionSize: 30 }).next.light.new).toBe(20);
  });

  it("respeta prerrequisitos al introducir nuevas y tolera ciclos sin atascar la sesión", () => {
    const base = idea("base", "a");
    const advanced: Idea = { ...idea("avanzada", "b"), links: [{ type: "prerequisite", ideaId: "base" }] };
    const independent = idea("otra", "c");
    const items = [
      { idea: advanced, state: newSchedulingState(now) },
      { idea: base, state: newSchedulingState(now) },
      { idea: independent, state: newSchedulingState(now) },
    ];
    // `avanzada` espera mientras `base` sigue nueva.
    expect(buildSession(items, now, { newLimit: 5 }).map((i) => i.idea.id)).toEqual(["base", "otra"]);

    // En cuanto `base` ya ha tenido un repaso, `avanzada` puede entrar.
    const startedBase = scheduler.review(newSchedulingState(now), "good", now);
    expect(
      buildSession(
        [
          { idea: advanced, state: newSchedulingState(now) },
          { idea: base, state: startedBase },
        ],
        now,
        { newLimit: 5 },
      ).map((i) => i.idea.id),
    ).toEqual(["avanzada"]);

    // Un ciclo entre nuevas no bloquea la sesión.
    const c1: Idea = { ...idea("c1", "a"), links: [{ type: "prerequisite", ideaId: "c2" }] };
    const c2: Idea = { ...idea("c2", "b"), links: [{ type: "prerequisite", ideaId: "c1" }] };
    expect(
      buildSession(
        [
          { idea: c1, state: newSchedulingState(now) },
          { idea: c2, state: newSchedulingState(now) },
        ],
        now,
      ).map((i) => i.idea.id),
    ).toEqual(["c1", "c2"]);
  });

  it("en ritmo profundo retrocede a prerrequisitos en ideas que se resisten y empareja contrastes", () => {
    const baseState = scheduler.review(newSchedulingState(now), "easy", now); // aún no vence
    const hardState = {
      ...scheduler.review(scheduler.review(newSchedulingState(now), "easy", now), "again", new Date(now.getTime() + 60_000)),
      due: now.toISOString(),
      phase: "relearning" as const,
      lapses: 2,
    };
    const dueState = { ...baseState, due: now.toISOString(), phase: "review" as const, lapses: 0 };

    const base = idea("base", "fundamentos");
    const hard: Idea = { ...idea("dificil", "cache"), links: [{ type: "prerequisite", ideaId: "base" }] };
    const c1: Idea = { ...idea("write-through", "cache"), links: [{ type: "contrast", ideaId: "write-back" }] };
    const c2: Idea = { ...idea("write-back", "cache"), links: [{ type: "contrast", ideaId: "write-through" }] };
    const filler = idea("pipeline", "cpu");

    const items = [
      { idea: base, state: baseState },
      { idea: hard, state: hardState },
      { idea: c1, state: dueState },
      { idea: filler, state: dueState },
      { idea: c2, state: dueState },
    ];

    // En profundo: `base` entra antes que `dificil` por retroceso a prerrequisito,
    // y `write-through` + `write-back` salen seguidas como bloque de contraste.
    const deep = planSession(items, now, { pace: "deep" });
    const deepIds = deep.items.map((i) => i.entry.idea.id);
    expect(deepIds).toContain("base");
    expect(deepIds.indexOf("base")).toBeLessThan(deepIds.indexOf("dificil"));
    expect(Math.abs(deepIds.indexOf("write-through") - deepIds.indexOf("write-back"))).toBe(1);
    expect(previewSessions(items, now, { sessionSize: 15 }).next.deep.due).toBe(deep.items.length);

    // En ligero: no arrastra `base` (que aún no vence) ni agrupa los contrastes del mismo tema.
    const light = planSession(items, now, { pace: "light" });
    const lightIds = light.items.map((i) => i.entry.idea.id);
    expect(lightIds).not.toContain("base");
  });

  it("previewSessions coincide con planSession cuando profundo arrastra un prerrequisito nuevo y ligero reserva puente", () => {
    const newBase = idea("base-nueva", "fundamentos");
    const hard: Idea = { ...idea("dificil", "cache"), links: [{ type: "prerequisite", ideaId: "base-nueva" }] };
    const settled = idea("asentada", "redes", ["recall", "explain"]);
    const extraNew = idea("otra-nueva", "algoritmos");
    const hardState = {
      ...scheduler.review(scheduler.review(newSchedulingState(now), "easy", now), "again", new Date(now.getTime() + 60_000)),
      due: now.toISOString(),
      phase: "relearning" as const,
      lapses: 2,
    };
    const settledState = {
      ...scheduler.review(newSchedulingState(new Date("2026-12-01T09:00:00.000Z")), "easy", new Date("2026-12-01T09:00:00.000Z")),
      due: now.toISOString(),
      phase: "review" as const,
    };
    const items = [
      { idea: newBase, state: newSchedulingState(now) },
      { idea: hard, state: hardState },
      { idea: settled, state: settledState },
      { idea: extraNew, state: newSchedulingState(now) },
    ];
    const opts = {
      sessionSize: 15,
      retrievability: scheduler.retrievability,
      recalledIds: new Set(["asentada"]),
      lastReviewedAt: new Date("2026-12-06T09:00:00.000Z"),
    };
    const prev = previewSessions(items, now, opts);
    const lightPlan = planSession(items, now, { ...opts, pace: "light" });
    const deepPlan = planSession(items, now, { ...opts, pace: "deep" });

    const countNew = (plan: ReturnType<typeof planSession>) => plan.items.filter((i) => i.entry.state.phase === "new").length;
    const topicsOf = (plan: ReturnType<typeof planSession>) =>
      [...new Set(plan.items.flatMap((i) => i.entry.idea.topics.slice(0, 1)))].slice(0, 3);

    expect(prev.next.light.new).toBe(countNew(lightPlan));
    expect(prev.next.light.due).toBe(lightPlan.items.length - countNew(lightPlan));
    expect(prev.next.light.topics).toEqual(topicsOf(lightPlan));
    expect(prev.next.light.bridge).toBe(!!lightPlan.bridge);
    expect(prev.next.light.bridge).toBe(true);

    expect(prev.next.deep.new).toBe(countNew(deepPlan));
    expect(prev.next.deep.due).toBe(deepPlan.items.length - countNew(deepPlan));
    expect(prev.next.deep.topics).toEqual(topicsOf(deepPlan));
    expect(prev.next.deep.bridge).toBe(false);
  });

  it("calendarDay respeta UTC, cambios de hora, zonas límite y fechas anteriores a 1970", () => {
    for (const tz of ["UTC", "Etc/UTC", "GMT", "Etc/GMT"]) {
      const dayOf = calendarDay(tz);
      expect(formatCalendarDay(dayOf(new Date("2026-12-07T00:00:00.000Z")))).toBe("2026-12-07");
      expect(formatCalendarDay(dayOf(new Date("2026-12-07T23:59:59.999Z")))).toBe("2026-12-07");
      expect(formatCalendarDay(dayOf(new Date("1969-12-31T23:59:59.999Z")))).toBe("1969-12-31");
      expect(() => dayOf(new Date(Number.NaN))).toThrow(RangeError);
    }

    // America/Goose_Bay 2009-11-01: 00:00-00:01 ADT → retrocede a 2009-10-31 23:01 AST.
    const goose = calendarDay("America/Goose_Bay");
    expect(formatCalendarDay(goose(new Date("2009-11-01T03:00:30.000Z")))).toBe("2009-11-01");
    expect(formatCalendarDay(goose(new Date("2009-11-01T03:30:00.000Z")))).toBe("2009-10-31");
    expect(formatCalendarDay(goose(new Date("2009-11-01T04:00:00.000Z")))).toBe("2009-11-01");
    expect(formatCalendarDay(goose(new Date("2009-11-01T16:00:00.000Z")))).toBe("2009-11-01");

    // DST 23 h y 25 h en Europe/Madrid.
    const madrid = calendarDay("Europe/Madrid");
    expect(formatCalendarDay(madrid(new Date("2026-03-29T00:30:00.000Z")))).toBe("2026-03-29");
    expect(formatCalendarDay(madrid(new Date("2026-03-29T21:59:59.000Z")))).toBe("2026-03-29");
    expect(formatCalendarDay(madrid(new Date("2026-03-29T22:00:00.000Z")))).toBe("2026-03-30");
    expect(formatCalendarDay(madrid(new Date("2026-10-25T00:30:00.000Z")))).toBe("2026-10-25");
    expect(formatCalendarDay(madrid(new Date("2026-10-25T22:59:59.000Z")))).toBe("2026-10-25");
    expect(formatCalendarDay(madrid(new Date("2026-10-25T23:00:00.000Z")))).toBe("2026-10-26");

    // America/Havana (adelanto a medianoche), Pacific/Apia (salto de día 2011-12-30) y pre-1970.
    const havana = calendarDay("America/Havana");
    expect(formatCalendarDay(havana(new Date("2026-03-08T04:59:59.000Z")))).toBe("2026-03-07");
    expect(formatCalendarDay(havana(new Date("2026-03-08T05:00:00.000Z")))).toBe("2026-03-08");

    const apia = calendarDay("Pacific/Apia");
    expect(formatCalendarDay(apia(new Date("2011-12-30T09:59:59.000Z")))).toBe("2011-12-29");
    expect(formatCalendarDay(apia(new Date("2011-12-30T10:00:00.000Z")))).toBe("2011-12-31");
    expect(formatCalendarDay(madrid(new Date("1969-12-31T23:30:00.000Z")))).toBe("1970-01-01");
    expect(formatCalendarDay(madrid(new Date("1969-12-31T22:30:00.000Z")))).toBe("1969-12-31");
  });

  it("el paquete compilado no importa @mnemia/format ni zod en tiempo de ejecución", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const distDir = join(here, "..", "dist");
    if (!existsSync(distDir)) return;
    const jsFiles = readdirSync(distDir).filter((f) => f.endsWith(".js") || f.endsWith(".mjs") || f.endsWith(".cjs"));
    expect(jsFiles.length).toBeGreaterThan(0);
    for (const file of jsFiles) {
      const code = readFileSync(join(distDir, file), "utf8");
      expect(code, file).not.toMatch(/from\s+["']@mnemia\/format["']/);
      expect(code, file).not.toMatch(/from\s+["']zod["']/);
      expect(code, file).not.toMatch(/require\(["'](@mnemia\/format|zod)["']\)/);
    }
  });
});
