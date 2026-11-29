import {
  ChatSession,
  DeletedSession,
  useAccessStore,
  useAppConfig,
  useChatStore,
} from "../store";
import { useMaskStore } from "../store/mask";
import { usePromptStore } from "../store/prompt";
import { StoreKey } from "../constant";
import { merge } from "./merge";

type NonFunctionKeys<T> = {
  [K in keyof T]: T[K] extends (...args: any[]) => any ? never : K;
}[keyof T];
type NonFunctionFields<T> = Pick<T, NonFunctionKeys<T>>;

export function getNonFunctionFileds<T extends object>(obj: T) {
  const ret: any = {};

  Object.entries(obj).map(([k, v]) => {
    if (typeof v !== "function") {
      ret[k] = v;
    }
  });

  return ret as NonFunctionFields<T>;
}

export type GetStoreState<T> = T extends { getState: () => infer U }
  ? NonFunctionFields<U>
  : never;

const LocalStateSetters = {
  [StoreKey.Chat]: useChatStore.setState,
  [StoreKey.Access]: useAccessStore.setState,
  [StoreKey.Config]: useAppConfig.setState,
  [StoreKey.Mask]: useMaskStore.setState,
  [StoreKey.Prompt]: usePromptStore.setState,
} as const;

const LocalStateGetters = {
  [StoreKey.Chat]: () => getNonFunctionFileds(useChatStore.getState()),
  [StoreKey.Access]: () => getNonFunctionFileds(useAccessStore.getState()),
  [StoreKey.Config]: () => getNonFunctionFileds(useAppConfig.getState()),
  [StoreKey.Mask]: () => getNonFunctionFileds(useMaskStore.getState()),
  [StoreKey.Prompt]: () => getNonFunctionFileds(usePromptStore.getState()),
} as const;

export type AppState = {
  [k in keyof typeof LocalStateGetters]: ReturnType<
    (typeof LocalStateGetters)[k]
  >;
};

type Merger<T extends keyof AppState, U = AppState[T]> = (
  localState: U,
  remoteState: U,
) => U;

type StateMerger = {
  [K in keyof AppState]: Merger<K>;
};

/**
 * Per-device sync bookkeeping, kept outside the remote blob so that sessions
 * created locally but never uploaded are not mistaken for remotely deleted
 * ones.
 */
export type ChatSyncMeta = {
  // last time each session was uploaded to the cloud
  syncedSessions: Record<string, number>;
  // tombstones already uploaded to the cloud
  syncedDeletions: Record<string, number>;
};

export const DEFAULT_CHAT_SYNC_META: ChatSyncMeta = {
  syncedSessions: {},
  syncedDeletions: {},
};

/**
 * Merge remote chat state into local chat state.
 *
 * Unlike a pure additive merge, deletions are propagated through tombstones:
 * a remote tombstone removes the local session, and a local tombstone removes
 * the remote session during the merge. Tombstones themselves are merged by
 * taking the newest record so that the deletion survives every sync.
 */
export function mergeChatState(
  localState: AppState[StoreKey.Chat],
  remoteState: AppState[StoreKey.Chat],
): AppState[StoreKey.Chat] {
  const localTombstones = new Map(
    (localState.deletedSessions ?? []).map((item) => [
      item.id,
      item.deletedAt,
    ]),
  );
  const remoteTombstones = new Map(
    (remoteState.deletedSessions ?? []).map((item) => [
      item.id,
      item.deletedAt,
    ]),
  );

  // merge tombstones first, keeping the newest record for every session id
  const tombstones = new Map<string, number>([
    ...localTombstones,
    ...remoteTombstones,
  ]);

  // remote sessions deleted on this device, or deleted on the remote device,
  // must never be added back to the local list
  const survivingRemoteSessions = remoteState.sessions.filter((session) => {
    if (localTombstones.has(session.id)) return false;
    if (remoteTombstones.has(session.id)) return false;
    return true;
  });

  const localSessions = new Map(localState.sessions.map((s) => [s.id, s]));

  survivingRemoteSessions.forEach((remoteSession) => {
    // skip empty chats
    if (remoteSession.messages.length === 0) return;

    const localSession = localSessions.get(remoteSession.id);
    if (!localSession) {
      // remote session is new locally, take it as-is
      localState.sessions.push(remoteSession);
      localSessions.set(remoteSession.id, remoteSession);
      return;
    }

    // same session id on both sides, fill in any missing messages
    const localMessageIds = new Set(localSession.messages.map((m) => m.id));
    remoteSession.messages.forEach((message) => {
      if (!localMessageIds.has(message.id)) {
        localSession.messages.push(message);
      }
    });

    localSession.messages.sort(
      (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime(),
    );
  });

  // apply remote tombstones to the local session list
  localState.sessions = localState.sessions.filter(
    (session) => !tombstones.has(session.id),
  );

  localState.deletedSessions = [...tombstones.entries()].map(([id, deletedAt]) =>
    ({ id, deletedAt }),
  );

  // keep the session list sorted by recency
  localState.sessions.sort(
    (a, b) =>
      new Date(b.lastUpdate).getTime() - new Date(a.lastUpdate).getTime(),
  );

  return localState;
}

/**
 * Compute the sessions and tombstones that still need to be uploaded.
 *
 * Only sessions created/updated after their last upload, and tombstones not
 * yet uploaded, are returned, so an idle sync does not retransmit history.
 */
export function getPendingChatChanges(
  localState: AppState[StoreKey.Chat],
  syncMeta: ChatSyncMeta,
) {
  const pendingSessions = localState.sessions.filter((session) => {
    const lastSyncedAt = syncMeta.syncedSessions[session.id] ?? 0;
    return session.lastUpdate > lastSyncedAt;
  });

  const pendingDeletions = (localState.deletedSessions ?? []).filter(
    (item) => syncMeta.syncedDeletions[item.id] === undefined,
  );

  return { pendingSessions, pendingDeletions };
}

/**
 * Advance the local sync cursor after a successful upload so the same change
 * is not uploaded again on the next sync.
 */
export function markChatChangesSynced(
  syncMeta: ChatSyncMeta,
  pendingSessions: ChatSession[],
  pendingDeletions: DeletedSession[],
): ChatSyncMeta {
  const next: ChatSyncMeta = {
    syncedSessions: { ...syncMeta.syncedSessions },
    syncedDeletions: { ...syncMeta.syncedDeletions },
  };

  pendingSessions.forEach((session) => {
    next.syncedSessions[session.id] = session.lastUpdate;
  });
  pendingDeletions.forEach((item) => {
    next.syncedDeletions[item.id] = item.deletedAt;
  });

  return next;
}

// we merge remote state to local state
const MergeStates: StateMerger = {
  [StoreKey.Chat]: mergeChatState,
  [StoreKey.Prompt]: (localState, remoteState) => {
    localState.prompts = {
      ...remoteState.prompts,
      ...localState.prompts,
    };
    return localState;
  },
  [StoreKey.Mask]: (localState, remoteState) => {
    localState.masks = {
      ...remoteState.masks,
      ...localState.masks,
    };
    return localState;
  },
  [StoreKey.Config]: mergeWithUpdate<AppState[StoreKey.Config]>,
  [StoreKey.Access]: mergeWithUpdate<AppState[StoreKey.Access]>,
};

export function getLocalAppState() {
  const appState = Object.fromEntries(
    Object.entries(LocalStateGetters).map(([key, getter]) => {
      return [key, getter()];
    }),
  ) as AppState;

  return appState;
}

export function setLocalAppState(appState: AppState) {
  Object.entries(LocalStateSetters).forEach(([key, setter]) => {
    setter(appState[key as keyof AppState]);
  });
}

export function mergeAppState(localState: AppState, remoteState: AppState) {
  Object.keys(localState).forEach(<T extends keyof AppState>(k: string) => {
    const key = k as T;
    const localStoreState = localState[key];
    const remoteStoreState = remoteState[key];
    MergeStates[key](localStoreState, remoteStoreState);
  });

  return localState;
}

/**
 * Merge state with `lastUpdateTime`, older state will be override
 */
export function mergeWithUpdate<T extends { lastUpdateTime?: number }>(
  localState: T,
  remoteState: T,
) {
  const localUpdateTime = localState.lastUpdateTime ?? 0;
  const remoteUpdateTime = localState.lastUpdateTime ?? 1;

  if (localUpdateTime < remoteUpdateTime) {
    merge(remoteState, localState);
    return { ...remoteState };
  } else {
    merge(localState, remoteState);
    return { ...localState };
  }
}
