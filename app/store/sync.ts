import { getClientConfig } from "../config/client";
import { ApiPath, STORAGE_KEY, StoreKey } from "../constant";
import { createPersistStore } from "../utils/store";
import {
  AppState,
  ChatSyncMeta,
  DEFAULT_CHAT_SYNC_META,
  getPendingChatChanges,
  getLocalAppState,
  GetStoreState,
  markChatChangesSynced,
  mergeAppState,
  setLocalAppState,
} from "../utils/sync";
import { downloadAs, readFromFile } from "../utils";
import { showToast } from "../components/ui-lib";
import Locale from "../locales";
import { createSyncClient, ProviderType } from "../utils/cloud";

export interface WebDavConfig {
  server: string;
  username: string;
  password: string;
}

const isApp = !!getClientConfig()?.isApp;
export type SyncStore = GetStoreState<typeof useSyncStore>;

const DEFAULT_SYNC_STATE = {
  provider: ProviderType.WebDAV,
  useProxy: true,
  proxyUrl: ApiPath.Cors as string,

  webdav: {
    endpoint: "",
    username: "",
    password: "",
  },

  upstash: {
    endpoint: "",
    username: STORAGE_KEY,
    apiKey: "",
  },

  lastSyncTime: 0,
  lastProvider: "",
  // local-only sync cursors, never uploaded with the remote state
  chatSyncMeta: DEFAULT_CHAT_SYNC_META as ChatSyncMeta,
};

export const useSyncStore = createPersistStore(
  DEFAULT_SYNC_STATE,
  (set, get) => ({
    cloudSync() {
      const config = get()[get().provider];
      return Object.values(config).every((c) => c.toString().length > 0);
    },

    markSyncTime() {
      set({ lastSyncTime: Date.now(), lastProvider: get().provider });
    },

    export() {
      const state = getLocalAppState();
      const datePart = isApp
        ? `${new Date().toLocaleDateString().replace(/\//g, "_")} ${new Date()
            .toLocaleTimeString()
            .replace(/:/g, "_")}`
        : new Date().toLocaleString();

      const fileName = `Backup-${datePart}.json`;
      downloadAs(JSON.stringify(state), fileName);
    },

    async import() {
      const rawContent = await readFromFile();

      try {
        const remoteState = JSON.parse(rawContent) as AppState;
        const localState = getLocalAppState();
        mergeAppState(localState, remoteState);
        setLocalAppState(localState);
        location.reload();
      } catch (e) {
        console.error("[Import]", e);
        showToast(Locale.Settings.Sync.ImportFailed);
      }
    },

    getClient() {
      const provider = get().provider;
      const client = createSyncClient(provider, get());
      return client;
    },

    loadChatSyncMeta(): ChatSyncMeta {
      const meta = get().chatSyncMeta;
      return {
        syncedSessions: { ...(meta?.syncedSessions ?? {}) },
        syncedDeletions: { ...(meta?.syncedDeletions ?? {}) },
      };
    },

    async sync() {
      const localState = getLocalAppState();
      const provider = get().provider;
      const config = get()[provider];
      const client = this.getClient();
      const chatSyncMeta = this.loadChatSyncMeta();

      try {
        const remoteRaw = await client.get(config.username);
        if (remoteRaw && remoteRaw !== "") {
          const remoteState = JSON.parse(remoteRaw) as AppState;
          mergeAppState(localState, remoteState);
          setLocalAppState(localState);

          // anything already present in the cloud blob does not need to be
          // uploaded back; adopt the remote cursors unless the local device
          // has a newer, not-yet-uploaded revision of the same record
          const remoteChat = remoteState[StoreKey.Chat];
          remoteChat.sessions.forEach((session) => {
            if (chatSyncMeta.syncedSessions[session.id] === undefined) {
              chatSyncMeta.syncedSessions[session.id] = session.lastUpdate;
            }
          });
          (remoteChat.deletedSessions ?? []).forEach((item) => {
            if (chatSyncMeta.syncedDeletions[item.id] === undefined) {
              chatSyncMeta.syncedDeletions[item.id] = item.deletedAt;
            }
          });
        }
      } catch (e) {
        console.log("[Sync] failed to get remote state", e);
        throw e;
      }

      // upload only what changed since the last successful sync
      const { pendingSessions, pendingDeletions } = getPendingChatChanges(
        localState[StoreKey.Chat],
        chatSyncMeta,
      );

      if (pendingSessions.length > 0 || pendingDeletions.length > 0) {
        await client.set(config.username, JSON.stringify(localState));

        const nextMeta = markChatChangesSynced(
          chatSyncMeta,
          pendingSessions,
          pendingDeletions,
        );
        set({ chatSyncMeta: nextMeta });
      }

      this.markSyncTime();
    },

    async check() {
      const client = this.getClient();
      return await client.check();
    },
  }),
  {
    name: StoreKey.Sync,
    version: 1.3,

    migrate(persistedState, version) {
      const newState = persistedState as typeof DEFAULT_SYNC_STATE;

      if (version < 1.1) {
        newState.upstash.username = STORAGE_KEY;
      }

      if (version < 1.2) {
        if (
          (persistedState as typeof DEFAULT_SYNC_STATE).proxyUrl ===
          "/api/cors/"
        ) {
          newState.proxyUrl = "";
        }
      }

      if (version < 1.3) {
        newState.chatSyncMeta = DEFAULT_CHAT_SYNC_META;
      }

      return newState as any;
    },
  },
);
