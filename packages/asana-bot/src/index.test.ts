import { describe, expect, it, vi, beforeEach } from "vitest";
import type * as WebhookHandler from "./webhook-handler";
import {
  createFakeKV,
  makeAsanaBotEnv,
  makeExecutionContext,
  signAsanaWebhookBody,
} from "./test-helpers";
import type { StoredWebhook } from "./types";

const mocks = vi.hoisted(() => ({
  handleWebhookEvents: vi.fn(async () => undefined),
}));

vi.mock("./webhook-handler", async (importOriginal) => {
  const actual = await importOriginal<typeof WebhookHandler>();
  return {
    ...actual,
    handleWebhookEvents: mocks.handleWebhookEvents,
  };
});

const { default: app } = await import("./index");

const HOOK_ID = "hook-1";
const HOOK_SECRET = "webhook-secret-abc";

function makeStoredWebhook(overrides: Partial<StoredWebhook> = {}): StoredWebhook {
  return {
    hookId: HOOK_ID,
    webhookGid: "webhook-gid-1",
    kind: "user-task-list",
    resourceGid: "utl-1",
    createdAt: Date.now(),
    ...overrides,
  };
}

function makeTaskAddedEvent(overrides: Record<string, unknown> = {}) {
  return {
    user: { gid: "user-1", resource_type: "user" },
    resource: { gid: "task-1", resource_type: "task" },
    parent: null,
    action: "added",
    change: null,
    created_at: "2024-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function webhookRequest(hookId: string, init: RequestInit): Request {
  return new Request(`http://localhost/webhook/${hookId}`, { method: "POST", ...init });
}

describe("GET /health", () => {
  it("reports service identity", async () => {
    const { kv } = createFakeKV();
    const res = await app.fetch(
      new Request("http://localhost/health"),
      makeAsanaBotEnv(kv),
      makeExecutionContext()
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "healthy", service: "open-inspect-asana-bot" });
  });
});

describe("POST /webhook/:hookId handshake", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("stores the secret and echoes the X-Hook-Secret header for a known hook", async () => {
    const { kv, store } = createFakeKV({
      [`hook:${HOOK_ID}`]: JSON.stringify(makeStoredWebhook()),
    });
    const env = makeAsanaBotEnv(kv);
    const ctx = makeExecutionContext();

    const res = await app.fetch(
      webhookRequest(HOOK_ID, { headers: { "X-Hook-Secret": HOOK_SECRET } }),
      env,
      ctx
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("X-Hook-Secret")).toBe(HOOK_SECRET);
    expect(store.get(`hook_secret:${HOOK_ID}`)).toBe(HOOK_SECRET);
  });

  it("rejects the handshake for an unknown hookId", async () => {
    const { kv } = createFakeKV();
    const env = makeAsanaBotEnv(kv);
    const ctx = makeExecutionContext();

    const res = await app.fetch(
      webhookRequest("unknown-hook", { headers: { "X-Hook-Secret": HOOK_SECRET } }),
      env,
      ctx
    );

    expect(res.status).toBe(404);
  });
});

describe("POST /webhook/:hookId delivery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns 404 when no secret has been captured for the hook yet", async () => {
    const { kv } = createFakeKV({
      [`hook:${HOOK_ID}`]: JSON.stringify(makeStoredWebhook()),
    });
    const env = makeAsanaBotEnv(kv);
    const ctx = makeExecutionContext();

    const res = await app.fetch(
      webhookRequest(HOOK_ID, {
        headers: { "X-Hook-Signature": "deadbeef" },
        body: JSON.stringify({ events: [] }),
      }),
      env,
      ctx
    );

    expect(res.status).toBe(404);
    expect(mocks.handleWebhookEvents).not.toHaveBeenCalled();
  });

  it("rejects deliveries with an invalid signature", async () => {
    const { kv } = createFakeKV({
      [`hook:${HOOK_ID}`]: JSON.stringify(makeStoredWebhook()),
      [`hook_secret:${HOOK_ID}`]: HOOK_SECRET,
    });
    const env = makeAsanaBotEnv(kv);
    const ctx = makeExecutionContext();
    const body = JSON.stringify({ events: [makeTaskAddedEvent()] });

    const res = await app.fetch(
      webhookRequest(HOOK_ID, { headers: { "X-Hook-Signature": "deadbeef" }, body }),
      env,
      ctx
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Invalid signature" });
    expect(mocks.handleWebhookEvents).not.toHaveBeenCalled();
    expect(ctx.waitUntil).not.toHaveBeenCalled();
  });

  it("treats an empty events array as a heartbeat", async () => {
    const { kv } = createFakeKV({
      [`hook:${HOOK_ID}`]: JSON.stringify(makeStoredWebhook()),
      [`hook_secret:${HOOK_ID}`]: HOOK_SECRET,
    });
    const env = makeAsanaBotEnv(kv);
    const ctx = makeExecutionContext();
    const body = JSON.stringify({ events: [] });
    const signature = await signAsanaWebhookBody(body, HOOK_SECRET);

    const res = await app.fetch(
      webhookRequest(HOOK_ID, { headers: { "X-Hook-Signature": signature }, body }),
      env,
      ctx
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, heartbeat: true });
    expect(mocks.handleWebhookEvents).not.toHaveBeenCalled();
  });

  it("dispatches fresh events via waitUntil and deduplicates repeat deliveries", async () => {
    const { kv, putCalls } = createFakeKV({
      [`hook:${HOOK_ID}`]: JSON.stringify(makeStoredWebhook()),
      [`hook_secret:${HOOK_ID}`]: HOOK_SECRET,
    });
    const env = makeAsanaBotEnv(kv);
    const ctx = makeExecutionContext();
    const body = JSON.stringify({ events: [makeTaskAddedEvent()] });
    const signature = await signAsanaWebhookBody(body, HOOK_SECRET);

    const firstRes = await app.fetch(
      webhookRequest(HOOK_ID, { headers: { "X-Hook-Signature": signature }, body }),
      env,
      ctx
    );
    const secondRes = await app.fetch(
      webhookRequest(HOOK_ID, { headers: { "X-Hook-Signature": signature }, body }),
      env,
      ctx
    );

    expect(firstRes.status).toBe(200);
    expect(await firstRes.json()).toEqual({ ok: true });
    expect(secondRes.status).toBe(200);
    expect(await secondRes.json()).toEqual({ ok: true });
    expect(ctx.waitUntil).toHaveBeenCalledOnce();
    expect(mocks.handleWebhookEvents).toHaveBeenCalledOnce();
    expect(putCalls.some((call) => call.key.startsWith("event:"))).toBe(true);
  });
});

describe("Admin and config routes auth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects unauthenticated admin requests", async () => {
    const { kv } = createFakeKV();
    const env = makeAsanaBotEnv(kv);
    const res = await app.fetch(
      new Request("http://localhost/admin/webhooks"),
      env,
      makeExecutionContext()
    );
    expect(res.status).toBe(401);
  });

  it("rejects unauthenticated config requests", async () => {
    const { kv } = createFakeKV();
    const env = makeAsanaBotEnv(kv);
    const res = await app.fetch(
      new Request("http://localhost/config/project-repos"),
      env,
      makeExecutionContext()
    );
    expect(res.status).toBe(401);
  });
});
