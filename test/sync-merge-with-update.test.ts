type TestState = {
  value: string;
  lastUpdateTime?: number;
  lastUpdateRevision?: number;
  lastUpdateId?: string;
};

describe("mergeWithUpdate", () => {
  let mergeWithUpdate: typeof import("../app/utils/sync").mergeWithUpdate;

  beforeAll(async () => {
    globalThis.fetch = (async (url: string) => ({
      json: async () =>
        url.includes("prompts.json") ? { en: [], tw: [], cn: [] } : [],
    })) as typeof fetch;

    ({ mergeWithUpdate } = await import("../app/utils/sync"));
  });

  test("uses the remote update time when neither state has a revision", () => {
    const local: TestState = { value: "local", lastUpdateTime: 100 };
    const remote: TestState = { value: "remote", lastUpdateTime: 200 };

    expect(mergeWithUpdate(local, remote).value).toBe("remote");
  });

  test("keeps a newer local state when neither state has a revision", () => {
    const local: TestState = { value: "local", lastUpdateTime: 200 };
    const remote: TestState = { value: "remote", lastUpdateTime: 100 };

    expect(mergeWithUpdate(local, remote).value).toBe("local");
  });

  test("uses revisions instead of clocks", () => {
    const local: TestState = {
      value: "local",
      lastUpdateTime: 9_000,
      lastUpdateRevision: 1,
    };
    const remote: TestState = {
      value: "remote",
      lastUpdateTime: 1_000,
      lastUpdateRevision: 2,
    };

    expect(mergeWithUpdate(local, remote).value).toBe("remote");
  });

  test("falls back to timestamps when the remote state is an old backup", () => {
    const local: TestState = {
      value: "local",
      lastUpdateTime: 100,
      lastUpdateRevision: 5,
    };
    const remote: TestState = { value: "remote", lastUpdateTime: 200 };

    expect(mergeWithUpdate(local, remote).value).toBe("remote");
  });

  test("breaks equal revisions deterministically", () => {
    const first: TestState = {
      value: "first",
      lastUpdateRevision: 2,
      lastUpdateId: "a",
    };
    const second: TestState = {
      value: "second",
      lastUpdateRevision: 2,
      lastUpdateId: "b",
    };

    expect(mergeWithUpdate(first, second).value).toBe("second");
    expect(mergeWithUpdate(second, first).value).toBe("second");
  });
});
