import { describe, expect, it } from "vitest";
import type { Idea } from "@mnemia/format";
import {
  LIGHT_SESSION_SIZE,
  answerCurrent,
  buildSession,
  createQueue,
  createScheduler,
  currentIdeaId,
  isFinished,
  lightFeedback,
  newSchedulingState,
  remaining,
  streak,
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
  it("despliega la explicación tras Otra vez o Difícil y pide el porqué al segundo fallo", () => {
    expect(lightFeedback("good")).toEqual({ showExplanation: false, repeatInSession: false, askWhy: false });
    expect(lightFeedback("easy").showExplanation).toBe(false);
    expect(lightFeedback("hard")).toEqual({ showExplanation: true, repeatInSession: false, askWhy: false });
    expect(lightFeedback("again")).toEqual({ showExplanation: true, repeatInSession: true, askWhy: false });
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
    expect(second.feedback).toEqual({ showExplanation: true, repeatInSession: true, askWhy: true });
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

  it("cinco repasos bastan y hoy cuenta al llegar a cinco", () => {
    expect(streak([...day(5), ...day(6), ...day(7, 3)], now, { timeZone })).toEqual({
      days: 2,
      todayDone: false,
      remainingToday: 2,
      freezes: 0,
    });
    expect(streak([...day(5), ...day(6), ...day(7)], now, { timeZone })).toMatchObject({ days: 3, todayDone: true });
    expect(streak([], now, { timeZone })).toEqual({ days: 0, todayDone: false, remainingToday: 5, freezes: 0 });
    expect(streak([...day(6, 2)], now, { timeZone, minReviews: 2 }).days).toBe(1);
    // Un repaso fechado después de ahora no cuenta, aunque caiga en el día de hoy.
    const soon = { reviewedAt: new Date(now.getTime() + 1000).toISOString() };
    expect(streak([...day(7, 4), soon], now, { timeZone })).toMatchObject({ todayDone: false, remainingToday: 1 });
  });

  it("un día sin repasar rompe la racha si no hay protección", () => {
    expect(streak([...day(4), ...day(5)], now, { timeZone }).days).toBe(0);
    // Un día con menos repasos de los que bastan cuenta como perdido.
    expect(streak([...day(4), ...day(5, 4), ...day(6)], now, { timeZone }).days).toBe(1);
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
    expect(streak(longDay, new Date("2026-10-25T22:45:00.000Z"), { timeZone })).toMatchObject({ days: 1, todayDone: true });
    expect(streak(longDay, new Date("2026-10-25T22:45:00.000Z"), { timeZone: "UTC" }).todayDone).toBe(false);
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
