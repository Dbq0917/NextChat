import { ChatSession, DeletedSession } from "../app/store/chat";
import {
  ChatSyncMeta,
  DEFAULT_CHAT_SYNC_META,
  getPendingChatChanges,
  markChatChangesSynced,
  mergeChatState,
} from "../app/utils/sync";

function makeSession(
  id: string,
  messageIds: string[],
  lastUpdate: number,
): ChatSession {
  return {
    id,
    topic: id,
    memoryPrompt: "",
    messages: messageIds.map((messageId, index) => ({
      id: messageId,
      role: "user",
      content: `message-${messageId}`,
      date: new Date(1000 + index).toLocaleString(),
    })),
    stat: { tokenCount: 0, wordCount: 0, charCount: 0 },
    lastUpdate,
    lastSummarizeIndex: 0,
    mask: {} as any,
  };
}

function makeTombstone(id: string, deletedAt: number): DeletedSession {
  return { id, deletedAt };
}

function chatState(sessions: ChatSession[], deletedSessions: DeletedSession[] = []) {
  return {
    sessions,
    currentSessionIndex: 0,
    lastInput: "",
    deletedSessions,
  } as any;
}

describe("mergeChatState", () => {
  test("propagates a remote deletion to the local session list", () => {
    const local = chatState([
      makeSession("keep", ["m1"], 1_000),
      makeSession("doomed", ["m2", "m3"], 2_000),
    ]);
    const remote = chatState(
      [makeSession("doomed", ["m2", "m3"], 2_000)],
      [makeTombstone("doomed", 3_000)],
    );

    mergeChatState(local, remote);

    expect(local.sessions.map((s: ChatSession) => s.id)).toEqual(["keep"]);
    expect(local.deletedSessions).toContainEqual(
      makeTombstone("doomed", 3_000),
    );
  });

  test("keeps a remote copy from resurrecting a session deleted locally", () => {
    // device A deleted the session, device B still holds the old remote blob
    const local = chatState(
      [makeSession("keep", ["m1"], 1_000)],
      [makeTombstone("deleted-here", 3_000)],
    );
    const remote = chatState([
      makeSession("deleted-here", ["m2", "m3"], 2_000),
      makeSession("remote-new", ["m4"], 4_000),
    ]);

    mergeChatState(local, remote);

    const ids = local.sessions.map((s: ChatSession) => s.id).sort();
    expect(ids).toEqual(["keep", "remote-new"]);
    expect(
      local.sessions.find((s: ChatSession) => s.id === "deleted-here"),
    ).toBeUndefined();
    expect(local.deletedSessions.map((d: DeletedSession) => d.id)).toContain(
      "deleted-here",
    );
  });

  test("still adds missing remote sessions and fills missing messages", () => {
    const shared = makeSession("shared", ["m1"], 1_000);
    const local = chatState([shared]);
    const remote = chatState([
      makeSession("shared", ["m1", "m2"], 1_500),
      makeSession("only-remote", ["m3"], 2_000),
    ]);

    mergeChatState(local, remote);

    const mergedShared = local.sessions.find(
      (s: ChatSession) => s.id === "shared",
    );
    expect(mergedShared?.messages.map((m: { id: string }) => m.id)).toEqual([
      "m1",
      "m2",
    ]);
    expect(
      local.sessions.map((s: ChatSession) => s.id),
    ).toContain("only-remote");
  });

  test("does not treat a local-only, never-uploaded session as deleted", () => {
    const local = chatState([
      makeSession("local-only", ["m1"], 5_000),
      makeSession("shared", ["m2"], 1_000),
    ]);
    const remote = chatState([makeSession("shared", ["m2"], 1_000)]);

    mergeChatState(local, remote);

    expect(
      local.sessions.map((s: ChatSession) => s.id).sort(),
    ).toEqual(["local-only", "shared"]);
  });

  test("tolerates remote blobs written by older versions without tombstones", () => {
    const local = chatState([makeSession("keep", ["m1"], 1_000)]);
    const remote = { sessions: [makeSession("keep", ["m1"], 1_000)] } as any;

    expect(() => mergeChatState(local, remote)).not.toThrow();
    expect(local.deletedSessions).toEqual([]);
  });

  test("merges tombstones from both sides and keeps the newest record", () => {
    const local = chatState([], [makeTombstone("a", 1_000)]);
    const remote = chatState([], [
      makeTombstone("a", 2_000),
      makeTombstone("b", 3_000),
    ]);

    mergeChatState(local, remote);

    expect(local.deletedSessions).toHaveLength(2);
    expect(
      local.deletedSessions.find((d: DeletedSession) => d.id === "a")
        .deletedAt,
    ).toBe(2_000);
  });
});

describe("getPendingChatChanges / markChatChangesSynced", () => {
  test("uploads every change once and then nothing on an idle sync", () => {
    const state = chatState(
      [
        makeSession("s1", ["m1"], 1_000),
        makeSession("s2", ["m2"], 2_000),
      ],
      [makeTombstone("gone", 500)],
    );

    const first = getPendingChatChanges(state, DEFAULT_CHAT_SYNC_META);
    expect(first.pendingSessions.map((s) => s.id).sort()).toEqual([
      "s1",
      "s2",
    ]);
    expect(first.pendingDeletions.map((d) => d.id)).toEqual(["gone"]);

    const meta: ChatSyncMeta = markChatChangesSynced(
      DEFAULT_CHAT_SYNC_META,
      first.pendingSessions,
      first.pendingDeletions,
    );

    const second = getPendingChatChanges(state, meta);
    expect(second.pendingSessions).toHaveLength(0);
    expect(second.pendingDeletions).toHaveLength(0);
  });

  test("re-uploads only the session that changed since the last sync", () => {
    const state = chatState([
      makeSession("stable", ["m1"], 1_000),
      makeSession("growing", ["m2"], 4_000),
    ]);
    const meta: ChatSyncMeta = {
      syncedSessions: { stable: 1_000, growing: 2_000 },
      syncedDeletions: {},
    };

    const pending = getPendingChatChanges(state, meta);
    expect(pending.pendingSessions.map((s) => s.id)).toEqual(["growing"]);
  });

  test("a brand-new local session is reported as pending, not as a deletion", () => {
    const state = chatState([makeSession("brand-new", ["m1"], 9_000)]);
    const meta: ChatSyncMeta = {
      syncedSessions: { old: 1_000 },
      syncedDeletions: {},
    };

    const pending = getPendingChatChanges(state, meta);
    expect(pending.pendingSessions.map((s) => s.id)).toEqual(["brand-new"]);
    expect(pending.pendingDeletions).toHaveLength(0);
  });
});
