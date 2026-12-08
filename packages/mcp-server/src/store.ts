import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Card, Deck, ReviewLog } from "@mnemia/format";
import { newSchedulingState, type ScheduledCard, type SchedulingState } from "@mnemia/scheduler";

/**
 * Almacenamiento del servidor MCP. Las operaciones son pequeñas a propósito
 * para que una base de datos las implemente sin cargarlo todo en memoria.
 * La versión autoalojada guarda un JSON local; la nube de Mnemia implementa
 * esta misma interfaz sobre una base de datos.
 */
export interface Store {
  listDecks(): Promise<Deck[]>;
  getDeck(id: string): Promise<Deck | undefined>;
  createDeck(deck: Deck): Promise<void>;
  /** Tarjetas con su estado de planificación; solo las del mazo si se indica. */
  listCards(deckId?: string): Promise<ScheduledCard[]>;
  addCards(items: ScheduledCard[]): Promise<void>;
  /**
   * Guarda un repaso de forma atómica y devuelve el estado en que queda la
   * tarjeta, o `undefined` si no existe. `next` calcula el estado a partir del
   * actual; un almacén puede no llamarlo si el repaso no es el más reciente y
   * tiene que recalcular el historial.
   */
  review(log: ReviewLog, next: (current: SchedulingState) => SchedulingState): Promise<SchedulingState | undefined>;
  listLogs(): Promise<ReviewLog[]>;
}

/** Forma del archivo JSON de la versión autoalojada. */
export interface StoreData {
  decks: Deck[];
  cards: Card[];
  states: Record<string, SchedulingState>;
  logs: ReviewLog[];
}

const empty = (): StoreData => ({ decks: [], cards: [], states: {}, logs: [] });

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

  // Una tarjeta sin estado guardado (datos antiguos o editados a mano) cuenta como nueva.
  const stateOf = (data: StoreData, card: Card): SchedulingState =>
    data.states[card.id] ?? newSchedulingState(new Date(card.createdAt));

  return {
    listDecks: () => run((d) => d.decks, false),
    getDeck: (id) => run((d) => d.decks.find((x) => x.id === id), false),
    createDeck: (deck) =>
      run((d) => {
        d.decks.push(deck);
      }, true),
    listCards: (deckId) =>
      run(
        (d) =>
          d.cards
            .filter((c) => !deckId || c.deckId === deckId)
            .map((card) => ({ card, state: stateOf(d, card) })),
        false,
      ),
    addCards: (items) =>
      run((d) => {
        for (const { card, state } of items) {
          d.cards.push(card);
          d.states[card.id] = state;
        }
      }, true),
    review: (log, next) =>
      run((d) => {
        const card = d.cards.find((c) => c.id === log.cardId);
        if (!card) return undefined;
        const state = next(stateOf(d, card));
        d.states[card.id] = state;
        d.logs.push(log);
        return state;
      }, true),
    listLogs: () => run((d) => d.logs, false),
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
        return { ...empty(), ...JSON.parse(await readFile(path, "utf8")) } as StoreData;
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
