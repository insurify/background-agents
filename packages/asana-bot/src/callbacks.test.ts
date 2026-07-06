import { describe, expect, it, vi, beforeEach } from "vitest";
import type { Env, CompletionCallback, ToolCallCallback } from "./types";
import type { AsanaCallbackContext } from "@open-inspect/shared";
import type * as ExtractorModule from "./completion/extractor";
import { computeHmacHex } from "./utils/crypto";

const CALLBACK_SECRET = "test-internal-callback-secret";

const mocks = vi.hoisted(() => ({
  createTaskComment: vi.fn(async (_env: unknown, _taskGid: string, _text: string) => true),
  extractAgentResponse: vi.fn(async () => ({
    textContent: "Done.",
    toolCalls: [],
    artifacts: [] as Array<{ type: string; url: string; label: string }>,
    success: true,
  })),
}));

vi.mock("./utils/asana-client", () => ({
  createTaskComment: mocks.createTaskComment,
}));

vi.mock("./completion/extractor", async (importOriginal) => {
  const actual = await importOriginal<typeof ExtractorModule>();
  return {
    ...actual,
    extractAgentResponse: mocks.extractAgentResponse,
  };
});

const { callbacksRouter, verifyCallbackSignature, formatCompletionComment, isValidPayload } =
  await import("./callbacks");

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    ASANA_KV: {} as KVNamespace,
    CONTROL_PLANE: { fetch: vi.fn() } as unknown as Fetcher,
    DEPLOYMENT_NAME: "test",
    CONTROL_PLANE_URL: "https://control-plane.example.test",
    WEB_APP_URL: "https://web.example.test",
    DEFAULT_MODEL: "anthropic/claude-haiku-4-5",
    WORKER_URL: "https://asana-bot.example.test",
    ASANA_BOT_USER_GID: "bot-1",
    ASANA_WORKSPACE_GID: "workspace-1",
    ASANA_PAT: "asana-pat",
    ANTHROPIC_API_KEY: "anthropic-key",
    INTERNAL_CALLBACK_SECRET: CALLBACK_SECRET,
    ...overrides,
  };
}

function makeExecutionContext() {
  return {
    props: {},
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn(),
  } as unknown as ExecutionContext & { waitUntil: ReturnType<typeof vi.fn> };
}

function baseContext(overrides: Partial<AsanaCallbackContext> = {}): AsanaCallbackContext {
  return {
    source: "asana",
    taskGid: "task-1",
    taskName: "Fix the bug",
    taskUrl: "https://app.asana.com/0/0/task-1",
    repoFullName: "org/repo",
    model: "claude-sonnet-4-5",
    ...overrides,
  };
}

async function sign(data: Record<string, unknown>, secret: string): Promise<string> {
  return computeHmacHex(JSON.stringify(data), secret);
}

async function makeCompletionPayload(
  overrides: Partial<Omit<CompletionCallback, "signature">> = {},
  secret = CALLBACK_SECRET
): Promise<CompletionCallback> {
  const unsigned = {
    sessionId: "sess-1",
    messageId: "msg-1",
    success: true,
    timestamp: Date.now(),
    context: baseContext(),
    ...overrides,
  };
  const signature = await sign(unsigned, secret);
  return { ...unsigned, signature };
}

async function makeToolCallPayload(
  overrides: Partial<Omit<ToolCallCallback, "signature">> = {},
  secret = CALLBACK_SECRET
): Promise<ToolCallCallback> {
  const unsigned = {
    sessionId: "sess-1",
    tool: "bash",
    args: { command: "npm test" },
    callId: "call-1",
    timestamp: Date.now(),
    context: baseContext(),
    ...overrides,
  };
  const signature = await sign(unsigned, secret);
  return { ...unsigned, signature };
}

function postJson(path: string, payload: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.extractAgentResponse.mockResolvedValue({
    textContent: "Done.",
    toolCalls: [],
    artifacts: [],
    success: true,
  });
  mocks.createTaskComment.mockResolvedValue(true);
});

// ─── verifyCallbackSignature ─────────────────────────────────────────────────

describe("verifyCallbackSignature", () => {
  it("accepts a signature computed over the payload minus the signature field", async () => {
    const payload = await makeCompletionPayload();
    await expect(verifyCallbackSignature(payload, CALLBACK_SECRET)).resolves.toBe(true);
  });

  it("rejects a payload signed with the wrong secret", async () => {
    const payload = await makeCompletionPayload({}, "wrong-secret");
    await expect(verifyCallbackSignature(payload, CALLBACK_SECRET)).resolves.toBe(false);
  });

  it("rejects a payload tampered with after signing", async () => {
    const payload = await makeCompletionPayload();
    const tampered = { ...payload, success: !payload.success };
    await expect(verifyCallbackSignature(tampered, CALLBACK_SECRET)).resolves.toBe(false);
  });
});

// ─── formatCompletionComment ─────────────────────────────────────────────────

describe("formatCompletionComment", () => {
  it("uses the configured app name on success", () => {
    expect(formatCompletionComment("Acme Bot", true, "All set.")).toBe(
      "## 🤖 Acme Bot completed\n\nAll set."
    );
  });

  it("uses the configured app name on failure", () => {
    expect(formatCompletionComment("Acme Bot", false, "Something went wrong.")).toBe(
      "## ⚠️ Acme Bot encountered an issue\n\nSomething went wrong."
    );
  });
});

// ─── isValidPayload ───────────────────────────────────────────────────────────

describe("isValidPayload", () => {
  it("accepts a well-formed completion payload", async () => {
    const payload = await makeCompletionPayload();
    expect(isValidPayload(payload)).toBe(true);
  });

  it("rejects null", () => {
    expect(isValidPayload(null)).toBe(false);
  });

  it("rejects a payload missing context.taskGid", async () => {
    const payload = await makeCompletionPayload();
    const { taskGid: _taskGid, ...restContext } = payload.context as unknown as Record<
      string,
      unknown
    >;
    expect(isValidPayload({ ...payload, context: restContext })).toBe(false);
  });

  it("rejects a payload with a non-string sessionId", async () => {
    const payload = await makeCompletionPayload();
    expect(isValidPayload({ ...payload, sessionId: 123 })).toBe(false);
  });

  it("rejects a payload missing signature", async () => {
    const payload = await makeCompletionPayload();
    const { signature: _signature, ...rest } = payload;
    expect(isValidPayload(rest)).toBe(false);
  });
});

// ─── POST /complete ──────────────────────────────────────────────────────────

describe("POST /complete", () => {
  it("rejects invalid payload shapes with 400 before checking auth", async () => {
    const env = makeEnv();
    const ctx = makeExecutionContext();

    const res = await callbacksRouter.fetch(postJson("/complete", { not: "valid" }), env, ctx);

    expect(res.status).toBe(400);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(mocks.createTaskComment).not.toHaveBeenCalled();
  });

  it("returns 500 when INTERNAL_CALLBACK_SECRET is not configured", async () => {
    const env = makeEnv({ INTERNAL_CALLBACK_SECRET: undefined });
    const ctx = makeExecutionContext();
    const payload = await makeCompletionPayload();

    const res = await callbacksRouter.fetch(postJson("/complete", payload), env, ctx);

    expect(res.status).toBe(500);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
  });

  it("rejects a payload with an invalid signature", async () => {
    const env = makeEnv();
    const ctx = makeExecutionContext();
    const payload = await makeCompletionPayload({}, "some-other-secret");

    const res = await callbacksRouter.fetch(postJson("/complete", payload), env, ctx);

    expect(res.status).toBe(401);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(mocks.createTaskComment).not.toHaveBeenCalled();
  });

  it("posts a completion comment to the task on success", async () => {
    const env = makeEnv();
    const ctx = makeExecutionContext();
    const payload = await makeCompletionPayload({
      context: baseContext({ taskGid: "task-42" }),
    });

    const res = await callbacksRouter.fetch(postJson("/complete", payload), env, ctx);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(ctx.waitUntil).toHaveBeenCalledOnce();

    // The completion callback runs inside waitUntil; await it before asserting.
    await ctx.waitUntil.mock.calls[0][0];

    expect(mocks.createTaskComment).toHaveBeenCalledOnce();
    const [calledEnv, taskGid, text] = mocks.createTaskComment.mock.calls[0];
    expect(calledEnv).toBe(env);
    expect(taskGid).toBe("task-42");
    expect(text).toContain("completed");
    expect(text).toContain(`${env.WEB_APP_URL}/session/${payload.sessionId}`);
  });

  it("posts a failure comment when the callback reports success: false", async () => {
    const env = makeEnv();
    const ctx = makeExecutionContext();
    mocks.extractAgentResponse.mockResolvedValueOnce({
      textContent: "",
      toolCalls: [],
      artifacts: [],
      success: false,
    });
    const payload = await makeCompletionPayload({ success: false });

    const res = await callbacksRouter.fetch(postJson("/complete", payload), env, ctx);
    expect(res.status).toBe(200);
    await ctx.waitUntil.mock.calls[0][0];

    expect(mocks.createTaskComment).toHaveBeenCalledOnce();
    const [, , text] = mocks.createTaskComment.mock.calls[0];
    expect(text).toContain("encountered an issue");
  });
});

// ─── POST /tool_call ─────────────────────────────────────────────────────────

describe("POST /tool_call", () => {
  it("rejects invalid payload shapes with 400", async () => {
    const env = makeEnv();
    const ctx = makeExecutionContext();

    const res = await callbacksRouter.fetch(postJson("/tool_call", { not: "valid" }), env, ctx);

    expect(res.status).toBe(400);
  });

  it("rejects a payload with an invalid signature", async () => {
    const env = makeEnv();
    const ctx = makeExecutionContext();
    const payload = await makeToolCallPayload({}, "some-other-secret");

    const res = await callbacksRouter.fetch(postJson("/tool_call", payload), env, ctx);

    expect(res.status).toBe(401);
  });

  it("is a no-op that returns 200 without posting to Asana", async () => {
    const env = makeEnv();
    const ctx = makeExecutionContext();
    const payload = await makeToolCallPayload();

    const res = await callbacksRouter.fetch(postJson("/tool_call", payload), env, ctx);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mocks.createTaskComment).not.toHaveBeenCalled();
  });
});
