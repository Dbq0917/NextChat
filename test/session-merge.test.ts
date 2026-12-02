import {
  mergeChatStates,
  normalizeSessions,
  type SessionTombstone,
  type PersistedChatState,
} from "../app/utils/session-merge";
import type { ChatSession } from "../app/store/chat";

function makeSession(id: string, lastUpdate: number): ChatSession {
  return {
    id,
    topic: `topic-${id}`,
    memoryPrompt: "",
    messages: [],
    stat: { tokenCount: 0, wordCount: 0, charCount: 0 },
    lastUpdate,
    lastSummarizeIndex: 0,
    mask: { modelConfig: {} } as any,
  } as ChatSession;
}

function makeState(
  sessions: ChatSession[],
  tombstones: SessionTombstone[] = [],
): PersistedChatState {
  return {
    sessions,
    tombstones,
    currentSessionIndex: 0,
    lastInput: "",
  };
}

describe("session merge", () => {
  test("keeps sessions newly created on the other side", () => {
    const local = makeState([makeSession("a", 100)]);
    const other = makeState([makeSession("b", 200), makeSession("a", 100)]);

    const merged = mergeChatStates(other, local);

    expect(merged.sessions.map((s) => s.id).sort()).toEqual(["a", "b"]);
  });

  test("does not resurrect a deleted session through merging", () => {
    const local = makeState(
      [makeSession("a", 100)],
      [{ id: "b", deletedAt: 300 }],
    );
    const other = makeState([makeSession("b", 200)]);

    const merged = mergeChatStates(other, local);

    expect(merged.sessions.map((s) => s.id)).toEqual(["a"]);
    expect(merged.tombstones).toContainEqual({ id: "b", deletedAt: 300 });
  });

  test("keeps the revision with the newer lastUpdate for the same id", () => {
    const local = makeState([{ ...makeSession("a", 100), topic: "old" }]);
    const other = makeState([{ ...makeSession("a", 200), topic: "new" }]);

    const merged = mergeChatStates(other, local);

    expect(merged.sessions).toHaveLength(1);
    expect(merged.sessions[0].topic).toBe("new");
  });

  test("never replaces an in-memory session that is still streaming", () => {
    const local = makeState([{ ...makeSession("a", 500), topic: "streaming" }]);
    const persisted = makeState([{ ...makeSession("a", 200), topic: "stale" }]);

    const merged = mergeChatStates(persisted, local);

    expect(merged.sessions).toHaveLength(1);
    expect(merged.sessions[0].topic).toBe("streaming");
  });

  test("keeps a session edited after its deletion", () => {
    const local = makeState(
      [makeSession("a", 100)],
      [{ id: "a", deletedAt: 200 }],
    );
    const other = makeState([{ ...makeSession("a", 300), topic: "revived" }]);

    const merged = mergeChatStates(other, local);

    expect(merged.sessions).toHaveLength(1);
    expect(merged.sessions[0].topic).toBe("revived");
  });

  test("merges tombstones keeping the latest deletion time", () => {
    const local = makeState([], [{ id: "a", deletedAt: 100 }]);
    const other = makeState(
      [],
      [
        { id: "a", deletedAt: 300 },
        { id: "b", deletedAt: 200 },
      ],
    );

    const merged = mergeChatStates(other, local);

    expect(merged.tombstones).toEqual(
      expect.arrayContaining([
        { id: "a", deletedAt: 300 },
        { id: "b", deletedAt: 200 },
      ]),
    );
    expect(merged.tombstones).toHaveLength(2);
  });

  test("migration backfills missing lastUpdate with zero", () => {
    const legacy = [
      makeSession("a", 123),
      {
        ...makeSession("b", 456),
        lastUpdate: undefined as unknown as number,
      },
    ];

    const normalized = normalizeSessions(legacy);

    expect(normalized.find((s) => s.id === "a")?.lastUpdate).toBe(123);
    expect(normalized.find((s) => s.id === "b")?.lastUpdate).toBe(0);
  });

  test("returns current state when nothing has been persisted yet", () => {
    const local = makeState([makeSession("a", 100)]);

    const merged = mergeChatStates(undefined, local);

    expect(merged.sessions.map((s) => s.id)).toEqual(["a"]);
    expect(merged.tombstones).toEqual([]);
  });
});
