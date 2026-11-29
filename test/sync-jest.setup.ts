import { jest } from "@jest/globals";

const testPath = expect.getState().testPath ?? "";
if (testPath.includes("sync-")) {
// The prompt store fetches ./prompts.json while it is being created. The
// default jsdom fetch in jest.setup.ts resolves to an empty body, which makes
// that store crash; answer its request with a minimal valid payload instead.
jest
  .spyOn(global, "fetch")
  .mockImplementation((input?: RequestInfo | URL) => {
    const url = String(input ?? "");
    if (url.includes("prompts.json")) {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ en: [], tw: [], cn: [] }),
      } as Response);
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve([]),
      text: () => Promise.resolve(""),
      headers: new Headers(),
    } as Response);
  });
}
