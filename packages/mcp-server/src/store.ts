import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Idea, IdeaStatus, Notebook, Review } from "@mnemia/format";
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
}

export type ReviewOutcome =
  | { ok: true; state: SchedulingState; failures: number }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "not_active"; status: IdeaStatus };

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
  /** Ideas con su progreso y situación; solo las del cuaderno si se indica. */
  listIdeas(notebookId?: string): Promise<StoredIdea[]>;
  getIdea(id: string): Promise<StoredIdea | undefined>;
  addIdeas(items: (ScheduledIdea & { status?: IdeaStatus })[]): Promise<void>;
  /**
   * Lee varias ideas y guarda las que `change` devuelva en `save`, todo de
   * forma atómica. Los dos mapas van por id de idea: en el primero faltan las
   * que no existen, y de `save` solo se guardan las que estaban en el primero.
   * Cada una se guarda sobre la idea de su clave, sin cambiar de id ni de
   * cuaderno; no toca su progreso ni su situación.
   */
  updateIdeas<T>(
    ids: string[],
    change: (ideas: Map<string, Idea>) => { save: Map<string, Idea>; result: T },
  ): Promise<T>;
  /**
   * Cambia la situación de las ideas indicadas (si se pasa `onlyFrom`, solo
   * las que están en esa situación) y devuelve los ids que cambiaron.
   */
  setIdeaStatus(ids: string[], status: IdeaStatus, options?: { onlyFrom?: IdeaStatus }): Promise<string[]>;
  /**
   * Guarda un repaso de forma atómica si la idea existe y está activa, y
   * devuelve su nuevo progreso (con `stateAfterReview`) junto con los fallos
   * totales de su historial contando este repaso.
   */
  review(review: Review): Promise<ReviewOutcome>;
  listReviews(): Promise<Review[]>;
  getSettings(): Promise<Settings>;
  updateSettings(patch: Partial<Settings>): Promise<Settings>;
}

/** Versión del archivo de datos autoalojado. Súbela cuando cambie su forma. */
export const STORE_VERSION = 3;

/** Forma del archivo JSON de la versión autoalojada. */
export interface StoreData {
  version: typeof STORE_VERSION;
  notebooks: Notebook[];
  ideas: Idea[];
  /** Progreso por id de idea. */
  states: Record<string, SchedulingState>;
  /** Situación por id de idea (`inbox`, `active` o `archived`). */
  status: Record<string, IdeaStatus>;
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
  reviews: [],
  settings: defaultSettings(),
});

// Acceso seguro por id para que claves como "constructor" o "__proto__" no choquen con Object.prototype.
const getOwn = <T>(record: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

const setOwn = <T>(record: Record<string, T>, key: string, value: T): void => {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
};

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
 * Comprueba si una idea nueva tiene su primer repaso aplazado (vino de una
 * conversación): las ideas de bandeja o las nuevas con `due > createdAt` se
 * recalculan si la persona configura o cambia su zona horaria.
 */
export function shouldRecalculateFirstDue(idea: Idea, state: SchedulingState, status: IdeaStatus): boolean {
  if (state.phase !== "new") return false;
  return status === "inbox" || new Date(state.due).getTime() > new Date(idea.createdAt).getTime();
}

/**
 * Construye un `Store` sobre un documento que se carga y se guarda entero.
 * Las operaciones se encadenan para que dos llamadas a la vez no se pisen
 * (dentro de un mismo proceso).
 */
function documentStore(load: () => Promise<StoreData>, save: (d: StoreData) => Promise<void>): Store {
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
  const stored = (data: StoreData, idea: Idea): StoredIdea => ({
    idea,
    state: getOwn(data.states, idea.id) ?? newSchedulingState(new Date(idea.createdAt)),
    status: getOwn(data.status, idea.id) ?? "active",
  });

  return {
    listNotebooks: () => read((d) => d.notebooks),
    getNotebook: (id) => read((d) => d.notebooks.find((x) => x.id === id)),
    createNotebook: (notebook) =>
      run((d) => {
        d.notebooks.push(notebook);
        return [undefined, true];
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
        for (const { idea, state, status = "active" } of items) {
          d.ideas.push(idea);
          setOwn(d.states, idea.id, state);
          setOwn(d.status, idea.id, status);
        }
        return [undefined, true];
      }),
    updateIdeas: (ids, change) =>
      run((d) => {
        const found = new Map(d.ideas.filter((i) => ids.includes(i.id)).map((i) => [i.id, i]));
        // `change` recibe copias: lo que toque sin devolverlo en `save` no se guarda.
        const { save, result } = change(structuredClone(found));
        let changed = false;
        for (const [id, idea] of save) {
          const current = found.get(id);
          if (!current) continue;
          // La idea no cambia de id ni de cuaderno al editarla.
          d.ideas[d.ideas.indexOf(current)] = { ...idea, id, notebookId: current.notebookId };
          changed = true;
        }
        return [result, changed];
      }),
    setIdeaStatus: (ids, status, options) =>
      run((d) => {
        const byId = new Map(d.ideas.map((i) => [i.id, i]));
        const changedIds: string[] = [];
        for (const id of new Set(ids)) {
          const idea = byId.get(id);
          if (!idea) continue;
          const current = getOwn(d.status, id) ?? "active";
          if (options?.onlyFrom && current !== options.onlyFrom) continue;
          if (current === status) continue;
          setOwn(d.status, id, status);
          changedIds.push(id);
        }
        return [changedIds, changedIds.length > 0];
      }),
    review: (review) =>
      run<ReviewOutcome>((d) => {
        const idea = d.ideas.find((i) => i.id === review.ideaId);
        if (!idea) return [{ ok: false, reason: "not_found" }, false];
        const current = stored(d, idea);
        if (current.status !== "active") {
          return [{ ok: false, reason: "not_active", status: current.status }, false];
        }
        d.reviews.push(review);
        const history = d.reviews.filter((r) => r.ideaId === idea.id);
        const state = stateAfterReview(scheduler, new Date(idea.createdAt), current.state, review, () => history);
        setOwn(d.states, idea.id, state);
        const failures = history.filter((r) => r.grade === "again").length;
        return [{ ok: true, state, failures }, true];
      }),
    listReviews: () => read((d) => d.reviews),
    getSettings: () => read((d) => ({ ...defaultSettings(), ...d.settings })),
    updateSettings: (patch) =>
      run((d) => {
        const current = { ...defaultSettings(), ...d.settings };
        const next = applySettingsPatch(current, patch);
        const tzChanged = next.timeZone !== current.timeZone;
        const changed = tzChanged || next.sessionSize !== current.sessionSize;
        if (!changed) return [next, false];
        d.settings = next;
        if (tzChanged) {
          for (const idea of d.ideas) {
            const item = stored(d, idea);
            if (shouldRecalculateFirstDue(idea, item.state, item.status)) {
              setOwn(d.states, idea.id, {
                ...item.state,
                due: firstReviewAt(new Date(idea.createdAt), next.timeZone).toISOString(),
              });
            }
          }
        }
        return [next, true];
      }),
  };
}

export function memoryStore(initial: StoreData = empty()): Store {
  let data = structuredClone(initial);
  return documentStore(
    async () => structuredClone(data),
    async (d) => {
      data = structuredClone(d);
    },
  );
}

/**
 * Guarda todo en un JSON local. Escribe en un temporal y lo renombra para no
 * dejar el archivo a medias. No es seguro con dos procesos a la vez sobre el
 * mismo archivo.
 */
export function jsonFileStore(path: string): Store {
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
  );
}
