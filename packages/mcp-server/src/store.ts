import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname } from "node:path";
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

/**
 * Tiempo mínimo que se conservan los intervalos cerrados del historial de
 * situaciones de una idea (90 días, alineado con el plazo sin conexión).
 */
export const STATUS_HISTORY_TTL_MS = 90 * 86_400_000;

/** Máximo de transiciones conservadas en el historial de situaciones de cada idea. */
export const MAX_STATUS_HISTORY = 64;

/** Tiempo que se recuerda un repaso rechazado para devolver el mismo rechazo al reenviarlo (90 días). */
export const REJECTED_REVIEW_TTL_MS = 90 * 86_400_000;

/** Máximo de rechazos de repaso recordados por cuenta/almacén dentro de la ventana de 90 días. */
export const MAX_REJECTED_REVIEWS = 5_000;

export interface Settings {
  /** Zona horaria IANA de la persona; `null` mientras no la haya indicado. */
  timeZone: string | null;
  /** Ideas por sesión ligera (1–100, por defecto 15). */
  sessionSize: number;
}

/** Cambio registrado en la situación de una idea. */
export interface StatusChange {
  status: IdeaStatus;
  at: string;
}

/** Idea almacenada con su progreso y su situación para la persona. */
export interface StoredIdea extends ScheduledIdea {
  status: IdeaStatus;
  /** Solo cuando `status === "archived"`: situación desde la que se archivó (`inbox` o `active`). */
  archivedFrom?: ArchivedFrom;
  /** Historial acotado de cambios de situación de la idea. */
  statusHistory?: StatusChange[];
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
  status?: IdeaStatus;
  /** Si es true (ideas de conversación), calcula `firstReviewFrom` y `state.due` dentro de la operación atómica. */
  deferFirstReview?: boolean;
  /** Primera fecha admisible ya fijada (ignorada si `deferFirstReview` es true). */
  firstReviewFrom?: string;
}

/** Entrada de `Store.review`: admite omitir `form` cuando llega `cardId`. */
export type StoreReviewInput = Omit<Review, "form"> & { form?: Form | undefined };

export type StoreReviewFailure =
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "not_active"; status: IdeaStatus }
  | { ok: false; reason: "too_early"; firstReviewFrom: string }
  | { ok: false; reason: "card_mismatch"; message: string };

export type ReviewOutcome =
  | { ok: true; state?: SchedulingState; failures: number; duplicate: boolean; deleted?: boolean; review: Review }
  | StoreReviewFailure
  | { ok: false; reason: "duplicate_conflict"; existingIdeaId: string; existingReviewedAt: string };

export interface StoreReviewOptions {
  /** Si es false (p. ej. `reviewId` autogenerado que el cliente no conoce), no guarda rechazos. Por defecto `true`. */
  rememberRejection?: boolean;
  /** Si es false (p. ej. MCP, donde la fecha la pone el servidor), no exige misma `reviewedAt` al comparar un rechazo recordado. Por defecto `true`. */
  matchReviewedAt?: boolean;
}

/** Contenido relevante de un repaso para decidir si un reenvío tras rechazo es idéntico o corregido. */
export interface ReviewContentSnapshot {
  ideaId: string;
  reviewedAt: string;
  grade: Review["grade"];
  cardId?: string;
  form?: Form;
  pace?: Review["pace"];
  confidence?: number;
  durationMs?: number;
}

/** Rechazo recordado en el almacén autoalojado/memoria para devolver el mismo error si se reenvía igual. */
export interface StoredRejection {
  content: ReviewContentSnapshot;
  outcome: StoreReviewFailure;
  rejectedAt: string;
}

export interface StoreClockOptions {
  /** Reloj inyectable para pruebas. */
  now?: () => Date;
}

export interface JsonFileStoreOptions extends StoreClockOptions {
  /** Tiempo máximo (ms) esperando el bloqueo entre procesos antes de fallar. Por defecto 5000. */
  lockTimeoutMs?: number;
  /** Edad (ms) a partir de la cual un bloqueo sin confirmación de vida se considera abandonado. Por defecto 30000. */
  lockStaleMs?: number;
  /** Espera base (ms) entre reintentos de bloqueo. Por defecto 10. */
  lockRetryMs?: number;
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
   * Recupera ideas archivadas devolviendo cada una a la situación desde la que
   * se archivó (`active` si ya se había aceptado, `inbox` si nunca se aceptó).
   * Ignora las que no existen o no están archivadas.
   */
  restoreIdeas(ids: string[], options?: { at?: string }): Promise<{ id: string; status: ArchivedFrom }[]>;
  /**
   * Guarda un repaso de forma atómica e idempotente por `review.id`, respetando
   * el historial de situaciones en `reviewedAt`, borrado, primera fecha admisible,
   * tarjetas retiradas y rechazos recordados, y devuelve su progreso junto con
   * los fallos acumulados hasta ese repaso.
   */
  review(review: StoreReviewInput, options?: StoreReviewOptions): Promise<ReviewOutcome>;
  /** Todos los repasos (incluidos los de ideas borradas), ordenados por `(reviewedAt, id)`. */
  listReviews(): Promise<Review[]>;
  getSettings(): Promise<Settings>;
  updateSettings(patch: Partial<Settings>, options?: { at?: Date }): Promise<Settings>;
}

/** Versión del archivo de datos autoalojado. Súbela cuando cambie su forma. */
export const STORE_VERSION = 6;

/** Forma del archivo JSON de la versión autoalojada. */
export interface StoreData {
  version: typeof STORE_VERSION;
  notebooks: Notebook[];
  ideas: Idea[];
  /** Progreso por id de idea. */
  states: Record<string, SchedulingState>;
  /** Situación actual por id de idea (`inbox`, `active` o `archived`). */
  status: Record<string, IdeaStatus>;
  /** Historial acotado de cambios de situación por id de idea. */
  statusHistory: Record<string, StatusChange[]>;
  /** Primera fecha admisible de repaso para ideas aplazadas, por id de idea. */
  firstReviewFrom: Record<string, string>;
  /** Tarjetas retiradas de cada idea con su forma original y fecha de retirada, por id de idea. */
  retiredCards: Record<string, Record<string, RetiredCard>>;
  /** Ideas borradas (`id -> deletedAt`): no se pueden reutilizar y permiten aceptar repasos anteriores al borrado. */
  deletedIdeas: Record<string, string>;
  /** Rechazos recordados de repasos por `review.id` (acotados a 90 días y `MAX_REJECTED_REVIEWS`). */
  rejectedReviews: Record<string, StoredRejection>;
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
  statusHistory: {},
  firstReviewFrom: {},
  retiredCards: {},
  deletedIdeas: {},
  rejectedReviews: {},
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

/** Historial inicial de situaciones de una idea recién creada. */
export function initialStatusHistory(status: IdeaStatus, createdAt: string): StatusChange[] {
  return [{ status, at: new Date(createdAt).toISOString() }];
}

/**
 * Añade una transición al historial de situaciones y acota su crecimiento:
 * - No duplica transiciones consecutivas al mismo estado.
 * - Compacta intervalos cerrados que terminaron hace más de 90 días,
 *   conservando siempre al menos las dos últimas entradas para conocer el
 *   origen de un archivado (`archivedFrom`).
 * - Aplica un tope duro de `MAX_STATUS_HISTORY` (64) transiciones recientes.
 */
export function recordStatusChange(
  currentHistory: readonly StatusChange[] | undefined,
  nextStatus: IdeaStatus,
  atIso: string,
  fallback?: { status: IdeaStatus; createdAt: string },
): StatusChange[] {
  const normalizedAt = new Date(atIso).toISOString();
  const list: StatusChange[] =
    currentHistory && currentHistory.length > 0
      ? currentHistory.map((e) => ({ status: e.status, at: e.at }))
      : fallback
        ? initialStatusHistory(fallback.status, fallback.createdAt)
        : [];
  const last = list[list.length - 1];
  if (last && last.status === nextStatus) return list;
  list.push({ status: nextStatus, at: normalizedAt });

  const nowMs = new Date(normalizedAt).getTime();
  let start = 0;
  // Un intervalo [list[start], list[start + 1]) que terminó hace más de 90 días se compacta,
  // manteniendo siempre al menos los 2 últimos cambios (origen de archivado + estado actual).
  while (list.length - start > 2) {
    const endMs = new Date(list[start + 1]!.at).getTime();
    if (nowMs - endMs > STATUS_HISTORY_TTL_MS) {
      start += 1;
    } else {
      break;
    }
  }
  const compacted = start > 0 ? list.slice(start) : list;
  if (compacted.length > MAX_STATUS_HISTORY) {
    return compacted.slice(compacted.length - MAX_STATUS_HISTORY);
  }
  return compacted;
}

/** Comprueba si el historial ya registra una situación previa al archivado (`inbox` o `active`). */
export function hasRecordedArchivedOrigin(statusHistory: readonly StatusChange[] | undefined): boolean {
  if (!statusHistory) return false;
  for (let i = statusHistory.length - 1; i >= 0; i -= 1) {
    const s = statusHistory[i]!.status;
    if (s === "inbox" || s === "active") return true;
  }
  return false;
}

/**
 * Situación desde la que se archivó una idea (`inbox` o `active`), o `undefined`
 * si no está archivada. Para ideas archivadas sin origen en su historial, aplica
 * la regla de respaldo: `active` si tiene algún repaso o constancia previa de
 * aceptación; `inbox` en caso contrario.
 */
export function archivedFromOf(
  status: IdeaStatus,
  statusHistory: readonly StatusChange[] | undefined,
  opts: { hasReviews?: boolean } = {},
): ArchivedFrom | undefined {
  if (status !== "archived") return undefined;
  if (statusHistory && statusHistory.length > 0) {
    for (let i = statusHistory.length - 1; i >= 0; i -= 1) {
      const s = statusHistory[i]!.status;
      if (s === "inbox" || s === "active") return s;
    }
  }
  return opts.hasReviews ? "active" : "inbox";
}

/**
 * Decide si una idea estaba activa en `atMs` usando su historial de situaciones
 * y el margen de reloj `clockSkewMs` (5 min en sincronización HTTP, 0 en MCP).
 *
 * Un intervalo activo `[inicio, fin)` admite `atMs` si
 * `atMs >= inicio - clockSkewMs` y (`fin === Infinity` o `atMs < fin + clockSkewMs`),
 * descartando intervalos de duración nula (`fin <= inicio`). Si el historial fue
 * compactado más allá de 90 días o 64 cambios, una fecha anterior a la primera
 * entrada retenida falla cerrado (se rechaza).
 */
export function statusDecisionAt(
  status: IdeaStatus,
  statusHistory: readonly StatusChange[] | undefined,
  createdAt: string,
  atMs: number,
  clockSkewMs = 0,
): { active: true } | { active: false; status: "inbox" | "archived" } {
  const history =
    statusHistory && statusHistory.length > 0 ? statusHistory : initialStatusHistory(status, createdAt);

  for (let i = 0; i < history.length; i += 1) {
    const entry = history[i]!;
    if (entry.status !== "active") continue;
    const startMs = new Date(entry.at).getTime();
    const endMs = i + 1 < history.length ? new Date(history[i + 1]!.at).getTime() : Infinity;
    if (endMs < Infinity && endMs <= startMs) continue;
    if (atMs >= startMs - clockSkewMs && (endMs === Infinity || atMs < endMs + clockSkewMs)) {
      return { active: true };
    }
  }

  let effective: IdeaStatus | undefined;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (new Date(history[i]!.at).getTime() <= atMs) {
      effective = history[i]!.status;
      break;
    }
  }
  if (effective === "inbox" || effective === "archived") {
    return { active: false, status: effective };
  }
  const firstStatus = history[0]!.status;
  if (firstStatus === "inbox" || firstStatus === "archived") {
    return { active: false, status: firstStatus };
  }
  return { active: false, status: status === "inbox" ? "inbox" : "archived" };
}

/**
 * Fallos (`again`) de una idea acumulados hasta `target` inclusive, siguiendo el
 * orden canónico `(reviewedAt, id)`. Garantiza que un reintento devuelva el
 * mismo feedback que correspondía al repaso original.
 */
export function failuresUpTo(
  history: readonly Pick<Review, "id" | "grade" | "reviewedAt">[],
  target: Pick<Review, "id" | "reviewedAt">,
): number {
  let count = 0;
  for (const r of history) {
    if (r.grade === "again" && compareReviews(r, target) <= 0) count += 1;
  }
  return count;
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
 * Comprueba si un repaso recibido en `POST /v1/sync` con un `id` ya guardado es
 * duplicado del mismo repaso (misma idea, misma `reviewedAt`, misma calificación
 * y misma tarjeta o forma) o un conflicto de id (`id_conflict`).
 */
export function isSameSyncReview(
  existing: Pick<Review, "ideaId" | "cardId" | "form" | "grade" | "reviewedAt">,
  incoming: Pick<StoreReviewInput, "ideaId" | "cardId" | "form" | "grade" | "reviewedAt">,
): boolean {
  if (!isSameReviewRetry(existing, incoming)) return false;
  return new Date(existing.reviewedAt).getTime() === new Date(incoming.reviewedAt).getTime();
}

/** Extrae el contenido comparable de un repaso para recordar rechazos definitivos. */
export function snapshotReviewContent(review: StoreReviewInput): ReviewContentSnapshot {
  return {
    ideaId: review.ideaId,
    reviewedAt: new Date(review.reviewedAt).toISOString(),
    grade: review.grade,
    ...(review.cardId !== undefined ? { cardId: review.cardId } : {}),
    ...(review.form !== undefined ? { form: review.form } : {}),
    ...(review.pace !== undefined ? { pace: review.pace } : {}),
    ...(review.confidence !== undefined ? { confidence: review.confidence } : {}),
    ...(review.durationMs !== undefined ? { durationMs: review.durationMs } : {}),
  };
}

/** Comprueba si un repaso entrante tiene exactamente el mismo contenido que un rechazo recordado. */
export function matchesRejectionContent(
  saved: ReviewContentSnapshot,
  incoming: StoreReviewInput,
  matchReviewedAt = true,
): boolean {
  if (saved.ideaId !== incoming.ideaId) return false;
  if (saved.grade !== incoming.grade) return false;
  if ((saved.cardId ?? undefined) !== (incoming.cardId ?? undefined)) return false;
  if ((saved.form ?? undefined) !== (incoming.form ?? undefined)) return false;
  if ((saved.pace ?? undefined) !== (incoming.pace ?? undefined)) return false;
  if ((saved.confidence ?? undefined) !== (incoming.confidence ?? undefined)) return false;
  if ((saved.durationMs ?? undefined) !== (incoming.durationMs ?? undefined)) return false;
  if (matchReviewedAt && new Date(saved.reviewedAt).getTime() !== new Date(incoming.reviewedAt).getTime()) {
    return false;
  }
  return true;
}

/** Purga rechazos caducados (> 90 días) y acota el resto a `MAX_REJECTED_REVIEWS` desalojando los más antiguos. */
export function pruneRejectedReviews(record: Record<string, StoredRejection>, nowMs: number): void {
  const surviving: [string, number][] = [];
  for (const [id, entry] of Object.entries(record)) {
    const atMs = new Date(entry.rejectedAt).getTime();
    if (nowMs - atMs > REJECTED_REVIEW_TTL_MS) {
      deleteOwn(record, id);
    } else {
      surviving.push([id, atMs]);
    }
  }
  if (surviving.length > MAX_REJECTED_REVIEWS) {
    surviving.sort((a, b) => a[1] - b[1]);
    const excess = surviving.length - MAX_REJECTED_REVIEWS;
    for (let i = 0; i < excess; i += 1) {
      deleteOwn(record, surviving[i]![0]);
    }
  }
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
 * Las operaciones locales se encadenan en orden; las escrituras además pueden
 * tomar un bloqueo entre procesos (`withWriteLock`) y volver a leer el archivo
 * dentro del bloqueo antes de aplicar el cambio.
 */
function documentStore(
  load: () => Promise<StoreData>,
  save: (d: StoreData) => Promise<void>,
  opts: StoreClockOptions = {},
  withWriteLock?: <T>(fn: () => Promise<T>) => Promise<T>,
): Store {
  const now = opts.now ?? (() => new Date());
  let queue: Promise<unknown> = Promise.resolve();
  /** `fn` devuelve `[resultado, cambió]`; solo se guarda si cambió. */
  const runWrite = <T>(fn: (data: StoreData) => [T, boolean]): Promise<T> => {
    const exec = async () => {
      const data = await load();
      const [result, changed] = fn(data);
      if (changed) await save(data);
      return result;
    };
    const next = queue.then(() => (withWriteLock ? withWriteLock(exec) : exec()));
    queue = next.catch(() => undefined);
    return next;
  };
  const read = <T>(fn: (data: StoreData) => T): Promise<T> => {
    const next = queue.then(async () => fn(await load()));
    queue = next.catch(() => undefined);
    return next;
  };

  const scheduler = createScheduler();

  // Una idea sin estado o sin situación guardada (datos editados a mano) cuenta como nueva y activa.
  const stored = (data: StoreData, idea: Idea, includeRetired = false): StoredIdea => {
    const status = getOwn(data.status, idea.id) ?? "active";
    const statusHistory = getOwn(data.statusHistory, idea.id);
    const firstReviewFrom = getOwn(data.firstReviewFrom, idea.id);
    const retiredCards = includeRetired ? getOwn(data.retiredCards, idea.id) : undefined;
    const archivedFrom =
      status === "archived"
        ? archivedFromOf(status, statusHistory, {
            hasReviews: hasRecordedArchivedOrigin(statusHistory)
              ? false
              : data.reviews.some((r) => r.ideaId === idea.id),
          })
        : undefined;
    return {
      idea,
      state: getOwn(data.states, idea.id) ?? newSchedulingState(new Date(idea.createdAt)),
      status,
      ...(archivedFrom !== undefined ? { archivedFrom } : {}),
      ...(statusHistory && statusHistory.length > 0 ? { statusHistory } : {}),
      ...(firstReviewFrom !== undefined ? { firstReviewFrom } : {}),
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
      deleteOwn(d.statusHistory, id);
      deleteOwn(d.firstReviewFrom, id);
      deleteOwn(d.retiredCards, id);
      setOwn(d.deletedIdeas, id, atIso);
    }
  };

  return {
    listNotebooks: () => read((d) => d.notebooks),
    getNotebook: (id) => read((d) => d.notebooks.find((x) => x.id === id)),
    createNotebook: (notebook) =>
      runWrite((d) => {
        if (d.notebooks.some((n) => n.id === notebook.id)) {
          throw new Error(`Ya existe el cuaderno ${notebook.id}`);
        }
        d.notebooks.push(notebook);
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
      runWrite((d) => {
        const notebookIds = new Set(d.notebooks.map((n) => n.id));
        const existingIds = new Set(d.ideas.map((i) => i.id));
        const batchIds = new Set<string>();
        for (const item of items) {
          if (!notebookIds.has(item.idea.notebookId)) {
            throw new Error(`No existe el cuaderno ${item.idea.notebookId}`);
          }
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
          setOwn(d.statusHistory, item.idea.id, initialStatusHistory(status, item.idea.createdAt));
          if (firstReviewFrom !== undefined) setOwn(d.firstReviewFrom, item.idea.id, firstReviewFrom);
          added.push(stored(d, item.idea));
        }
        return [added, items.length > 0];
      }),
    updateIdeas: (ids, change) =>
      runWrite((d) => {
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
      runWrite((d) => {
        if (!d.ideas.some((i) => i.id === id)) return [false, false];
        removeIdeas(d, new Set([id]), options?.at ?? now().toISOString());
        return [true, true];
      }),
    setIdeaStatus: (ids, status, options) =>
      runWrite((d) => {
        const byId = new Map(d.ideas.map((i) => [i.id, i]));
        const atIso = options?.at ?? now().toISOString();
        const changedIds: string[] = [];
        for (const id of new Set(ids)) {
          const idea = byId.get(id);
          if (!idea) continue;
          const current = getOwn(d.status, id) ?? "active";
          if (options?.onlyFrom && current !== options.onlyFrom) continue;
          if (current === status) continue;
          const nextHistory = recordStatusChange(getOwn(d.statusHistory, id), status, atIso, {
            status: current,
            createdAt: idea.createdAt,
          });
          setOwn(d.status, id, status);
          setOwn(d.statusHistory, id, nextHistory);
          changedIds.push(id);
        }
        return [changedIds, changedIds.length > 0];
      }),
    restoreIdeas: (ids, options) =>
      runWrite((d) => {
        const byId = new Map(d.ideas.map((i) => [i.id, i]));
        const atIso = options?.at ?? now().toISOString();
        const restored: { id: string; status: ArchivedFrom }[] = [];
        for (const id of new Set(ids)) {
          const idea = byId.get(id);
          if (!idea) continue;
          const current = getOwn(d.status, id) ?? "active";
          if (current !== "archived") continue;
          const history = getOwn(d.statusHistory, id);
          const target = archivedFromOf(current, history, {
            hasReviews: hasRecordedArchivedOrigin(history)
              ? false
              : d.reviews.some((r) => r.ideaId === id),
          })!;
          const nextHistory = recordStatusChange(history, target, atIso, {
            status: current,
            createdAt: idea.createdAt,
          });
          setOwn(d.status, id, target);
          setOwn(d.statusHistory, id, nextHistory);
          restored.push({ id, status: target });
        }
        return [restored, restored.length > 0];
      }),
    review: (review, options) =>
      runWrite<ReviewOutcome>((d) => {
        const nowDate = now();
        const nowMs = nowDate.getTime();
        const nowIso = nowDate.toISOString();
        const rememberRejection = options?.rememberRejection ?? true;
        const matchReviewedAt = options?.matchReviewedAt ?? true;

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
          const history = d.reviews.filter((r) => r.ideaId === existing.ideaId);
          const failures = failuresUpTo(history, existing);
          if (!idea) {
            return [{ ok: true, failures, duplicate: true, deleted: true, review: existing }, false];
          }
          const current = stored(d, idea, false);
          return [{ ok: true, state: current.state, failures, duplicate: true, review: existing }, false];
        }

        let rejectionMutated = false;
        const remembered = getOwn(d.rejectedReviews, review.id);
        if (remembered) {
          if (nowMs - new Date(remembered.rejectedAt).getTime() > REJECTED_REVIEW_TTL_MS) {
            deleteOwn(d.rejectedReviews, review.id);
            rejectionMutated = true;
          } else if (matchesRejectionContent(remembered.content, review, matchReviewedAt)) {
            return [remembered.outcome, false];
          }
        }

        const failWith = (outcome: StoreReviewFailure): [ReviewOutcome, boolean] => {
          if (rememberRejection) {
            setOwn(d.rejectedReviews, review.id, {
              content: snapshotReviewContent(review),
              outcome,
              rejectedAt: nowIso,
            });
            pruneRejectedReviews(d.rejectedReviews, nowMs);
            return [outcome, true];
          }
          return [outcome, rejectionMutated];
        };

        const at = new Date(review.reviewedAt);
        const atMs = at.getTime();
        const idea = d.ideas.find((i) => i.id === review.ideaId);
        if (!idea) {
          const deletedAt = getOwn(d.deletedIdeas, review.ideaId);
          if (!deletedAt || atMs >= new Date(deletedAt).getTime()) {
            return failWith({ ok: false, reason: "not_found" });
          }
          if (review.cardId === undefined && !review.form) {
            return failWith({
              ok: false,
              reason: "card_mismatch",
              message: "Indica la tarjeta (cardId) o la forma (form) con la que se preguntó",
            });
          }
          const inferredForm =
            review.form ??
            (review.cardId !== undefined
              ? d.reviews.find((r) => r.ideaId === review.ideaId && r.cardId === review.cardId)?.form
              : undefined) ??
            "recall";
          const saved: Review = { ...review, form: inferredForm, reviewedAt: at.toISOString() };
          deleteOwn(d.rejectedReviews, review.id);
          d.reviews.push(saved);
          const history = d.reviews.filter((r) => r.ideaId === review.ideaId);
          const failures = failuresUpTo(history, saved);
          return [{ ok: true, failures, duplicate: false, deleted: true, review: saved }, true];
        }
        const current = stored(d, idea, true);
        const decision = statusDecisionAt(current.status, current.statusHistory, current.idea.createdAt, atMs, 0);
        if (!decision.active) {
          return failWith({ ok: false, reason: "not_active", status: decision.status });
        }
        if (current.firstReviewFrom && atMs < new Date(current.firstReviewFrom).getTime()) {
          return failWith({ ok: false, reason: "too_early", firstReviewFrom: current.firstReviewFrom });
        }
        const aligned = alignReview(current.idea, review, current.retiredCards);
        if (!aligned.ok) {
          return failWith({ ok: false, reason: "card_mismatch", message: aligned.reason });
        }
        const saved: Review = { ...aligned.review, reviewedAt: at.toISOString() };
        deleteOwn(d.rejectedReviews, review.id);
        d.reviews.push(saved);
        const history = d.reviews.filter((r) => r.ideaId === idea.id);
        const state = stateAfterReview(scheduler, new Date(idea.createdAt), current.state, saved, () => history);
        setOwn(d.states, idea.id, state);
        const failures = failuresUpTo(history, saved);
        return [{ ok: true, state, failures, duplicate: false, review: saved }, true];
      }),
    listReviews: () => read((d) => [...d.reviews].sort(compareReviews)),
    getSettings: () => read((d) => ({ ...defaultSettings(), ...d.settings })),
    updateSettings: (patch, options) =>
      runWrite((d) => {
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

interface LockMetadata {
  pid?: number;
  token?: string;
  host?: string;
  createdAt?: number;
}

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_LOCK_STALE_MS = 30_000;
const DEFAULT_LOCK_RETRY_MS = 10;
const CORRUPT_LOCK_GRACE_MS = 2_000;
const REAP_LOCK_STALE_MS = 5_000;

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM indica que el proceso existe pero pertenece a otro usuario; ESRCH indica que murió.
    return code === "EPERM";
  }
}

async function readLockState(lockPath: string): Promise<{ ageMs: number; meta?: LockMetadata } | null> {
  try {
    const [st, raw] = await Promise.all([stat(lockPath), readFile(lockPath, "utf8")]);
    const nowMs = Date.now();
    const mtimeAge = Math.max(0, nowMs - st.mtimeMs);
    if (!raw.trim()) return { ageMs: mtimeAge };
    try {
      const meta = JSON.parse(raw) as LockMetadata;
      const refMs = typeof meta.createdAt === "number" ? Math.max(st.mtimeMs, meta.createdAt) : st.mtimeMs;
      return { ageMs: Math.max(0, nowMs - refMs), meta };
    } catch {
      return { ageMs: mtimeAge };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function isLockAbandoned(
  state: { ageMs: number; meta?: LockMetadata },
  currentHost: string,
  lockStaleMs: number,
): boolean {
  const { ageMs, meta } = state;
  if (!meta) {
    // Evita romper un bloqueo recién creado cuyo contenido todavía se está escribiendo.
    return ageMs > Math.min(lockStaleMs, CORRUPT_LOCK_GRACE_MS);
  }
  if (typeof meta.pid === "number" && meta.host === currentHost && !isProcessAlive(meta.pid)) {
    return true;
  }
  return ageMs > lockStaleMs;
}

async function tryReapAbandonedLock(
  lockPath: string,
  expectedToken: string | undefined,
  currentHost: string,
  lockStaleMs: number,
): Promise<boolean> {
  const reapPath = `${lockPath}.reap`;
  let fh;
  try {
    fh = await open(reapPath, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      // Si un proceso murió mientras limpiaba el bloqueo, retiramos también el `.reap` caducado.
      const reapState = await readLockState(reapPath);
      if (reapState && isLockAbandoned(reapState, currentHost, REAP_LOCK_STALE_MS)) {
        await unlink(reapPath).catch(() => undefined);
      }
      return false;
    }
    throw err;
  }
  try {
    await fh.writeFile(JSON.stringify({ pid: process.pid, host: currentHost, createdAt: Date.now() }), "utf8");
    await fh.close();
    fh = undefined;

    const latest = await readLockState(lockPath);
    if (!latest) return true;
    const sameLock = expectedToken === undefined || latest.meta?.token === expectedToken;
    if (sameLock && isLockAbandoned(latest, currentHost, lockStaleMs)) {
      await unlink(lockPath).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
      });
      return true;
    }
    return false;
  } finally {
    if (fh) await fh.close().catch(() => undefined);
    await unlink(reapPath).catch(() => undefined);
  }
}

const waitMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function withFileLock<T>(
  dataPath: string,
  fn: () => Promise<T>,
  opts: { lockTimeoutMs: number; lockStaleMs: number; lockRetryMs: number },
): Promise<T> {
  const lockPath = `${dataPath}.lock`;
  const currentHost = hostname();
  const token = randomUUID();
  const deadline = Date.now() + opts.lockTimeoutMs;
  let attempt = 0;

  await mkdir(dirname(lockPath), { recursive: true });

  while (true) {
    try {
      const fh = await open(lockPath, "wx");
      try {
        await fh.writeFile(
          JSON.stringify({ pid: process.pid, token, host: currentHost, createdAt: Date.now() }),
          "utf8",
        );
      } catch (err) {
        await fh.close().catch(() => undefined);
        await unlink(lockPath).catch(() => undefined);
        throw err;
      }
      await fh.close();
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const state = await readLockState(lockPath);
      if (!state) continue;
      if (isLockAbandoned(state, currentHost, opts.lockStaleMs)) {
        const reaped = await tryReapAbandonedLock(lockPath, state.meta?.token, currentHost, opts.lockStaleMs);
        if (reaped) continue;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error(
          `No se pudo obtener el bloqueo de escritura sobre ${dataPath} en ${opts.lockTimeoutMs} ms: otro proceso mantiene el archivo ocupado.`,
        );
      }
      const base = Math.min(50, opts.lockRetryMs * (1 + Math.min(attempt, 4)));
      const delay = Math.min(remainingMs, Math.max(1, Math.round(base * (0.5 + Math.random()))));
      attempt += 1;
      await waitMs(delay);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const raw = await readFile(lockPath, "utf8");
      const meta = JSON.parse(raw) as LockMetadata;
      if (meta.token === token) await unlink(lockPath);
    } catch {
      // Si el bloqueo ya no existe o ya pertenece a otro proceso, no lo borramos.
    }
  }
}

/**
 * Guarda todo en un JSON local con coordinación entre procesos:
 * - Cada escritura toma un bloqueo exclusivo (`<path>.lock`, con limpieza segura
 *   de bloqueos abandonados por procesos muertos y espera acotada), vuelve a
 *   leer el archivo dentro del bloqueo, escribe a un temporal único de ese
 *   proceso y sustituye el destino de forma atómica con `rename`.
 * - Cada lectura lee del disco directamente, para ver al instante lo que otro
 *   proceso haya escrito.
 */
export function jsonFileStore(path: string, opts: JsonFileStoreOptions = {}): Store {
  const lockOpts = {
    lockTimeoutMs: opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
    lockStaleMs: opts.lockStaleMs ?? DEFAULT_LOCK_STALE_MS,
    lockRetryMs: opts.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS,
  };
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
      const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
        await rename(tmp, path);
      } catch (err) {
        await unlink(tmp).catch(() => undefined);
        throw err;
      }
    },
    opts,
    (fn) => withFileLock(path, fn, lockOpts),
  );
}
