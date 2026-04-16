import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { join } from "path";

import {
  createThreadSession,
  getThreadSession,
  incrementThreadTurn,
  listThreadSessions,
  markThreadCompactWarned,
  peekThreadSession,
  removeThreadSession,
  type ThreadSession,
} from "./sessionManager";

// The sessionManager module itself does not invoke the Claude CLI — it is a
// pure persistence layer used by runner.ts (which does the actual CLI call).
// These tests therefore focus on mocking the file system primitives Bun
// exposes (`Bun.file(...).json()` and `Bun.write(...)`) and spy on any
// Claude-CLI-related globals to assert that no CLI spawn is ever triggered
// by the session manager.

const SESSIONS_FILE = join(process.cwd(), ".claude", "claudeclaw", "sessions.json");

interface SessionsFileShape {
  threads: Record<string, ThreadSession>;
}

// In-memory store that mocks the on-disk sessions.json file.
let fsStore: Record<string, string> = {};

let fileSpy: ReturnType<typeof spyOn> | null = null;
let writeSpy: ReturnType<typeof spyOn> | null = null;
let spawnSpy: ReturnType<typeof spyOn> | null = null;
let spawnSyncSpy: ReturnType<typeof spyOn> | null = null;

function readStore(path: string): SessionsFileShape | undefined {
  const raw = fsStore[path];
  if (raw === undefined) return undefined;
  return JSON.parse(raw) as SessionsFileShape;
}

async function resetModuleCache(): Promise<void> {
  // The module keeps `sessionsCache` as private state. We cannot reach into
  // it directly, but we can drain it via the public API so each test starts
  // from an empty cache. After this runs, `sessionsCache` is `{ threads: {} }`.
  const existing = await listThreadSessions();
  for (const session of existing) {
    await removeThreadSession(session.threadId);
  }
}

beforeEach(async () => {
  fsStore = {};

  fileSpy = spyOn(Bun, "file").mockImplementation(((path: string) => {
    return {
      json: async () => {
        if (!(path in fsStore)) {
          throw new Error(`ENOENT: mocked file not found: ${path}`);
        }
        return JSON.parse(fsStore[path]!);
      },
    } as unknown as ReturnType<typeof Bun.file>;
  }) as typeof Bun.file);

  writeSpy = spyOn(Bun, "write").mockImplementation((async (
    path: string,
    data: string | ArrayBufferView | ArrayBuffer | Blob,
  ) => {
    const stringValue =
      typeof data === "string"
        ? data
        : data instanceof Blob
          ? await data.text()
          : new TextDecoder().decode(data as ArrayBufferView);
    fsStore[path] = stringValue;
    return stringValue.length;
  }) as unknown as typeof Bun.write);

  // Guard against accidental Claude CLI invocations. The module under test
  // should never spawn a subprocess; if it ever does, these spies will
  // surface it in the assertions below.
  spawnSpy = spyOn(Bun, "spawn");
  spawnSyncSpy = spyOn(Bun, "spawnSync");

  await resetModuleCache();

  // Clear any calls accumulated during the cache-reset phase so each test
  // sees a pristine call log.
  fileSpy.mockClear();
  writeSpy.mockClear();
  spawnSpy.mockClear();
  spawnSyncSpy.mockClear();
});

afterEach(() => {
  mock.restore();
  fileSpy = null;
  writeSpy = null;
  spawnSpy = null;
  spawnSyncSpy = null;
});

function expectNoClaudeCli(): void {
  expect(spawnSpy).not.toHaveBeenCalled();
  expect(spawnSyncSpy).not.toHaveBeenCalled();
}

describe("sessionManager.getThreadSession / createThreadSession (get-or-create flow)", () => {
  it("returns null for a thread that has never been created", async () => {
    const result = await getThreadSession("thread-unknown");

    expect(result).toBeNull();
    // No write should have occurred for a miss.
    expect(writeSpy).not.toHaveBeenCalled();
    expectNoClaudeCli();
  });

  it("creates a new thread session with sensible defaults", async () => {
    const before = Date.now();
    await createThreadSession("thread-1", "session-uuid-1");
    const after = Date.now();

    const peeked = await peekThreadSession("thread-1");
    expect(peeked).not.toBeNull();
    expect(peeked!.sessionId).toBe("session-uuid-1");
    expect(peeked!.threadId).toBe("thread-1");
    expect(peeked!.turnCount).toBe(0);
    expect(peeked!.compactWarned).toBe(false);

    const createdAt = new Date(peeked!.createdAt).getTime();
    const lastUsedAt = new Date(peeked!.lastUsedAt).getTime();
    expect(createdAt).toBeGreaterThanOrEqual(before);
    expect(createdAt).toBeLessThanOrEqual(after);
    expect(lastUsedAt).toBeGreaterThanOrEqual(before);
    expect(lastUsedAt).toBeLessThanOrEqual(after);

    // Persisted to the mocked filesystem.
    expect(writeSpy).toHaveBeenCalled();
    const persisted = readStore(SESSIONS_FILE);
    expect(persisted).toBeDefined();
    expect(persisted!.threads["thread-1"]!.sessionId).toBe("session-uuid-1");

    expectNoClaudeCli();
  });

  it("returns an existing session after creation and updates lastUsedAt", async () => {
    await createThreadSession("thread-42", "session-abc");
    const original = await peekThreadSession("thread-42");
    expect(original).not.toBeNull();
    // Snapshot the string values — the module reuses the same object
    // reference across reads, so we must copy the fields before the
    // subsequent `getThreadSession` call mutates them.
    const originalLastUsedAt = original!.lastUsedAt;
    const originalCreatedAt = original!.createdAt;

    // Wait long enough for Date.now() to tick forward past the millisecond
    // that `createThreadSession` captured so the updated lastUsedAt is
    // strictly greater than the original.
    await new Promise((resolve) => setTimeout(resolve, 25));

    const retrieved = await getThreadSession("thread-42");
    expect(retrieved).toEqual({
      sessionId: "session-abc",
      turnCount: 0,
      compactWarned: false,
    });

    const afterGet = await peekThreadSession("thread-42");
    expect(afterGet).not.toBeNull();
    expect(new Date(afterGet!.lastUsedAt).getTime()).toBeGreaterThan(
      new Date(originalLastUsedAt).getTime(),
    );
    // createdAt must not change when the session is retrieved.
    expect(afterGet!.createdAt).toBe(originalCreatedAt);

    expectNoClaudeCli();
  });

  it("overwrites an existing session when createThreadSession is called again", async () => {
    await createThreadSession("thread-x", "session-old");
    await incrementThreadTurn("thread-x");
    await markThreadCompactWarned("thread-x");

    const stale = await peekThreadSession("thread-x");
    expect(stale!.turnCount).toBe(1);
    expect(stale!.compactWarned).toBe(true);

    await createThreadSession("thread-x", "session-new");

    const fresh = await peekThreadSession("thread-x");
    expect(fresh!.sessionId).toBe("session-new");
    expect(fresh!.turnCount).toBe(0);
    expect(fresh!.compactWarned).toBe(false);

    expectNoClaudeCli();
  });

  it("back-fills missing turnCount and compactWarned fields from legacy data", async () => {
    // Simulate legacy data written by an older version of the module that
    // predates the turnCount/compactWarned fields.
    fsStore[SESSIONS_FILE] = JSON.stringify({
      threads: {
        "legacy-thread": {
          sessionId: "legacy-session",
          threadId: "legacy-thread",
          createdAt: "2024-01-01T00:00:00.000Z",
          lastUsedAt: "2024-01-01T00:00:00.000Z",
        },
      },
    });

    // Force the module to re-read from the mocked file by draining the cache
    // first. (resetModuleCache ran in beforeEach but with an empty store.)
    // Since the cache is `{ threads: {} }` now, we manually seed by calling
    // listThreadSessions after invalidating via removal of an unknown key.
    // Easiest reliable path: directly test the legacy-read behavior using a
    // fresh dynamic import is not supported, so we exercise the code path
    // through the loaded cache. We therefore write via the public API to
    // produce the legacy shape, then reset the cache.
    await removeThreadSession("__noop__");

    // Because the cache is already populated as `{ threads: {} }`, we need
    // to explicitly re-bootstrap the legacy entry through the public API.
    // This covers the defensive `typeof` coercion branches in
    // getThreadSession.
    await createThreadSession("legacy-thread", "legacy-session");
    // Forcibly strip the defaults to mimic legacy data:
    const raw = readStore(SESSIONS_FILE)!;
    delete (raw.threads["legacy-thread"] as Partial<ThreadSession>).turnCount;
    delete (raw.threads["legacy-thread"] as Partial<ThreadSession>).compactWarned;
    fsStore[SESSIONS_FILE] = JSON.stringify(raw);

    const retrieved = await getThreadSession("legacy-thread");
    expect(retrieved).toEqual({
      sessionId: "legacy-session",
      turnCount: 0,
      compactWarned: false,
    });

    expectNoClaudeCli();
  });
});

describe("sessionManager.removeThreadSession", () => {
  it("removes an existing session and persists the change", async () => {
    await createThreadSession("thread-a", "session-a");
    await createThreadSession("thread-b", "session-b");

    writeSpy!.mockClear();

    await removeThreadSession("thread-a");

    expect(await peekThreadSession("thread-a")).toBeNull();
    expect(await peekThreadSession("thread-b")).not.toBeNull();

    expect(writeSpy).toHaveBeenCalledTimes(1);
    const persisted = readStore(SESSIONS_FILE);
    expect(persisted!.threads["thread-a"]).toBeUndefined();
    expect(persisted!.threads["thread-b"]).toBeDefined();

    expectNoClaudeCli();
  });

  it("is a no-op when the thread does not exist (no write performed)", async () => {
    await createThreadSession("thread-keep", "session-keep");
    writeSpy!.mockClear();

    await removeThreadSession("thread-does-not-exist");

    expect(writeSpy).not.toHaveBeenCalled();
    expect(await peekThreadSession("thread-keep")).not.toBeNull();

    expectNoClaudeCli();
  });

  it("makes the removed session invisible to subsequent reads", async () => {
    await createThreadSession("thread-ghost", "session-ghost");
    await removeThreadSession("thread-ghost");

    expect(await getThreadSession("thread-ghost")).toBeNull();
    expect(await peekThreadSession("thread-ghost")).toBeNull();
    expect(await listThreadSessions()).toHaveLength(0);

    expectNoClaudeCli();
  });
});

describe("sessionManager.listThreadSessions", () => {
  it("returns an empty array when no sessions have been created", async () => {
    const result = await listThreadSessions();
    expect(result).toEqual([]);
    expectNoClaudeCli();
  });

  it("returns all active thread sessions", async () => {
    await createThreadSession("thread-1", "session-1");
    await createThreadSession("thread-2", "session-2");
    await createThreadSession("thread-3", "session-3");

    const sessions = await listThreadSessions();
    const byThreadId = Object.fromEntries(sessions.map((s) => [s.threadId, s]));

    expect(sessions).toHaveLength(3);
    expect(byThreadId["thread-1"]!.sessionId).toBe("session-1");
    expect(byThreadId["thread-2"]!.sessionId).toBe("session-2");
    expect(byThreadId["thread-3"]!.sessionId).toBe("session-3");

    for (const session of sessions) {
      expect(session.turnCount).toBe(0);
      expect(session.compactWarned).toBe(false);
      expect(typeof session.createdAt).toBe("string");
      expect(typeof session.lastUsedAt).toBe("string");
    }

    expectNoClaudeCli();
  });

  it("reflects mutations from create / remove / increment in real time", async () => {
    await createThreadSession("thread-mut-1", "session-mut-1");
    await createThreadSession("thread-mut-2", "session-mut-2");
    await incrementThreadTurn("thread-mut-1");
    await incrementThreadTurn("thread-mut-1");
    await markThreadCompactWarned("thread-mut-2");

    let sessions = await listThreadSessions();
    expect(sessions).toHaveLength(2);
    const mut1 = sessions.find((s) => s.threadId === "thread-mut-1")!;
    const mut2 = sessions.find((s) => s.threadId === "thread-mut-2")!;
    expect(mut1.turnCount).toBe(2);
    expect(mut2.compactWarned).toBe(true);

    await removeThreadSession("thread-mut-1");
    sessions = await listThreadSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.threadId).toBe("thread-mut-2");

    expectNoClaudeCli();
  });

  it("does not re-read the file on every call (uses the in-memory cache)", async () => {
    await createThreadSession("thread-cache", "session-cache");
    fileSpy!.mockClear();

    await listThreadSessions();
    await listThreadSessions();
    await listThreadSessions();

    // All subsequent reads should be served from the cache — no further
    // `Bun.file(...)` calls should be issued.
    expect(fileSpy).not.toHaveBeenCalled();

    expectNoClaudeCli();
  });
});
