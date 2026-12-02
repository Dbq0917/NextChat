import type { ChatSession } from "../store/chat";

export interface SessionTombstone {
  id: string;
  deletedAt: number;
}

export interface PersistedChatState {
  sessions: ChatSession[];
  tombstones?: SessionTombstone[];
  currentSessionIndex?: number;
  lastInput?: string;
}

function getLastUpdate(session: ChatSession): number {
  return typeof session.lastUpdate === "number" ? session.lastUpdate : 0;
}

/**
 * Backfill `lastUpdate` for sessions persisted by older versions, where the
 * field may be missing. Per the migration contract they are treated as the
 * oldest possible revisions (timestamp 0).
 */
export function normalizeSessions(sessions: ChatSession[]): ChatSession[] {
  if (!Array.isArray(sessions)) return [];
  return sessions
    .filter((session) => session && typeof session.id === "string")
    .map((session) => ({
      ...session,
      lastUpdate: getLastUpdate(session),
    }));
}

export function normalizeTombstones(
  tombstones?: SessionTombstone[],
): SessionTombstone[] {
  if (!Array.isArray(tombstones)) return [];
  return tombstones
    .filter(
      (tombstone) =>
        tombstone &&
        typeof tombstone.id === "string" &&
        typeof tombstone.deletedAt === "number",
    )
    .map((tombstone) => ({ ...tombstone }));
}

function mergeTombstones(
  left: SessionTombstone[],
  right: SessionTombstone[],
): SessionTombstone[] {
  const tombstones = new Map<string, SessionTombstone>();
  for (const tombstone of left.concat(right)) {
    const existing = tombstones.get(tombstone.id);
    if (!existing || tombstone.deletedAt > existing.deletedAt) {
      tombstones.set(tombstone.id, { ...tombstone });
    }
  }
  return Array.from(tombstones.values());
}

/**
 * Merge two persisted chat states by session id.
 *
 * Rules:
 * - Same session id: keep the revision with the newer `lastUpdate`, so an
 *   in-memory session that is still streaming is never replaced by an older
 *   persisted revision on rehydration.
 * - Sessions only present on one side are kept (newly created sessions in
 *   another tab survive the merge).
 * - Deletions are recorded as timestamped tombstones: a session stays deleted
 *   unless a revision newer than the tombstone exists, in which case the
 *   deletion is treated as outdated and the session is kept.
 */
export function mergeChatStates(
  persistedState: PersistedChatState | undefined | null,
  currentState: PersistedChatState,
): PersistedChatState {
  if (!persistedState) {
    return {
      ...currentState,
      sessions: normalizeSessions(currentState.sessions),
      tombstones: normalizeTombstones(currentState.tombstones),
    };
  }

  const persistedSessions = normalizeSessions(persistedState.sessions);
  const currentSessions = normalizeSessions(currentState.sessions);
  const tombstones = mergeTombstones(
    normalizeTombstones(persistedState.tombstones),
    normalizeTombstones(currentState.tombstones),
  );
  const latestTombstone = new Map<string, number>();
  for (const tombstone of tombstones) {
    latestTombstone.set(tombstone.id, tombstone.deletedAt);
  }

  const merged = new Map<string, ChatSession>();
  for (const session of persistedSessions.concat(currentSessions)) {
    const existing = merged.get(session.id);
    if (!existing || session.lastUpdate > existing.lastUpdate) {
      merged.set(session.id, session);
    }
  }

  const sessions: ChatSession[] = [];
  for (const session of merged.values()) {
    const deletedAt = latestTombstone.get(session.id);
    if (deletedAt !== undefined && deletedAt >= session.lastUpdate) {
      continue;
    }
    sessions.push(session);
  }

  sessions.sort((a, b) => b.lastUpdate - a.lastUpdate);

  return {
    ...currentState,
    ...persistedState,
    sessions,
    tombstones,
    currentSessionIndex: Math.min(
      currentState.currentSessionIndex ?? 0,
      Math.max(sessions.length - 1, 0),
    ),
  };
}
