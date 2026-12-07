import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Card, Deck, ReviewLog } from "@mnemia/format";
import type { SchedulingState } from "@mnemia/scheduler";

export interface StoreData {
  decks: Deck[];
  cards: Card[];
  states: Record<string, SchedulingState>;
  logs: ReviewLog[];
}

/**
 * Almacenamiento del servidor MCP. La versión autoalojada guarda todo en un
 * JSON local; la nube de Mnemia implementará esta misma interfaz contra la API.
 */
export interface Store {
  load(): Promise<StoreData>;
  save(data: StoreData): Promise<void>;
}

const empty = (): StoreData => ({ decks: [], cards: [], states: {}, logs: [] });

export function memoryStore(initial: StoreData = empty()): Store {
  let data = structuredClone(initial);
  return {
    load: async () => structuredClone(data),
    save: async (d) => {
      data = structuredClone(d);
    },
  };
}

export function jsonFileStore(path: string): Store {
  return {
    async load() {
      try {
        return { ...empty(), ...JSON.parse(await readFile(path, "utf8")) } as StoreData;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return empty();
        throw err;
      }
    },
    async save(data) {
      await mkdir(dirname(path), { recursive: true });
      const tmp = `${path}.tmp`;
      await writeFile(tmp, JSON.stringify(data, null, 2));
      await rename(tmp, path);
    },
  };
}
