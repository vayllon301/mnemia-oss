import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as clientEntry from "./client.js";
import type { Idea } from "@mnemia/format";
import {
  DEEP_SESSION_DEFAULT_LIMIT,
  DEFAULT_NEW_LIMIT,
  LIGHT_SESSION_SIZE,
  MAX_SESSION_LIMIT,
  answerCurrent,
  buildSession,
  createQueue,
  createScheduler,
  currentIdeaId,
  dueByDay,
  estimateLightMinutes,
  firstReviewAt,
  hardestIdeas,
  isFinished,
  isValidTimeZone,
  lastReviewedAt,
  lightFeedback,
  newSchedulingState,
  pickBridge,
  planSession,
  recalledIdeaIds,
  reconcileQueue,
  remaining,
  retention,
  reviewsByDay,
  startOfNextCalendarDay,
  streak,
  summarizeTopics,
} from "./index.js";

const now = new Date("2026-12-07T09:00:00.000Z");
const idea = (id: string, topic = "t"): Idea => ({
  id,
  notebookId: "n1",
  title: id,
  rubric: [id],
  topics: [topic],
  links: [],
  cards: [{ id: `${id}-c`, form: "recall", prompt: id, media: [] }],
  createdAt: now.toISOString(),
});

describe("ritmo ligero", () => {
  it("repite la idea tras Otra vez y pide el porqué al segundo fallo", () => {
    expect(lightFeedback("good")).toEqual({ repeatInSession: false, askWhy: false });
    expect(lightFeedback("easy")).toEqual({ repeatInSession: false, askWhy: false });
    expect(lightFeedback("hard")).toEqual({ repeatInSession: false, askWhy: false });
    expect(lightFeedback("again")).toEqual({ repeatInSession: true, askWhy: false });
    expect(lightFeedback("again", 2).askWhy).toBe(true);
    // Los fallos anteriores no piden el porqué si esta vez se acierta.
    expect(lightFeedback("good", 3).askWhy).toBe(false);
  });
});

describe("cola de sesión con reaprendizaje", () => {
  it("una idea fallada vuelve con tres por medio hasta acertarla", () => {
    const start = createQueue(["a", "b", "c", "d", "e", "a"]);
    let q = answerCurrent(start, "a", "again").queue;
    expect(q.pending).toEqual(["b", "c", "d", "a", "e"]);
    // La cola que se pasa no cambia: se puede guardar y retomar.
    expect(start).toEqual({ pending: ["a", "b", "c", "d", "e"], failures: {}, completed: [], answered: 0 });
    for (const id of ["b", "c", "d"]) q = answerCurrent(q, id, "good").queue;
    const second = answerCurrent(q, "a", "again");
    expect(second.feedback).toEqual({ repeatInSession: true, askWhy: true });
    q = second.queue;
    // Si quedan menos de tres, vuelve al final.
    expect(q.pending).toEqual(["e", "a"]);
    q = answerCurrent(q, "e", "good").queue;
    expect(remaining(q)).toBe(1);
    q = answerCurrent(q, "a", "hard").queue;
    expect(isFinished(q)).toBe(true);
    expect(q).toMatchObject({ answered: 7, completed: ["b", "c", "d", "e", "a"], failures: { a: 2 } });
    expect(JSON.parse(JSON.stringify(q))).toEqual(q);
  });

  it("los fallos del historial cuentan para preguntar el porqué, y el hueco se puede cambiar", () => {
    const q = createQueue(["a", "b", "c"]);
    expect(answerCurrent(q, "a", "again").feedback.askWhy).toBe(false);
    const withHistory = answerCurrent(q, "a", "again", { gap: 1 }, 2);
    expect(withHistory.feedback.askWhy).toBe(true);
    expect(withHistory.queue.pending).toEqual(["b", "a", "c"]);
  });

  it("si quedan menos ideas que el hueco vuelve al final, y si no queda otra se repite enseguida", () => {
    expect(answerCurrent(createQueue(["a", "b"]), "a", "again").queue.pending).toEqual(["b", "a"]);
    const alone = answerCurrent(createQueue(["a"]), "a", "again").queue;
    expect(alone.pending).toEqual(["a"]);
    expect(isFinished(answerCurrent(alone, "a", "good").queue)).toBe(true);
  });

  it("cuenta bien los fallos de ideas cuyo id coincide con algo propio de los objetos", () => {
    for (const id of ["constructor", "__proto__", "toString"]) {
      let q = createQueue([id, "b"]);
      expect(answerCurrent(q, id, "good").feedback.askWhy).toBe(false);
      q = answerCurrent(q, id, "again").queue;
      q = answerCurrent(q, "b", "good").queue;
      // La cola se guarda y se retoma sin perder la cuenta.
      q = JSON.parse(JSON.stringify(q));
      const second = answerCurrent(q, id, "again");
      expect(second.feedback.askWhy).toBe(true);
      expect(Object.entries(second.queue.failures)).toEqual([[id, 2]]);
    }
  });

  it("la cola devuelta no comparte nada con la anterior, tampoco al acertar", () => {
    const failed = answerCurrent(createQueue(["a", "b", "c"]), "a", "again", { gap: 1 }).queue;
    const next = answerCurrent(failed, "b", "good").queue;
    delete next.failures.a;
    next.pending.length = 0;
    next.completed.push("x");
    expect(failed).toEqual({ pending: ["b", "a", "c"], failures: { a: 1 }, completed: [], answered: 1 });
  });

  it("rechaza responder una idea que no toca", () => {
    const q = createQueue(["a", "b"]);
    expect(currentIdeaId(q)).toBe("a");
    expect(() => answerCurrent(q, "b", "good")).toThrow(/no es la que toca/);
    expect(currentIdeaId(createQueue([]))).toBeUndefined();
  });

  it("reconcileQueue quita de pending las ideas archivadas, en bandeja o borradas sin mutar la cola", () => {
    const q = answerCurrent(createQueue(["a", "b", "c", "d", "e"]), "a", "again").queue;
    // q.pending = ["b", "c", "d", "a", "e"]
    const statuses: Record<string, "active" | "archived" | "inbox" | "deleted"> = {
      b: "deleted",
      c: "active",
      d: "inbox",
      a: "archived",
      e: "active",
    };
    const { queue: next, removed } = reconcileQueue(q, (id) => statuses[id] ?? "deleted");
    expect(next.pending).toEqual(["c", "e"]);
    expect(removed).toEqual([
      { ideaId: "b", reason: "deleted" },
      { ideaId: "d", reason: "inbox" },
      { ideaId: "a", reason: "archived" },
    ]);
    // No muta la cola original.
    expect(q.pending).toEqual(["b", "c", "d", "a", "e"]);
  });
});

describe("sesión corta", () => {
  it("por defecto tiene quince ideas y no incluye nuevas cuya fecha no ha llegado", () => {
    const items = Array.from({ length: 20 }, (_, i) => ({ idea: idea(`i${i}`), state: newSchedulingState(now) }));
    const tomorrow = new Date(now.getTime() + 86_400_000);
    items.push({ idea: idea("mañana"), state: newSchedulingState(tomorrow) });
    expect(LIGHT_SESSION_SIZE).toBe(15);
    expect(buildSession(items, now, { newLimit: Infinity })).toHaveLength(15);
    const all = buildSession(items, now, { newLimit: Infinity, limit: 100 });
    expect(all).toHaveLength(20);
    expect(all.some((i) => i.idea.id === "mañana")).toBe(false);
    expect(buildSession(items, tomorrow, { newLimit: Infinity, limit: 100 })).toHaveLength(21);
  });

  it("si se pasa la probabilidad de recuerdo, lo vencido empieza por la más baja", () => {
    const scheduler = createScheduler({ fuzz: false });
    const past = new Date("2026-11-01T09:00:00.000Z");
    const weak = scheduler.review(newSchedulingState(past), "hard", past);
    // Vence antes que la débil, pero se recuerda mejor.
    const strong = {
      ...scheduler.review(newSchedulingState(past), "easy", past),
      due: new Date(new Date(weak.due).getTime() - 60_000).toISOString(),
    };
    expect(scheduler.retrievability(weak, now)).toBeLessThan(scheduler.retrievability(strong, now));
    const items = [
      { idea: idea("fuerte", "a"), state: strong },
      { idea: idea("débil", "b"), state: weak },
      { idea: idea("nueva", "c"), state: newSchedulingState(now) },
    ];
    const ids = (options: Parameters<typeof buildSession>[2]) => buildSession(items, now, options).map((i) => i.idea.id);
    expect(ids({ interleave: false })).toEqual(["fuerte", "débil", "nueva"]);
    expect(ids({ interleave: false, retrievability: scheduler.retrievability })).toEqual(["débil", "fuerte", "nueva"]);
    // Con retraso, lo que no cabe es lo que mejor se recuerda.
    expect(ids({ limit: 1, retrievability: scheduler.retrievability })).toEqual(["débil"]);
    // Lo fallado hace menos de un día no pasa por bien recordado: va antes que lo asentado.
    const yesterday = new Date("2026-12-06T14:00:00.000Z");
    const failed = scheduler.review(newSchedulingState(yesterday), "again", yesterday);
    expect(new Date(failed.due).getTime()).toBeLessThan(now.getTime());
    const lastWeek = new Date("2026-12-01T09:00:00.000Z");
    const settled = { ...scheduler.review(newSchedulingState(lastWeek), "easy", lastWeek), due: failed.due };
    expect(scheduler.retrievability(failed, now)).toBeLessThan(scheduler.retrievability(settled, now));
    expect(scheduler.retrievability(failed, now)).toBeLessThan(1);
    expect(scheduler.retrievability(failed, yesterday)).toBe(1);
    expect(scheduler.retrievability(newSchedulingState(now), now)).toBe(0);
    const backlog = [{ idea: idea("asentada"), state: settled }, { idea: idea("fallada ayer"), state: failed }];
    expect(buildSession(backlog, now, { limit: 1, retrievability: scheduler.retrievability })[0]?.idea.id).toBe("fallada ayer");
    // Cada entrada cuenta, aunque dos sean el mismo objeto.
    const twice = [items[0]!, items[0]!];
    expect(buildSession(twice, now, { retrievability: scheduler.retrievability })).toHaveLength(2);
    expect(buildSession(twice, now)).toHaveLength(2);
  });
});

describe("racha tolerante", () => {
  const timeZone = "Europe/Madrid";
  /** `n` repasos a las 9:00 UTC del día `d` de un mes de 2026 (por defecto, diciembre). */
  const day = (d: number, n = 5, month = 12) =>
    Array.from({ length: n }, () => ({ reviewedAt: new Date(Date.UTC(2026, month - 1, d, 9)).toISOString() }));

  it("un repaso basta y hoy cuenta desde el primero", () => {
    expect(streak([...day(5), ...day(6)], now, { timeZone })).toEqual({
      days: 2,
      todayDone: false,
      remainingToday: 1,
      freezes: 0,
    });
    expect(streak([...day(5, 1), ...day(6, 1), ...day(7, 1)], now, { timeZone })).toEqual({
      days: 3,
      todayDone: true,
      remainingToday: 0,
      freezes: 0,
    });
    expect(streak([], now, { timeZone })).toEqual({ days: 0, todayDone: false, remainingToday: 1, freezes: 0 });
    // Quien use el planificador puede pedir más repasos por día.
    expect(streak([...day(6, 2)], now, { timeZone, minReviews: 2 }).days).toBe(1);
    expect(streak([...day(6, 2)], now, { timeZone, minReviews: 3 }).days).toBe(0);
    expect(streak([...day(7, 3)], now, { timeZone, minReviews: 5 })).toMatchObject({ todayDone: false, remainingToday: 2 });
    // Un repaso fechado después de ahora no cuenta, aunque caiga en el día de hoy.
    const soon = { reviewedAt: new Date(now.getTime() + 1000).toISOString() };
    expect(streak([...day(6), soon], now, { timeZone })).toMatchObject({ days: 1, todayDone: false, remainingToday: 1 });
  });

  it("un día sin repasar rompe la racha si no hay protección", () => {
    expect(streak([...day(4), ...day(5)], now, { timeZone }).days).toBe(0);
    // Con un mínimo mayor, un día con menos repasos de los que bastan cuenta como perdido.
    expect(streak([...day(4), ...day(5, 4), ...day(6)], now, { timeZone, minReviews: 5 }).days).toBe(1);
    expect(streak([...day(4), ...day(5, 4), ...day(6)], now, { timeZone }).days).toBe(3);
  });

  it("siete días activos dan una protección que cubre un día perdido, pero no dos", () => {
    // Activos del 23 al 29 de noviembre, 30 perdido, activos del 1 al 6 de diciembre.
    const week = [23, 24, 25, 26, 27, 28, 29].flatMap((d) => day(d, 5, 11));
    const rest = [1, 2, 3, 4, 5, 6].flatMap((d) => day(d));
    expect(streak([...week, ...rest], now, { timeZone })).toMatchObject({ days: 13, freezes: 0 });
    // Con el 30 y el 1 perdidos la protección no alcanza: la racha empieza de nuevo el 2.
    expect(streak([...week, ...rest.slice(5)], now, { timeZone }).days).toBe(5);
    // La protección cubre ayer, y hoy sigue pendiente.
    expect(streak(week, new Date("2026-12-01T09:00:00.000Z"), { timeZone })).toMatchObject({ days: 7, freezes: 0, todayDone: false });
    expect(streak(week, new Date("2026-11-30T09:00:00.000Z"), { timeZone })).toMatchObject({ days: 7, freezes: 1 });
    // La protección se gana el mismo día en que se completa el séptimo, no a medianoche.
    expect(streak(week, new Date("2026-11-29T12:00:00.000Z"), { timeZone })).toEqual({
      days: 7,
      todayDone: true,
      remainingToday: 0,
      freezes: 1,
    });
  });

  it("el día lo decide la zona horaria de la persona, también con cambio de hora", () => {
    // 23:30 UTC del día 6 es ya el día 7 en Madrid.
    const late = Array.from({ length: 5 }, () => ({ reviewedAt: "2026-12-06T23:30:00.000Z" }));
    expect(streak(late, now, { timeZone }).todayDone).toBe(true);
    expect(streak(late, now, { timeZone: "UTC" })).toMatchObject({ days: 1, todayDone: false });
    // El 25 de octubre de 2026 Madrid tiene 25 horas: los días siguen siendo consecutivos.
    const october = [24, 25, 26].flatMap((d) => day(d, 5, 10));
    expect(streak(october, new Date("2026-10-27T09:00:00.000Z"), { timeZone }).days).toBe(3);
    // Ese día de 25 horas va de las 22:00 UTC del 24 a las 23:00 UTC del 25: sus dos extremos son el mismo día.
    const longDay = [
      ...Array.from({ length: 3 }, () => ({ reviewedAt: "2026-10-24T22:30:00.000Z" })),
      ...Array.from({ length: 2 }, () => ({ reviewedAt: "2026-10-25T22:30:00.000Z" })),
    ];
    expect(streak(longDay, new Date("2026-10-25T22:45:00.000Z"), { timeZone, minReviews: 5 })).toMatchObject({ days: 1, todayDone: true });
    expect(streak(longDay, new Date("2026-10-25T22:45:00.000Z"), { timeZone: "UTC", minReviews: 5 }).todayDone).toBe(false);
    // El 29 de marzo empieza el horario de verano: a las 22:10 UTC en Madrid ya es día 30 (con UTC+1 fijo sería 29).
    const spring = Array.from({ length: 5 }, () => ({ reviewedAt: "2026-03-29T22:10:00.000Z" }));
    expect(streak(spring, new Date("2026-03-30T10:00:00.000Z"), { timeZone }).todayDone).toBe(true);
    expect(streak(spring, new Date("2026-03-30T10:00:00.000Z"), { timeZone: "Etc/GMT-1" }).todayDone).toBe(false);
    expect(() => streak([], now, { timeZone: "Marte/Olimpo" })).toThrow(RangeError);
    // Desde JavaScript se puede llamar sin zona: es un error, no la zona del equipo que calcula.
    for (const options of [{}, { timeZone: "" }, { timeZone: undefined }]) {
      expect(() => streak([], now, options as { timeZone: string })).toThrow(/zona horaria/);
    }
    // Un repaso con fecha futura no cuenta.
    expect(streak([...day(6), ...day(8)], now, { timeZone }).days).toBe(1);
  });
});

describe("zonas horarias y primer repaso al día siguiente", () => {
  it("valida zonas horarias IANA y rechaza desplazamientos fijos", () => {
    expect(["Europe/Madrid", "America/Mexico_City", "UTC", "Etc/GMT-1", "Asia/Kolkata"].every(isValidTimeZone)).toBe(true);
    expect(["", "   ", " Europe/Madrid", "+02:00", "-05:00", "Marte/Olimpo", "UTC+2"].some(isValidTimeZone)).toBe(false);
  });

  it("calcula el inicio del día siguiente en zonas distintas de UTC y con cambios de hora", () => {
    // 15:00 UTC del 7 dic son las 16:00 en Madrid → siguiente día: 8 dic 00:00 CET = 7 dic 23:00 UTC.
    expect(startOfNextCalendarDay(new Date("2026-12-07T15:00:00.000Z"), "Europe/Madrid").toISOString()).toBe(
      "2026-12-07T23:00:00.000Z",
    );
    // 23:30 UTC del 7 dic es ya el 8 dic en Madrid → siguiente día: 9 dic 00:00 CET = 8 dic 23:00 UTC.
    expect(startOfNextCalendarDay(new Date("2026-12-07T23:30:00.000Z"), "Europe/Madrid").toISOString()).toBe(
      "2026-12-08T23:00:00.000Z",
    );
    // En Ciudad de México (UTC-6), 22:00 UTC del 7 dic son las 16:00 → siguiente día: 8 dic 06:00 UTC.
    expect(startOfNextCalendarDay(new Date("2026-12-07T22:00:00.000Z"), "America/Mexico_City").toISOString()).toBe(
      "2026-12-08T06:00:00.000Z",
    );
    // Cambio de hora de primavera en Madrid (29 mar 2026, 23 h): 30 mar 00:00 CEST = 29 mar 22:00 UTC.
    expect(startOfNextCalendarDay(new Date("2026-03-29T10:00:00.000Z"), "Europe/Madrid").toISOString()).toBe(
      "2026-03-29T22:00:00.000Z",
    );
    // Cambio de hora de otoño en Madrid (25 oct 2026, 25 h): 26 oct 00:00 CET = 25 oct 23:00 UTC.
    expect(startOfNextCalendarDay(new Date("2026-10-25T10:00:00.000Z"), "Europe/Madrid").toISOString()).toBe(
      "2026-10-25T23:00:00.000Z",
    );
    // La Habana adelanta el reloj justo a medianoche (8 mar 2026 00:00 → 01:00 = 05:00 UTC).
    expect(startOfNextCalendarDay(new Date("2026-03-07T20:00:00.000Z"), "America/Havana").toISOString()).toBe(
      "2026-03-08T05:00:00.000Z",
    );
    // America/Goose_Bay atrasa el reloj a las 00:01 del 1 nov 2009 (00:00–00:01 ADT → 23:01 AST del 31 oct):
    // debe devolver la primera medianoche (03:00 UTC), no la segunda (04:00 UTC).
    expect(startOfNextCalendarDay(new Date("2009-10-31T14:00:00.000Z"), "America/Goose_Bay").toISOString()).toBe(
      "2009-11-01T03:00:00.000Z",
    );
    // Ya dentro de esa ventana de 1 minuto (00:00:30 ADT = 1 nov), el día siguiente es el 2 nov a las 04:00 UTC (AST).
    expect(startOfNextCalendarDay(new Date("2009-11-01T03:00:30.000Z"), "America/Goose_Bay").toISOString()).toBe(
      "2009-11-02T04:00:00.000Z",
    );
    // Tras el atraso horario (03:30 UTC = 31 oct 23:30 AST), el día siguiente llega a las 04:00 UTC.
    expect(startOfNextCalendarDay(new Date("2009-11-01T03:30:00.000Z"), "America/Goose_Bay").toISOString()).toBe(
      "2009-11-01T04:00:00.000Z",
    );
    // São Paulo atrasa el reloj justo a medianoche (17 feb 2019 00:00 → 16 feb 23:00 = 02:00 UTC; el 17 empieza a las 03:00 UTC).
    expect(startOfNextCalendarDay(new Date("2019-02-16T15:00:00.000Z"), "America/Sao_Paulo").toISOString()).toBe(
      "2019-02-17T03:00:00.000Z",
    );
    // Apia saltó el 30 dic 2011 entero: del 29 dic 23:59:59 pasó al 31 dic 00:00:00 (2011-12-30T10:00:00Z).
    expect(startOfNextCalendarDay(new Date("2011-12-29T12:00:00.000Z"), "Pacific/Apia").toISOString()).toBe(
      "2011-12-30T10:00:00.000Z",
    );
    // Sin zona horaria configurada, espera 24 horas completas desde la creación.
    expect(firstReviewAt(new Date("2026-12-07T15:00:00.000Z"), null).toISOString()).toBe("2026-12-08T15:00:00.000Z");
    expect(firstReviewAt(new Date("2026-12-07T15:00:00.000Z"), "Europe/Madrid").toISOString()).toBe(
      "2026-12-07T23:00:00.000Z",
    );
  });
});

describe("situación de idea, puente, retención y actividad diaria", () => {
  const multi = (id: string, forms: Idea["cards"][number]["form"][]): Idea => ({
    ...idea(id),
    cards: forms.map((form, i) => ({ id: `${id}-${i}`, form, prompt: `${id} ${form}`, media: [] })),
  });

  it("buildSession solo incluye ideas activas", () => {
    const items = [
      { idea: idea("bandeja"), state: newSchedulingState(now), status: "inbox" as const },
      { idea: idea("archivada"), state: newSchedulingState(now), status: "archived" as const },
      { idea: idea("activa"), state: newSchedulingState(now), status: "active" as const },
    ];
    expect(buildSession(items, now).map((i) => i.idea.id)).toEqual(["activa"]);
  });

  it("pickBridge exige evidencia de acierto en recall y estar vencida, y planSession la reserva fuera de items", () => {
    const settled = (stability: number, reps: number, due = now.toISOString()) => ({
      ...newSchedulingState(now),
      due,
      phase: "review" as const,
      stability,
      reps,
    });
    const tomorrow = new Date(now.getTime() + 86_400_000).toISOString();
    const candidates = [
      { idea: multi("nueva", ["recall", "explain"]), state: newSchedulingState(now), status: "active" as const },
      { idea: multi("solo-recordar", ["recall"]), state: settled(50, 5), status: "active" as const },
      { idea: multi("sin-acierto-recall", ["recall", "explain"]), state: settled(90, 5), status: "active" as const },
      { idea: multi("no-vencida", ["recall", "explain"]), state: settled(95, 5, tomorrow), status: "active" as const },
      { idea: multi("media", ["recall", "explain"]), state: settled(10, 2), status: "active" as const },
      { idea: multi("fuerte", ["apply", "recall", "explain"]), state: settled(30, 1), status: "active" as const },
    ];
    const recalledIds = recalledIdeaIds(
      [
        // sin-acierto-recall solo acertó en explain y falló en recall: no cuenta como evidencia en recall.
        { ideaId: "sin-acierto-recall", form: "explain", grade: "easy", reviewedAt: "2026-11-01T09:00:00.000Z" },
        { ideaId: "sin-acierto-recall", form: "recall", grade: "again", reviewedAt: "2026-11-02T09:00:00.000Z" },
        { ideaId: "solo-recordar", form: "recall", grade: "good", reviewedAt: "2026-11-01T09:00:00.000Z" },
        { ideaId: "no-vencida", form: "recall", grade: "good", reviewedAt: "2026-11-01T09:00:00.000Z" },
        { ideaId: "media", form: "recall", grade: "good", reviewedAt: "2026-11-01T09:00:00.000Z" },
        { ideaId: "fuerte", form: "recall", grade: "easy", reviewedAt: "2026-11-01T09:00:00.000Z" },
      ],
      now,
    );
    expect(pickBridge(candidates, "deep", { now, recalledIds })).toBeUndefined();
    expect(pickBridge([], "light", { now, recalledIds })).toBeUndefined();
    const picked = pickBridge(candidates, "light", { now, recalledIds });
    expect(picked?.item.idea.id).toBe("fuerte");
    expect(picked?.card.form).toBe("explain");
    // Si la idea tiene formas elaboradas (`explain`, `connect`, `tell`), la puente las prefiere antes que `apply`.
    const next = pickBridge(
      [{ idea: multi("fuerte", ["apply", "recall", "explain", "connect"]), state: settled(30, 2) }],
      "light",
      { now, recalledIds },
    );
    expect(next?.card.form).toBe("connect");
    // Si solo tiene `recall` y `apply`, la puente recurre a `apply`.
    const applyFallback = pickBridge(
      [{ idea: multi("fuerte", ["recall", "apply"]), state: settled(30, 1) }],
      "light",
      { now, recalledIds },
    );
    expect(applyFallback?.card.form).toBe("apply");
    // Una candidata con forma elaborada (`explain`) tiene prioridad sobre otra más estable que solo tenga `apply`.
    const writtenOverApply = pickBridge(
      [
        { idea: multi("fuerte", ["recall", "apply"]), state: settled(80, 5) },
        { idea: multi("media", ["recall", "explain"]), state: settled(10, 2) },
      ],
      "light",
      { now, recalledIds },
    );
    expect(writtenOverApply?.item.idea.id).toBe("media");
    expect(writtenOverApply?.card.form).toBe("explain");

    // En planSession (ligero), la idea puente se reserva fuera de items y no se pregunta dos veces.
    const planned = planSession(candidates, now, { pace: "light", sessionSize: 15, recalledIds });
    expect(planned.bridge?.entry.idea.id).toBe("fuerte");
    expect(planned.bridge?.card.form).toBe("explain");
    expect(planned.items.some((i) => i.entry.idea.id === "fuerte")).toBe(false);
    expect(planned.items.every((i) => i.card.form === "recall")).toBe(true);

    // Si solo queda esa idea vencida (p. ej. tras saltar la puente), entra en items en la siguiente sesión
    // rotando entre sus tarjetas ligeras (`recall` y `apply`).
    const alone = planSession(
      [{ idea: multi("fuerte", ["apply", "recall", "explain"]), state: settled(30, 1), status: "active" as const }],
      now,
      { pace: "light", sessionSize: 15, recalledIds },
    );
    expect(alone.bridge).toBeUndefined();
    expect(alone.items.map((i) => i.entry.idea.id)).toEqual(["fuerte"]);
    expect(alone.items[0]?.card.form).toBe("apply");
  });

  it("la tarjeta puente no atrapa una idea vencida dos sesiones seguidas al saltarla", () => {
    const scheduler = createScheduler({ fuzz: false });
    const t0 = new Date("2026-11-01T09:00:00.000Z");
    // Cuatro ideas asentadas (tres con tarjeta profunda y una solo de recordar) vencen tras el último repaso.
    const items = [
      { idea: multi("a", ["recall", "explain"]), state: scheduler.review(newSchedulingState(t0), "easy", t0), status: "active" as const },
      { idea: multi("b", ["recall", "apply"]), state: scheduler.review(newSchedulingState(t0), "easy", t0), status: "active" as const },
      { idea: multi("c", ["recall", "connect"]), state: scheduler.review(newSchedulingState(t0), "easy", t0), status: "active" as const },
      { idea: multi("d", ["recall"]), state: scheduler.review(newSchedulingState(t0), "easy", t0), status: "active" as const },
    ];
    // Damos estabilidades distintas para que a sea la candidata preferida si siguiera siendo elegible.
    items[0]!.state = { ...items[0]!.state, stability: 40, due: "2026-12-01T09:00:00.000Z" };
    items[1]!.state = { ...items[1]!.state, stability: 30, due: "2026-12-01T09:00:00.000Z" };
    items[2]!.state = { ...items[2]!.state, stability: 20, due: "2026-12-01T09:00:00.000Z" };
    items[3]!.state = { ...items[3]!.state, stability: 10, due: "2026-12-01T09:00:00.000Z" };

    const reviews: { ideaId: string; form: "recall"; grade: "easy" | "good"; reviewedAt: string }[] = items.map((x) => ({
      ideaId: x.idea.id,
      form: "recall",
      grade: "easy",
      reviewedAt: t0.toISOString(),
    }));

    // Sesión 1 (1 dic 10:00Z): todas vencieron después de t0; a sale reservada como puente y b,c,d van en items.
    const s1Time = new Date("2026-12-01T10:00:00.000Z");
    const s1 = planSession(items, s1Time, {
      pace: "light",
      sessionSize: 15,
      retrievability: scheduler.retrievability,
      recalledIds: recalledIdeaIds(reviews, s1Time),
      lastReviewedAt: lastReviewedAt(reviews, s1Time) ?? null,
    });
    expect(s1.bridge?.entry.idea.id).toBe("a");
    expect(s1.items.map((x) => x.entry.idea.id).sort()).toEqual(["b", "c", "d"]);

    // La persona repasa items (b, c, d) a las 10:01Z y SALTA la puente a.
    // Además, al día siguiente vencen otras tres ideas (e, f, g) más nuevas.
    const reviewAt = new Date("2026-12-01T10:01:00.000Z");
    for (const item of s1.items) {
      const target = items.find((x) => x.idea.id === item.entry.idea.id)!;
      target.state = scheduler.review(target.state, "good", reviewAt);
      reviews.push({ ideaId: target.idea.id, form: "recall", grade: "good", reviewedAt: reviewAt.toISOString() });
    }
    const extraDue = ["e", "f", "g"].map((id, idx) => {
      const st = scheduler.review(newSchedulingState(t0), "easy", t0);
      reviews.push({ ideaId: id, form: "recall", grade: "easy", reviewedAt: t0.toISOString() });
      return {
        idea: multi(id, ["recall", "explain"]),
        state: { ...st, stability: 25 - idx, due: "2026-12-02T08:00:00.000Z" },
        status: "active" as const,
      };
    });
    items.push(...extraDue);

    // Sesión 2 (2 dic 10:00Z): hay 4 vencidas (a, e, f, g). Aunque a tiene mayor estabilidad (40 > 25),
    // venció ANTES del último repaso (1 dic 10:01Z), así que NO puede volver a reservarse como puente:
    // entra en items en forma recall, y e (vencida el 2 dic 08:00Z) pasa a ser la puente.
    let prevBridgeId: string | undefined = s1.bridge?.entry.idea.id;
    for (let day = 2; day <= 6; day += 1) {
      const at = new Date(Date.UTC(2026, 11, day, 10, 0, 0));
      // Forzamos que haya al menos tres ideas vencidas cada día (incluida cualquier puente saltada del día previo).
      const newFresh = {
        idea: multi(`n${day}`, ["recall", "explain"]),
        state: { ...scheduler.review(newSchedulingState(t0), "easy", t0), stability: 15 + day, due: new Date(at.getTime() - 3600_000).toISOString() },
        status: "active" as const,
      };
      reviews.push({ ideaId: newFresh.idea.id, form: "recall", grade: "easy", reviewedAt: t0.toISOString() });
      items.push(newFresh);

      const session = planSession(items, at, {
        pace: "light",
        sessionSize: 15,
        retrievability: scheduler.retrievability,
        recalledIds: recalledIdeaIds(reviews, at),
        lastReviewedAt: lastReviewedAt(reviews, at) ?? null,
      });
      if (prevBridgeId) {
        // La puente saltada la sesión anterior entra ahora en items en forma recall y nunca repite como puente.
        expect(session.bridge?.entry.idea.id).not.toBe(prevBridgeId);
        const recovered = session.items.find((x) => x.entry.idea.id === prevBridgeId);
        expect(recovered).toBeDefined();
        expect(recovered?.card.form).toBe("recall");
      }
      prevBridgeId = session.bridge?.entry.idea.id;
      const doneAt = new Date(at.getTime() + 60_000);
      for (const it of session.items) {
        const target = items.find((x) => x.idea.id === it.entry.idea.id)!;
        target.state = scheduler.review(target.state, "good", doneAt);
        reviews.push({ ideaId: target.idea.id, form: "recall", grade: "good", reviewedAt: doneAt.toISOString() });
      }
    }
  });

  it("simulación larga (300 ideas, 10 nuevas/día, sesión de 15 saltando siempre la puente): el retraso máximo no crece por la puente", () => {
    const runSimulation = (withBridge: boolean) => {
      const scheduler = createScheduler({ fuzz: false });
      const start = new Date("2026-01-01T09:00:00.000Z");
      const DAY_MS = 86_400_000;
      const entries = Array.from({ length: 300 }, (_, i) => ({
        idea: multi(`i${i}`, i % 2 === 0 ? ["recall", "explain"] : ["recall"]),
        state: newSchedulingState(start),
        status: "active" as const,
      }));
      const reviews: { ideaId: string; form: "recall"; grade: "good"; reviewedAt: string }[] = [];
      let maxOverdueDays = 0;
      let maxConsecutiveBridge = 0;
      let lastBridgeId: string | undefined;
      let consecutiveBridge = 0;
      let bridgeOffers = 0;

      for (let day = 0; day < 120; day += 1) {
        const at = new Date(start.getTime() + day * DAY_MS);
        for (const e of entries) {
          if (e.state.phase !== "new") {
            const overdueDays = (at.getTime() - new Date(e.state.due).getTime()) / DAY_MS;
            if (overdueDays > maxOverdueDays) maxOverdueDays = overdueDays;
          }
        }
        const session = planSession(entries, at, {
          pace: "light",
          sessionSize: 15,
          newLimit: 10,
          retrievability: scheduler.retrievability,
          ...(withBridge
            ? {
                recalledIds: recalledIdeaIds(reviews, at),
                lastReviewedAt: lastReviewedAt(reviews, at) ?? null,
              }
            : {}),
        });
        if (session.bridge) {
          bridgeOffers += 1;
          if (session.bridge.entry.idea.id === lastBridgeId) {
            consecutiveBridge += 1;
          } else {
            lastBridgeId = session.bridge.entry.idea.id;
            consecutiveBridge = 1;
          }
          if (consecutiveBridge > maxConsecutiveBridge) maxConsecutiveBridge = consecutiveBridge;
        } else {
          lastBridgeId = undefined;
          consecutiveBridge = 0;
        }
        // La persona repasa todos los `items` y SIEMPRE salta `bridge`.
        for (let k = 0; k < session.items.length; k += 1) {
          const item = session.items[k]!;
          const reviewAt = new Date(at.getTime() + (k + 1) * 1000);
          const target = entries.find((e) => e.idea.id === item.entry.idea.id)!;
          target.state = scheduler.review(target.state, "good", reviewAt);
          reviews.push({ ideaId: target.idea.id, form: "recall", grade: "good", reviewedAt: reviewAt.toISOString() });
        }
      }
      return { maxOverdueDays, maxConsecutiveBridge, bridgeOffers };
    };

    const withBridge = runSimulation(true);
    const withoutBridge = runSimulation(false);
    expect(withBridge.bridgeOffers).toBeGreaterThan(0);
    // Ninguna idea sale reservada como puente dos sesiones seguidas.
    expect(withBridge.maxConsecutiveBridge).toBe(1);
    // El retraso máximo no se dispara por la puente (antes llegaba a 49 días frente a pocos días sin puente).
    expect(withBridge.maxOverdueDays).toBeLessThanOrEqual(withoutBridge.maxOverdueDays + 2);
  });

  it("planSession aplica min(limit, sessionSize) en ligero y tope por defecto y máximo en profundo", () => {
    const scheduler = createScheduler({ fuzz: false });
    const past = new Date("2026-11-01T09:00:00.000Z");
    const dueState = scheduler.review(newSchedulingState(past), "good", past);
    const many = Array.from({ length: 120 }, (_, i) => ({
      idea: idea(`d${i}`, `t${i % 5}`),
      state: dueState,
      status: "active" as const,
    }));
    expect(DEFAULT_NEW_LIMIT).toBe(10);
    expect(DEEP_SESSION_DEFAULT_LIMIT).toBe(50);
    expect(MAX_SESSION_LIMIT).toBe(100);
    // Ligero: el menor entre limit y sessionSize.
    expect(planSession(many, now, { pace: "light", sessionSize: 5, limit: 20 }).items).toHaveLength(5);
    expect(planSession(many, now, { pace: "light", sessionSize: 15, limit: 3 }).items).toHaveLength(3);
    // Profundo: tope por defecto (50) y máximo (100), nunca devuelve las 120 de golpe.
    expect(planSession(many, now, { pace: "deep" }).items).toHaveLength(50);
    expect(planSession(many, now, { pace: "deep", limit: 80 }).items).toHaveLength(80);
    expect(planSession(many, now, { pace: "deep", limit: 205 }).items).toHaveLength(100);
  });

  it("calcula la retención solo sobre recuperaciones espaciadas (>= 1 día) en fase review y en o después del vencimiento", () => {
    expect(retention([], now)).toBeNull();
    const t = (iso: string) => iso;
    // Idea que aún solo está aprendiéndose: sin datos de retención.
    expect(retention([{ id: "1", ideaId: "a", grade: "good", reviewedAt: t("2026-12-06T09:00:00.000Z") }], now)).toBeNull();
    // Repasos en fase review hechos el mismo día o a menos de 24 h del anterior NO cuentan en retención.
    expect(
      retention(
        [
          { id: "q1", ideaId: "rapida", grade: "easy", reviewedAt: t("2026-12-01T09:00:00.000Z") },
          { id: "q2", ideaId: "rapida", grade: "good", reviewedAt: t("2026-12-01T09:01:00.000Z") },
          { id: "q3", ideaId: "rapida", grade: "again", reviewedAt: t("2026-12-02T09:00:59.000Z") }, // 23h59m59s después de q2
        ],
        now,
      ),
    ).toBeNull();
    // 24 h después de `easy` todavía NO ha vencido (vence en 7 días): NO cuenta para retención.
    expect(
      retention(
        [
          { id: "e1", ideaId: "temprana", grade: "easy", reviewedAt: t("2026-12-01T09:00:00.000Z") },
          { id: "e2", ideaId: "temprana", grade: "good", reviewedAt: t("2026-12-02T09:00:00.000Z") },
        ],
        now,
      ),
    ).toBeNull();
    // Exactamente en el vencimiento (>= 24 h y reviewedAt >= due) tras asentarse en review (again → good → good vence en 24 h): sí cuenta.
    expect(
      retention(
        [
          { id: "x1", ideaId: "exacta", grade: "again", reviewedAt: t("2026-12-01T09:00:00.000Z") },
          { id: "x2", ideaId: "exacta", grade: "good", reviewedAt: t("2026-12-01T09:05:00.000Z") },
          { id: "x3", ideaId: "exacta", grade: "good", reviewedAt: t("2026-12-01T09:15:00.000Z") },
          { id: "x4", ideaId: "exacta", grade: "good", reviewedAt: t("2026-12-02T09:15:00.000Z") },
        ],
        now,
      ),
    ).toBe(1);
    // Idea "constructor" y "__proto__" asentadas: easy pasa a review, luego un fallo y un acierto espaciados en o después del vencimiento.
    const reviews = [
      // Idea vieja sin ningún repaso en la ventana de 30 días: se salta sin afectar.
      { id: "old1", ideaId: "antigua", grade: "easy" as const, reviewedAt: t("2026-09-01T09:00:00.000Z") },
      { id: "old2", ideaId: "antigua", grade: "again" as const, reviewedAt: t("2026-09-10T09:00:00.000Z") },
      // Fuera de la ventana de 30 días: asienta la idea.
      { id: "r1", ideaId: "constructor", grade: "easy" as const, reviewedAt: t("2026-10-15T09:00:00.000Z") },
      // En últimos 30 días, en fase review, >1 día después y vencida → fallo (0/1), pasa a relearning.
      { id: "r2", ideaId: "constructor", grade: "again" as const, reviewedAt: t("2026-11-20T09:00:00.000Z") },
      // Reaprendizaje: NO cuenta en retención, devuelve a review.
      { id: "r3", ideaId: "constructor", grade: "good" as const, reviewedAt: t("2026-11-20T09:15:00.000Z") },
      // Repregunta 10 minutos después ya en review: <1 día y antes de due, NO cuenta.
      { id: "r3b", ideaId: "constructor", grade: "good" as const, reviewedAt: t("2026-11-20T09:25:00.000Z") },
      // Otra vez en review, 15 días después y vencida → acierto (1/2).
      { id: "r4", ideaId: "constructor", grade: "good" as const, reviewedAt: t("2026-12-05T09:00:00.000Z") },
      // En otra idea con id "__proto__": easy asienta, luego acierto espaciado y vencido en review (2/3).
      { id: "r5", ideaId: "__proto__", grade: "easy" as const, reviewedAt: t("2026-11-10T09:00:00.000Z") },
      { id: "r6", ideaId: "__proto__", grade: "hard" as const, reviewedAt: t("2026-12-01T09:00:00.000Z") },
      // Repaso futuro: ignorado.
      { id: "r7", ideaId: "__proto__", grade: "again" as const, reviewedAt: t("2026-12-09T09:00:00.000Z") },
    ];
    expect(retention(reviews, now)).toBeCloseTo(2 / 3);
  });

  it("la retención no se infla con repasos diarios adelantados de una idea que aún no vence", () => {
    const scheduler = createScheduler();
    // Idea A: asentada el 1 nov, vencida y fallada el 15 nov → retención real 0.
    const reviews: { id: string; ideaId: string; grade: "again" | "good" | "easy"; reviewedAt: string }[] = [
      { id: "a1", ideaId: "a", grade: "easy", reviewedAt: "2026-11-01T09:00:00.000Z" },
      { id: "a2", ideaId: "a", grade: "again", reviewedAt: "2026-11-15T09:00:00.000Z" },
    ];
    // Idea B: asentada en septiembre-octubre con vencimiento lejano (2027).
    let stB = scheduler.review(newSchedulingState(new Date("2026-08-01T09:00:00.000Z")), "easy", new Date("2026-08-01T09:00:00.000Z"));
    reviews.push({ id: "b1", ideaId: "b", grade: "easy", reviewedAt: "2026-08-01T09:00:00.000Z" });
    const b2At = new Date(stB.due);
    stB = scheduler.review(stB, "easy", b2At);
    reviews.push({ id: "b2", ideaId: "b", grade: "easy", reviewedAt: b2At.toISOString() });
    const b3At = new Date(stB.due);
    expect(b3At.getTime()).toBeLessThan(new Date("2026-11-16T09:00:00.000Z").getTime());
    stB = scheduler.review(stB, "easy", b3At);
    reviews.push({ id: "b3", ideaId: "b", grade: "easy", reviewedAt: b3At.toISOString() });
    // Comprobamos que el vencimiento de B está en 2027 (p. ej. marzo o posterior).
    expect(new Date(stB.due).getUTCFullYear()).toBeGreaterThanOrEqual(2027);

    // 20 repasos diarios de B durante noviembre/diciembre, todos MUY anteriores a su vencimiento.
    const startDaily = new Date("2026-11-16T09:00:00.000Z");
    for (let i = 0; i < 20; i += 1) {
      const at = new Date(startDaily.getTime() + i * 86_400_000);
      stB = scheduler.review(stB, "good", at);
      reviews.push({ id: `b-early-${i}`, ideaId: "b", grade: "good", reviewedAt: at.toISOString() });
    }
    const evalAt = new Date("2026-12-07T09:00:00.000Z");
    // Sin el arreglo subía a 20/21 (~0,95); exigiendo vencimiento sigue siendo 0.
    expect(retention(reviews, evalAt)).toBe(0);

    // Cuando finalmente se repasa B en su vencimiento, ese repaso sí cuenta.
    const dueB = new Date(stB.due);
    reviews.push({ id: "b-due", ideaId: "b", grade: "good", reviewedAt: dueB.toISOString() });
    expect(retention(reviews, dueB)).toBe(1);
  });

  it("calcula los repasos por día en el calendario de la persona y estima los minutos", () => {
    // 23:30 UTC del 6 dic ya es 7 dic en Madrid.
    const byDay = reviewsByDay(
      [
        { reviewedAt: "2026-12-06T23:30:00.000Z" },
        { reviewedAt: "2026-12-07T08:00:00.000Z" },
        { reviewedAt: "2026-12-07T10:00:00.000Z" }, // futuro respecto a now (09:00Z)
      ],
      now,
      { timeZone: "Europe/Madrid", days: 90 },
    );
    expect(byDay).toHaveLength(90);
    expect(byDay.at(-1)).toEqual({ date: "2026-12-07", reviews: 2 });
    expect(byDay.at(-2)).toEqual({ date: "2026-12-06", reviews: 0 });
    expect(estimateLightMinutes(0)).toBe(0);
    expect(estimateLightMinutes(1)).toBe(1);
    expect(estimateLightMinutes(15)).toBe(5);
  });
});

describe("resumen para las medidas", () => {
  const state = (phase: "new" | "learning" | "review" | "relearning", due: string) => ({ ...newSchedulingState(now), phase, due });
  const items = [
    { idea: idea("a", "caché"), state: state("review", "2026-12-06T10:00:00.000Z"), status: "active" as const },
    { idea: idea("b", "caché"), state: state("relearning", "2026-12-07T09:30:00.000Z"), status: "active" as const },
    { idea: idea("c", "caché"), state: state("new", "2026-12-07T06:00:00.000Z"), status: "active" as const },
    // 23:30 UTC del 8 dic ya es 9 dic en Madrid.
    { idea: { ...idea("d"), topics: [] }, state: state("review", "2026-12-08T23:30:00.000Z"), status: "active" as const },
    { idea: { ...idea("e"), topics: ["isa", "caché"] }, state: state("review", "2027-03-01T10:00:00.000Z"), status: "active" as const },
    { idea: idea("f", "caché"), state: state("review", "2026-12-07T08:00:00.000Z"), status: "archived" as const },
  ];

  it("cuenta cada idea activa una vez, en su primer tema", () => {
    const recall: Record<string, number> = { "2026-12-06T10:00:00.000Z": 0.8, "2026-12-07T09:30:00.000Z": 0.6 };
    const topics = summarizeTopics(items, now, { retrievability: (s) => recall[s.due] ?? 1 });
    expect(topics.map((t) => t.topic)).toEqual(["caché", null, "isa"]);
    expect(topics[0]).toEqual({ notebookId: "n1", topic: "caché", new: 1, learning: 1, settled: 1, due: 1, recall: expect.closeTo(0.7) });
    expect(summarizeTopics([items[2]!], now, { retrievability: () => 1 })[0]!.recall).toBeNull();
  });

  it("reparte lo programado por días del calendario, con lo atrasado en hoy y sin las nuevas", () => {
    const days = dueByDay(items, now, { timeZone: "Europe/Madrid" });
    expect(days).toHaveLength(14);
    expect(days.slice(0, 3)).toEqual([
      { date: "2026-12-07", ideas: 2 },
      { date: "2026-12-08", ideas: 0 },
      { date: "2026-12-09", ideas: 1 },
    ]);
    expect(days.reduce((n, d) => n + d.ideas, 0)).toBe(3);
  });

  it("señala las ideas falladas en varios días, no las repetidas en una sesión", () => {
    const fail = (ideaId: string, reviewedAt: string) => ({ ideaId, grade: "again" as const, reviewedAt });
    const reviews = [
      ...["2026-12-01", "2026-12-03", "2026-12-06"].map((d) => fail("a", `${d}T09:00:00.000Z`)),
      ...["09:00", "09:05", "09:10", "09:15"].map((h) => fail("b", `2026-12-06T${h}:00.000Z`)),
      // Archivada, y con un fallo el día anterior a la ventana de 90 días.
      ...["2026-12-01", "2026-12-03", "2026-12-06"].map((d) => fail("f", `${d}T09:00:00.000Z`)),
      ...["2026-09-08", "2026-12-03", "2026-12-06"].map((d) => fail("d", `${d}T09:00:00.000Z`)),
    ];
    expect(hardestIdeas(items, reviews, now, { timeZone: "Europe/Madrid" })).toEqual([{ ideaId: "a", notebookId: "n1", title: "a", failedDays: 3 }]);
  });

  it("el punto de entrada client exporta utilidades puras sin importar ts-fsrs ni fsrs.js en tiempo de ejecución", () => {
    expect(clientEntry.DAILY_BUDGET_PRESETS).toHaveLength(3);
    expect(clientEntry.estimateLightMinutes(15)).toBe(5);
    expect(clientEntry.newLimitForSession(30)).toBe(20);
    expect(clientEntry.isValidTimeZone("Europe/Madrid")).toBe(true);
    expect(clientEntry.formatCalendarDay(clientEntry.calendarDay("UTC")(new Date("2026-12-07T12:00:00.000Z")))).toBe("2026-12-07");
    const q = clientEntry.createQueue(["a", "b"]);
    expect(clientEntry.currentIdeaId(q)).toBe("a");
    expect(clientEntry.isFinished(q)).toBe(false);
    const next = clientEntry.answerCurrent(q, "a", "good");
    expect(clientEntry.currentIdeaId(next.queue)).toBe("b");
    expect(clientEntry.reconcileQueue(next.queue, () => "archived").removed).toEqual([{ ideaId: "b", reason: "archived" }]);
    expect(clientEntry.calibration([])).toBeNull();
    expect(clientEntry.streak([], now, { timeZone: "UTC" }).days).toBe(0);
    expect(clientEntry.hardestIdeas([], [], now, { timeZone: "UTC" })).toEqual([]);

    const here = dirname(fileURLToPath(import.meta.url));
    const distDir = join(here, "..", "dist");
    const distEntry = join(distDir, "client.js");
    if (existsSync(distEntry)) {
      const entryCode = readFileSync(distEntry, "utf8");
      expect(entryCode).not.toMatch(/ts-fsrs|fsrs\.js|@mnemia\/format/);
      for (const m of entryCode.matchAll(/from\s+["'](\.\/[^"']+)["']/g)) {
        const chunkCode = readFileSync(join(distDir, m[1]!), "utf8");
        expect(chunkCode).not.toMatch(/ts-fsrs|fsrs\.js|@mnemia\/format/);
      }
    }
  });

  it("la caché de time.ts mantiene coherencia en cambios de hora, fechas antiguas y expulsión por límite", () => {
    const madridDay = clientEntry.calendarDay("Europe/Madrid");
    const havanaDay = clientEntry.calendarDay("America/Havana");
    const gooseDay = clientEntry.calendarDay("America/Goose_Bay");
    const kiritimatiDay = clientEntry.calendarDay("Pacific/Kiritimati");

    // Cambios de hora en primavera y otoño, más fechas previas a 1970 y UTC+14.
    const cases: [() => string, string][] = [
      [() => clientEntry.formatCalendarDay(madridDay(new Date("2026-03-29T00:59:59.000Z"))), "2026-03-29"],
      [() => clientEntry.formatCalendarDay(madridDay(new Date("2026-03-29T21:59:59.000Z"))), "2026-03-29"],
      [() => clientEntry.formatCalendarDay(madridDay(new Date("2026-03-29T22:00:00.000Z"))), "2026-03-30"],
      [() => clientEntry.formatCalendarDay(madridDay(new Date("2026-10-25T22:59:59.000Z"))), "2026-10-25"],
      [() => clientEntry.formatCalendarDay(madridDay(new Date("2026-10-25T23:00:00.000Z"))), "2026-10-26"],
      [() => clientEntry.formatCalendarDay(havanaDay(new Date("2026-03-08T04:59:59.000Z"))), "2026-03-07"],
      [() => clientEntry.formatCalendarDay(havanaDay(new Date("2026-03-08T05:00:00.000Z"))), "2026-03-08"],
      [() => clientEntry.formatCalendarDay(gooseDay(new Date("2009-11-01T03:00:30.000Z"))), "2009-11-01"],
      [() => clientEntry.formatCalendarDay(gooseDay(new Date("2009-11-01T03:01:30.000Z"))), "2009-10-31"],
      [() => clientEntry.formatCalendarDay(kiritimatiDay(new Date("2026-12-07T10:00:00.000Z"))), "2026-12-08"],
      [() => clientEntry.formatCalendarDay(madridDay(new Date("1969-12-31T22:59:59.000Z"))), "1969-12-31"],
      [() => clientEntry.formatCalendarDay(madridDay(new Date("1969-12-31T23:00:00.000Z"))), "1970-01-01"],
    ];
    for (const [fn, expected] of cases) {
      expect(fn()).toBe(expected);
      expect(fn()).toBe(expected);
    }

    // Llenar la caché por encima de 128 zonas no rompe la validación ni el cálculo.
    for (let i = 0; i < 150; i += 1) {
      expect(clientEntry.isValidTimeZone(`Invalid/Zone_${i}`)).toBe(false);
    }
    expect(clientEntry.isValidTimeZone("Europe/Madrid")).toBe(true);
    expect(startOfNextCalendarDay(new Date("2026-03-29T10:00:00.000Z"), "Europe/Madrid").toISOString()).toBe(
      "2026-03-29T22:00:00.000Z",
    );
    expect(startOfNextCalendarDay(new Date("2009-10-31T14:00:00.000Z"), "America/Goose_Bay").toISOString()).toBe(
      "2009-11-01T03:00:00.000Z",
    );
  });
});
