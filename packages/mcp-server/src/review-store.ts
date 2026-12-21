import {
  decodeSession,
  decodeSessionRef,
  encodeSession,
  encodeSessionRef,
  sessionFromWire,
  sessionToWire,
  type ReviewSessionState,
} from "./review-session.js";
import { REVIEW_SESSION_TTL_MS, type Store, type StoredIdea, type StoredReviewSession } from "./store.js";

/**
 * Dónde vive una sesión de repaso con la respuesta oculta: entera en el token (`mr1.`) o en el almacén de la
 * cuenta (`ms1.`), con el paso que vio quien la abrió.
 */
export type SessionHandle = { mode: "inline" } | { mode: "stored"; step: number; createdAt: string };

export type OpenedSession =
  | { kind: "ok"; state: ReviewSessionState; handle: SessionHandle }
  | { kind: "invalid" }
  | { kind: "expired" }
  /** La sesión ya avanzó desde el paso del token, en esta conversación o en otra: `state` es la actual. */
  | { kind: "moved"; state: ReviewSessionState; tokenStep: number; handle: SessionHandle };

/** Idea que sale de una sesión retomada y por qué. */
export interface ResumeRemoval {
  ideaId: string;
  reason: "archived" | "inbox" | "deleted" | "reviewed_elsewhere";
}

export const isSessionFinished = (state: ReviewSessionState) => state.q.pending.length === 0 && !state.b;

export const sameSessionState = (a: ReviewSessionState, b: ReviewSessionState) =>
  JSON.stringify(sessionToWire(a)) === JSON.stringify(sessionToWire(b));

export function createReviewSessions(store: Store, now: () => Date) {
  const persistent = Boolean(store.saveReviewSession && store.getReviewSession && store.latestOpenReviewSession);

  function fromRow(row: StoredReviewSession): ReviewSessionState | undefined {
    const state = sessionFromWire(row.state);
    // La fila y su estado tienen que coincidir: si no, se editó a mano o es de otra versión.
    return state && state.s === row.id && state.k === row.step ? state : undefined;
  }

  const isLive = (row: StoredReviewSession) => Date.parse(row.updatedAt) >= now().getTime() - REVIEW_SESSION_TTL_MS;

  return {
    persistent,

    /** Token de un estado ya guardado (o del estado entero, si la sesión no vive en el almacén). */
    tokenFor(state: ReviewSessionState, handle: SessionHandle): string {
      return handle.mode === "stored" ? encodeSessionRef(state.s, state.k) : encodeSession(state);
    },

    async open(token: string): Promise<OpenedSession> {
      const inline = decodeSession(token);
      if (inline) return { kind: "ok", state: inline, handle: { mode: "inline" } };
      const ref = decodeSessionRef(token);
      if (!ref || !persistent) return { kind: "invalid" };
      // El almacén es el de la cuenta que llama: el id de una sesión ajena no encuentra nada.
      const row = await store.getReviewSession!(ref.id);
      if (!row || !isLive(row)) return { kind: "expired" };
      const state = fromRow(row);
      if (!state || ref.step > row.step) return { kind: "invalid" };
      const handle: SessionHandle = { mode: "stored", step: row.step, createdAt: row.createdAt };
      if (ref.step < row.step) return { kind: "moved", state, tokenStep: ref.step, handle };
      return { kind: "ok", state, handle };
    },

    /** Empieza una sesión: la guarda si el almacén sabe, y devuelve su token. */
    async begin(state: ReviewSessionState): Promise<string> {
      if (!persistent) return encodeSession(state);
      const at = now().toISOString();
      const saved = await store.saveReviewSession!(
        { id: state.s, step: state.k, state: sessionToWire(state), finished: isSessionFinished(state), createdAt: at, updatedAt: at },
        null,
      );
      // Un id nuevo al azar no choca nunca; si pasara, la sesión sigue entera en el token.
      return saved ? encodeSessionRef(state.s, state.k) : encodeSession(state);
    },

    /**
     * Guarda el estado siguiente de una sesión abierta desde `handle`. Solo si nadie la cambió entre medias: si
     * otra petición avanzó un paso antes, no guarda nada y devuelve `null`.
     */
    async save(state: ReviewSessionState, handle: SessionHandle): Promise<string | null> {
      if (handle.mode === "inline") return encodeSession(state);
      const saved = await store.saveReviewSession!(
        {
          id: state.s,
          step: state.k,
          state: sessionToWire(state),
          finished: isSessionFinished(state),
          createdAt: handle.createdAt,
          updatedAt: now().toISOString(),
        },
        handle.step,
      );
      return saved ? encodeSessionRef(state.s, state.k) : null;
    },

    /** La sesión sin terminar más reciente de la cuenta, si no lleva más de un día sin cambios. */
    async latestOpen(): Promise<{ state: ReviewSessionState; handle: SessionHandle } | undefined> {
      if (!persistent) return undefined;
      const row = await store.latestOpenReviewSession!(new Date(now().getTime() - REVIEW_SESSION_TTL_MS).toISOString());
      const state = row ? fromRow(row) : undefined;
      if (!row || !state) return undefined;
      return { state, handle: { mode: "stored", step: row.step, createdAt: row.createdAt } };
    },
  };
}

export type ReviewSessions = ReturnType<typeof createReviewSessions>;

/**
 * Pone al día una sesión que se retoma: quita las ideas que ya no están activas y las que, sin haberse
 * contestado en esta sesión, se repasaron en otra parte desde que empezó (ya no tocan hoy). Las que fallaron en
 * esta sesión se quedan para repetirse, aunque se hayan repasado también fuera. Devuelve el estado nuevo y
 * lo que salió.
 */
export async function reconcileForResume(
  store: Store,
  state: ReviewSessionState,
  startedAt: string,
): Promise<{ state: ReviewSessionState; removed: ResumeRemoval[] }> {
  const ids = [...new Set([...state.q.pending, ...(state.b ? [state.b[0]] : [])])];
  const found: (StoredIdea | undefined)[] = store.getIdeas
    ? await store.getIdeas(ids)
    : await Promise.all(ids.map((id) => store.getIdea(id)));
  const byId = new Map(ids.map((id, i) => [id, found[i]]));
  const failed = new Set(state.q.failures.map(([id]) => id));
  const started = Date.parse(startedAt);
  const reasonFor = (id: string): ResumeRemoval["reason"] | undefined => {
    const item = byId.get(id);
    if (!item) return "deleted";
    if (item.status !== "active") return item.status;
    const last = item.state.lastReview ? Date.parse(item.state.lastReview) : NaN;
    if (!failed.has(id) && last >= started) return "reviewed_elsewhere";
    return undefined;
  };
  const removed: ResumeRemoval[] = [];
  const pending: string[] = [];
  for (const id of state.q.pending) {
    const reason = reasonFor(id);
    if (reason) {
      if (!removed.some((r) => r.ideaId === id)) removed.push({ ideaId: id, reason });
    } else {
      pending.push(id);
    }
  }
  let bridge = state.b;
  if (bridge) {
    const reason = reasonFor(bridge[0]);
    if (reason) {
      removed.push({ ideaId: bridge[0], reason });
      bridge = undefined;
    }
  }
  if (removed.length === 0) return { state, removed };
  return {
    state: {
      ...state,
      q: { ...state.q, pending },
      b: bridge,
      // Lo que se enseñó era de una pregunta que quizá ya no toca.
      r: state.r && pending[0] === state.q.pending[0],
    },
    removed,
  };
}
