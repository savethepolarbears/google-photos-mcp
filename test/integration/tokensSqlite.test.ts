/**
 * Integration tests for SQLite-backed token lookup in src/auth/tokens.ts.
 *
 * Uses a real Keyv + @keyv/sqlite database (no mocks) and resets modules
 * between writes and reads to simulate a fresh server restart where the
 * in-memory `_savedUserIds` fallback is empty.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import KeyvSqlite from "@keyv/sqlite";
import type { TokenData } from "../../src/auth/tokens.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..", "..");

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

  async function importTokensWithTempDb() {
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
    return import("../../src/auth/tokens.js");
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(PROJECT_ROOT, ".tmp-tokens-test-"));
    dbPath = path.join(tmpDir, "tokens.db");
    vi.resetModules();
  });

  afterEach(() => {
    vi.doUnmock("../../src/utils/config.js");
    vi.resetModules();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("recovers saved tokens across a fresh module reload (simulating server restart)", async () => {
    const firstLoad = await importTokensWithTempDb();
    await firstLoad.saveTokens(
      "user_old",
      makeToken({ userId: "user_old", access_token: "old-access" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    await firstLoad.saveTokens(
      "user_new",
      makeToken({ userId: "user_new", access_token: "new-access" }),
    );

    // Simulate process restart: clear module cache so _savedUserIds is empty
    const restarted = await importTokensWithTempDb();
    const recovered = await restarted.getFirstAvailableTokens();

    expect(recovered).not.toBeNull();
    expect(recovered?.userId).toBe("user_new");
    expect(recovered?.access_token).toBe("new-access");
  });

  it("recovers legacy tokens:-prefixed rows from pre-v6 SQLite databases", async () => {
    // Seed a legacy keyv v5-style row directly in SQLite
    const sqlite = new KeyvSqlite(`sqlite://${dbPath}`);
    const legacyToken = makeToken({
      userId: "legacy_user",
      access_token: "legacy-access",
      retrievedAt: 1_700_000_000_000,
    });
    const wrapped = JSON.stringify({ value: JSON.stringify(legacyToken) });
    await sqlite.query(
      `INSERT INTO keyv (key, value) VALUES ('tokens:legacy_user', '${wrapped.replace(/'/g, "''")}')`,
    );

    const restarted = await importTokensWithTempDb();
    const recovered = await restarted.getFirstAvailableTokens();

    expect(recovered).not.toBeNull();
    expect(recovered?.userId).toBe("legacy_user");
    expect(recovered?.access_token).toBe("legacy-access");
  });
});
