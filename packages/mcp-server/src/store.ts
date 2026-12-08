import { randomUUID } from "node:crypto";
import { link, mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { hostname, uptime } from "node:os";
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
  | { ok: false; reason: "before_idea" }
  | { ok: false; reason: "not_active"; status: IdeaStatus }
  | { ok: false; reason: "history_compacted"; retainedFrom: string }
  | { ok: false; reason: "too_early"; firstReviewFrom: string }
  | { ok: false; reason: "card_mismatch"; message: string };

export type ReviewOutcome =
  | {
      ok: true;
      state?: SchedulingState;
      failures: number;
      duplicate: boolean;
      deleted?: boolean;
      bridge?: boolean;
      review: Review;
    }
  | StoreReviewFailure
  | { ok: false; reason: "duplicate_conflict"; existingIdeaId: string; existingReviewedAt: string };

export interface StoreReviewOptions {
  /**
   * Si es `false` (por ejemplo en la herramienta MCP `record_review`, donde la
   * fecha la pone el servidor y un fallo por idea archivada, en bandeja o
   * temprana no debe quedar fijado si después cambia la situación), ni consulta
   * ni guarda rechazos recordados. Por defecto `true`.
   */
  rememberRejection?: boolean;
  /** Marca si este repaso correspondió a la tarjeta puente de una sesión ligera. */
  bridge?: boolean;
}

/** Rechazo recordado en el almacén autoalojado/memoria, indexado por `(id, ideaId, reviewedAt)` en orden de inserción. */
export interface StoredRejection {
  id: string;
  ideaId: string;
  reviewedAt: string;
  outcome: StoreReviewFailure;
  rejectedAt: string;
}

/** Datos conservados al borrar una idea para validar repasos sin conexión anteriores al borrado. */
export interface DeletedIdeaRecord {
  deletedAt: string;
  createdAt: string;
  statusHistory: StatusChange[];
  firstReviewFrom?: string;
  /** Tarjetas vigentes de la idea al borrarse (`cardId -> form`). */
  cards: Record<string, Form>;
  /** Tarjetas retiradas todavía vigentes al borrarse (`cardId -> { form, retiredAt }`). */
  retiredCards?: Record<string, RetiredCard>;
}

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

export type StatusDecision =
  | { active: true }
  | { active: false; reason: "status"; status: "inbox" | "archived" }
  | { active: false; reason: "history_compacted"; retainedFrom: string };

export interface StoreClockOptions {
  /** Reloj inyectable para pruebas. */
  now?: () => Date;
}

export interface JsonFileStoreOptions extends StoreClockOptions {
  /** Tiempo máximo (ms) esperando el bloqueo entre procesos antes de fallar. Por defecto 5000. */
  lockTimeoutMs?: number;
  /**
   * Ventana de gracia (ms) antes de considerar abandonado un bloqueo corrupto o
   * ilegible. Un bloqueo de un proceso local vivo o de otra máquina nunca se
   * roba por edad. Por defecto 2000 (acotado también por este valor si es menor).
   */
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
export const STORE_VERSION = 8;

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
  /** Ideas borradas (`id -> registro de borrado`): no se reutilizan y conservan metadatos y tarjetas para validar repasos anteriores al borrado. */
  deletedIdeas: Record<string, DeletedIdeaRecord>;
  /** Rechazos recordados indexados por `(id, ideaId, reviewedAt)` en orden de inserción (90 días, tope `MAX_REJECTED_REVIEWS`). */
  rejectedReviews: StoredRejection[];
  /** Fallos acumulados (`again`) al confirmarse cada repaso, para que un reintento conserve su feedback original aunque luego entre un repaso anterior. */
  reviewFailures: Record<string, number>;
  /** Repasos confirmados como tarjeta puente (`reviewId -> true`), para que un reintento conserve `repeatInSession: false`. */
  reviewBridges: Record<string, true>;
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
  rejectedReviews: [],
  reviewFailures: {},
  reviewBridges: {},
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
 * Valida tarjeta y forma de un repaso para una idea borrada usando el mapa de
 * tarjetas conservado al borrarla (vigentes y retiradas), con las mismas reglas
 * que `alignReview` sobre una idea viva y sin inferir ninguna forma.
 */
export function alignDeletedIdeaReview<
  T extends { ideaId: string; cardId?: string | undefined; form?: Form | undefined },
>(
  deleted: DeletedIdeaRecord,
  review: T,
): { ok: true; review: Omit<T, "form"> & { form: Form } } | { ok: false; reason: string } {
  if (review.cardId !== undefined) {
    const activeForm = getOwn(deleted.cards, review.cardId);
    if (activeForm !== undefined) return { ok: true, review: { ...review, form: activeForm } };
    const retired = getOwn(deleted.retiredCards, review.cardId);
    if (retired !== undefined) return { ok: true, review: { ...review, form: retired.form } };
    return { ok: false, reason: `La tarjeta ${review.cardId} no es de la idea ${review.ideaId}` };
  }
  if (!review.form) {
    return { ok: false, reason: "Indica la tarjeta (cardId) o la forma (form) con la que se preguntó" };
  }
  return { ok: true, review: { ...review, form: review.form } };
}

/**
 * Decide si una idea estaba activa en `atMs` usando su historial de situaciones
 * y el margen de reloj `clockSkewMs` (5 min en sincronización con reloj de
 * dispositivo, 0 en servidor local).
 *
 * Si el historial fue compactado más allá de 90 días o 64 cambios, cualquier
 * fecha anterior a la primera entrada retenida se comprueba ANTES de aplicar el
 * margen de reloj y falla cerrado indicando `reason: "history_compacted"`.
 * Dentro de la ventana retenida, un intervalo activo `[inicio, fin)` admite
 * `atMs` si `atMs >= inicio - clockSkewMs` y (`fin === Infinity` o `atMs < fin + clockSkewMs`),
 * descartando intervalos de duración nula (`fin <= inicio`).
 */
export function statusDecisionAt(
  status: IdeaStatus,
  statusHistory: readonly StatusChange[] | undefined,
  createdAt: string,
  atMs: number,
  clockSkewMs = 0,
): StatusDecision {
  const history =
    statusHistory && statusHistory.length > 0 ? statusHistory : initialStatusHistory(status, createdAt);

  const firstEntry = history[0]!;
  const firstAtMs = new Date(firstEntry.at).getTime();
  const createdAtMs = new Date(createdAt).getTime();
  if (firstAtMs > createdAtMs && atMs < firstAtMs) {
    return { active: false, reason: "history_compacted", retainedFrom: firstEntry.at };
  }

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
    return { active: false, reason: "status", status: effective };
  }
  if (firstEntry.status === "inbox" || firstEntry.status === "archived") {
    return { active: false, reason: "status", status: firstEntry.status };
  }
  return { active: false, reason: "status", status: status === "inbox" ? "inbox" : "archived" };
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

/** Normaliza `reviewedAt` a ISO UTC con milisegundos para indexar rechazos recordados. */
export function normalizeReviewedAt(reviewedAt: string): string {
  return new Date(reviewedAt).toISOString();
}

/** Comprueba si un repaso coincide con la clave `(id, ideaId, reviewedAt)` de un rechazo recordado. */
export function matchesRejectionKey(
  saved: Pick<StoredRejection, "id" | "ideaId" | "reviewedAt">,
  incoming: Pick<StoreReviewInput, "id" | "ideaId" | "reviewedAt">,
): boolean {
  return (
    saved.id === incoming.id &&
    saved.ideaId === incoming.ideaId &&
    saved.reviewedAt === normalizeReviewedAt(incoming.reviewedAt)
  );
}

/**
 * Purga rechazos caducados (> 90 días) y acota el resto a `MAX_REJECTED_REVIEWS`
 * desalojando los primeros en entrar (orden de inserción).
 */
export function pruneRejectedReviews(list: StoredRejection[], nowMs: number): void {
  let write = 0;
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i]!;
    if (nowMs - new Date(entry.rejectedAt).getTime() <= REJECTED_REVIEW_TTL_MS) {
      list[write] = entry;
      write += 1;
    }
  }
  list.length = write;
  if (list.length > MAX_REJECTED_REVIEWS) {
    list.splice(0, list.length - MAX_REJECTED_REVIEWS);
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
  save: (d: StoreData, ensureLockOwned?: () => Promise<boolean>) => Promise<void>,
  opts: StoreClockOptions = {},
  withWriteLock?: <T>(fn: (ensureLockOwned: () => Promise<boolean>) => Promise<T>) => Promise<T>,
): Store {
  const now = opts.now ?? (() => new Date());
  let queue: Promise<unknown> = Promise.resolve();
  /** `fn` devuelve `[resultado, cambió]`; solo se guarda si cambió. */
  const runWrite = <T>(fn: (data: StoreData) => [T, boolean]): Promise<T> => {
    const exec = async (ensureLockOwned?: () => Promise<boolean>) => {
      const data = await load();
      const [result, changed] = fn(data);
      if (changed) await save(data, ensureLockOwned);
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
    const atDate = new Date(atIso);
    const deletedAtMs = atDate.getTime();
    const deletedAtIso = atDate.toISOString();
    for (const idea of d.ideas) {
      if (!removedIds.has(idea.id)) continue;
      const currentStatus = getOwn(d.status, idea.id) ?? "active";
      const currentHistory = getOwn(d.statusHistory, idea.id);
      const statusHistory =
        currentHistory && currentHistory.length > 0
          ? currentHistory
          : initialStatusHistory(currentStatus, idea.createdAt);
      const firstReviewFrom = getOwn(d.firstReviewFrom, idea.id);
      const cards: Record<string, Form> = {};
      for (const card of idea.cards) setOwn(cards, card.id, card.form);
      const existingRetired = getOwn(d.retiredCards, idea.id);
      let retiredCards: Record<string, RetiredCard> | undefined;
      if (existingRetired) {
        for (const [cardId, entry] of Object.entries(existingRetired)) {
          if (deletedAtMs - new Date(entry.retiredAt).getTime() > RETIRED_CARD_TTL_MS) continue;
          if (!retiredCards) retiredCards = {};
          setOwn(retiredCards, cardId, entry);
        }
      }
      setOwn(d.deletedIdeas, idea.id, {
        deletedAt: deletedAtIso,
        createdAt: idea.createdAt,
        statusHistory,
        ...(firstReviewFrom !== undefined ? { firstReviewFrom } : {}),
        cards,
        ...(retiredCards !== undefined ? { retiredCards } : {}),
      });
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
    for (const id of removedIds) {
      deleteOwn(d.states, id);
      deleteOwn(d.status, id);
      deleteOwn(d.statusHistory, id);
      deleteOwn(d.firstReviewFrom, id);
      deleteOwn(d.retiredCards, id);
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
    setIdeaStatusChecked: (ids, status, options) =>
      runWrite((d) => {
        const uniqueIds = [...new Set(ids)];
        const expectedMap = options?.expectedUpdatedAt;
        if (expectedMap !== undefined) {
          for (const id of uniqueIds) {
            if (!Object.hasOwn(expectedMap, id)) {
              throw new RangeError(`Falta expectedUpdatedAt para la idea ${id}`);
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
          if (expectedMap !== undefined) {
            if (!matchesExpectedUpdatedAt(idea.updatedAt, expectedMap[id]!)) {
              stale.push(id);
              continue;
            }
          }
          if (current === status) continue;
          const nextHistory = recordStatusChange(getOwn(d.statusHistory, id), status, atIso, {
            status: current,
            createdAt: idea.createdAt,
          });
          setOwn(d.status, id, status);
          setOwn(d.statusHistory, id, nextHistory);
          changed.push(id);
        }
        return [{ changed, stale }, changed.length > 0];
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
        const isBridge = options?.bridge === true;
        const normalizedAt = normalizeReviewedAt(review.reviewedAt);

        let rejectionMutated = false;
        if (rememberRejection) {
          const rememberedIdx = d.rejectedReviews.findIndex((entry) => matchesRejectionKey(entry, review));
          if (rememberedIdx !== -1) {
            const remembered = d.rejectedReviews[rememberedIdx]!;
            if (nowMs - new Date(remembered.rejectedAt).getTime() > REJECTED_REVIEW_TTL_MS) {
              d.rejectedReviews.splice(rememberedIdx, 1);
              rejectionMutated = true;
            } else {
              return [remembered.outcome, false];
            }
          }
        }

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
              rejectionMutated,
            ];
          }
          const idea = d.ideas.find((i) => i.id === existing.ideaId);
          const storedFailures = getOwn(d.reviewFailures, existing.id);
          const failures =
            storedFailures ?? failuresUpTo(d.reviews.filter((r) => r.ideaId === existing.ideaId), existing);
          const wasBridge = getOwn(d.reviewBridges, existing.id) === true;
          if (!idea) {
            return [
              {
                ok: true,
                failures,
                duplicate: true,
                deleted: true,
                ...(wasBridge ? { bridge: true } : {}),
                review: existing,
              },
              rejectionMutated,
            ];
          }
          const current = stored(d, idea, false);
          return [
            {
              ok: true,
              state: current.state,
              failures,
              duplicate: true,
              ...(wasBridge ? { bridge: true } : {}),
              review: existing,
            },
            rejectionMutated,
          ];
        }

        const failWith = (outcome: StoreReviewFailure): [ReviewOutcome, boolean] => {
          if (rememberRejection) {
            d.rejectedReviews.push({
              id: review.id,
              ideaId: review.ideaId,
              reviewedAt: normalizedAt,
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
          const deleted = getOwn(d.deletedIdeas, review.ideaId);
          if (!deleted || atMs >= new Date(deleted.deletedAt).getTime()) {
            return failWith({ ok: false, reason: "not_found" });
          }
          if (atMs < new Date(deleted.createdAt).getTime()) {
            return failWith({ ok: false, reason: "before_idea" });
          }
          const lastStatus = deleted.statusHistory[deleted.statusHistory.length - 1]?.status ?? "archived";
          const decision = statusDecisionAt(lastStatus, deleted.statusHistory, deleted.createdAt, atMs, 0);
          if (!decision.active) {
            return failWith(
              decision.reason === "history_compacted"
                ? { ok: false, reason: "history_compacted", retainedFrom: decision.retainedFrom }
                : { ok: false, reason: "not_active", status: decision.status },
            );
          }
          if (deleted.firstReviewFrom && atMs < new Date(deleted.firstReviewFrom).getTime()) {
            return failWith({ ok: false, reason: "too_early", firstReviewFrom: deleted.firstReviewFrom });
          }
          const alignedDeleted = alignDeletedIdeaReview(deleted, review);
          if (!alignedDeleted.ok) {
            return failWith({ ok: false, reason: "card_mismatch", message: alignedDeleted.reason });
          }
          const saved: Review = { ...alignedDeleted.review, reviewedAt: normalizedAt };
          d.reviews.push(saved);
          const history = d.reviews.filter((r) => r.ideaId === review.ideaId);
          const failures = failuresUpTo(history, saved);
          setOwn(d.reviewFailures, saved.id, failures);
          if (isBridge) setOwn(d.reviewBridges, saved.id, true);
          return [
            {
              ok: true,
              failures,
              duplicate: false,
              deleted: true,
              ...(isBridge ? { bridge: true } : {}),
              review: saved,
            },
            true,
          ];
        }
        const current = stored(d, idea, true);
        if (atMs < new Date(current.idea.createdAt).getTime()) {
          return failWith({ ok: false, reason: "before_idea" });
        }
        const decision = statusDecisionAt(current.status, current.statusHistory, current.idea.createdAt, atMs, 0);
        if (!decision.active) {
          return failWith(
            decision.reason === "history_compacted"
              ? { ok: false, reason: "history_compacted", retainedFrom: decision.retainedFrom }
              : { ok: false, reason: "not_active", status: decision.status },
          );
        }
        if (current.firstReviewFrom && atMs < new Date(current.firstReviewFrom).getTime()) {
          return failWith({ ok: false, reason: "too_early", firstReviewFrom: current.firstReviewFrom });
        }
        const aligned = alignReview(current.idea, review, current.retiredCards);
        if (!aligned.ok) {
          return failWith({ ok: false, reason: "card_mismatch", message: aligned.reason });
        }
        const saved: Review = { ...aligned.review, reviewedAt: normalizedAt };
        d.reviews.push(saved);
        const history = d.reviews.filter((r) => r.ideaId === idea.id);
        const state = stateAfterReview(scheduler, new Date(idea.createdAt), current.state, saved, () => history);
        setOwn(d.states, idea.id, state);
        const failures = failuresUpTo(history, saved);
        setOwn(d.reviewFailures, saved.id, failures);
        if (isBridge) setOwn(d.reviewBridges, saved.id, true);
        return [
          {
            ok: true,
            state,
            failures,
            duplicate: false,
            ...(isBridge ? { bridge: true } : {}),
            review: saved,
          },
          true,
        ];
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

interface ValidLockMetadata {
  pid: number;
  token: string;
  host: string;
  createdAt?: number;
}

interface LockState {
  ageMs: number;
  ino: number;
  dev: number;
  meta?: LockMetadata;
}

type LockClassification =
  | { kind: "live_local"; pid: number }
  | { kind: "dead_local"; pid: number }
  | { kind: "other_host"; host: string }
  | { kind: "corrupt_abandoned" };

type ReapOutcome = "reaped" | "busy" | "generations_exhausted";

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_LOCK_RETRY_MS = 10;
const MAX_REAP_GENERATIONS = 16;
/** Margen sobre `Date.now() - os.uptime() * 1000` para absorber pequeños ajustes de reloj al arrancar. */
const BOOT_TIME_SLACK_MS = 60_000;

/** Tokens de bloqueos o testigos de limpieza actualmente tomados por este módulo. */
const activeLocalLockTokens = new Set<string>();
/** Momento en que arrancó este proceso: lo anterior con su mismo PID es de un proceso que ya no existe. */
const PROCESS_START_MS = Date.now() - process.uptime() * 1000;

/** Arranque de la máquina, o `-Infinity` si no se puede saber (entonces esa regla no retira nada). */
function machineBootTimeMs(): number {
  try {
    const bootMs = Date.now() - uptime() * 1000;
    return Number.isFinite(bootMs) ? bootMs : Number.NEGATIVE_INFINITY;
  } catch {
    return Number.NEGATIVE_INFINITY;
  }
}

function hasValidLockMeta(meta: LockMetadata | undefined): meta is ValidLockMetadata {
  return (
    meta !== undefined &&
    typeof meta.host === "string" &&
    meta.host.length > 0 &&
    typeof meta.token === "string" &&
    meta.token.length > 0 &&
    typeof meta.pid === "number" &&
    Number.isInteger(meta.pid) &&
    meta.pid > 0
  );
}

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

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
        `El sistema de archivos de ${dirname(targetPath)} no admite enlaces duros (por ejemplo exFAT o FAT), necesarios para el bloqueo seguro ${targetPath}. Mueve el archivo de datos a un sistema de archivos local compatible (APFS, ext4, NTFS, etc.).`,
        { cause: err },
      );
    }
    throw err;
  }
}

async function createFileAtomically(targetPath: string, candPath: string, payload: string): Promise<boolean> {
  let fh;
  try {
    fh = await open(candPath, "wx");
    await fh.writeFile(payload, "utf8");
    await fh.close();
    fh = undefined;
    return await linkLockFile(candPath, targetPath);
  } finally {
    if (fh) await fh.close().catch(() => undefined);
    await unlink(candPath).catch(() => undefined);
  }
}

/** Sincroniza el directorio padre tras `rename` (mejor esfuerzo: nunca marca la escritura como fallida). */
async function syncDirectoryBestEffort(dir: string): Promise<void> {
  let dirFh;
  try {
    dirFh = await open(dir, "r");
    await dirFh.sync();
  } catch {
    // Algunos sistemas de archivos o plataformas no permiten sincronizar directorios; el rename ya está confirmado.
  } finally {
    if (dirFh) await dirFh.close().catch(() => undefined);
  }
}

async function readLockState(lockPath: string): Promise<LockState | null> {
  try {
    const [st, raw] = await Promise.all([stat(lockPath), readFile(lockPath, "utf8")]);
    const nowMs = Date.now();
    const mtimeAge = Math.max(0, nowMs - st.mtimeMs);
    if (!raw.trim()) return { ageMs: mtimeAge, ino: st.ino, dev: st.dev };
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ageMs: mtimeAge, ino: st.ino, dev: st.dev };
      }
      const meta = parsed as LockMetadata;
      const refMs = typeof meta.createdAt === "number" ? Math.max(st.mtimeMs, meta.createdAt) : st.mtimeMs;
      return { ageMs: Math.max(0, nowMs - refMs), ino: st.ino, dev: st.dev, meta };
    } catch {
      return { ageMs: mtimeAge, ino: st.ino, dev: st.dev };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Clasifica un bloqueo existente:
 * - Un bloqueo con contenido inválido o incompleto (p. ej. `{}` o vacío) se trata como abandonado.
 * - Un bloqueo de otra máquina NUNCA se roba automáticamente.
 * - Un bloqueo local creado antes del arranque de la máquina, o con el PID de este proceso
 *   pero creado antes de que este proceso arrancara (PID reutilizado), o con un PID muerto,
 *   está abandonado.
 * - Un bloqueo con el PID de este proceso creado después de su arranque es de otro hilo o de otra
 *   copia de este paquete en el mismo proceso: está vivo y se espera, como el de cualquier proceso.
 * - Un bloqueo de otro proceso local vivo creado en este arranque NUNCA se roba por antigüedad.
 */
function classifyLock(state: LockState, currentHost: string, bootTimeMs: number): LockClassification {
  const meta = state.meta;
  if (!hasValidLockMeta(meta)) {
    return { kind: "corrupt_abandoned" };
  }
  if (meta.host !== currentHost) {
    return { kind: "other_host", host: meta.host };
  }
  if (
    typeof meta.createdAt === "number" &&
    Number.isFinite(meta.createdAt) &&
    meta.createdAt < bootTimeMs - BOOT_TIME_SLACK_MS
  ) {
    return { kind: "dead_local", pid: meta.pid };
  }
  if (
    meta.pid === process.pid &&
    !activeLocalLockTokens.has(meta.token) &&
    typeof meta.createdAt === "number" &&
    Number.isFinite(meta.createdAt) &&
    meta.createdAt < PROCESS_START_MS
  ) {
    return { kind: "dead_local", pid: meta.pid };
  }
  if (isProcessAlive(meta.pid)) {
    return { kind: "live_local", pid: meta.pid };
  }
  return { kind: "dead_local", pid: meta.pid };
}

/**
 * Retira un bloqueo abandonado sin carreras entre 3 procesos: cada limpieza
 * usa generaciones numeradas por bloqueo objetivo (`<lock>.reap.<objetivo>.<gen>`),
 * nunca borra el testigo de otro limpiador vivo y solo avanza de generación si
 * comprueba que el limpiador anterior ya murió.
 */
async function tryReapAbandonedLock(
  lockPath: string,
  observed: LockState,
  currentHost: string,
  bootTimeMs: number,
): Promise<ReapOutcome> {
  const observedMeta = hasValidLockMeta(observed.meta) ? observed.meta : undefined;
  const token = observedMeta?.token;
  const targetId =
    token !== undefined && /^[a-zA-Z0-9_-]{1,80}$/.test(token)
      ? token
      : `corrupt-${Math.trunc(observed.dev)}-${Math.trunc(observed.ino)}`;

  for (let gen = 0; gen < MAX_REAP_GENERATIONS; gen += 1) {
    const reapPath = `${lockPath}.reap.${targetId}.${gen}`;
    const reapToken = randomUUID();
    const reapCand = `${lockPath}.${process.pid}.${reapToken}.cand`;
    activeLocalLockTokens.add(reapToken);
    let created = false;
    try {
      created = await createFileAtomically(
        reapPath,
        reapCand,
        JSON.stringify({ pid: process.pid, token: reapToken, host: currentHost, createdAt: Date.now() }),
      );
      if (!created) {
        activeLocalLockTokens.delete(reapToken);
        const reapState = await readLockState(reapPath);
        if (!reapState) return "busy";
        const reapKind = classifyLock(reapState, currentHost, bootTimeMs);
        if (reapKind.kind === "dead_local" || reapKind.kind === "corrupt_abandoned") {
          // El limpiador de esta generación murió (o dejó basura): probamos la siguiente generación sin borrar su testigo.
          continue;
        }
        // Hay otro limpiador vivo ocupándose del mismo bloqueo: esperamos.
        return "busy";
      }

      const latest = await readLockState(lockPath);
      if (!latest) return "reaped";
      const sameLock =
        observedMeta !== undefined
          ? hasValidLockMeta(latest.meta) && latest.meta.token === token
          : latest.ino === observed.ino && latest.dev === observed.dev && !hasValidLockMeta(latest.meta);
      const latestKind = classifyLock(latest, currentHost, bootTimeMs);
      if (sameLock && (latestKind.kind === "dead_local" || latestKind.kind === "corrupt_abandoned")) {
        await unlink(lockPath).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== "ENOENT") throw err;
        });
        return "reaped";
      }
      return "busy";
    } finally {
      if (created) {
        const own = await readLockState(reapPath).catch(() => null);
        if (own?.meta?.token === reapToken) {
          await unlink(reapPath).catch(() => undefined);
        }
      }
      activeLocalLockTokens.delete(reapToken);
    }
  }
  return "generations_exhausted";
}

/** Limpia temporales y testigos huérfanos dejados por procesos locales ya muertos. */
async function cleanupOrphanArtifacts(dataPath: string, currentHost: string, bootTimeMs: number): Promise<void> {
  const dir = dirname(dataPath);
  const base = basename(dataPath);
  const escaped = escapeRegExp(base);
  const tmpPattern = new RegExp(`^${escaped}\\.(\\d+)\\.[a-zA-Z0-9-]+\\.tmp$`);
  const candPattern = new RegExp(`^${escaped}\\.lock\\.(\\d+)\\.[a-zA-Z0-9-]+\\.cand$`);
  const reapPrefix = `${base}.lock.reap.`;

  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    const tmpMatch = tmpPattern.exec(name);
    if (tmpMatch) {
      const pid = Number(tmpMatch[1]);
      if (!isProcessAlive(pid)) await unlink(join(dir, name)).catch(() => undefined);
      continue;
    }
    const candMatch = candPattern.exec(name);
    if (candMatch) {
      const pid = Number(candMatch[1]);
      if (!isProcessAlive(pid)) await unlink(join(dir, name)).catch(() => undefined);
      continue;
    }
    if (name.startsWith(reapPrefix)) {
      const fullPath = join(dir, name);
      const state = await readLockState(fullPath).catch(() => null);
      if (!state) continue;
      const kind = classifyLock(state, currentHost, bootTimeMs);
      if (kind.kind === "dead_local" || kind.kind === "corrupt_abandoned") {
        await unlink(fullPath).catch(() => undefined);
      }
    }
  }
}

const waitMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function withFileLock<T>(
  dataPath: string,
  fn: (ensureLockOwned: () => Promise<boolean>) => Promise<T>,
  opts: { lockTimeoutMs: number; lockRetryMs: number },
): Promise<T> {
  const lockPath = `${dataPath}.lock`;
  const currentHost = hostname();
  const bootTimeMs = machineBootTimeMs();
  const token = randomUUID();
  const deadline = Date.now() + opts.lockTimeoutMs;
  let attempt = 0;
  let lastClass: LockClassification | undefined;

  await mkdir(dirname(lockPath), { recursive: true });

  let acquired = false;
  while (true) {
    const candPath = `${lockPath}.${process.pid}.${token}.cand`;
    activeLocalLockTokens.add(token);
    try {
      acquired = await createFileAtomically(
        lockPath,
        candPath,
        JSON.stringify({ pid: process.pid, token, host: currentHost, createdAt: Date.now() }),
      );
    } catch (err) {
      activeLocalLockTokens.delete(token);
      throw err;
    }
    if (acquired) break;
    activeLocalLockTokens.delete(token);

    const state = await readLockState(lockPath);
    if (!state) continue;
    const classification = classifyLock(state, currentHost, bootTimeMs);
    lastClass = classification;

    if (classification.kind === "dead_local" || classification.kind === "corrupt_abandoned") {
      const reapOutcome = await tryReapAbandonedLock(lockPath, state, currentHost, bootTimeMs);
      if (reapOutcome === "reaped") continue;
      if (reapOutcome === "generations_exhausted") {
        throw new Error(
          `No se pudo retirar el bloqueo abandonado ${lockPath} tras agotar ${MAX_REAP_GENERATIONS} intentos de limpieza. Para desbloquearlo, para todos los servidores de Mnemia que usen ${dataPath} y borra ${lockPath} (y los archivos ${lockPath}.reap.*).`,
        );
      }
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      if (lastClass?.kind === "other_host") {
        throw new Error(
          `No se pudo obtener el bloqueo ${lockPath} en ${opts.lockTimeoutMs} ms: figura en uso desde otra máquina (${lastClass.host}; esta es ${currentHost}). El almacenamiento en JSON solo admite acceso local en una misma máquina; si no hay otro equipo usándolo (p. ej. si cambió el nombre del equipo en la red), para todos los servidores de Mnemia que usen ${dataPath} y borra ${lockPath}.`,
        );
      }
      if (lastClass?.kind === "live_local") {
        throw new Error(
          `No se pudo obtener el bloqueo ${lockPath} en ${opts.lockTimeoutMs} ms: el proceso local (PID ${lastClass.pid}${lastClass.pid === process.pid ? ", este mismo proceso: otro hilo u otra copia del almacén" : ""}) sigue activo y mantiene el archivo ocupado. Si confirmas que ya no hay ningún servidor de Mnemia escribiendo, para los servidores que usen ${dataPath} y borra ${lockPath}.`,
        );
      }
      throw new Error(
        `No se pudo obtener el bloqueo ${lockPath} en ${opts.lockTimeoutMs} ms: otro proceso mantiene el archivo ocupado. Si el bloqueo quedó colgado, para los servidores de Mnemia que usen ${dataPath} y borra ${lockPath}.`,
      );
    }
    const base = Math.min(50, opts.lockRetryMs * (1 + Math.min(attempt, 4)));
    const delay = Math.min(remainingMs, Math.max(1, Math.round(base * (0.5 + Math.random()))));
    attempt += 1;
    await waitMs(delay);
  }

  const ensureLockOwned = async (): Promise<boolean> => {
    const state = await readLockState(lockPath);
    return (
      state?.meta?.token === token &&
      state.meta.pid === process.pid &&
      state.meta.host === currentHost
    );
  };

  try {
    await cleanupOrphanArtifacts(dataPath, currentHost, bootTimeMs);
    return await fn(ensureLockOwned);
  } finally {
    try {
      if (await ensureLockOwned()) await unlink(lockPath);
    } catch {
      // Si el bloqueo ya no existe o ya pertenece a otro proceso, no lo borramos.
    } finally {
      activeLocalLockTokens.delete(token);
    }
  }
}

/**
 * Guarda todo en un JSON local con coordinación entre procesos en la misma máquina:
 * - Cada escritura toma un bloqueo exclusivo atómico (`<path>.lock` mediante enlace
 *   duro, que nunca se roba a otro proceso local vivo de este arranque ni a otra
 *   máquina, retira bloqueos de PIDs muertos, anteriores al arranque, con el propio
 *   PID no reconocido o con contenido inválido, y limpia temporales huérfanos), vuelve
 *   a leer el archivo dentro del bloqueo, escribe a un temporal único con `fsync`,
 *   verifica propiedad del bloqueo antes del `rename`, sustituye el destino y
 *   sincroniza el directorio padre como mejor esfuerzo.
 * - Cada lectura lee del disco directamente, para ver al instante lo que otro
 *   proceso haya escrito.
 * - Requiere un sistema de archivos local con enlaces duros (no admite NFS, SMB, exFAT ni FAT).
 */
export function jsonFileStore(path: string, opts: JsonFileStoreOptions = {}): Store {
  const lockOpts = {
    lockTimeoutMs: opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
    lockRetryMs: opts.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS,
  };
  return documentStore(
    async () => {
      let raw: string;
      try {
        raw = await readFile(path, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return empty();
        throw err;
      }
      if (!raw.trim()) {
        throw new Error(
          `El archivo de datos ${path} está vacío y no se puede leer. Restaura una copia o muévelo para empezar de cero.`,
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error(
          `El archivo de datos ${path} está truncado o no es JSON válido. Restaura una copia o muévelo para empezar de cero.`,
        );
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(
          `El archivo de datos ${path} no tiene un formato válido. Restaura una copia o muévelo para empezar de cero.`,
        );
      }
      const saved = parsed as Partial<StoreData> & { version?: number };
      // Los archivos de otra versión (los primeros no llevaban número) no se convierten solos.
      if (saved.version !== STORE_VERSION) {
        throw new Error(
          `${path} es de otra versión de Mnemia (${saved.version ?? 1}; esta usa la ${STORE_VERSION}). Muévelo para empezar de cero.`,
        );
      }
      return { ...empty(), ...saved, settings: { ...defaultSettings(), ...saved.settings } };
    },
    async (data, ensureLockOwned) => {
      await mkdir(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
      let fh;
      try {
        fh = await open(tmp, "wx");
        await fh.writeFile(JSON.stringify(data, null, 2), "utf8");
        await fh.sync();
        await fh.close();
        fh = undefined;
        if (ensureLockOwned && !(await ensureLockOwned())) {
          throw new Error(
            `Se perdió el bloqueo ${path}.lock antes de confirmar el guardado: no se sobrescribió ${path}.`,
          );
        }
        await rename(tmp, path);
      } catch (err) {
        if (fh) await fh.close().catch(() => undefined);
        await unlink(tmp).catch(() => undefined);
        throw err;
      }
      // El rename ya confirmó el archivo; sincronizar el directorio es mejor esfuerzo.
      await syncDirectoryBestEffort(dirname(path));
    },
    opts,
    (fn) => withFileLock(path, fn, lockOpts),
  );
}
