import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Idea, Notebook, Review } from "@mnemia/format";
import {
  createScheduler,
  newSchedulingState,
  stateAfterReview,
  type ScheduledIdea,
  type SchedulingState,
} from "@mnemia/scheduler";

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
  /** Ideas con su progreso; solo las del cuaderno si se indica. */
  listIdeas(notebookId?: string): Promise<ScheduledIdea[]>;
  getIdea(id: string): Promise<ScheduledIdea | undefined>;
  addIdeas(items: ScheduledIdea[]): Promise<void>;
  /**
   * Lee varias ideas y guarda las que `change` devuelva en `save`, todo de
   * forma atómica. Los dos mapas van por id de idea: en el primero faltan las
   * que no existen, y de `save` solo se guardan las que estaban en el primero.
   * Cada una se guarda sobre la idea de su clave, sin cambiar de id ni de
   * cuaderno; no toca su progreso.
   */
  updateIdeas<T>(
    ids: string[],
    change: (ideas: Map<string, Idea>) => { save: Map<string, Idea>; result: T },
  ): Promise<T>;
  /**
   * Guarda un repaso de forma atómica y devuelve el progreso en que queda la
   * idea (con `stateAfterReview`, para que no dependa del orden de llegada),
   * o `undefined` si la idea no existe.
   */
  review(review: Review): Promise<SchedulingState | undefined>;
  listReviews(): Promise<Review[]>;
}

/** Versión del archivo de datos autoalojado. Súbela cuando cambie su forma. */
export const STORE_VERSION = 2;

/** Forma del archivo JSON de la versión autoalojada. */
export interface StoreData {
  version: typeof STORE_VERSION;
  notebooks: Notebook[];
  ideas: Idea[];
  /** Progreso por id de idea. */
  states: Record<string, SchedulingState>;
  reviews: Review[];
}

const empty = (): StoreData => ({ version: STORE_VERSION, notebooks: [], ideas: [], states: {}, reviews: [] });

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

  // Una idea sin estado guardado (datos editados a mano) cuenta como nueva.
  const scheduled = (data: StoreData, idea: Idea): ScheduledIdea => ({
    idea,
    state: data.states[idea.id] ?? newSchedulingState(new Date(idea.createdAt)),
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
      read((d) => d.ideas.filter((i) => !notebookId || i.notebookId === notebookId).map((i) => scheduled(d, i))),
    getIdea: (id) =>
      read((d) => {
        const idea = d.ideas.find((i) => i.id === id);
        return idea && scheduled(d, idea);
      }),
    addIdeas: (items) =>
      run((d) => {
        for (const { idea, state } of items) {
          d.ideas.push(idea);
          d.states[idea.id] = state;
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
    review: (review) =>
      run((d) => {
        const idea = d.ideas.find((i) => i.id === review.ideaId);
        if (!idea) return [undefined, false];
        d.reviews.push(review);
        const state = stateAfterReview(scheduler, new Date(idea.createdAt), scheduled(d, idea).state, review, () =>
          d.reviews.filter((r) => r.ideaId === idea.id),
        );
        d.states[idea.id] = state;
        return [state, true];
      }),
    listReviews: () => read((d) => d.reviews),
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
          throw new Error(`${path} es de otra versión de Mnemia (${saved.version ?? 1}; esta usa la ${STORE_VERSION}). Muévelo para empezar de cero.`);
        }
        return { ...empty(), ...saved };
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
