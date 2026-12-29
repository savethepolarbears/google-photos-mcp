/**
 * Integration tests for SQLite-backed token lookup in src/auth/tokens.ts.
 *
 * Uses a real Keyv + @keyv/sqlite database (no mocks) and resets modules
 * between writes and reads to simulate a fresh server restart where the
 * in-memory `_savedUserIds` fallback is empty.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import Keyv from "keyv";
import KeyvSqlite from "@keyv/sqlite";
import type { TokenData } from "../../src/auth/tokens.js";

function makeToken(overrides: Partial<TokenData> = {}): TokenData {
  return {
    access_token: overrides.access_token ?? "access-token",
    refresh_token: overrides.refresh_token ?? "refresh-token",
    expiry_date: overrides.expiry_date ?? Date.now() + 3_600_000,
    userEmail: overrides.userEmail ?? "user@example.com",
    userId: overrides.userId ?? "user-1",
    retrievedAt: overrides.retrievedAt ?? Date.now(),
  };
}

describe("tokens.ts — SQLite persistence (Keyv v6)", () => {
  let tmpDir: string;
  let dbPath: string;
  let activeTokenModule: { closeTokenStore: () => Promise<void> } | null = null;

  async function closeActiveTokenModule() {
    if (activeTokenModule) {
      await activeTokenModule.closeTokenStore();
      activeTokenModule = null;
    }
  }

  async function importTokensWithTempDb() {
    await closeActiveTokenModule();
    vi.resetModules();
    vi.doMock("../../src/utils/logger.js", () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    }));
    vi.doMock("../../src/utils/config.js", () => ({
      default: {
        logger: { level: "error" },
        tokens: {
          dbPath,
        },
      },
    }));
    const mod = await import("../../src/auth/tokens.js");
    activeTokenModule = mod;
    return mod;
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "google-photos-mcp-tokens-"),
    );
    dbPath = path.join(tmpDir, "tokens.db");
    activeTokenModule = null;
    vi.resetModules();
  });

  afterEach(async () => {
    await closeActiveTokenModule();
    vi.restoreAllMocks();
    vi.doUnmock("../../src/utils/logger.js");
    vi.doUnmock("../../src/utils/config.js");
    vi.resetModules();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns null when the SQLite database is empty", async () => {
    const tokensMod = await importTokensWithTempDb();
    const recovered = await tokensMod.getFirstAvailableTokens();

    expect(recovered).toBeNull();
  });

  it("recovers saved tokens across a fresh module reload (simulating server restart)", async () => {
    const nowSpy = vi.spyOn(Date, "now");
    nowSpy.mockReturnValue(1_700_000_001_000);

    const firstLoad = await importTokensWithTempDb();
    await firstLoad.saveTokens(
      "user_old",
      makeToken({
        userId: "user_old",
        access_token: "old-access",
        expiry_date: 1_700_003_600_000,
      }),
    );

    nowSpy.mockReturnValue(1_700_000_002_000);
    await firstLoad.saveTokens(
      "user_new",
      makeToken({
        userId: "user_new",
        access_token: "new-access",
        expiry_date: 1_700_003_600_000,
      }),
    );

    // Simulate process restart: close handle and clear module cache so _savedUserIds is empty
    const restarted = await importTokensWithTempDb();
    const recovered = await restarted.getFirstAvailableTokens();

    expect(recovered).not.toBeNull();
    expect(recovered?.userId).toBe("user_new");
    expect(recovered?.access_token).toBe("new-access");
  });

  it("returns null when the database contains only corrupted JSON or non-token values", async () => {
    const rawStore = new Keyv<unknown>({
      store: new KeyvSqlite(`sqlite://${dbPath}`),
      namespace: "tokens",
    });
    try {
      await rawStore.set("bad_json", "{not-valid-json");
      await rawStore.set("empty_obj", "{}");
      await rawStore.set("array_val", "[]");
      await rawStore.set("null_wrapper", JSON.stringify({ value: null }));
      await rawStore.set("primitive_wrapper", JSON.stringify({ value: "123" }));
      await rawStore.set(
        "missing_fields",
        JSON.stringify({ access_token: "only-access" }),
      );
    } finally {
      await rawStore.disconnect();
    }

    const restarted = await importTokensWithTempDb();
    expect(await restarted.getFirstAvailableTokens()).toBeNull();
    expect(await restarted.getTokens("bad_json")).toBeNull();
    expect(await restarted.getTokens("null_wrapper")).toBeNull();
  });

  it("skips corrupted JSON and non-token objects when a valid token exists", async () => {
    const rawStore = new Keyv<unknown>({
      store: new KeyvSqlite(`sqlite://${dbPath}`),
      namespace: "tokens",
    });
    try {
      await rawStore.set("bad_json", "{broken");
      await rawStore.set("empty_obj", "{}");
      await rawStore.set("array_val", "[]");
      await rawStore.set("null_wrapper", JSON.stringify({ value: null }));
    } finally {
      await rawStore.disconnect();
    }

    const firstLoad = await importTokensWithTempDb();
    await firstLoad.saveTokens(
      "valid_user",
      makeToken({ userId: "valid_user", access_token: "valid-access" }),
    );

    const restarted = await importTokensWithTempDb();
    const recovered = await restarted.getFirstAvailableTokens();

    expect(recovered).not.toBeNull();
    expect(recovered?.userId).toBe("valid_user");
    expect(recovered?.access_token).toBe("valid-access");
  });

  it("ignores rows stored in other Keyv namespaces", async () => {
    const otherStore = new Keyv<string>({
      store: new KeyvSqlite(`sqlite://${dbPath}`),
      namespace: "other_namespace",
    });
    try {
      await otherStore.set(
        "other_user",
        JSON.stringify(
          makeToken({ userId: "other_user", access_token: "other-access" }),
        ),
      );
    } finally {
      await otherStore.disconnect();
    }

    const restarted = await importTokensWithTempDb();
    expect(await restarted.getFirstAvailableTokens()).toBeNull();
    expect(await restarted.getTokens("other_user")).toBeNull();
  });

  it("recovers tokens from a real pre-v6 (@keyv/sqlite v4) database via auto-migration", async () => {
    // Seed a genuine pre-v6 SQLite table (no `namespace` or `expires` columns)
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE TABLE keyv(key VARCHAR(255) PRIMARY KEY, value TEXT)");
      const legacyToken = makeToken({
        userId: "legacy_user",
        access_token: "legacy-access",
        retrievedAt: 1_700_000_000_000,
      });
      const wrapped = JSON.stringify({
        value: JSON.stringify(legacyToken),
        expires: null,
      });
      db.prepare("INSERT INTO keyv (key, value) VALUES (?, ?)").run(
        "tokens:legacy_user",
        wrapped,
      );
    } finally {
      db.close();
    }

    const restarted = await importTokensWithTempDb();
    const recovered = await restarted.getFirstAvailableTokens();
    const byUserId = await restarted.getTokens("legacy_user");

    expect(recovered).not.toBeNull();
    expect(recovered?.userId).toBe("legacy_user");
    expect(recovered?.access_token).toBe("legacy-access");

    expect(byUserId).not.toBeNull();
    expect(byUserId?.userId).toBe("legacy_user");
    expect(byUserId?.access_token).toBe("legacy-access");
  });
});
