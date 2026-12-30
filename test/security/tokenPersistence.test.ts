import KeyvSqlite from "@keyv/sqlite";
import Keyv from "keyv";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

it("finds the newest token persisted in the token namespace", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "photos-tokens-"));
  const dbPath = path.join(directory, "tokens.db");
  const writer = new Keyv<string>({
    store: new KeyvSqlite(`sqlite://${dbPath}`),
    namespace: "tokens",
  });
  const read = vi.spyOn(KeyvSqlite.prototype, "get");
  vi.doMock("../../src/utils/config.js", () => ({
    default: { tokens: { dbPath }, logger: { level: "silent" } },
  }));

  try {
    const token = {
      access_token: "fixture",
      refresh_token: "fixture",
      expiry_date: 0,
    };
    const newer = { ...token, userId: "newer", retrievedAt: 2 };
    await writer.set("older", JSON.stringify({ ...token, retrievedAt: 1 }));
    await writer.set("newer", JSON.stringify(newer));
    writer.namespace = "unrelated";
    await writer.set("unrelated", JSON.stringify({ ...token, retrievedAt: 3 }));

    const { getFirstAvailableTokens, getTokens } =
      await import("../../src/auth/tokens.js");
    expect(await getTokens("newer")).toEqual(newer);
    expect(await getFirstAvailableTokens()).toEqual(newer);
  } finally {
    await read.mock.contexts[0]?.disconnect();
    read.mockRestore();
    await writer.disconnect();
    await rm(directory, { recursive: true, force: true });
    vi.doUnmock("../../src/utils/config.js");
  }
});
