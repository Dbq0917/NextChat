import type { SyncClient } from "../app/utils/cloud";
import {
  AppState,
  getLocalAppState,
  mergeAppState,
  setLocalAppState,
  getPendingChatChanges,
  ChatSyncMeta,
  DEFAULT_CHAT_SYNC_META,
  markChatChangesSynced,
} from "../app/utils/sync";
import { ChatMessage, ChatSession, useChatStore } from "@/app/store/chat";
import { StoreKey } from "../app/constant";

/**
 * In-memory stand-in for the shared WebDAV/UpStash blob. Both "devices" read
 * and write the same string, exactly like the real sync client.
 */
class MockCloudClient implements SyncClient {
  private blob = "";
  writes = 0;

  async get(_key: string): Promise<string> {
    return this.blob;
  }

  async set(_key: string, value: string): Promise<void> {
    this.blob = value;
    this.writes += 1;
  }

  async check(): Promise<boolean> {
    return true;
  }

  snapshot(): AppState {
    return JSON.parse(this.blob) as AppState;
  }
}

function message(id: string, date: number): ChatMessage {
  return {
    id,
    role: "user",
    content: `content-${id}`,
    date: new Date(date).toISOString(),
  };
}

function session(id: string, messages: ChatMessage[], lastUpdate: number): ChatSession {
  return {
    id,
    topic: `topic-${id}`,
    memoryPrompt: "",
    messages,
    stat: { tokenCount: 0, wordCount: 0, charCount: 0 },
    lastUpdate,
    lastSummarizeIndex: 0,
    mask: {} as any,
  };
}

/**
 * Mirror of the sync() orchestration in app/store/sync.ts, driven against an
 * in-memory client so two devices can be simulated inside one test process.
 */
async function runSync(
  client: MockCloudClient,
  meta: ChatSyncMeta,
): Promise<ChatSyncMeta> {
  const localState = getLocalAppState();
  const remoteRaw = await client.get("backup");

  if (remoteRaw) {
    const remoteState = JSON.parse(remoteRaw) as AppState;
    mergeAppState(localState, remoteState);
    setLocalAppState(localState);

    // mirror the cursor adoption performed by the real sync() orchestration
    const remoteChat = remoteState[StoreKey.Chat];
    remoteChat.sessions.forEach((session) => {
      if (meta.syncedSessions[session.id] === undefined) {
        meta.syncedSessions[session.id] = session.lastUpdate;
      }
    });
    (remoteChat.deletedSessions ?? []).forEach((item) => {
      if (meta.syncedDeletions[item.id] === undefined) {
        meta.syncedDeletions[item.id] = item.deletedAt;
      }
    });
  }

  const { pendingSessions, pendingDeletions } = getPendingChatChanges(
    localState[StoreKey.Chat],
    meta,
  );

  let nextMeta = meta;
  if (pendingSessions.length > 0 || pendingDeletions.length > 0) {
    await client.set("backup", JSON.stringify(localState));
    nextMeta = markChatChangesSynced(
      meta,
      pendingSessions,
      pendingDeletions,
    );
  }

  return nextMeta;
}

describe("cross-device chat sync", () => {
  let client: MockCloudClient;
  let deviceAMeta: ChatSyncMeta;
  let deviceBMeta: ChatSyncMeta;

  beforeEach(() => {
    client = new MockCloudClient();
    deviceAMeta = DEFAULT_CHAT_SYNC_META;
    deviceBMeta = DEFAULT_CHAT_SYNC_META;
    useChatStore.setState({
      sessions: [],
      currentSessionIndex: 0,
      lastInput: "",
      deletedSessions: [],
    });
  });

  test("a deletion on device A reaches device B and never resurrects", async () => {
    // device A creates two conversations and performs the first full upload
    const shared = session("shared", [message("m1", 1_000)], 1_000);
    const doomed = session(
      "doomed",
      [message("m2", 2_000), message("m3", 2_001)],
      2_000,
    );
    useChatStore.setState({ sessions: [shared, doomed] });
    deviceAMeta = await runSync(client, deviceAMeta);

    expect(
      client.snapshot()[StoreKey.Chat].sessions.map((s) => s.id).sort(),
    ).toEqual(["doomed", "shared"]);

    // device B pulls the cloud down and holds a full local copy
    useChatStore.setState({
      sessions: [],
      currentSessionIndex: 0,
      lastInput: "",
      deletedSessions: [],
    });
    deviceBMeta = await runSync(client, deviceBMeta);
    let localIds = useChatStore
      .getState()
      .sessions.map((s) => s.id)
      .sort();
    expect(localIds).toEqual(["doomed", "shared"]);
    // device B only consumes the cloud copy, it must not rewrite the blob
    expect(client.writes).toBe(1);
    // and a second, idle sync still performs no upload
    deviceBMeta = await runSync(client, deviceBMeta);
    expect(client.writes).toBe(1);

    // device A deletes the conversation, producing a tombstone, and syncs
    useChatStore.setState({
      sessions: [shared],
      currentSessionIndex: 0,
      lastInput: "",
      deletedSessions: [{ id: "doomed", deletedAt: 3_000 }],
    });
    deviceAMeta = await runSync(client, deviceAMeta);

    const remoteAfterDelete = client.snapshot()[StoreKey.Chat];
    expect(remoteAfterDelete.sessions.map((s) => s.id)).toEqual(["shared"]);
    expect(remoteAfterDelete.deletedSessions).toEqual([
      { id: "doomed", deletedAt: 3_000 },
    ]);

    // device B syncs: the deletion must be applied locally
    deviceBMeta = await runSync(client, deviceBMeta);
    const stateOnB = useChatStore.getState();
    expect(stateOnB.sessions.map((s) => s.id)).toEqual(["shared"]);
    expect(stateOnB.deletedSessions.map((d) => d.id)).toContain("doomed");
    // none of the deleted conversation's messages may survive
    const remainingMessages = stateOnB.sessions.flatMap((s) =>
      s.messages.map((m) => m.id),
    );
    expect(remainingMessages).not.toContain("m2");
    expect(remainingMessages).not.toContain("m3");

    // device A syncing again must not bring the conversation back, and an
    // idle sync must not re-upload anything
    const writesBeforeIdle = client.writes;
    deviceAMeta = await runSync(client, deviceAMeta);
    deviceBMeta = await runSync(client, deviceBMeta);
    localIds = useChatStore.getState().sessions.map((s) => s.id);
    expect(localIds).toEqual(["shared"]);
    expect(client.writes).toBe(writesBeforeIdle);
  });

  test("a session created locally but never uploaded survives a sync", async () => {
    const uploaded = session("uploaded", [message("m1", 1_000)], 1_000);
    useChatStore.setState({ sessions: [uploaded] });
    deviceAMeta = await runSync(client, deviceAMeta);

    // new, local-only conversation with no tombstone anywhere
    const draft = session("local-draft", [message("m2", 4_000)], 4_000);
    useChatStore.setState({
      sessions: [draft, uploaded],
      currentSessionIndex: 0,
      lastInput: "",
      deletedSessions: [],
    });
    deviceAMeta = await runSync(client, deviceAMeta);

    const ids = useChatStore
      .getState()
      .sessions.map((s) => s.id)
      .sort();
    expect(ids).toEqual(["local-draft", "uploaded"]);
    expect(
      client.snapshot()[StoreKey.Chat].sessions.map((s) => s.id).sort(),
    ).toEqual(["local-draft", "uploaded"]);
  });

  test("only changed sessions are re-uploaded on later syncs", async () => {
    const first = session("first", [message("m1", 1_000)], 1_000);
    useChatStore.setState({ sessions: [first] });
    deviceAMeta = await runSync(client, deviceAMeta);

    const writesAfterFirst = client.writes;

    // no local changes: sync must not touch the cloud blob at all
    deviceAMeta = await runSync(client, deviceAMeta);
    expect(client.writes).toBe(writesAfterFirst);

    // one session gains a message and bumps lastUpdate, the other stays idle
    const grown = session(
      "first",
      [message("m1", 1_000), message("m2", 5_000)],
      5_000,
    );
    const quiet = session("quiet", [message("m3", 2_000)], 2_000);
    useChatStore.setState({ sessions: [grown, quiet] });
    deviceAMeta = await runSync(client, deviceAMeta);

    const { pendingSessions } = getPendingChatChanges(
      getLocalAppState()[StoreKey.Chat],
      deviceAMeta,
    );
    expect(pendingSessions).toHaveLength(0);

    // another idle sync still performs no upload
    const writesAfterSecond = client.writes;
    deviceAMeta = await runSync(client, deviceAMeta);
    expect(client.writes).toBe(writesAfterSecond);
  });
});
