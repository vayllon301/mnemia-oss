import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Idea, Notebook, Review } from "@mnemia/format";
import { newSchedulingState, type ScheduledIdea, type SchedulingState } from "@mnemia/scheduler";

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
   * Cambia el contenido de una idea de forma atómica y devuelve cómo queda, o
   * `undefined` si no existe. No toca su progreso.
   */
  updateIdea(id: string, change: (idea: Idea) => Idea): Promise<Idea | undefined>;
  /**
   * Guarda un repaso de forma atómica y devuelve el estado en que queda la
   * idea, o `undefined` si no existe. `next` calcula el estado a partir del
   * actual; un almacén puede no llamarlo si el repaso no es el más reciente y
   * tiene que recalcular el historial.
   */
  review(review: Review, next: (current: SchedulingState) => SchedulingState): Promise<SchedulingState | undefined>;
  listReviews(): Promise<Review[]>;
}

/** Forma del archivo JSON de la versión autoalojada. */
export interface StoreData {
  notebooks: Notebook[];
  ideas: Idea[];
  /** Progreso por id de idea. */
  states: Record<string, SchedulingState>;
  reviews: Review[];
}

const empty = (): StoreData => ({ notebooks: [], ideas: [], states: {}, reviews: [] });

/**
 * Construye un `Store` sobre un documento que se carga y se guarda entero.
 * Las operaciones se encadenan para que dos llamadas a la vez no se pisen
 * (dentro de un mismo proceso).
 */
function documentStore(load: () => Promise<StoreData>, save: (d: StoreData) => Promise<void>): Store {
  let queue: Promise<unknown> = Promise.resolve();
  const run = <T>(fn: (data: StoreData) => T, write: boolean): Promise<T> => {
    const next = queue.then(async () => {
      const data = await load();
      const result = fn(data);
      if (write) await save(data);
      return result;
    });
    queue = next.catch(() => undefined);
    return next;
  };

  // Una idea sin estado guardado (datos editados a mano) cuenta como nueva.
  const scheduled = (data: StoreData, idea: Idea): ScheduledIdea => ({
    idea,
    state: data.states[idea.id] ?? newSchedulingState(new Date(idea.createdAt)),
  });

  return {
    listNotebooks: () => run((d) => d.notebooks, false),
    getNotebook: (id) => run((d) => d.notebooks.find((x) => x.id === id), false),
    createNotebook: (notebook) =>
      run((d) => {
        d.notebooks.push(notebook);
      }, true),
    listIdeas: (notebookId) =>
      run((d) => d.ideas.filter((i) => !notebookId || i.notebookId === notebookId).map((i) => scheduled(d, i)), false),
    getIdea: (id) =>
      run((d) => {
        const idea = d.ideas.find((i) => i.id === id);
        return idea && scheduled(d, idea);
      }, false),
    addIdeas: (items) =>
      run((d) => {
        for (const { idea, state } of items) {
          d.ideas.push(idea);
          d.states[idea.id] = state;
        }
      }, true),
    updateIdea: (id, change) =>
      run((d) => {
        const index = d.ideas.findIndex((i) => i.id === id);
        if (index < 0) return undefined;
        const current = d.ideas[index]!;
        // La idea no cambia de id ni de cuaderno al editarla.
        const updated = { ...change(current), id: current.id, notebookId: current.notebookId };
        d.ideas[index] = updated;
        return updated;
      }, true),
    review: (review, next) =>
      run((d) => {
        const idea = d.ideas.find((i) => i.id === review.ideaId);
        if (!idea) return undefined;
        const state = next(scheduled(d, idea).state);
        d.states[idea.id] = state;
        d.reviews.push(review);
        return state;
      }, true),
    listReviews: () => run((d) => d.reviews, false),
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
        const saved = JSON.parse(await readFile(path, "utf8")) as Partial<StoreData> & { decks?: unknown };
        // El formato anterior guardaba mazos y tarjetas sueltas; no se convierte solo.
        if (saved.decks) throw new Error(`${path} es de una versión anterior de Mnemia (mazos). Muévelo para empezar de cero.`);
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
