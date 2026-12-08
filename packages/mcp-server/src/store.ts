import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  alignReview,
  type Card,
  type Form,
  type Idea,
  type IdeaStatus,
  type Notebook,
  type RetiredCard,
  type Review,
} from "@mnemia/format";
import {
  LIGHT_SESSION_SIZE,
  createScheduler,
  firstReviewAt,
  isValidTimeZone,
  newSchedulingState,
  stateAfterReview,
  type ScheduledIdea,
  type SchedulingState,
} from "@mnemia/scheduler";

/** Tamaño de sesión ligera por defecto (coincide con el planificador). */
export const DEFAULT_SESSION_SIZE = LIGHT_SESSION_SIZE;

/** Tiempo que se conservan las tarjetas retiradas para aceptar repasos sin conexión (90 días). */
export const RETIRED_CARD_TTL_MS = 90 * 86_400_000;

export interface Settings {
  /** Zona horaria IANA de la persona; `null` mientras no la haya indicado. */
  timeZone: string | null;
  /** Ideas por sesión ligera (1–100, por defecto 15). */
  sessionSize: number;
}

/** Idea almacenada con su progreso y su situación para la persona. */
export interface StoredIdea extends ScheduledIdea {
  status: IdeaStatus;
  /** Primera fecha admisible de repaso cuando la idea entra aplazada (conversación). */
  firstReviewFrom?: string;
  /** Momento en que se archivó estando activa; permite aceptar repasos anteriores. */
  archivedAt?: string;
  /** Tarjetas retiradas de la idea, con su forma inmutable y cuándo se retiraron. */
  retiredCards?: Record<string, RetiredCard>;
}

/** Entrada para añadir una idea al almacén. */
export interface AddIdeaInput {
  idea: Idea;
  /** Estado inicial; si `deferFirstReview` es true, el almacén lo calcula con la zona horaria vigente. */
  state?: SchedulingState;
  status?: IdeaStatus;
  /** Si es true (ideas de conversación), calcula `firstReviewFrom` y `state.due` dentro de la operación atómica. */
  deferFirstReview?: boolean;
  /** Primera fecha admisible ya fijada (ignorada si `deferFirstReview` es true). */
  firstReviewFrom?: string;
}

/** Entrada de `Store.review`: admite omitir `form` cuando llega `cardId`. */
export type StoreReviewInput = Omit<Review, "form"> & { form?: Form | undefined };

export type ReviewOutcome =
  | { ok: true; state?: SchedulingState; failures: number; duplicate: boolean; deleted?: boolean; review: Review }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "not_active"; status: IdeaStatus }
  | { ok: false; reason: "too_early"; firstReviewFrom: string }
  | { ok: false; reason: "card_mismatch"; message: string }
  | { ok: false; reason: "duplicate_conflict"; existingIdeaId: string; existingReviewedAt: string };

export interface StoreClockOptions {
  /** Reloj inyectable para pruebas. */
  now?: () => Date;
}

/**
 * Almacenamiento del servidor MCP. Las operaciones son pequeñas a propósito
 * para que una base de datos las implemente sin cargarlo todo en memoria.
 * La versión autoalojada guarda un JSON local; la nube de Mnemia implementa
 * esta misma interfaz sobre una base de datos.
 */
export interface Store {
  listNotebooks(): Promise<Notebook[]>;
  getNotebook(id: string): Promise<Notebook | undefined>;
  createNotebook(notebook: Notebook): Promise<void>;
  /** Borra un cuaderno y sus ideas, conservando sus repasos para racha y totales. */
  deleteNotebook(id: string, options?: { at?: string }): Promise<boolean>;
  /** Ideas con su progreso y situación; solo las del cuaderno si se indica. */
  listIdeas(notebookId?: string): Promise<StoredIdea[]>;
  getIdea(id: string): Promise<StoredIdea | undefined>;
  /**
   * Inserta ideas de forma atómica con ids únicos (sin reutilizar ids borrados).
   * Si un elemento lleva `deferFirstReview`, calcula su primera fecha admisible
   * con los ajustes vigentes dentro de la misma operación atómica.
   */
  addIdeas(items: AddIdeaInput[]): Promise<StoredIdea[]>;
  /**
   * Lee varias ideas y guarda las que `change` devuelva en `save`, todo de
   * forma atómica. Los dos mapas van por id de idea: en el primero faltan las
   * que no existen, y de `save` solo se guardan las que estaban en el primero.
   * Cada una se guarda sobre la idea de su clave, sin cambiar de id ni de
   * cuaderno ni la forma de tarjetas existentes; guarda las tarjetas retiradas.
   */
  updateIdeas<T>(
    ids: string[],
    change: (ideas: Map<string, Idea>) => { save: Map<string, Idea>; result: T },
  ): Promise<T>;
  /** Borra una idea, limpia los enlaces a ella y conserva sus repasos para racha y totales. */
  deleteIdea(id: string, options?: { at?: string }): Promise<boolean>;
  /**
   * Cambia la situación de las ideas indicadas (si se pasa `onlyFrom`, solo
   * las que están en esa situación) y devuelve los ids que cambiaron.
   */
  setIdeaStatus(ids: string[], status: IdeaStatus, options?: { onlyFrom?: IdeaStatus; at?: string }): Promise<string[]>;
  /**
   * Guarda un repaso de forma atómica e idempotente por `review.id`, respetando
   * situación, fecha de archivado o borrado, primera fecha admisible y tarjetas
   * retiradas, y devuelve su progreso (con `stateAfterReview`) junto con los
   * fallos totales.
   */
  review(review: StoreReviewInput): Promise<ReviewOutcome>;
  /** Todos los repasos (incluidos los de ideas borradas), ordenados por `(reviewedAt, id)`. */
  listReviews(): Promise<Review[]>;
  getSettings(): Promise<Settings>;
  updateSettings(patch: Partial<Settings>, options?: { at?: Date }): Promise<Settings>;
}

/** Versión del archivo de datos autoalojado. Súbela cuando cambie su forma. */
export const STORE_VERSION = 5;

/** Forma del archivo JSON de la versión autoalojada. */
export interface StoreData {
  version: typeof STORE_VERSION;
  notebooks: Notebook[];
  ideas: Idea[];
  /** Progreso por id de idea. */
  states: Record<string, SchedulingState>;
  /** Situación por id de idea (`inbox`, `active` o `archived`). */
  status: Record<string, IdeaStatus>;
  /** Primera fecha admisible de repaso para ideas aplazadas, por id de idea. */
  firstReviewFrom: Record<string, string>;
  /** Cuándo se archivó cada idea activa, por id de idea. */
  archivedAt: Record<string, string>;
  /** Tarjetas retiradas de cada idea con su forma original y fecha de retirada, por id de idea. */
  retiredCards: Record<string, Record<string, RetiredCard>>;
  /** Ideas borradas (`id -> deletedAt`): no se pueden reutilizar y permiten aceptar repasos anteriores al borrado. */
  deletedIdeas: Record<string, string>;
  reviews: Review[];
  settings: Settings;
}

export const defaultSettings = (): Settings => ({ timeZone: null, sessionSize: DEFAULT_SESSION_SIZE });

const empty = (): StoreData => ({
  version: STORE_VERSION,
  notebooks: [],
  ideas: [],
  states: {},
  status: {},
  firstReviewFrom: {},
  archivedAt: {},
  retiredCards: {},
  deletedIdeas: {},
  reviews: [],
  settings: defaultSettings(),
});

// Acceso seguro por id para que claves como "constructor" o "__proto__" no choquen con Object.prototype.
const getOwn = <T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined =>
  record && Object.hasOwn(record, key) ? record[key] : undefined;

const setOwn = <T>(record: Record<string, T>, key: string, value: T): void => {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
};

const deleteOwn = <T>(record: Record<string, T>, key: string): void => {
  if (Object.hasOwn(record, key)) delete record[key];
};

const compareReviews = (a: Review, b: Review): number =>
  new Date(a.reviewedAt).getTime() - new Date(b.reviewedAt).getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Devuelve la forma de una tarjeta retirada si todavía está dentro de los 90
 * días de retención, o `undefined` si no existe o ya expiró.
 */
export function activeRetiredForm(
  retiredCards: Readonly<Record<string, RetiredCard>> | undefined,
  cardId: string,
  now: Date = new Date(),
): Form | undefined {
  const entry = getOwn(retiredCards, cardId);
  if (!entry) return undefined;
  if (now.getTime() - new Date(entry.retiredAt).getTime() > RETIRED_CARD_TTL_MS) return undefined;
  return entry.form;
}

/**
 * Comprueba que ninguna tarjeta existente o retirada vigente cambie de forma al
 * editar una idea, purga las retiradas hace más de 90 días y devuelve el mapa
 * actualizado con su forma y fecha de retirada. El `id` identifica a la tarjeta
 * y su forma es inmutable: cambiar de forma equivale a crear una tarjeta nueva.
 */
export function mergeRetiredCards(
  currentCards: readonly Card[],
  nextCards: readonly Card[],
  currentRetired: Readonly<Record<string, RetiredCard>> = {},
  now: Date = new Date(),
): { ok: true; retiredCards: Record<string, RetiredCard> } | { ok: false; cardId: string; expectedForm: Form; receivedForm: Form } {
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const survivingRetired = new Map<string, RetiredCard>();
  const knownForms = new Map<string, Form>();
  for (const [cardId, entry] of Object.entries(currentRetired)) {
    if (nowMs - new Date(entry.retiredAt).getTime() > RETIRED_CARD_TTL_MS) continue;
    survivingRetired.set(cardId, entry);
    knownForms.set(cardId, entry.form);
  }
  for (const card of currentCards) knownForms.set(card.id, card.form);

  for (const card of nextCards) {
    const expected = knownForms.get(card.id);
    if (expected !== undefined && expected !== card.form) {
      return { ok: false, cardId: card.id, expectedForm: expected, receivedForm: card.form };
    }
  }

  const nextIds = new Set(nextCards.map((c) => c.id));
  const retiredCards: Record<string, RetiredCard> = {};
  for (const [cardId, entry] of survivingRetired) {
    if (!nextIds.has(cardId)) setOwn(retiredCards, cardId, entry);
  }
  for (const card of currentCards) {
    if (!nextIds.has(card.id)) setOwn(retiredCards, card.id, { form: card.form, retiredAt: nowIso });
  }
  return { ok: true, retiredCards };
}

/**
 * Comprueba si un repaso entrante con el mismo `id` que uno ya guardado es un
 * reintento del mismo repaso (misma idea, misma tarjeta o forma y misma
 * calificación) o una reutilización indebida del `reviewId`.
 */
export function isSameReviewRetry(
  existing: Pick<Review, "ideaId" | "cardId" | "form" | "grade">,
  incoming: Pick<StoreReviewInput, "ideaId" | "cardId" | "form" | "grade">,
): boolean {
  if (existing.ideaId !== incoming.ideaId) return false;
  if (existing.grade !== incoming.grade) return false;
  if ((existing.cardId ?? undefined) !== (incoming.cardId ?? undefined)) return false;
  if (existing.cardId === undefined && existing.form !== incoming.form) return false;
  return true;
}

/**
 * Valida y aplica un cambio parcial sobre los ajustes. Lanza un error si la
 * zona horaria no es IANA o el tamaño de sesión queda fuera de rango.
 */
export function applySettingsPatch(current: Settings, patch: Partial<Settings>): Settings {
  let timeZone = current.timeZone;
  if (patch.timeZone !== undefined) {
    if (patch.timeZone !== null && !isValidTimeZone(patch.timeZone)) {
      throw new RangeError(`Zona horaria IANA no válida: ${patch.timeZone}`);
    }
    timeZone = patch.timeZone;
  }
  let sessionSize = current.sessionSize;
  if (patch.sessionSize !== undefined) {
    if (!Number.isInteger(patch.sessionSize) || patch.sessionSize < 1 || patch.sessionSize > 100) {
      throw new RangeError("El tamaño de sesión debe ser un entero entre 1 y 100");
    }
    sessionSize = patch.sessionSize;
  }
  return { timeZone, sessionSize };
}

/**
 * Comprueba si una idea nueva y aplazada debe recalcular su primera fecha al
 * cambiar de zona horaria: solo si todavía NO ha llegado a estar disponible en
 * `now`. Una idea que ya estaba disponible nunca vuelve a esconderse.
 */
export function shouldRecalculateFirstDue(
  state: SchedulingState,
  firstReviewFrom: string | undefined,
  now: Date,
): boolean {
  if (state.phase !== "new" || !firstReviewFrom) return false;
  return new Date(firstReviewFrom).getTime() > now.getTime();
}

/**
 * Calcula la nueva primera fecha admisible de una idea nueva y aplazada al
 * cambiar de zona horaria, o `undefined` si no debe cambiar.
 *
 * Nunca se mueve hacia más tarde: queda el mínimo entre la anterior y la nueva,
 * de modo que cambiar la zona hacia el oeste no rechaza repasos hechos sin
 * conexión con la fecha anterior ni vuelve a esconder una idea ya disponible.
 */
export function recalculatedFirstDue(
  state: SchedulingState,
  createdAt: string,
  firstReviewFrom: string | undefined,
  nextTimeZone: string | null,
  now: Date,
): string | undefined {
  if (!shouldRecalculateFirstDue(state, firstReviewFrom, now)) return undefined;
  const prevMs = new Date(firstReviewFrom!).getTime();
  const candidate = firstReviewAt(new Date(createdAt), nextTimeZone);
  if (candidate.getTime() >= prevMs) return undefined;
  return candidate.toISOString();
}

/**
 * Construye un `Store` sobre un documento que se carga y se guarda entero.
 * Las operaciones se encadenan para que dos llamadas a la vez no se pisen
 * (dentro de un mismo proceso).
 */
function documentStore(
  load: () => Promise<StoreData>,
  save: (d: StoreData) => Promise<void>,
  opts: StoreClockOptions = {},
): Store {
  const now = opts.now ?? (() => new Date());
  let queue: Promise<unknown> = Promise.resolve();
  /** `fn` devuelve `[resultado, cambió]`; solo se guarda si cambió. */
  const run = <T>(fn: (data: StoreData) => [T, boolean]): Promise<T> => {
    const next = queue.then(async () => {
      const data = await load();
      const [result, changed] = fn(data);
      if (changed) await save(data);
      return result;
    });
    queue = next.catch(() => undefined);
    return next;
  };
  const read = <T>(fn: (data: StoreData) => T) => run((d) => [fn(d), false]);

  const scheduler = createScheduler();

  // Una idea sin estado o sin situación guardada (datos editados a mano) cuenta como nueva y activa.
  const stored = (data: StoreData, idea: Idea, includeRetired = false): StoredIdea => {
    const firstReviewFrom = getOwn(data.firstReviewFrom, idea.id);
    const archivedAt = getOwn(data.archivedAt, idea.id);
    const retiredCards = includeRetired ? getOwn(data.retiredCards, idea.id) : undefined;
    return {
      idea,
      state: getOwn(data.states, idea.id) ?? newSchedulingState(new Date(idea.createdAt)),
      status: getOwn(data.status, idea.id) ?? "active",
      ...(firstReviewFrom !== undefined ? { firstReviewFrom } : {}),
      ...(archivedAt !== undefined ? { archivedAt } : {}),
      ...(retiredCards && Object.keys(retiredCards).length > 0 ? { retiredCards } : {}),
    };
  };

  const removeIdeas = (d: StoreData, removedIds: Set<string>, atIso: string) => {
    if (removedIds.size === 0) return;
    d.ideas = d.ideas
      .filter((i) => !removedIds.has(i.id))
      .map((i) =>
        i.links.some((l) => removedIds.has(l.ideaId))
          ? { ...i, links: i.links.filter((l) => !removedIds.has(l.ideaId)), updatedAt: atIso }
          : i,
      );
    for (const id of removedIds) {
      deleteOwn(d.states, id);
      deleteOwn(d.status, id);
      deleteOwn(d.firstReviewFrom, id);
      deleteOwn(d.archivedAt, id);
      deleteOwn(d.retiredCards, id);
      setOwn(d.deletedIdeas, id, atIso);
    }
  };

  return {
    listNotebooks: () => read((d) => d.notebooks),
    getNotebook: (id) => read((d) => d.notebooks.find((x) => x.id === id)),
    createNotebook: (notebook) =>
      run((d) => {
        if (d.notebooks.some((n) => n.id === notebook.id)) {
          throw new Error(`Ya existe el cuaderno ${notebook.id}`);
        }
        d.notebooks.push(notebook);
        return [undefined, true];
      }),
    deleteNotebook: (id, options) =>
      run((d) => {
        const idx = d.notebooks.findIndex((n) => n.id === id);
        if (idx === -1) return [false, false];
        const atIso = options?.at ?? now().toISOString();
        const ownIds = new Set(d.ideas.filter((i) => i.notebookId === id).map((i) => i.id));
        removeIdeas(d, ownIds, atIso);
        d.notebooks.splice(idx, 1);
        return [true, true];
      }),
    listIdeas: (notebookId) =>
      read((d) => d.ideas.filter((i) => !notebookId || i.notebookId === notebookId).map((i) => stored(d, i, false))),
    getIdea: (id) =>
      read((d) => {
        const idea = d.ideas.find((i) => i.id === id);
        return idea && stored(d, idea, true);
      }),
    addIdeas: (items) =>
      run((d) => {
        const existingIds = new Set(d.ideas.map((i) => i.id));
        const batchIds = new Set<string>();
        for (const item of items) {
          const id = item.idea.id;
          if (batchIds.has(id) || existingIds.has(id)) {
            throw new Error(`Ya existe la idea ${id}`);
          }
          if (getOwn(d.deletedIdeas, id) !== undefined) {
            throw new Error(`No se puede reutilizar el id de una idea borrada: ${id}`);
          }
          batchIds.add(id);
        }
        const settings = { ...defaultSettings(), ...d.settings };
        const added: StoredIdea[] = [];
        for (const item of items) {
          const status = item.status ?? "active";
          let state: SchedulingState;
          let firstReviewFrom: string | undefined;
          if (item.deferFirstReview) {
            const firstDue = firstReviewAt(new Date(item.idea.createdAt), settings.timeZone);
            firstReviewFrom = firstDue.toISOString();
            state = newSchedulingState(firstDue);
          } else {
            state = item.state ?? newSchedulingState(new Date(item.idea.createdAt));
            firstReviewFrom = item.firstReviewFrom;
          }
          d.ideas.push(item.idea);
          setOwn(d.states, item.idea.id, state);
          setOwn(d.status, item.idea.id, status);
          if (firstReviewFrom !== undefined) setOwn(d.firstReviewFrom, item.idea.id, firstReviewFrom);
          added.push(stored(d, item.idea));
        }
        return [added, items.length > 0];
      }),
    updateIdeas: (ids, change) =>
      run((d) => {
        const at = now();
        const found = new Map(d.ideas.filter((i) => ids.includes(i.id)).map((i) => [i.id, i]));
        // `change` recibe copias: lo que toque sin devolverlo en `save` no se guarda.
        const { save, result } = change(structuredClone(found));
        const pending: { index: number; id: string; idea: Idea; retiredCards: Record<string, RetiredCard> }[] = [];
        for (const [id, idea] of save) {
          const current = found.get(id);
          if (!current) continue;
          const updated: Idea = { ...idea, id, notebookId: current.notebookId };
          const merged = mergeRetiredCards(current.cards, updated.cards, getOwn(d.retiredCards, id), at);
          if (!merged.ok) {
            throw new Error(
              `La forma de la tarjeta ${merged.cardId} no puede cambiar (${merged.expectedForm} → ${merged.receivedForm}): crea otra tarjeta`,
            );
          }
          pending.push({ index: d.ideas.indexOf(current), id, idea: updated, retiredCards: merged.retiredCards });
        }
        for (const edit of pending) {
          d.ideas[edit.index] = edit.idea;
          if (Object.keys(edit.retiredCards).length > 0) setOwn(d.retiredCards, edit.id, edit.retiredCards);
          else deleteOwn(d.retiredCards, edit.id);
        }
        return [result, pending.length > 0];
      }),
    deleteIdea: (id, options) =>
      run((d) => {
        if (!d.ideas.some((i) => i.id === id)) return [false, false];
        removeIdeas(d, new Set([id]), options?.at ?? now().toISOString());
        return [true, true];
      }),
    setIdeaStatus: (ids, status, options) =>
      run((d) => {
        const byId = new Map(d.ideas.map((i) => [i.id, i]));
        const atIso = options?.at ?? now().toISOString();
        const changedIds: string[] = [];
        for (const id of new Set(ids)) {
          const idea = byId.get(id);
          if (!idea) continue;
          const current = getOwn(d.status, id) ?? "active";
          if (options?.onlyFrom && current !== options.onlyFrom) continue;
          if (current === status) continue;
          setOwn(d.status, id, status);
          if (status === "archived" && current === "active") {
            setOwn(d.archivedAt, id, atIso);
          } else if (status === "active") {
            deleteOwn(d.archivedAt, id);
          }
          changedIds.push(id);
        }
        return [changedIds, changedIds.length > 0];
      }),
    review: (review) =>
      run<ReviewOutcome>((d) => {
        const existing = d.reviews.find((r) => r.id === review.id);
        if (existing) {
          if (!isSameReviewRetry(existing, review)) {
            return [
              {
                ok: false,
                reason: "duplicate_conflict",
                existingIdeaId: existing.ideaId,
                existingReviewedAt: existing.reviewedAt,
              },
              false,
            ];
          }
          const idea = d.ideas.find((i) => i.id === existing.ideaId);
          const failures = d.reviews.filter((r) => r.ideaId === existing.ideaId && r.grade === "again").length;
          if (!idea) {
            return [{ ok: true, failures, duplicate: true, deleted: true, review: existing }, false];
          }
          const current = stored(d, idea, false);
          return [{ ok: true, state: current.state, failures, duplicate: true, review: existing }, false];
        }
        const at = new Date(review.reviewedAt);
        const atMs = at.getTime();
        const idea = d.ideas.find((i) => i.id === review.ideaId);
        if (!idea) {
          const deletedAt = getOwn(d.deletedIdeas, review.ideaId);
          if (!deletedAt || atMs >= new Date(deletedAt).getTime()) {
            return [{ ok: false, reason: "not_found" }, false];
          }
          if (review.cardId === undefined && !review.form) {
            return [
              { ok: false, reason: "card_mismatch", message: "Indica la tarjeta (cardId) o la forma (form) con la que se preguntó" },
              false,
            ];
          }
          const inferredForm =
            review.form ??
            (review.cardId !== undefined
              ? d.reviews.find((r) => r.ideaId === review.ideaId && r.cardId === review.cardId)?.form
              : undefined) ??
            "recall";
          const saved: Review = { ...review, form: inferredForm, reviewedAt: at.toISOString() };
          d.reviews.push(saved);
          const failures = d.reviews.filter((r) => r.ideaId === review.ideaId && r.grade === "again").length;
          return [{ ok: true, failures, duplicate: false, deleted: true, review: saved }, true];
        }
        const current = stored(d, idea, true);
        if (current.status === "inbox") {
          return [{ ok: false, reason: "not_active", status: "inbox" }, false];
        }
        if (current.status === "archived") {
          if (!current.archivedAt || atMs >= new Date(current.archivedAt).getTime()) {
            return [{ ok: false, reason: "not_active", status: "archived" }, false];
          }
        }
        if (current.firstReviewFrom && atMs < new Date(current.firstReviewFrom).getTime()) {
          return [{ ok: false, reason: "too_early", firstReviewFrom: current.firstReviewFrom }, false];
        }
        const aligned = alignReview(current.idea, review, current.retiredCards);
        if (!aligned.ok) {
          return [{ ok: false, reason: "card_mismatch", message: aligned.reason }, false];
        }
        const saved: Review = { ...aligned.review, reviewedAt: at.toISOString() };
        d.reviews.push(saved);
        const history = d.reviews.filter((r) => r.ideaId === idea.id);
        const state = stateAfterReview(scheduler, new Date(idea.createdAt), current.state, saved, () => history);
        setOwn(d.states, idea.id, state);
        const failures = history.filter((r) => r.grade === "again").length;
        return [{ ok: true, state, failures, duplicate: false, review: saved }, true];
      }),
    listReviews: () => read((d) => [...d.reviews].sort(compareReviews)),
    getSettings: () => read((d) => ({ ...defaultSettings(), ...d.settings })),
    updateSettings: (patch, options) =>
      run((d) => {
        const current = { ...defaultSettings(), ...d.settings };
        const next = applySettingsPatch(current, patch);
        const tzChanged = next.timeZone !== current.timeZone;
        const changed = tzChanged || next.sessionSize !== current.sessionSize;
        if (!changed) return [next, false];
        d.settings = next;
        if (tzChanged) {
          const at = options?.at ?? now();
          for (const idea of d.ideas) {
            const item = stored(d, idea, false);
            const nextDue = recalculatedFirstDue(item.state, idea.createdAt, item.firstReviewFrom, next.timeZone, at);
            if (nextDue) {
              setOwn(d.firstReviewFrom, idea.id, nextDue);
              setOwn(d.states, idea.id, { ...item.state, due: nextDue });
            }
          }
        }
        return [next, true];
      }),
  };
}

export function memoryStore(initial: StoreData = empty(), opts: StoreClockOptions = {}): Store {
  let data = structuredClone(initial);
  return documentStore(
    async () => structuredClone(data),
    async (d) => {
      data = structuredClone(d);
    },
    opts,
  );
}

/**
 * Guarda todo en un JSON local. Escribe en un temporal y lo renombra para no
 * dejar el archivo a medias. No es seguro con dos procesos a la vez sobre el
 * mismo archivo.
 */
export function jsonFileStore(path: string, opts: StoreClockOptions = {}): Store {
  return documentStore(
    async () => {
      try {
        const saved = JSON.parse(await readFile(path, "utf8")) as Partial<StoreData> & { version?: number };
        // Los archivos de otra versión (los primeros no llevaban número) no se convierten solos.
        if (saved.version !== STORE_VERSION) {
          throw new Error(
            `${path} es de otra versión de Mnemia (${saved.version ?? 1}; esta usa la ${STORE_VERSION}). Muévelo para empezar de cero.`,
          );
        }
        return { ...empty(), ...saved, settings: { ...defaultSettings(), ...saved.settings } };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return empty();
        throw err;
      }
    },
    async (data) => {
      await mkdir(dirname(path), { recursive: true });
      const tmp = `${path}.tmp`;
      await writeFile(tmp, JSON.stringify(data, null, 2));
      await rename(tmp, path);
    },
    opts,
  );
}
