import { describe, expect, it, vi } from "vitest";
import {
  storeHookSecret,
  getHookSecret,
  storeWebhookMeta,
  getWebhookMeta,
  deleteWebhookMeta,
  listWebhookMetas,
  getProjectRepoMapping,
  getUserPreferences,
  lookupTaskSession,
  storeTaskSession,
  deleteTaskSession,
  isDuplicateEvent,
  computeEventKey,
} from "./kv-store";
import type { Env, StoredWebhook, AsanaEvent } from "./types";

interface PutCall {
  key: string;
  value: string;
  options?: { expirationTtl?: number };
}

function createFakeKV(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  const putCalls: PutCall[] = [];
  const deleteCalls: string[] = [];

  const kv = {
    get: vi.fn(async (key: string, type?: string) => {
      const value = store.get(key) ?? null;
      if (value === null) return null;
      if (type === "json") return JSON.parse(value) as unknown;
      return value;
    }),
    put: vi.fn(async (key: string, value: string, options?: { expirationTtl?: number }) => {
      store.set(key, value);
      putCalls.push({ key, value, options });
    }),
    delete: vi.fn(async (key: string) => {
      store.delete(key);
      deleteCalls.push(key);
    }),
    list: vi.fn(async (opts?: { prefix?: string }) => {
      const prefix = opts?.prefix ?? "";
      const keys = Array.from(store.keys())
        .filter((k) => k.startsWith(prefix))
        .map((name) => ({ name }));
      return { keys, list_complete: true, cursor: undefined };
    }),
  };

  return { kv: kv as unknown as KVNamespace, store, putCalls, deleteCalls };
}

function makeAsanaBotEnv(kv: KVNamespace, overrides: Partial<Env> = {}): Env {
  return {
    ASANA_KV: kv,
    CONTROL_PLANE: { fetch: vi.fn() } as unknown as Fetcher,
    DEPLOYMENT_NAME: "test",
    CONTROL_PLANE_URL: "https://control-plane.example.test",
    WEB_APP_URL: "https://web.example.test",
    DEFAULT_MODEL: "anthropic/claude-haiku-4-5",
    WORKER_URL: "https://asana-bot.example.test",
    ASANA_BOT_USER_GID: "bot-user-gid",
    ASANA_WORKSPACE_GID: "workspace-gid",
    ASANA_PAT: "asana-pat",
    ANTHROPIC_API_KEY: "anthropic-key",
    ...overrides,
  };
}

const errorKv = {
  async get() {
    throw new Error("KV error");
  },
  async put() {
    throw new Error("KV error");
  },
  async delete() {
    throw new Error("KV error");
  },
  async list() {
    throw new Error("KV error");
  },
} as unknown as KVNamespace;

// ─── Hook Secrets ────────────────────────────────────────────────────────────

describe("storeHookSecret / getHookSecret", () => {
  it("returns null when KV has no data", async () => {
    const { kv } = createFakeKV();
    expect(await getHookSecret(makeAsanaBotEnv(kv), "hook-1")).toBeNull();
  });

  it("stores and retrieves a secret at hook_secret:{hookId}", async () => {
    const { kv, store } = createFakeKV();
    const env = makeAsanaBotEnv(kv);
    await storeHookSecret(env, "hook-1", "s3cret");
    expect(store.get("hook_secret:hook-1")).toBe("s3cret");
    expect(await getHookSecret(env, "hook-1")).toBe("s3cret");
  });

  it("returns null when KV throws", async () => {
    expect(await getHookSecret(makeAsanaBotEnv(errorKv), "hook-1")).toBeNull();
  });
});

// ─── Webhook Metadata ────────────────────────────────────────────────────────

describe("storeWebhookMeta / getWebhookMeta", () => {
  const meta: StoredWebhook = {
    hookId: "hook-1",
    webhookGid: "wh-gid-1",
    kind: "task",
    resourceGid: "task-gid-1",
    createdAt: 123,
  };

  it("returns null when KV has no data", async () => {
    const { kv } = createFakeKV();
    expect(await getWebhookMeta(makeAsanaBotEnv(kv), "hook-1")).toBeNull();
  });

  it("stores and retrieves metadata at hook:{hookId}", async () => {
    const { kv, store } = createFakeKV();
    const env = makeAsanaBotEnv(kv);
    await storeWebhookMeta(env, meta);
    expect(JSON.parse(store.get("hook:hook-1")!)).toEqual(meta);
    expect(await getWebhookMeta(env, "hook-1")).toEqual(meta);
  });

  it("returns null when KV throws", async () => {
    expect(await getWebhookMeta(makeAsanaBotEnv(errorKv), "hook-1")).toBeNull();
  });
});

describe("deleteWebhookMeta", () => {
  it("deletes both the metadata and the hook secret", async () => {
    const { kv, deleteCalls } = createFakeKV({
      "hook:hook-1": JSON.stringify({
        hookId: "hook-1",
        webhookGid: "wh-1",
        kind: "task",
        resourceGid: "task-1",
        createdAt: 1,
      }),
      "hook_secret:hook-1": "s3cret",
    });
    await deleteWebhookMeta(makeAsanaBotEnv(kv), "hook-1");
    expect(deleteCalls).toContain("hook:hook-1");
    expect(deleteCalls).toContain("hook_secret:hook-1");
  });
});

describe("listWebhookMetas", () => {
  it("returns [] when KV has no hook: entries", async () => {
    const { kv } = createFakeKV();
    expect(await listWebhookMetas(makeAsanaBotEnv(kv))).toEqual([]);
  });

  it("returns all metas under the hook: prefix, ignoring hook_secret: entries", async () => {
    const meta1: StoredWebhook = {
      hookId: "hook-1",
      webhookGid: "wh-1",
      kind: "task",
      resourceGid: "task-1",
      createdAt: 1,
    };
    const meta2: StoredWebhook = {
      hookId: "hook-2",
      webhookGid: "wh-2",
      kind: "project",
      resourceGid: "proj-1",
      createdAt: 2,
    };
    const { kv } = createFakeKV({
      "hook:hook-1": JSON.stringify(meta1),
      "hook:hook-2": JSON.stringify(meta2),
      "hook_secret:hook-1": "s3cret",
    });
    const result = await listWebhookMetas(makeAsanaBotEnv(kv));
    expect(result).toHaveLength(2);
    expect(result).toEqual(expect.arrayContaining([meta1, meta2]));
  });

  it("returns [] when KV throws", async () => {
    expect(await listWebhookMetas(makeAsanaBotEnv(errorKv))).toEqual([]);
  });
});

// ─── Config ──────────────────────────────────────────────────────────────────

describe("getProjectRepoMapping", () => {
  it("returns {} when KV has no data", async () => {
    const { kv } = createFakeKV();
    expect(await getProjectRepoMapping(makeAsanaBotEnv(kv))).toEqual({});
  });

  it("returns parsed mapping from KV", async () => {
    const mapping = { "proj-1": { owner: "org", name: "repo" } };
    const { kv } = createFakeKV({ "config:project-repos": JSON.stringify(mapping) });
    expect(await getProjectRepoMapping(makeAsanaBotEnv(kv))).toEqual(mapping);
  });

  it("returns {} when KV throws", async () => {
    expect(await getProjectRepoMapping(makeAsanaBotEnv(errorKv))).toEqual({});
  });
});

describe("getUserPreferences", () => {
  it("returns null when KV has no data", async () => {
    const { kv } = createFakeKV();
    expect(await getUserPreferences(makeAsanaBotEnv(kv), "user-1")).toBeNull();
  });

  it("returns parsed preferences", async () => {
    const prefs = { userId: "user-1", model: "claude-opus-4-5", updatedAt: 123 };
    const { kv } = createFakeKV({ "user_prefs:user-1": JSON.stringify(prefs) });
    expect(await getUserPreferences(makeAsanaBotEnv(kv), "user-1")).toEqual(prefs);
  });

  it("returns null when KV throws", async () => {
    expect(await getUserPreferences(makeAsanaBotEnv(errorKv), "user-1")).toBeNull();
  });
});

// ─── Task Sessions ───────────────────────────────────────────────────────────

describe("lookupTaskSession", () => {
  it("returns null when KV has no data", async () => {
    const { kv } = createFakeKV();
    expect(await lookupTaskSession(makeAsanaBotEnv(kv), "task-1")).toBeNull();
  });

  it("returns session stored at task:{gid}", async () => {
    const session = {
      sessionId: "sess-1",
      taskGid: "task-1",
      taskName: "Fix the bug",
      repoOwner: "org",
      repoName: "repo",
      model: "claude-sonnet-4-5",
      createdAt: 123,
    };
    const { kv } = createFakeKV({ "task:task-1": JSON.stringify(session) });
    expect(await lookupTaskSession(makeAsanaBotEnv(kv), "task-1")).toEqual(session);
  });

  it("returns null when KV throws", async () => {
    expect(await lookupTaskSession(makeAsanaBotEnv(errorKv), "task-1")).toBeNull();
  });
});

describe("storeTaskSession", () => {
  const session = {
    sessionId: "sess-1",
    taskGid: "task-1",
    taskName: "Fix the bug",
    repoOwner: "org",
    repoName: "repo",
    model: "claude-sonnet-4-5",
    createdAt: 123,
  };

  it("stores session at correct key", async () => {
    const { kv, putCalls } = createFakeKV();
    await storeTaskSession(makeAsanaBotEnv(kv), "task-1", session);
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0].key).toBe("task:task-1");
    expect(JSON.parse(putCalls[0].value)).toEqual(session);
  });

  it("uses 7-day TTL (604800s)", async () => {
    const { kv, putCalls } = createFakeKV();
    await storeTaskSession(makeAsanaBotEnv(kv), "task-1", session);
    expect(putCalls[0].options).toEqual({ expirationTtl: 86400 * 7 });
  });
});

describe("deleteTaskSession", () => {
  it("deletes the key at task:{gid}", async () => {
    const { kv, deleteCalls } = createFakeKV({ "task:task-1": "{}" });
    await deleteTaskSession(makeAsanaBotEnv(kv), "task-1");
    expect(deleteCalls).toContain("task:task-1");
  });
});

// ─── isDuplicateEvent ────────────────────────────────────────────────────────

describe("isDuplicateEvent", () => {
  it("returns false on first call for a key", async () => {
    const { kv } = createFakeKV();
    expect(await isDuplicateEvent(makeAsanaBotEnv(kv), "evt-1")).toBe(false);
  });

  it("returns true on second call for the same key", async () => {
    const { kv } = createFakeKV();
    const env = makeAsanaBotEnv(kv);
    await isDuplicateEvent(env, "evt-1");
    expect(await isDuplicateEvent(env, "evt-1")).toBe(true);
  });

  it("returns false for a different key", async () => {
    const { kv } = createFakeKV();
    const env = makeAsanaBotEnv(kv);
    await isDuplicateEvent(env, "evt-1");
    expect(await isDuplicateEvent(env, "evt-2")).toBe(false);
  });

  it("stores with 1-hour TTL at event:{key}", async () => {
    const { kv, putCalls } = createFakeKV();
    await isDuplicateEvent(makeAsanaBotEnv(kv), "evt-1");
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0].key).toBe("event:evt-1");
    expect(putCalls[0].options).toEqual({ expirationTtl: 3600 });
  });
});

// ─── computeEventKey ─────────────────────────────────────────────────────────

describe("computeEventKey", () => {
  const baseEvent: AsanaEvent = {
    resource: { gid: "task-1", resource_type: "task" },
    action: "changed",
    created_at: "2024-01-01T00:00:00.000Z",
  };

  it("is deterministic for identical events", async () => {
    const a = await computeEventKey(baseEvent);
    const b = await computeEventKey({ ...baseEvent });
    expect(a).toBe(b);
  });

  it("produces 64 lowercase hex characters", async () => {
    const result = await computeEventKey(baseEvent);
    expect(result).toMatch(/^[0-9a-f]{64}$/);
  });

  it("differs when the resource gid differs", async () => {
    const a = await computeEventKey(baseEvent);
    const b = await computeEventKey({
      ...baseEvent,
      resource: { ...baseEvent.resource, gid: "task-2" },
    });
    expect(a).not.toBe(b);
  });

  it("differs when action differs", async () => {
    const a = await computeEventKey(baseEvent);
    const b = await computeEventKey({ ...baseEvent, action: "added" });
    expect(a).not.toBe(b);
  });

  it("differs when user gid differs", async () => {
    const a = await computeEventKey(baseEvent);
    const b = await computeEventKey({
      ...baseEvent,
      user: { gid: "user-1", resource_type: "user" },
    });
    expect(a).not.toBe(b);
  });

  it("differs when change field differs", async () => {
    const a = await computeEventKey(baseEvent);
    const b = await computeEventKey({
      ...baseEvent,
      change: { field: "completed", action: "changed" },
    });
    expect(a).not.toBe(b);
  });
});
