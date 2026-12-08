import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { alignReview, type Card, type Form, type Idea, type IdeaStatus, type Notebook, type Review } from "@mnemia/format";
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
  /** Tarjetas retiradas de la idea, con la forma inmutable que tenían. */
  retiredCards?: Record<string, Form>;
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

export type ReviewOutcome =
  | { ok: true; state: SchedulingState; failures: number; duplicate: boolean; review: Review }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "not_active"; status: IdeaStatus }
  | { ok: false; reason: "too_early"; firstReviewFrom: string }
  | { ok: false; reason: "card_mismatch"; message: string }
  | { ok: false; reason: "duplicate_conflict"; existingIdeaId: string };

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
   * situación, fecha de archivado, primera fecha admisible y tarjetas retiradas,
   * y devuelve su progreso (con `stateAfterReview`) junto con los fallos totales.
   */
  review(review: Review): Promise<ReviewOutcome>;
  /** Todos los repasos (incluidos los de ideas borradas), ordenados por `(reviewedAt, id)`. */
  listReviews(): Promise<Review[]>;
  getSettings(): Promise<Settings>;
  updateSettings(patch: Partial<Settings>, options?: { at?: Date }): Promise<Settings>;
}

/** Versión del archivo de datos autoalojado. Súbela cuando cambie su forma. */
export const STORE_VERSION = 4;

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
  /** Tarjetas retiradas de cada idea con su forma original, por id de idea. */
  retiredCards: Record<string, Record<string, Form>>;
  /** Ids de ideas borradas, que no se pueden reutilizar. */
  deletedIdeaIds: string[];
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
  deletedIdeaIds: [],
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
 * Comprueba que ninguna tarjeta existente o retirada cambie de forma al editar
 * una idea, y devuelve el mapa actualizado de tarjetas retiradas con su forma.
 * El `id` identifica a la tarjeta y su forma es inmutable: cambiar de forma
 * equivale a crear una tarjeta nueva.
 */
export function mergeRetiredCards(
  currentCards: readonly Card[],
  nextCards: readonly Card[],
  currentRetired: Readonly<Record<string, Form>> = {},
): { ok: true; retiredCards: Record<string, Form> } | { ok: false; cardId: string; expectedForm: Form; receivedForm: Form } {
  const knownForms = new Map<string, Form>();
  for (const [cardId, form] of Object.entries(currentRetired)) knownForms.set(cardId, form);
  for (const card of currentCards) knownForms.set(card.id, card.form);

  for (const card of nextCards) {
    const expected = knownForms.get(card.id);
    if (expected !== undefined && expected !== card.form) {
      return { ok: false, cardId: card.id, expectedForm: expected, receivedForm: card.form };
    }
  }

  const nextIds = new Set(nextCards.map((c) => c.id));
  const retiredCards: Record<string, Form> = {};
  for (const [cardId, form] of Object.entries(currentRetired)) {
    if (!nextIds.has(cardId)) setOwn(retiredCards, cardId, form);
  }
  for (const card of currentCards) {
    if (!nextIds.has(card.id)) setOwn(retiredCards, card.id, card.form);
  }
  return { ok: true, retiredCards };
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
  const stored = (data: StoreData, idea: Idea): StoredIdea => {
    const firstReviewFrom = getOwn(data.firstReviewFrom, idea.id);
    const archivedAt = getOwn(data.archivedAt, idea.id);
    const retiredCards = getOwn(data.retiredCards, idea.id);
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
    const deletedSet = new Set(d.deletedIdeaIds);
    for (const id of removedIds) {
      deleteOwn(d.states, id);
      deleteOwn(d.status, id);
      deleteOwn(d.firstReviewFrom, id);
      deleteOwn(d.archivedAt, id);
      deleteOwn(d.retiredCards, id);
      if (!deletedSet.has(id)) {
        d.deletedIdeaIds.push(id);
        deletedSet.add(id);
      }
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
      read((d) => d.ideas.filter((i) => !notebookId || i.notebookId === notebookId).map((i) => stored(d, i))),
    getIdea: (id) =>
      read((d) => {
        const idea = d.ideas.find((i) => i.id === id);
        return idea && stored(d, idea);
      }),
    addIdeas: (items) =>
      run((d) => {
        const existingIds = new Set(d.ideas.map((i) => i.id));
        const deletedIds = new Set(d.deletedIdeaIds);
        const batchIds = new Set<string>();
        for (const item of items) {
          const id = item.idea.id;
          if (batchIds.has(id) || existingIds.has(id)) {
            throw new Error(`Ya existe la idea ${id}`);
          }
          if (deletedIds.has(id)) {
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
        const found = new Map(d.ideas.filter((i) => ids.includes(i.id)).map((i) => [i.id, i]));
        // `change` recibe copias: lo que toque sin devolverlo en `save` no se guarda.
        const { save, result } = change(structuredClone(found));
        const pending: { index: number; id: string; idea: Idea; retiredCards: Record<string, Form> }[] = [];
        for (const [id, idea] of save) {
          const current = found.get(id);
          if (!current) continue;
          const updated: Idea = { ...idea, id, notebookId: current.notebookId };
          const merged = mergeRetiredCards(current.cards, updated.cards, getOwn(d.retiredCards, id));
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
          if (existing.ideaId !== review.ideaId) {
            return [{ ok: false, reason: "duplicate_conflict", existingIdeaId: existing.ideaId }, false];
          }
          const idea = d.ideas.find((i) => i.id === existing.ideaId);
          if (!idea) return [{ ok: false, reason: "not_found" }, false];
          const current = stored(d, idea);
          const failures = d.reviews.filter((r) => r.ideaId === idea.id && r.grade === "again").length;
          return [{ ok: true, state: current.state, failures, duplicate: true, review: existing }, false];
        }
        const idea = d.ideas.find((i) => i.id === review.ideaId);
        if (!idea) return [{ ok: false, reason: "not_found" }, false];
        const current = stored(d, idea);
        const at = new Date(review.reviewedAt);
        const atMs = at.getTime();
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
            const item = stored(d, idea);
            if (shouldRecalculateFirstDue(item.state, item.firstReviewFrom, at)) {
              const nextDue = firstReviewAt(new Date(idea.createdAt), next.timeZone).toISOString();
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
