/**
 * Callback handlers for control-plane completion notifications.
 *
 * Asana has no Linear-style AgentActivity API, so we report back by posting
 * plain-text task comments via the Asana REST API.
 */

import { Hono } from "hono";
import type { Env, CompletionCallback, ToolCallCallback } from "./types";
import { resolveAppName, timingSafeEqual } from "@open-inspect/shared";
import { computeHmacHex } from "./utils/crypto";
import { createTaskComment } from "./utils/asana-client";
import { extractAgentResponse, formatAgentResponse } from "./completion/extractor";
import { createLogger } from "./logger";

const log = createLogger("callback");

export async function verifyCallbackSignature<T extends { signature: string }>(
  payload: T,
  secret: string
): Promise<boolean> {
  const { signature, ...data } = payload;
  const expectedHex = await computeHmacHex(JSON.stringify(data), secret);
  return timingSafeEqual(signature, expectedHex);
}

export function formatCompletionComment(
  appName: string,
  success: boolean,
  message: string
): string {
  return success
    ? `## 🤖 ${appName} completed\n\n${message}`
    : `## ⚠️ ${appName} encountered an issue\n\n${message}`;
}

export function isValidPayload(payload: unknown): payload is CompletionCallback {
  if (!payload || typeof payload !== "object") return false;
  const p = payload as Record<string, unknown>;
  return (
    typeof p.sessionId === "string" &&
    typeof p.messageId === "string" &&
    typeof p.success === "boolean" &&
    typeof p.timestamp === "number" &&
    typeof p.signature === "string" &&
    p.context !== null &&
    typeof p.context === "object" &&
    typeof (p.context as Record<string, unknown>).taskGid === "string"
  );
}

export function isValidToolCallPayload(payload: unknown): payload is ToolCallCallback {
  if (!payload || typeof payload !== "object") return false;
  const p = payload as Record<string, unknown>;
  return (
    typeof p.sessionId === "string" &&
    typeof p.tool === "string" &&
    typeof p.timestamp === "number" &&
    typeof p.signature === "string" &&
    p.context !== null &&
    typeof p.context === "object"
  );
}

export const callbacksRouter = new Hono<{ Bindings: Env }>();

callbacksRouter.post("/complete", async (c) => {
  const startTime = Date.now();
  const traceId = c.req.header("x-trace-id") || crypto.randomUUID();
  const payload = await c.req.json();

  if (!isValidPayload(payload)) {
    log.warn("http.request", {
      trace_id: traceId,
      http_path: "/callbacks/complete",
      http_status: 400,
      outcome: "rejected",
      reject_reason: "invalid_payload",
      duration_ms: Date.now() - startTime,
    });
    return c.json({ error: "invalid payload" }, 400);
  }

  if (!c.env.INTERNAL_CALLBACK_SECRET) {
    log.error("http.request", {
      trace_id: traceId,
      http_path: "/callbacks/complete",
      http_status: 500,
      outcome: "error",
      reject_reason: "secret_not_configured",
      duration_ms: Date.now() - startTime,
    });
    return c.json({ error: "not configured" }, 500);
  }

  const isValid = await verifyCallbackSignature(payload, c.env.INTERNAL_CALLBACK_SECRET);
  if (!isValid) {
    log.warn("http.request", {
      trace_id: traceId,
      http_path: "/callbacks/complete",
      http_status: 401,
      outcome: "rejected",
      reject_reason: "invalid_signature",
      duration_ms: Date.now() - startTime,
    });
    return c.json({ error: "unauthorized" }, 401);
  }

  c.executionCtx.waitUntil(handleCompletionCallback(payload, c.env, traceId));

  return c.json({ ok: true });
});

// ─── Tool Call Callback ──────────────────────────────────────────────────────
//
// Best-effort, ephemeral tool-call progress notifications from control-plane.
// Asana has no ephemeral activity primitive comparable to Linear's Agent API
// (every task comment is permanent), so we validate and acknowledge the
// callback without posting anything — this just keeps control-plane from
// seeing 404s while it fans out tool-call callbacks across integrations.

callbacksRouter.post("/tool_call", async (c) => {
  const startTime = Date.now();
  const traceId = c.req.header("x-trace-id") || crypto.randomUUID();
  const payload = await c.req.json();

  if (!isValidToolCallPayload(payload)) {
    log.warn("http.request", {
      trace_id: traceId,
      http_path: "/callbacks/tool_call",
      http_status: 400,
      outcome: "rejected",
      reject_reason: "invalid_payload",
      duration_ms: Date.now() - startTime,
    });
    return c.json({ error: "invalid payload" }, 400);
  }

  if (!c.env.INTERNAL_CALLBACK_SECRET) {
    log.error("http.request", {
      trace_id: traceId,
      http_path: "/callbacks/tool_call",
      http_status: 500,
      outcome: "error",
      reject_reason: "secret_not_configured",
      duration_ms: Date.now() - startTime,
    });
    return c.json({ error: "not configured" }, 500);
  }

  const isValid = await verifyCallbackSignature(payload, c.env.INTERNAL_CALLBACK_SECRET);
  if (!isValid) {
    log.warn("http.request", {
      trace_id: traceId,
      http_path: "/callbacks/tool_call",
      http_status: 401,
      outcome: "rejected",
      reject_reason: "invalid_signature",
      session_id: payload.sessionId,
      duration_ms: Date.now() - startTime,
    });
    return c.json({ error: "unauthorized" }, 401);
  }

  log.debug("callback.tool_call", {
    trace_id: traceId,
    session_id: payload.sessionId,
    tool: payload.tool,
    outcome: "skipped",
    skip_reason: "no_ephemeral_activity_primitive",
    duration_ms: Date.now() - startTime,
  });

  return c.json({ ok: true });
});

// ─── Completion Callback ─────────────────────────────────────────────────────

async function handleCompletionCallback(
  payload: CompletionCallback,
  env: Env,
  traceId?: string
): Promise<void> {
  const startTime = Date.now();
  const { sessionId, context } = payload;

  try {
    // Extract rich agent response from events
    const agentResponse = await extractAgentResponse(env, sessionId, payload.messageId, traceId);

    let message: string;
    if (payload.success) {
      message = formatAgentResponse(agentResponse);
    } else if (agentResponse.textContent) {
      message = `The agent encountered an error.\n\n${agentResponse.textContent.slice(0, 500)}`;
    } else {
      message = `The agent was unable to complete this task.`;
    }

    const sessionLink = `${env.WEB_APP_URL}/session/${sessionId}`;
    const commentBody = `${formatCompletionComment(resolveAppName(env), payload.success, message)}\n\nSession: ${sessionLink}`;

    const posted = await createTaskComment(env, context.taskGid, commentBody);

    log.info("callback.complete", {
      trace_id: traceId,
      session_id: sessionId,
      task_gid: context.taskGid,
      outcome: payload.success ? "success" : "failed",
      agent_success: payload.success,
      has_pr: agentResponse.artifacts.some((a) => a.type === "pr" && a.url),
      tool_call_count: agentResponse.toolCalls.length,
      artifact_count: agentResponse.artifacts.length,
      delivery_outcome: posted ? "success" : "error",
      duration_ms: Date.now() - startTime,
    });
  } catch (error) {
    log.error("callback.complete", {
      trace_id: traceId,
      session_id: sessionId,
      task_gid: context.taskGid,
      outcome: "error",
      error: error instanceof Error ? error : new Error(String(error)),
      duration_ms: Date.now() - startTime,
    });
  }
}
