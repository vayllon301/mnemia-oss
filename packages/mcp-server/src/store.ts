import { randomUUID } from "node:crypto";
import { link, mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  alignReview,
  compareReviews,
  type ArchivedFrom,
  type Card,
  type Form,
  type Idea,
  type IdeaStatus,
  type Notebook,
  type RetiredCard,
  type Review,
  termKey,
  type Term,
  type TermReview,
  type TermStatus,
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
  termReviewCounts,
  type ScheduledTerm,
} from "@mnemia/scheduler";

/**
 * Vocabulario de los cuadernos: términos (siglas, palabras nuevas) con su significado, siempre aparte de las ideas y
 * con su propia sesión de repaso. Es opcional y está apagado en cada cuaderno hasta que la persona lo quiere.
 */
export interface StoredTerm extends ScheduledTerm {
  status: TermStatus;
}

export interface AddTermInput {
  term: Term;
  status: TermStatus;
  /** Primer repaso al día siguiente (términos de una conversación): lo calcula el almacén con la zona horaria vigente. */
  deferFirstReview?: boolean;
}

export type TermReviewFailure = "not_found" | "proposed" | "lookup_only" | "not_due" | "conflict" | "full";
export type TermReviewOutcome =
  | { ok: true; state: SchedulingState; duplicate: boolean }
  | { ok: false; reason: TermReviewFailure };

/** Términos que admite una cuenta o un archivo, contando los propuestos. Es un tope técnico, no comercial. */
export const MAX_TERMS = 2_000;
export const TERMS_FULL_MESSAGE = `The vocabulary is full (${MAX_TERMS} terms at most), so nothing was saved. The person has to delete terms they do not need before saving more.`;

export interface VocabularyStore {
  /** Cuadernos con el vocabulario activado. */
  listVocabularyNotebooks(): Promise<string[]>;
  /** Activa o desactiva el vocabulario de un cuaderno, sin tocar sus términos. `false` si el cuaderno no existe. */
  setVocabulary(notebookId: string, enabled: boolean): Promise<boolean>;
  listTerms(notebookId?: string): Promise<StoredTerm[]>;
  /**
   * Guarda términos, todos del mismo cuaderno. Los que ya estaban en él (`termKey`), propuestos o no, no se guardan y
   * vuelven en `existing`. Falla entero si el cuaderno no existe o no caben.
   */
  addTerms(notebookId: string, items: AddTermInput[]): Promise<{ added: StoredTerm[]; existing: string[] }>;
  /** Pasa términos propuestos al vocabulario; devuelve los ids que cambiaron. */
  acceptTerms(ids: string[]): Promise<string[]>;
  /** Borra términos que siguen propuestos; los ya aceptados no se tocan. */
  discardTerms(ids: string[]): Promise<string[]>;
  /** Guarda un repaso de forma atómica e idempotente por `review.id`. */
  reviewTerm(review: TermReview): Promise<TermReviewOutcome>;
  /** Fechas de todos los repasos de términos, también de los borrados: cuentan para la racha. */
  listTermReviewDates(): Promise<{ termId: string; reviewedAt: string }[]>;
}

/** Por qué un repaso que llega en `at` no vale para un término guardado, si no vale. Igual en todos los almacenes. */
export function rejectTermReview(current: StoredTerm, at: string): TermReviewFailure | undefined {
  if (current.status !== "active") return "proposed";
  if (!current.term.review) return "lookup_only";
  return termReviewCounts(current.state, at) ? undefined : "not_due";
}

/** Si un repaso con un id ya usado es el mismo que se reintenta (la fecha no cuenta: quien reintenta puede volver a ponerla). */
export const isSameTermReview = (a: Omit<TermReview, "id">, b: Omit<TermReview, "id">): boolean =>
  a.termId === b.termId && a.prompt === b.prompt && a.grade === b.grade;

/** Estado inicial de un término nuevo. */
export function initialTermState(item: AddTermInput, timeZone: string | null): SchedulingState {
  const created = new Date(item.term.createdAt);
  return newSchedulingState(item.deferFirstReview ? firstReviewAt(created, timeZone) : created);
}

/** Lo que guarda el archivo JSON autoalojado. Va en una clave opcional: un lector anterior la conserva. */
export interface VocabularyData {
  notebooks: string[];
  terms: StoredTerm[];
  reviews: TermReview[];
}

interface VocabularyDocument {
  notebooks: { id: string }[];
  ideas: { id: string }[];
  settings: { timeZone: string | null };
  vocabulary?: VocabularyData;
}

/** El vocabulario sobre el documento JSON de la versión autoalojada. */
export function documentVocabulary<D extends VocabularyDocument>(
  read: <T>(fn: (data: D) => T) => Promise<T>,
  write: <T>(fn: (data: D) => [T, boolean]) => Promise<T>,
): VocabularyStore {
  const scheduler = createScheduler();
  const of = (d: D): VocabularyData => (d.vocabulary ??= { notebooks: [], terms: [], reviews: [] });
  const peek = (d: D): VocabularyData => d.vocabulary ?? { notebooks: [], terms: [], reviews: [] };
  return {
    listVocabularyNotebooks: () => read((d) => [...peek(d).notebooks]),
    setVocabulary: (notebookId, enabled) =>
      write((d) => {
        if (!d.notebooks.some((n) => n.id === notebookId)) return [false, false];
        const v = of(d);
        if (v.notebooks.includes(notebookId) === enabled) return [true, false];
        v.notebooks = enabled ? [...v.notebooks, notebookId] : v.notebooks.filter((id) => id !== notebookId);
        return [true, true];
      }),
    listTerms: (notebookId) =>
      read((d) => {
        const terms = structuredClone(peek(d).terms.filter((t) => notebookId === undefined || t.term.notebookId === notebookId));
        // Una idea borrada deja de estar enlazada sin tocar el término.
        for (const { term } of terms) if (term.ideaId !== undefined && !d.ideas.some((i) => i.id === term.ideaId)) delete term.ideaId;
        return terms;
      }),
    addTerms: (notebookId, items) =>
      write((d) => {
        if (!d.notebooks.some((n) => n.id === notebookId)) throw new Error(`Notebook ${notebookId} does not exist`);
        const v = of(d);
        const keys = new Set(v.terms.filter((t) => t.term.notebookId === notebookId).map((t) => termKey(t.term.term)));
        const added: StoredTerm[] = [];
        const existing: string[] = [];
        for (const item of items) {
          const key = termKey(item.term.term);
          if (keys.has(key)) {
            existing.push(item.term.term);
            continue;
          }
          keys.add(key);
          added.push({ term: { ...item.term, notebookId }, status: item.status, state: initialTermState(item, d.settings.timeZone) });
        }
        if (added.length > 0 && v.terms.length + added.length > MAX_TERMS) throw new Error(TERMS_FULL_MESSAGE);
        v.terms.push(...structuredClone(added));
        return [{ added, existing }, added.length > 0];
      }),
    acceptTerms: (ids) =>
      write((d) => {
        const wanted = new Set(ids);
        const changed: string[] = [];
        for (const t of of(d).terms) {
          if (!wanted.has(t.term.id) || t.status !== "proposed") continue;
          t.status = "active";
          changed.push(t.term.id);
        }
        return [changed, changed.length > 0];
      }),
    discardTerms: (ids) =>
      write((d) => {
        const wanted = new Set(ids);
        const v = of(d);
        const gone = v.terms.filter((t) => wanted.has(t.term.id) && t.status === "proposed").map((t) => t.term.id);
        v.terms = v.terms.filter((t) => !gone.includes(t.term.id));
        return [gone, gone.length > 0];
      }),
    reviewTerm: (review) =>
      write<TermReviewOutcome>((d) => {
        const v = of(d);
        const current = v.terms.find((t) => t.term.id === review.termId);
        const saved = v.reviews.find((r) => r.id === review.id);
        if (saved) {
          if (!isSameTermReview(saved, review)) return [{ ok: false, reason: "conflict" }, false];
          return [current ? { ok: true, state: { ...current.state }, duplicate: true } : { ok: false, reason: "not_found" }, false];
        }
        if (!current) return [{ ok: false, reason: "not_found" }, false];
        const reason = rejectTermReview(current, review.reviewedAt);
        if (reason) return [{ ok: false, reason }, false];
        v.reviews.push({ ...review });
        const history = v.reviews.filter((r) => r.termId === review.termId);
        current.state = stateAfterReview(scheduler, new Date(current.term.createdAt), current.state, review, () => history);
        const last = history.reduce((a, b) => (b.reviewedAt >= a.reviewedAt ? b : a));
        current.last = { prompt: last.prompt, grade: last.grade };
        return [{ ok: true, state: { ...current.state }, duplicate: false }, true];
      }),
    listTermReviewDates: () => read((d) => peek(d).reviews.map((r) => ({ termId: r.termId, reviewedAt: r.reviewedAt }))),
  };
}

/** Quita del documento el vocabulario de un cuaderno borrado. Los repasos se quedan: cuentan para la racha. */
export function removeNotebookVocabulary(d: VocabularyDocument, notebookId: string): void {
  if (!d.vocabulary) return;
  d.vocabulary.notebooks = d.vocabulary.notebooks.filter((id) => id !== notebookId);
  d.vocabulary.terms = d.vocabulary.terms.filter((t) => t.term.notebookId !== notebookId);
}

/** Tamaño de sesión ligera por defecto (coincide con el planificador). */
export const DEFAULT_SESSION_SIZE = LIGHT_SESSION_SIZE;

/** Tiempo que se conservan las tarjetas retiradas para aceptar repasos sin conexión (90 días). */
export const RETIRED_CARD_TTL_MS = 90 * 86_400_000;

export interface Settings {
  /** Zona horaria IANA de la persona; `null` mientras no la haya indicado. */
  timeZone: string | null;
  /** Ideas por sesión ligera (1–100, por defecto 15). */
  sessionSize: number;
  /** Missing in older stores means enabled. Only the owner can change it outside MCP. */
  personalizedExplanations?: boolean;
}

/** Idea almacenada con su progreso y su situación para la persona. */
export interface StoredIdea extends ScheduledIdea {
  status: IdeaStatus;
  /** Solo mientras está archivada: situación desde la que se archivó (`inbox` o `active`). */
  archivedFrom?: ArchivedFrom;
  /** Solo mientras está archivada: cuándo se archivó. */
  archivedAt?: string;
  /** Primera fecha admisible de repaso cuando la idea entra aplazada (conversación). */
  firstReviewFrom?: string;
  /** Tarjetas retiradas de la idea, con su forma inmutable y cuándo se retiraron. */
  retiredCards?: Record<string, RetiredCard>;
}

/** Entrada para añadir una idea al almacén. */
export interface AddIdeaInput {
  idea: Idea;
  /** Estado inicial; si `deferFirstReview` es true, el almacén lo calcula con la zona horaria vigente. */
  state?: SchedulingState;
  /** Las ideas entran en la bandeja o activas; se archivan después. */
  status?: Exclude<IdeaStatus, "archived">;
  /** Si es true (ideas de conversación), calcula `firstReviewFrom` y `state.due` dentro de la operación atómica. */
  deferFirstReview?: boolean;
  /** Primera fecha admisible ya fijada (ignorada si `deferFirstReview` es true). */
  firstReviewFrom?: string;
}

/** Entrada de `Store.review`: admite omitir `form` cuando llega `cardId`. */
export type StoreReviewInput = Omit<Review, "form"> & { form?: Form | undefined };

export type StoreReviewFailure =
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "before_idea" }
  | { ok: false; reason: "not_active"; status: "inbox" | "archived" }
  | { ok: false; reason: "too_early"; firstReviewFrom: string }
  | { ok: false; reason: "card_mismatch"; message: string };

export type ReviewOutcome =
  | {
      ok: true;
      /** Progreso de la idea; falta si un reintento llega cuando la idea ya se ha borrado. */
      state?: SchedulingState;
      /** Fallos (`again`) de la idea en todo su historial en este momento. */
      failures: number;
      duplicate: boolean;
      review: Review;
    }
  | StoreReviewFailure
  | { ok: false; reason: "duplicate_conflict"; existingIdeaId: string; existingReviewedAt: string };

export interface SetIdeaStatusCheckedOptions {
  onlyFrom?: IdeaStatus;
  /**
   * Situación esperada de cada idea antes del cambio (por ejemplo `"inbox"` al
   * archivar propuestas vistas en la bandeja). Si una idea existente no está en
   * esa situación, no se modifica y sale en `stale`.
   */
  expectedStatus?: IdeaStatus;
  at?: string;
  /**
   * Mapa de versión esperada (`id -> updatedAt | null`). Si se pasa, debe
   * incluir una entrada para cada id de `ids`; las ideas cuya `updatedAt` no
   * coincida no se modifican y salen en `stale`.
   */
  expectedUpdatedAt?: Readonly<Record<string, string | null>>;
}

export interface SetIdeaStatusResult {
  changed: string[];
  stale: string[];
}

/**
 * Sesión de repaso con la respuesta oculta guardada en el almacén, para poder seguirla desde otra conversación
 * u otro asistente. Solo lleva ids, la cola, el ritmo, si la respuesta ya se enseñó y el contador de pasos: ni
 * texto de la conversación ni respuestas.
 */
export interface StoredReviewSession {
  id: string;
  /** Pasos de calificación ya dados (`k` del estado): la versión optimista de la sesión. */
  step: number;
  /** Estado compacto de `review-session.ts`; el almacén lo guarda tal cual, sin interpretarlo. */
  state: Record<string, unknown>;
  /** Ya no queda nada que preguntar. */
  finished: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Una sesión sin cambios en este tiempo se da por abandonada: no se retoma y se borra. */
export const REVIEW_SESSION_TTL_MS = 24 * 3_600_000;
/** Sesiones que se conservan por cuenta como mucho (las más recientes). */
export const MAX_REVIEW_SESSIONS = 20;

export interface StoreClockOptions {
  /** Reloj inyectable para pruebas. */
  now?: () => Date;
}

export interface JsonFileStoreOptions extends StoreClockOptions {
  /** Tiempo máximo (ms) esperando el bloqueo entre procesos antes de fallar. Por defecto 5000. */
  lockTimeoutMs?: number;
  /** Espera base (ms) entre reintentos de bloqueo. Por defecto 10. */
  lockRetryMs?: number;
}

/**
 * Almacenamiento del servidor MCP. Las operaciones son pequeñas a propósito
 * para que una base de datos las implemente sin cargarlo todo en memoria.
 * La versión autoalojada guarda un JSON local; la nube de Mnemia implementa
 * esta misma interfaz sobre una base de datos.
 */
export interface CardFlagFilter {
  notebookId?: string | undefined;
  ideaIds?: readonly string[] | undefined;
  /** Solo las de ideas activas, que son las que se revisan. */
  active?: boolean | undefined;
}

/** Una pregunta señalada por la persona. Deja de estarlo cuando se corrige la tarjeta. */
export interface CardFlag {
  ideaId: string;
  notebookId: string;
  cardId: string;
  /** Qué falla, en palabras de la persona. */
  note?: string;
  flaggedAt: string;
}

export interface Store {
  listNotebooks(): Promise<Notebook[]>;
  getNotebook(id: string): Promise<Notebook | undefined>;
  createNotebook(notebook: Notebook): Promise<void>;
  /** Borra un cuaderno y sus ideas, conservando sus repasos para racha y totales. */
  deleteNotebook(id: string, options?: { at?: string }): Promise<boolean>;
  /** Conteos por cuaderno para `list_notebooks` sin cargar el contenido completo de las ideas. */
  listNotebookCounts?(nowIso: string): Promise<Map<string, { ideas: number; due: number; fresh: number; inbox: number }>>;
  /** Ideas con su progreso y situación; solo las del cuaderno si se indica. */
  listIdeas(notebookId?: string): Promise<StoredIdea[]>;
  /**
   * Como `listIdeas`, con cada idea reducida a su `ideaOutline`: para planificar, medir y buscar por tema sobre todas
   * sin cargar sus tarjetas. Quien la usa pide enteras con `getIdeas` las que enseña. `visit` recibe cada idea entera
   * antes de reducirla: quien necesita algo de su texto lo apunta ahí, sin guardarla.
   */
  listIdeaOutlines?(notebookId?: string, visit?: (whole: StoredIdea) => void): Promise<StoredIdea[]>;
  /**
   * Las ideas activas para elegir una sesión: como `listIdeaOutlines`, pero el texto de cada una se puede leer la primera
   * vez que se mira. Quien la usa las recorre enseguida y pide enteras con `getIdeas` las elegidas.
   */
  listIdeasToPlan?(notebookId?: string): Promise<ScheduledIdea[]>;
  /**
   * Cuadernos en pausa: sus ideas no entran en las sesiones que mezclan cuadernos, solo al pedir ese cuaderno.
   * Opcional: sin él, ninguno lo está.
   */
  listPausedNotebooks?(): Promise<string[]>;
  /** Preguntas que la persona ha señalado porque algo falla en ellas. Opcional: sin él, ninguna lo está. */
  listCardFlags?(filter?: CardFlagFilter): Promise<CardFlag[]>;
  getIdea(id: string): Promise<StoredIdea | undefined>;
  /** Lectura en lote por ids (mismo orden que `ids`, con `undefined` si falta alguna). */
  getIdeas?(ids: string[]): Promise<(StoredIdea | undefined)[]>;
  /** Situación actual de un subconjunto de ideas (los ids ausentes no aparecen en el mapa). */
  getIdeaStatuses?(ids: string[]): Promise<Map<string, IdeaStatus>>;
  /** Comprueba si ya existe un repaso con este id. */
  hasReview?(id: string): Promise<boolean>;
  /** Ideas pendientes en la bandeja; solo las del cuaderno si se indica. */
  listInboxIdeas?(notebookId?: string): Promise<StoredIdea[]>;
  /**
   * Inserta ideas de forma atómica validando que existan sus cuadernos y que
   * los ids sean únicos (sin reutilizar ids borrados). Si un elemento lleva
   * `deferFirstReview`, calcula su primera fecha admisible con los ajustes
   * vigentes dentro de la misma operación atómica.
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
   * Igual que `setIdeaStatus`, pero admite `expectedUpdatedAt` (con una entrada
   * obligatoria por cada id indicado) y devuelve tanto los ids cambiados como
   * los que no coincidieron (`stale`) sin tocar estos últimos.
   */
  setIdeaStatusChecked(ids: string[], status: IdeaStatus, options?: SetIdeaStatusCheckedOptions): Promise<SetIdeaStatusResult>;
  /**
   * Recupera ideas archivadas devolviendo cada una a la situación desde la que
   * se archivó (`active` si ya se había aceptado, `inbox` si nunca se aceptó).
   * Ignora las que no existen o no están archivadas.
   */
  restoreIdeas(ids: string[], options?: { at?: string }): Promise<{ id: string; status: ArchivedFrom }[]>;
  /**
   * Guarda un repaso de forma atómica e idempotente por `review.id` según la
   * situación actual de la idea (`admitReview`), y devuelve su progreso junto
   * con los fallos de la idea. Un reintento idéntico no guarda nada y devuelve
   * `duplicate: true` con el repaso original.
   */
  review(review: StoreReviewInput): Promise<ReviewOutcome>;
  /** Todos los repasos (incluidos los de ideas borradas), ordenados por `(reviewedAt, id)`. */
  listReviews(): Promise<Review[]>;
  /** Repasos en una ventana temporal opcional `[sinceIso, untilIso]` (p. ej. últimos 30 días). */
  listReviewsSince?(sinceIso: string, untilIso?: string): Promise<Review[]>;
  /** Últimos `limit` repasos en o antes de `untilIso` (más recientes primero o en orden canónico). */
  listRecentReviews?(untilIso: string, limit: number): Promise<Review[]>;
  /** Instante del último repaso en o antes de `untilIso`, o `null` si no hay ninguno. */
  getLastReviewAt?(untilIso: string): Promise<Date | null>;
  /** Ids de ideas con al menos un acierto en forma `recall` en o antes de `untilIso`. */
  listRecalledIdeaIds?(untilIso: string): Promise<Set<string>>;
  /** Total de fallos (`again`) por idea para un subconjunto de ids. */
  countIdeaFailures?(ids: string[]): Promise<Map<string, number>>;
  /** Optional indexed lookup for a small teaching context. */
  listReviewsForIdeas?(ids: string[]): Promise<Review[]>;
  getSettings(): Promise<Settings>;
  updateSettings(patch: Partial<Settings>, options?: { at?: Date }): Promise<Settings>;
  /**
   * Guarda una sesión de repaso si su paso guardado es `expectedStep` (`null`: si aún no existe). Devuelve
   * `false` sin guardar nada si otra petición la cambió antes. Al guardar, borra las sesiones de la cuenta sin
   * cambios en `REVIEW_SESSION_TTL_MS` y deja como mucho `MAX_REVIEW_SESSIONS`. Opcional: sin estos tres
   * métodos, el estado de la sesión va entero en el token.
   */
  saveReviewSession?(session: StoredReviewSession, expectedStep: number | null): Promise<boolean>;
  getReviewSession?(id: string): Promise<StoredReviewSession | undefined>;
  /** La sesión sin terminar con el cambio más reciente desde `updatedSinceIso`, si la hay; con `accepts`, de las que admite. */
  latestOpenReviewSession?(
    updatedSinceIso: string,
    accepts?: (session: StoredReviewSession) => boolean,
  ): Promise<StoredReviewSession | undefined>;
  /** Vocabulario de los cuadernos, aparte de las ideas. Opcional: sin él, no hay herramientas de términos. */
  vocabulary?: VocabularyStore;
}

/**
 * La idea con lo que leen el planificador, las medidas y la búsqueda por tema: de cada tarjeta, solo su id y su forma.
 * Sirve para elegir ideas entre muchas; no es una idea que se pueda enseñar entera ni guardar.
 */
export const ideaOutline = (idea: Idea): Idea => ({
  id: idea.id,
  notebookId: idea.notebookId,
  title: idea.title,
  rubric: idea.rubric,
  topics: idea.topics,
  links: idea.links,
  cards: idea.cards.map((c) => ({ id: c.id, form: c.form, prompt: "", media: [] })),
  createdAt: idea.createdAt,
});

/** Con estas dos lecturas se elige entre los resúmenes y se piden enteras solo las ideas elegidas. */
export const canOutline = (store: Store): boolean => Boolean(store.listIdeaOutlines && store.getIdeas);

/** Las ideas para planificar, medir o buscar por tema: resumidas si el almacén sabe hacerlo (`listIdeaOutlines`). */
export async function listOutlines(store: Store, notebookId?: string, visit?: (whole: StoredIdea) => void): Promise<StoredIdea[]> {
  if (canOutline(store)) return store.listIdeaOutlines!(notebookId, visit);
  const ideas = await store.listIdeas(notebookId);
  if (visit) ideas.forEach((idea) => visit(idea));
  return ideas;
}

/** Versión del archivo de datos autoalojado. Súbela cuando cambie su forma. */
export const STORE_VERSION = 9;

/** Forma del archivo JSON de la versión autoalojada. */
export interface StoreData {
  version: typeof STORE_VERSION;
  notebooks: Notebook[];
  ideas: Idea[];
  /** Progreso por id de idea. */
  states: Record<string, SchedulingState>;
  /** Situación actual por id de idea (`inbox`, `active` o `archived`). */
  status: Record<string, IdeaStatus>;
  /** Solo de las ideas archivadas: desde qué situación y cuándo se archivó cada una, por id de idea. */
  archived: Record<string, { from: ArchivedFrom; at: string }>;
  /** Primera fecha admisible de repaso para ideas aplazadas, por id de idea. */
  firstReviewFrom: Record<string, string>;
  /** Tarjetas retiradas de cada idea con su forma original y fecha de retirada, por id de idea. */
  retiredCards: Record<string, Record<string, RetiredCard>>;
  /** Ideas borradas (`id -> fecha de borrado`): su id no se reutiliza. */
  deletedIdeas: Record<string, string>;
  reviews: Review[];
  settings: Settings;
  /**
   * Sesiones de repaso por id. Opcional para no cambiar de versión: un lector anterior conserva la clave al
   * guardar y uno nuevo lee los archivos que no la tienen.
   */
  reviewSessions?: Record<string, StoredReviewSession>;
  /** Términos y sus repasos. Opcional por lo mismo. */
  vocabulary?: VocabularyData;
}

export const defaultSettings = (): Settings => ({ timeZone: null, sessionSize: DEFAULT_SESSION_SIZE, personalizedExplanations: true });

const empty = (): StoreData => ({
  version: STORE_VERSION,
  notebooks: [],
  ideas: [],
  states: {},
  status: {},
  archived: {},
  firstReviewFrom: {},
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

/**
 * Decide si una idea viva admite un repaso, igual en los tres almacenes y en
 * la sincronización, y devuelve el repaso con la forma de su tarjeta. Mira la
 * situación **actual** de la idea, no la que tenía en `reviewedAt`:
 * - activa: se admite;
 * - en bandeja: no;
 * - archivada: solo si se archivó desde activa y el repaso es anterior al
 *   archivado (repasos hechos sin conexión justo antes de archivarla).
 *
 * Se acepta a propósito que entre un repaso fechado mientras la idea estuvo
 * archivada o en bandeja si llega cuando ya está activa: no se guarda el
 * historial de situaciones para impedirlo. `clockSkewMs` es el margen de reloj
 * (5 min en sincronización, 0 en MCP, donde la fecha la pone el servidor).
 */
export function admitReview<T extends StoreReviewInput>(
  item: StoredIdea,
  review: T,
  clockSkewMs = 0,
): { ok: true; review: Omit<T, "form"> & { form: Form } } | StoreReviewFailure {
  const atMs = new Date(review.reviewedAt).getTime();
  if (atMs < new Date(item.idea.createdAt).getTime() - clockSkewMs) return { ok: false, reason: "before_idea" };
  const { status, archivedFrom, archivedAt } = item;
  if (status !== "active") {
    const beforeArchiving =
      archivedFrom === "active" && archivedAt !== undefined && atMs < new Date(archivedAt).getTime() + clockSkewMs;
    if (!beforeArchiving) return { ok: false, reason: "not_active", status };
  }
  if (item.firstReviewFrom && atMs < new Date(item.firstReviewFrom).getTime() - clockSkewMs) {
    return { ok: false, reason: "too_early", firstReviewFrom: item.firstReviewFrom };
  }
  const aligned = alignReview(item.idea, review, item.retiredCards);
  return aligned.ok ? aligned : { ok: false, reason: "card_mismatch", message: aligned.reason };
}

/** Fallos (`again`) de una idea entre `reviews`. */
export function failuresOf(reviews: readonly Pick<Review, "ideaId" | "grade">[], ideaId: string): number {
  let count = 0;
  for (const r of reviews) if (r.ideaId === ideaId && r.grade === "again") count += 1;
  return count;
}

/**
 * Devuelve un `updatedAt` estrictamente mayor que el anterior del elemento (y
 * que su `createdAt`), incluso si dos ediciones ocurren en el mismo milisegundo
 * o el reloj del sistema retrocede.
 */
export function nextUpdatedAt(item: { createdAt: string; updatedAt?: string | undefined }, now: Date): string {
  const prevMs = new Date(item.updatedAt ?? item.createdAt).getTime();
  return new Date(Math.max(now.getTime(), prevMs + 1)).toISOString();
}

/**
 * Comprueba si el `updatedAt` actual de una idea coincide con el valor esperado
 * (`null` exige que la idea todavía no tenga `updatedAt`).
 */
export function matchesExpectedUpdatedAt(
  currentUpdatedAt: string | undefined,
  expectedUpdatedAt: string | null,
): boolean {
  return expectedUpdatedAt === null
    ? currentUpdatedAt === undefined
    : currentUpdatedAt !== undefined &&
        new Date(currentUpdatedAt).getTime() === new Date(expectedUpdatedAt).getTime();
}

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
 * reintento del mismo repaso por MCP (misma idea, misma tarjeta o forma y misma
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
 * Comprueba si un repaso sincronizado con un `id` ya guardado es duplicado del
 * mismo repaso (misma idea, misma `reviewedAt`, misma calificación y misma
 * tarjeta o forma) o un conflicto de id.
 */
export function isSameSyncReview(
  existing: Pick<Review, "ideaId" | "cardId" | "form" | "grade" | "reviewedAt">,
  incoming: Pick<StoreReviewInput, "ideaId" | "cardId" | "form" | "grade" | "reviewedAt">,
): boolean {
  if (!isSameReviewRetry(existing, incoming)) return false;
  return new Date(existing.reviewedAt).getTime() === new Date(incoming.reviewedAt).getTime();
}

/** Normaliza `reviewedAt` a ISO UTC con milisegundos, venga como venga del dispositivo. */
export function normalizeReviewedAt(reviewedAt: string): string {
  return new Date(reviewedAt).toISOString();
}

/**
 * Valida y aplica un cambio parcial sobre los ajustes. Lanza un error si la
 * zona horaria no es IANA o el tamaño de sesión queda fuera de rango.
 */
export function applySettingsPatch(current: Settings, patch: Partial<Settings>): Settings {
  let timeZone = current.timeZone;
  if (patch.timeZone !== undefined) {
    if (patch.timeZone !== null && !isValidTimeZone(patch.timeZone)) {
      throw new RangeError(`Invalid IANA time zone: ${patch.timeZone}`);
    }
    timeZone = patch.timeZone;
  }
  let sessionSize = current.sessionSize;
  if (patch.sessionSize !== undefined) {
    if (!Number.isInteger(patch.sessionSize) || patch.sessionSize < 1 || patch.sessionSize > 100) {
      throw new RangeError("The session size must be an integer between 1 and 100");
    }
    sessionSize = patch.sessionSize;
  }
  const personalizedExplanations = patch.personalizedExplanations ?? current.personalizedExplanations ?? true;
  if (typeof personalizedExplanations !== "boolean") throw new RangeError("Expected a boolean preference");
  return { timeZone, sessionSize, personalizedExplanations };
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
type Owned = () => Promise<boolean>;

/**
 * Construye un `Store` sobre un documento que se carga y se guarda entero.
 * Las operaciones locales se encadenan en orden; las escrituras además pueden
 * tomar un bloqueo entre procesos (`withWriteLock`) y volver a leer el archivo
 * dentro del bloqueo antes de aplicar el cambio.
 */
function documentStore(
  load: (forWrite?: boolean) => Promise<StoreData>,
  save: (d: StoreData, owned: Owned) => Promise<void>,
  opts: StoreClockOptions = {},
  withWriteLock: <T>(fn: (owned: Owned) => Promise<T>) => Promise<T> = (fn) => fn(async () => true),
): Store {
  const now = opts.now ?? (() => new Date());
  let queue: Promise<unknown> = Promise.resolve();
  /** `fn` devuelve `[resultado, cambió]`; solo se guarda si cambió. */
  const runWrite = <T>(fn: (data: StoreData) => [T, boolean]): Promise<T> => {
    const next = queue.then(() =>
      withWriteLock(async (owned) => {
        const data = await load(true);
        const [result, changed] = fn(data);
        if (changed) await save(data, owned);
        return result;
      }),
    );
    queue = next.catch(() => undefined);
    return next;
  };
  const read = <T>(fn: (data: StoreData) => T): Promise<T> => {
    const next = queue.then(async () => fn(await load(false)));
    queue = next.catch(() => undefined);
    return next;
  };

  const scheduler = createScheduler();

  // Una idea sin estado o sin situación guardada (datos editados a mano) cuenta como nueva y activa.
  const stored = (data: StoreData, idea: Idea, includeRetired = false, clone = false): StoredIdea => {
    const status = getOwn(data.status, idea.id) ?? "active";
    const archived = status === "archived" ? getOwn(data.archived, idea.id) : undefined;
    const firstReviewFrom = getOwn(data.firstReviewFrom, idea.id);
    const retiredCards = includeRetired ? getOwn(data.retiredCards, idea.id) : undefined;
    const rawState = getOwn(data.states, idea.id);
    const state = rawState ? (clone ? { ...rawState } : rawState) : newSchedulingState(new Date(idea.createdAt));
    return {
      idea: clone ? structuredClone(idea) : idea,
      state,
      status,
      ...(archived ? { archivedFrom: archived.from, archivedAt: archived.at } : {}),
      ...(firstReviewFrom !== undefined ? { firstReviewFrom } : {}),
      ...(retiredCards && Object.keys(retiredCards).length > 0
        ? { retiredCards: clone ? structuredClone(retiredCards) : retiredCards }
        : {}),
    };
  };

  /** Cambia la situación de una idea; el origen y la fecha del archivado solo existen mientras está archivada. */
  const changeStatus = (d: StoreData, id: string, from: IdeaStatus, to: IdeaStatus, atIso: string) => {
    setOwn(d.status, id, to);
    if (to === "archived" && from !== "archived") setOwn(d.archived, id, { from, at: new Date(atIso).toISOString() });
    else if (to !== "archived") deleteOwn(d.archived, id);
  };

  const removeIdeas = (d: StoreData, removedIds: Set<string>, atIso: string) => {
    if (removedIds.size === 0) return;
    const atDate = new Date(atIso);
    for (const id of removedIds) {
      setOwn(d.deletedIdeas, id, atDate.toISOString());
      for (const record of [d.states, d.status, d.archived, d.firstReviewFrom, d.retiredCards]) {
        deleteOwn(record as Record<string, unknown>, id);
      }
    }
    d.ideas = d.ideas
      .filter((i) => !removedIds.has(i.id))
      .map((i) =>
        i.links.some((l) => removedIds.has(l.ideaId))
          ? {
              ...i,
              links: i.links.filter((l) => !removedIds.has(l.ideaId)),
              updatedAt: nextUpdatedAt(i, atDate),
            }
          : i,
      );
  };

  const setIdeaStatusChecked: Store["setIdeaStatusChecked"] = (ids, status, options) =>
    runWrite((d) => {
      const uniqueIds = [...new Set(ids)];
      const expectedMap = options?.expectedUpdatedAt;
      if (expectedMap !== undefined) {
        for (const id of uniqueIds) {
          if (!Object.hasOwn(expectedMap, id)) {
            throw new RangeError(`expectedUpdatedAt is missing for idea ${id}`);
          }
        }
      }
      const byId = new Map(d.ideas.map((i) => [i.id, i]));
      const atIso = options?.at ?? now().toISOString();
      const changed: string[] = [];
      const stale: string[] = [];
      for (const id of uniqueIds) {
        const idea = byId.get(id);
        if (!idea) continue;
        const current = getOwn(d.status, id) ?? "active";
        if (options?.onlyFrom && current !== options.onlyFrom) continue;
        if (options?.expectedStatus !== undefined && current !== options.expectedStatus) {
          stale.push(id);
          continue;
        }
        if (expectedMap !== undefined && !matchesExpectedUpdatedAt(idea.updatedAt, expectedMap[id]!)) {
          stale.push(id);
          continue;
        }
        if (current === status) continue;
        changeStatus(d, id, current, status, atIso);
        changed.push(id);
      }
      return [{ changed, stale }, changed.length > 0];
    });

  const ensureReviewsSorted = (reviews: Review[]): boolean => {
    for (let i = 1; i < reviews.length; i += 1) {
      if (compareReviews(reviews[i - 1]!, reviews[i]!) > 0) return false;
    }
    return true;
  };

  const insertReviewSorted = (reviews: Review[], saved: Review): void => {
    if (reviews.length === 0 || compareReviews(reviews[reviews.length - 1]!, saved) <= 0) {
      reviews.push(saved);
      return;
    }
    let lo = 0;
    let hi = reviews.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (compareReviews(reviews[mid]!, saved) <= 0) lo = mid + 1;
      else hi = mid;
    }
    reviews.splice(lo, 0, saved);
  };

  return {
    listNotebooks: () => read((d) => d.notebooks.map((n) => ({ ...n }))),
    getNotebook: (id) =>
      read((d) => {
        const nb = d.notebooks.find((x) => x.id === id);
        return nb ? { ...nb } : undefined;
      }),
    createNotebook: (notebook) =>
      runWrite((d) => {
        if (d.notebooks.some((n) => n.id === notebook.id)) {
          throw new Error(`Notebook ${notebook.id} already exists`);
        }
        d.notebooks.push({ ...notebook });
        return [undefined, true];
      }),
    deleteNotebook: (id, options) =>
      runWrite((d) => {
        const idx = d.notebooks.findIndex((n) => n.id === id);
        if (idx === -1) return [false, false];
        const atIso = options?.at ?? now().toISOString();
        const ownIds = new Set(d.ideas.filter((i) => i.notebookId === id).map((i) => i.id));
        removeIdeas(d, ownIds, atIso);
        d.notebooks.splice(idx, 1);
        removeNotebookVocabulary(d, id);
        return [true, true];
      }),
    listNotebookCounts: (nowIso) =>
      read((d) => {
        const t = Date.parse(nowIso);
        const counts = new Map<string, { ideas: number; due: number; fresh: number; inbox: number }>();
        for (const idea of d.ideas) {
          let c = counts.get(idea.notebookId);
          if (!c) {
            c = { ideas: 0, due: 0, fresh: 0, inbox: 0 };
            counts.set(idea.notebookId, c);
          }
          const status = getOwn(d.status, idea.id) ?? "active";
          if (status === "active") {
            c.ideas += 1;
            const rawState = getOwn(d.states, idea.id);
            const dueMs = Date.parse(rawState ? rawState.due : idea.createdAt);
            if (dueMs <= t) {
              if (!rawState || rawState.phase === "new") c.fresh += 1;
              else c.due += 1;
            }
          } else if (status === "inbox") {
            c.inbox += 1;
          }
        }
        return counts;
      }),
    listIdeas: (notebookId) =>
      read((d) => d.ideas.filter((i) => !notebookId || i.notebookId === notebookId).map((i) => stored(d, i, false, true))),
    getIdea: (id) =>
      read((d) => {
        const idea = d.ideas.find((i) => i.id === id);
        return idea && stored(d, idea, true, true);
      }),
    getIdeas: (ids) =>
      read((d) => {
        if (ids.length <= 4) {
          return ids.map((id) => {
            const idea = d.ideas.find((i) => i.id === id);
            return idea && stored(d, idea, true, true);
          });
        }
        const byId = new Map(d.ideas.map((i) => [i.id, i]));
        return ids.map((id) => {
          const idea = byId.get(id);
          return idea && stored(d, idea, true, true);
        });
      }),
    getIdeaStatuses: (ids) =>
      read((d) => {
        const wanted = new Set(ids);
        const statuses = new Map<string, IdeaStatus>();
        for (const idea of d.ideas) {
          if (wanted.has(idea.id)) statuses.set(idea.id, getOwn(d.status, idea.id) ?? "active");
        }
        return statuses;
      }),
    hasReview: (id) => read((d) => d.reviews.some((r) => r.id === id)),
    listInboxIdeas: (notebookId) =>
      read((d) =>
        d.ideas
          .filter((i) => (!notebookId || i.notebookId === notebookId) && (getOwn(d.status, i.id) ?? "active") === "inbox")
          .map((i) => stored(d, i, false, true)),
      ),
    addIdeas: (items) =>
      runWrite((d) => {
        const notebookIds = new Set(d.notebooks.map((n) => n.id));
        const existingIds = new Set(d.ideas.map((i) => i.id));
        const batchIds = new Set<string>();
        for (const item of items) {
          if (!notebookIds.has(item.idea.notebookId)) {
            throw new Error(`Notebook ${item.idea.notebookId} does not exist`);
          }
          const id = item.idea.id;
          if (batchIds.has(id) || existingIds.has(id)) {
            throw new Error(`Idea ${id} already exists`);
          }
          if (getOwn(d.deletedIdeas, id) !== undefined) {
            throw new Error(`The id of a deleted idea cannot be reused: ${id}`);
          }
          batchIds.add(id);
        }
        const settings = { ...defaultSettings(), ...d.settings };
        const added: StoredIdea[] = [];
        for (const item of items) {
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
          const storedIdea = structuredClone(item.idea);
          d.ideas.push(storedIdea);
          setOwn(d.states, item.idea.id, { ...state });
          setOwn(d.status, item.idea.id, item.status ?? "active");
          if (firstReviewFrom !== undefined) setOwn(d.firstReviewFrom, item.idea.id, firstReviewFrom);
          added.push(stored(d, storedIdea, false, true));
        }
        return [added, items.length > 0];
      }),
    updateIdeas: (ids, change) =>
      runWrite((d) => {
        const at = now();
        const idSet = new Set(ids);
        const found = new Map<string, Idea>();
        const indexById = new Map<string, number>();
        for (let idx = 0; idx < d.ideas.length; idx += 1) {
          const idea = d.ideas[idx]!;
          if (idSet.has(idea.id)) {
            found.set(idea.id, idea);
            indexById.set(idea.id, idx);
          }
        }
        // `change` recibe copias: lo que toque sin devolverlo en `save` no se guarda.
        const { save, result } = change(structuredClone(found));
        const pending: { index: number; id: string; idea: Idea; retiredCards: Record<string, RetiredCard> }[] = [];
        for (const [id, idea] of save) {
          const current = found.get(id);
          if (!current) continue;
          const baseDate = idea.updatedAt !== undefined ? new Date(idea.updatedAt) : at;
          const updated: Idea = {
            ...idea,
            id,
            notebookId: current.notebookId,
            updatedAt: nextUpdatedAt(current, baseDate),
          };
          const merged = mergeRetiredCards(current.cards, updated.cards, getOwn(d.retiredCards, id), at);
          if (!merged.ok) {
            throw new Error(
              `The form of card ${merged.cardId} cannot change (${merged.expectedForm} → ${merged.receivedForm}): create another card`,
            );
          }
          pending.push({ index: indexById.get(id)!, id, idea: updated, retiredCards: merged.retiredCards });
        }
        for (const edit of pending) {
          d.ideas[edit.index] = structuredClone(edit.idea);
          if (Object.keys(edit.retiredCards).length > 0) setOwn(d.retiredCards, edit.id, edit.retiredCards);
          else deleteOwn(d.retiredCards, edit.id);
        }
        return [result, pending.length > 0];
      }),
    deleteIdea: (id, options) =>
      runWrite((d) => {
        if (!d.ideas.some((i) => i.id === id)) return [false, false];
        removeIdeas(d, new Set([id]), options?.at ?? now().toISOString());
        return [true, true];
      }),
    setIdeaStatusChecked,
    setIdeaStatus: async (ids, status, options) => (await setIdeaStatusChecked(ids, status, options)).changed,
    restoreIdeas: (ids, options) =>
      runWrite((d) => {
        const known = new Set(d.ideas.map((i) => i.id));
        const atIso = options?.at ?? now().toISOString();
        const restored: { id: string; status: ArchivedFrom }[] = [];
        for (const id of new Set(ids)) {
          if (!known.has(id) || getOwn(d.status, id) !== "archived") continue;
          const target = getOwn(d.archived, id)?.from ?? "inbox";
          changeStatus(d, id, "archived", target, atIso);
          restored.push({ id, status: target });
        }
        return [restored, restored.length > 0];
      }),
    review: (review) =>
      runWrite<ReviewOutcome>((d) => {
        const reviewedAt = normalizeReviewedAt(review.reviewedAt);

        // Lo idempotente es la escritura: un reintento no guarda nada y su feedback sale del estado actual.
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
          return [
            {
              ok: true,
              ...(idea ? { state: { ...stored(d, idea).state } } : {}),
              failures: failuresOf(d.reviews, existing.ideaId),
              duplicate: true,
              review: { ...existing },
            },
            false,
          ];
        }

        const idea = d.ideas.find((i) => i.id === review.ideaId);
        if (!idea) return [{ ok: false, reason: "not_found" }, false];
        const current = stored(d, idea, true);
        const admitted = admitReview(current, review);
        if (!admitted.ok) return [admitted, false];
        const saved: Review = { ...admitted.review, reviewedAt };
        insertReviewSorted(d.reviews, saved);
        const history = () => d.reviews.filter((r) => r.ideaId === idea.id);
        const state = stateAfterReview(scheduler, new Date(idea.createdAt), current.state, saved, history);
        setOwn(d.states, idea.id, state);
        return [{ ok: true, state: { ...state }, failures: failuresOf(d.reviews, idea.id), duplicate: false, review: { ...saved } }, true];
      }),
    listReviews: () =>
      read((d) => {
        const list = ensureReviewsSorted(d.reviews) ? d.reviews : [...d.reviews].sort(compareReviews);
        return list.map((r) => ({ ...r }));
      }),
    listReviewsSince: (sinceIso, untilIso) =>
      read((d) => {
        const sinceMs = Date.parse(sinceIso);
        const untilMs = untilIso !== undefined ? Date.parse(untilIso) : Infinity;
        const matched: Review[] = [];
        let sorted = true;
        for (const r of d.reviews) {
          const t = Date.parse(r.reviewedAt);
          if (t < sinceMs || t > untilMs) continue;
          if (matched.length > 0 && compareReviews(matched[matched.length - 1]!, r) > 0) sorted = false;
          matched.push({ ...r });
        }
        return sorted ? matched : matched.sort(compareReviews);
      }),
    listRecentReviews: (untilIso, limit) =>
      read((d) => {
        if (limit <= 0 || d.reviews.length === 0) return [];
        const untilMs = Date.parse(untilIso);
        const list = ensureReviewsSorted(d.reviews) ? d.reviews : [...d.reviews].sort(compareReviews);
        const out: Review[] = [];
        for (let i = list.length - 1; i >= 0 && out.length < limit; i -= 1) {
          const r = list[i]!;
          if (Date.parse(r.reviewedAt) <= untilMs) out.push({ ...r });
        }
        return out;
      }),
    getLastReviewAt: (untilIso) =>
      read((d) => {
        const untilMs = Date.parse(untilIso);
        let latest = -Infinity;
        for (const r of d.reviews) {
          const t = Date.parse(r.reviewedAt);
          if (t <= untilMs && t > latest) latest = t;
        }
        return Number.isFinite(latest) ? new Date(latest) : null;
      }),
    listRecalledIdeaIds: (untilIso) =>
      read((d) => {
        const untilMs = Date.parse(untilIso);
        const ids = new Set<string>();
        for (const r of d.reviews) {
          if (r.form === "recall" && r.grade !== "again" && Date.parse(r.reviewedAt) <= untilMs) ids.add(r.ideaId);
        }
        return ids;
      }),
    countIdeaFailures: (ids) =>
      read((d) => {
        const out = new Map<string, number>();
        if (ids.length === 0) return out;
        const wanted = new Set(ids);
        for (const r of d.reviews) {
          if (r.grade === "again" && wanted.has(r.ideaId)) {
            out.set(r.ideaId, (out.get(r.ideaId) ?? 0) + 1);
          }
        }
        return out;
      }),
    listReviewsForIdeas: (ids) =>
      read((d) => {
        if (ids.length === 0) return [];
        const wanted = new Set(ids);
        const matched: Review[] = [];
        let sorted = true;
        for (const r of d.reviews) {
          if (!wanted.has(r.ideaId)) continue;
          if (matched.length > 0 && compareReviews(matched[matched.length - 1]!, r) > 0) sorted = false;
          matched.push({ ...r });
        }
        return sorted ? matched : matched.sort(compareReviews);
      }),
    getSettings: () => read((d) => ({ ...defaultSettings(), ...d.settings })),
    updateSettings: (patch, options) =>
      runWrite((d) => {
        const current = { ...defaultSettings(), ...d.settings };
        const next = applySettingsPatch(current, patch);
        const tzChanged = next.timeZone !== current.timeZone;
        const changed = tzChanged || next.sessionSize !== current.sessionSize || next.personalizedExplanations !== current.personalizedExplanations;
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
        return [{ ...next }, true];
      }),
    saveReviewSession: (session, expectedStep) =>
      runWrite((d) => {
        const sessions = d.reviewSessions ?? {};
        const current = getOwn(sessions, session.id);
        if (expectedStep === null ? current !== undefined : current?.step !== expectedStep) return [false, false];
        setOwn(sessions, session.id, structuredClone(session));
        const cutoff = Date.parse(session.updatedAt) - REVIEW_SESSION_TTL_MS;
        const kept = Object.values(sessions)
          .filter((s) => s.id === session.id || Date.parse(s.updatedAt) >= cutoff)
          .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
          .slice(0, MAX_REVIEW_SESSIONS);
        d.reviewSessions = {};
        for (const s of kept) setOwn(d.reviewSessions, s.id, s);
        return [true, true];
      }),
    getReviewSession: (id) =>
      read((d) => {
        const found = d.reviewSessions ? getOwn(d.reviewSessions, id) : undefined;
        return found ? structuredClone(found) : undefined;
      }),
    latestOpenReviewSession: (updatedSinceIso, accepts) =>
      read((d) => {
        let latest: StoredReviewSession | undefined;
        for (const s of Object.values(d.reviewSessions ?? {})) {
          if (s.finished || s.updatedAt < updatedSinceIso || accepts?.(s) === false) continue;
          if (!latest || s.updatedAt > latest.updatedAt) latest = s;
        }
        return latest ? structuredClone(latest) : undefined;
      }),
    vocabulary: documentVocabulary<StoreData>(read, runWrite),
  };
}

export function memoryStore(initial: StoreData = empty(), opts: StoreClockOptions = {}): Store {
  let data = structuredClone(initial);
  if (data.reviews.length > 1) data.reviews.sort(compareReviews);
  return documentStore(
    async (forWrite = true) => (forWrite ? structuredClone(data) : data),
    async (d) => {
      data = d;
    },
    opts,
  );
}

// Bloqueo entre procesos de una misma máquina para el archivo JSON. El bloqueo
// `<archivo>.lock` se crea ya escrito (candidato + `link`) con PID, token y
// fecha. Nunca se quita a un proceso vivo: solo se retira el de un PID muerto,
// el de contenido no válido y el que lleva el PID de este proceso pero es
// anterior a su arranque (un contenedor que reinicia con el mismo PID).

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_LOCK_RETRY_MS = 10;
/** Momento en que arrancó este proceso: un bloqueo anterior con su mismo PID es de un proceso que ya no existe. */
const PROCESS_START_MS = Date.now() - process.uptime() * 1000;
/** Bloqueos que este módulo tiene o intenta tomar ahora (protegen la regla anterior si el reloj retrocede). */
const ownTokens = new Set<string>();

/** Contenido leído de un archivo de bloqueo. */
export interface LockFile {
  raw: string;
  /** Solo si el contenido es válido. */
  meta?: { pid: number; token: string; createdAt: number };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: el proceso existe pero es de otro usuario.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readLock(lockPath: string): Promise<LockFile | null> {
  let raw: string;
  try {
    raw = await readFile(lockPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  try {
    const { pid, token, createdAt } = JSON.parse(raw) as Record<string, unknown>;
    if (Number.isInteger(pid) && (pid as number) > 0 && typeof token === "string" && token && Number.isFinite(createdAt)) {
      return { raw, meta: { pid: pid as number, token, createdAt: createdAt as number } };
    }
  } catch {
    // Contenido no válido: abandonado.
  }
  return { raw };
}

function isAbandoned({ meta }: LockFile): boolean {
  if (!meta) return true;
  if (meta.pid === process.pid) return meta.createdAt < PROCESS_START_MS && !ownTokens.has(meta.token);
  return !isProcessAlive(meta.pid);
}

/**
 * Enlaza un candidato ya escrito al destino de bloqueo de forma atómica.
 * Convierte errores de sistemas de archivos sin enlaces duros (exFAT, FAT) en
 * un mensaje claro en español.
 */
export async function linkLockFile(
  candPath: string,
  targetPath: string,
  linkImpl: (existingPath: string, newPath: string) => Promise<void> = link,
): Promise<boolean> {
  try {
    await linkImpl(candPath, targetPath);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "ENOSYS") {
      throw new Error(
        `The file system of ${dirname(targetPath)} does not support hard links (for example exFAT or FAT), which the lock ${targetPath} needs to be safe. Move the data file to a compatible local file system (APFS, ext4, NTFS, etc.).`,
        { cause: err },
      );
    }
    throw err;
  }
}

/**
 * Retira un bloqueo abandonado sin quitárselo a quien lo haya tomado entre
 * medias: lo aparta con `rename` y solo lo borra si es el que se vio; si es
 * otro, lo devuelve a su sitio (si ya hay uno nuevo, el dueño del apartado lo
 * notará al comprobar la propiedad antes de guardar). Exportada para pruebas.
 */
export async function reapLock(lockPath: string, seen: LockFile): Promise<void> {
  const aside = `${lockPath}.${process.pid}.${randomUUID()}.reap`;
  try {
    await rename(lockPath, aside);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  const taken = await readLock(aside);
  const same = seen.meta ? taken?.meta?.token === seen.meta.token : taken !== null && !taken.meta && taken.raw === seen.raw;
  if (!same) await link(aside, lockPath).catch(() => undefined);
  await unlink(aside).catch(() => undefined);
}

/** Borra los temporales (`.tmp`, `.cand`, `.reap`) que dejaron procesos ya muertos. */
async function removeOrphans(dataPath: string): Promise<void> {
  const dir = dirname(dataPath);
  const prefix = `${basename(dataPath)}.`;
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const pid = name.startsWith(prefix) ? /\.(\d+)\.[\w-]+\.(?:tmp|cand|reap)$/.exec(name)?.[1] : undefined;
    if (pid && !isProcessAlive(Number(pid))) await unlink(join(dir, name)).catch(() => undefined);
  }
}

const ORPHAN_SWEEP_INTERVAL_MS = 60_000;

async function withFileLock<T>(
  dataPath: string,
  fn: (owned: Owned) => Promise<T>,
  {
    lockTimeoutMs,
    lockRetryMs,
    shouldSweepOrphans,
    onOrphansSwept,
  }: {
    lockTimeoutMs: number;
    lockRetryMs: number;
    shouldSweepOrphans: (reaped: boolean) => boolean;
    onOrphansSwept: () => void;
  },
): Promise<T> {
  const lockPath = `${dataPath}.lock`;
  const token = randomUUID();
  const cand = `${lockPath}.${process.pid}.${token}.cand`;
  const deadline = Date.now() + lockTimeoutMs;
  const owned: Owned = async () => (await readLock(lockPath))?.meta?.token === token;
  await mkdir(dirname(lockPath), { recursive: true });
  ownTokens.add(token);
  let reaped = false;
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await writeFile(cand, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }), { flag: "wx" });
        if (await linkLockFile(cand, lockPath)) break;
      } finally {
        await unlink(cand).catch(() => undefined);
      }
      const seen = await readLock(lockPath);
      if (!seen) continue;
      if (isAbandoned(seen)) {
        await reapLock(lockPath, seen);
        reaped = true;
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Could not get the lock ${lockPath} in ${lockTimeoutMs} ms: the process with PID ${seen.meta!.pid} holds it and is still alive. If no Mnemia server is writing (or that PID now belongs to another program), stop the Mnemia servers that use ${dataPath} and delete ${lockPath}.`,
        );
      }
      const delay = Math.min(50, lockRetryMs * (1 + Math.min(attempt, 4))) * (0.5 + Math.random());
      await new Promise((resolve) => setTimeout(resolve, Math.min(delay, deadline - Date.now())));
    }
    try {
      if (shouldSweepOrphans(reaped)) {
        await removeOrphans(dataPath);
        onOrphansSwept();
      }
      return await fn(owned);
    } finally {
      if (await owned().catch(() => false)) await unlink(lockPath).catch(() => undefined);
    }
  } finally {
    ownTokens.delete(token);
  }
}

/**
 * Guarda todo en un JSON local. Varios procesos de la misma máquina (por
 * ejemplo Claude Desktop y Claude Code con la ruta por defecto) pueden usarlo a
 * la vez sin perder escrituras confirmadas: cada escritura toma el bloqueo,
 * relee el archivo dentro de él, escribe a un temporal propio con `fsync`,
 * comprueba que el bloqueo sigue siendo suyo y lo sustituye con `rename`. Las
 * lecturas comprueban `stat` y solo vuelven a leer y parsear el archivo si
 * cambió en disco. Requiere un sistema de archivos local con enlaces duros (no
 * NFS, SMB, exFAT ni FAT).
 */
export function jsonFileStore(path: string, opts: JsonFileStoreOptions = {}): Store {
  let lastOrphanSweepMs = 0;
  let cached: { mtimeNs: bigint; size: bigint; ino: bigint; data: StoreData } | undefined;
  const lockOpts = {
    lockTimeoutMs: opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
    lockRetryMs: opts.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS,
    shouldSweepOrphans: (reaped: boolean) => reaped || lastOrphanSweepMs === 0 || Date.now() - lastOrphanSweepMs >= ORPHAN_SWEEP_INTERVAL_MS,
    onOrphansSwept: () => {
      lastOrphanSweepMs = Date.now();
    },
  };
  return documentStore(
    async (forWrite = true) => {
      if (cached) {
        try {
          const st = await stat(path, { bigint: true });
          if (st.mtimeNs === cached.mtimeNs && st.size === cached.size && st.ino === cached.ino) {
            return forWrite ? structuredClone(cached.data) : cached.data;
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            cached = undefined;
            return empty();
          }
          throw err;
        }
      }
      let raw: string;
      let fileStat: { mtimeNs: bigint; size: bigint; ino: bigint };
      let fh: Awaited<ReturnType<typeof open>>;
      try {
        fh = await open(path, "r");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          cached = undefined;
          return empty();
        }
        throw err;
      }
      try {
        const st = await fh.stat({ bigint: true });
        fileStat = { mtimeNs: st.mtimeNs, size: st.size, ino: st.ino };
        raw = await fh.readFile("utf8");
      } finally {
        await fh.close();
      }
      if (!raw.trim()) {
        cached = undefined;
        throw new Error(
          `The data file ${path} is empty and cannot be read. Restore a copy, or move it away to start over.`,
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        cached = undefined;
        throw new Error(
          `The data file ${path} is truncated or is not valid JSON. Restore a copy, or move it away to start over.`,
        );
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        cached = undefined;
        throw new Error(
          `The data file ${path} does not have a valid format. Restore a copy, or move it away to start over.`,
        );
      }
      const saved = parsed as Partial<StoreData> & { version?: number };
      // Los archivos de otra versión (los primeros no llevaban número) no se convierten solos.
      if (saved.version !== STORE_VERSION) {
        cached = undefined;
        throw new Error(
          `${path} is from another version of Mnemia (${saved.version ?? 1}; this one uses ${STORE_VERSION}). Move it away to start over.`,
        );
      }
      const data = { ...empty(), ...saved, settings: { ...defaultSettings(), ...saved.settings } };
      // Compatibilidad con archivos versión 9 anteriores que aún lleven `explanation` en sus ideas.
      if (Array.isArray(data.ideas)) {
        data.ideas = data.ideas.map((idea) => {
          if (!idea || typeof idea !== "object" || !("explanation" in idea)) return idea;
          const { explanation: _legacy, ...clean } = idea as Idea & { explanation?: unknown };
          return clean;
        });
      }
      if (Array.isArray(data.reviews) && data.reviews.length > 1) {
        data.reviews.sort(compareReviews);
      }
      cached = { ...fileStat, data };
      return forWrite ? structuredClone(data) : data;
    },
    async (data, owned) => {
      cached = undefined;
      const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
      try {
        const fh = await open(tmp, "wx");
        let fileStat: { mtimeNs: bigint; size: bigint; ino: bigint };
        try {
          await fh.writeFile(JSON.stringify(data), "utf8");
          await fh.sync();
          const st = await fh.stat({ bigint: true });
          fileStat = { mtimeNs: st.mtimeNs, size: st.size, ino: st.ino };
        } finally {
          await fh.close();
        }
        if (!(await owned())) {
          throw new Error(`The lock ${path}.lock was lost before saving: ${path} was not overwritten.`);
        }
        await rename(tmp, path);
        cached = { ...fileStat, data };
      } catch (err) {
        await unlink(tmp).catch(() => undefined);
        throw err;
      }
    },
    opts,
    (fn) => withFileLock(path, fn, lockOpts),
  );
}
