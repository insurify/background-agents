/**
 * Open-Inspect Asana Bot Worker
 *
 * Cloudflare Worker handling Asana webhooks for a dedicated bot user.
 * Routes-only entry point — orchestration lives in webhook-handler.ts.
 */

import { Hono } from "hono";
import type {
  Env,
  AsanaEvent,
  AsanaWebhookDelivery,
  StoredWebhook,
  UserPreferences,
} from "./types";
import {
  timingSafeEqual,
  verifyInternalToken,
  userPreferencesRequestSchema,
} from "@open-inspect/shared";
import { computeHmacHex } from "./utils/crypto";
import {
  getUserTaskListGid,
  createWebhook,
  deleteWebhook,
  listWebhooks,
} from "./utils/asana-client";
import { createLogger } from "./logger";
import { handleWebhookEvents } from "./webhook-handler";
import {
  storeHookSecret,
  getHookSecret,
  storeWebhookMeta,
  getWebhookMeta,
  deleteWebhookMeta,
  listWebhookMetas,
  getProjectRepoMapping,
  getUserPreferences,
  isDuplicateEvent,
  computeEventKey,
} from "./kv-store";
import { callbacksRouter } from "./callbacks";

const log = createLogger("handler");

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const app = new Hono<{ Bindings: Env }>();

app.get("/health", (c) => {
  return c.json({ status: "healthy", service: "open-inspect-asana-bot" });
});

// ─── Webhook Target ──────────────────────────────────────────────────────────

app.post("/webhook/:hookId", async (c) => {
  const startTime = Date.now();
  const traceId = crypto.randomUUID();
  const hookId = c.req.param("hookId");

  // ─── Handshake: Asana probes the target URL with X-Hook-Secret when a
  // webhook is first created. We must echo it back and remember it — it
  // signs every subsequent delivery for this webhook. ─────────────────────
  const handshakeSecret = c.req.header("X-Hook-Secret");
  if (handshakeSecret) {
    const hookMeta = await getWebhookMeta(c.env, hookId);
    if (!hookMeta) {
      log.warn("webhook.handshake_unknown_hook", { trace_id: traceId, hook_id: hookId });
      return c.text("Not found", 404);
    }

    await storeHookSecret(c.env, hookId, handshakeSecret);

    log.info("webhook.handshake", {
      trace_id: traceId,
      hook_id: hookId,
      duration_ms: Date.now() - startTime,
    });
    return new Response(null, { status: 200, headers: { "X-Hook-Secret": handshakeSecret } });
  }

  // ─── Delivery ─────────────────────────────────────────────────────────
  const rawBody = await c.req.text();

  const secret = await getHookSecret(c.env, hookId);
  if (!secret) {
    log.warn("webhook.missing_secret", { trace_id: traceId, hook_id: hookId });
    return c.text("Not found", 404);
  }

  const signature = c.req.header("X-Hook-Signature");
  const expectedSignature = await computeHmacHex(rawBody, secret);
  if (!signature || !timingSafeEqual(signature, expectedSignature)) {
    log.warn("http.request", {
      trace_id: traceId,
      http_path: "/webhook/:hookId",
      http_status: 401,
      outcome: "rejected",
      reject_reason: "invalid_signature",
      hook_id: hookId,
      duration_ms: Date.now() - startTime,
    });
    return c.json({ error: "Invalid signature" }, 401);
  }

  const hookMeta = await getWebhookMeta(c.env, hookId);
  if (!hookMeta) {
    log.warn("webhook.missing_meta", { trace_id: traceId, hook_id: hookId });
    return c.text("Not found", 404);
  }

  let payload: AsanaWebhookDelivery;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    log.warn("webhook.invalid_payload", { trace_id: traceId, hook_id: hookId });
    return c.json({ error: "Invalid payload" }, 400);
  }

  const events = payload.events ?? [];
  if (events.length === 0) {
    log.debug("webhook.heartbeat", { trace_id: traceId, hook_id: hookId });
    return c.json({ ok: true, heartbeat: true });
  }

  const freshEvents: AsanaEvent[] = [];
  for (const event of events) {
    const key = await computeEventKey(event);
    const isDuplicate = await isDuplicateEvent(c.env, key);
    if (isDuplicate) {
      log.info("webhook.deduplicated", { trace_id: traceId, event_key: key });
      continue;
    }
    freshEvents.push(event);
  }

  if (freshEvents.length > 0) {
    c.executionCtx.waitUntil(handleWebhookEvents(hookMeta, freshEvents, c.env, traceId));
  }

  log.info("http.request", {
    trace_id: traceId,
    http_path: "/webhook/:hookId",
    http_status: 200,
    hook_id: hookId,
    event_count: events.length,
    fresh_event_count: freshEvents.length,
    duration_ms: Date.now() - startTime,
  });

  return c.json({ ok: true });
});

// ─── Admin Auth Middleware ────────────────────────────────────────────────────

app.use("/admin/*", async (c, next) => {
  const secret = c.env.INTERNAL_CALLBACK_SECRET;
  if (!secret) return c.json({ error: "Auth not configured" }, 500);
  const isValid = await verifyInternalToken(c.req.header("Authorization") ?? null, secret);
  if (!isValid) return c.json({ error: "Unauthorized" }, 401);
  return next();
});

// ─── Admin: Webhook Management ────────────────────────────────────────────────

app.post("/admin/webhooks/setup", async (c) => {
  const utlGid = await getUserTaskListGid(
    c.env,
    c.env.ASANA_BOT_USER_GID,
    c.env.ASANA_WORKSPACE_GID
  );
  if (!utlGid) {
    return c.json({ error: "Failed to resolve the bot's user task list" }, 502);
  }

  const hookId = crypto.randomUUID();
  const pendingMeta: StoredWebhook = {
    hookId,
    webhookGid: "",
    kind: "user-task-list",
    resourceGid: utlGid,
    createdAt: Date.now(),
  };
  // Stored before creation: the handshake arrives synchronously during the
  // createWebhook call below and requires the meta to already exist.
  await storeWebhookMeta(c.env, pendingMeta);

  const webhook = await createWebhook(c.env, utlGid, `${c.env.WORKER_URL}/webhook/${hookId}`, [
    { resource_type: "task", action: "added" },
    { resource_type: "task", action: "removed" },
    { resource_type: "task", action: "changed", fields: ["completed"] },
  ]);

  if (!webhook) {
    await deleteWebhookMeta(c.env, hookId);
    return c.json({ error: "Failed to create webhook" }, 502);
  }

  const meta: StoredWebhook = { ...pendingMeta, webhookGid: webhook.gid };
  await storeWebhookMeta(c.env, meta);

  return c.json(meta);
});

app.post("/admin/webhooks/project", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid request body" }, 400);
  }

  const projectGid = isObjectRecord(body) ? body.projectGid : undefined;
  if (typeof projectGid !== "string" || !projectGid) {
    return c.json({ error: "invalid request body" }, 400);
  }

  const hookId = crypto.randomUUID();
  const pendingMeta: StoredWebhook = {
    hookId,
    webhookGid: "",
    kind: "project",
    resourceGid: projectGid,
    createdAt: Date.now(),
  };
  await storeWebhookMeta(c.env, pendingMeta);

  const webhook = await createWebhook(c.env, projectGid, `${c.env.WORKER_URL}/webhook/${hookId}`, [
    { resource_type: "story", resource_subtype: "comment_added", action: "added" },
  ]);

  if (!webhook) {
    await deleteWebhookMeta(c.env, hookId);
    return c.json({ error: "Failed to create webhook" }, 502);
  }

  const meta: StoredWebhook = { ...pendingMeta, webhookGid: webhook.gid };
  await storeWebhookMeta(c.env, meta);

  return c.json(meta);
});

app.get("/admin/webhooks", async (c) => {
  return c.json({
    stored: await listWebhookMetas(c.env),
    live: await listWebhooks(c.env, c.env.ASANA_WORKSPACE_GID),
  });
});

app.delete("/admin/webhooks/:hookId", async (c) => {
  const hookId = c.req.param("hookId");
  const meta = await getWebhookMeta(c.env, hookId);
  if (meta?.webhookGid) {
    await deleteWebhook(c.env, meta.webhookGid);
  }
  await deleteWebhookMeta(c.env, hookId);
  return c.json({ ok: true });
});

// ─── Config Auth Middleware ───────────────────────────────────────────────────

app.use("/config/*", async (c, next) => {
  const secret = c.env.INTERNAL_CALLBACK_SECRET;
  if (!secret) return c.json({ error: "Auth not configured" }, 500);
  const isValid = await verifyInternalToken(c.req.header("Authorization") ?? null, secret);
  if (!isValid) return c.json({ error: "Unauthorized" }, 401);
  return next();
});

// ─── Config Endpoints ────────────────────────────────────────────────────────

app.get("/config/project-repos", async (c) => {
  return c.json(await getProjectRepoMapping(c.env));
});

app.put("/config/project-repos", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid request body" }, 400);
  }
  await c.env.ASANA_KV.put("config:project-repos", JSON.stringify(body));
  return c.json({ ok: true });
});

app.get("/config/user-prefs/:userId", async (c) => {
  const userId = c.req.param("userId");
  const prefs = await getUserPreferences(c.env, userId);
  if (!prefs) return c.json({ error: "not found" }, 404);
  return c.json(prefs);
});

app.put("/config/user-prefs/:userId", async (c) => {
  const userId = c.req.param("userId");
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return c.json({ error: "invalid request body" }, 400);
  }
  const parsedBody = userPreferencesRequestSchema.safeParse(rawBody);
  if (!parsedBody.success) return c.json({ error: "invalid request body" }, 400);
  const body = parsedBody.data;
  const prefs: UserPreferences = {
    userId,
    model: body.model || c.env.DEFAULT_MODEL,
    reasoningEffort: body.reasoningEffort,
    updatedAt: Date.now(),
  };
  await c.env.ASANA_KV.put(`user_prefs:${userId}`, JSON.stringify(prefs));
  return c.json({ ok: true });
});

// Mount callbacks router
app.route("/callbacks", callbacksRouter);

export default app;
