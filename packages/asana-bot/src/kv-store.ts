/**
 * KV accessor helpers for hook secrets, webhook metadata, task sessions,
 * config, and event deduplication. See the key scheme documented at the top
 * of ./types.ts.
 */

import type {
  Env,
  AsanaEvent,
  StoredWebhook,
  ProjectRepoMapping,
  UserPreferences,
  TaskSession,
} from "./types";
import { createLogger } from "./logger";

const log = createLogger("kv-store");

const HOOK_SECRET_PREFIX = "hook_secret:";
const HOOK_META_PREFIX = "hook:";
const TASK_SESSION_PREFIX = "task:";
const EVENT_PREFIX = "event:";
const USER_PREFS_PREFIX = "user_prefs:";
const PROJECT_REPOS_KEY = "config:project-repos";

const TASK_SESSION_TTL_SECONDS = 86400 * 7;
const EVENT_DEDUPE_TTL_SECONDS = 3600;

function hookSecretKey(hookId: string): string {
  return `${HOOK_SECRET_PREFIX}${hookId}`;
}

function hookMetaKey(hookId: string): string {
  return `${HOOK_META_PREFIX}${hookId}`;
}

function taskSessionKey(taskGid: string): string {
  return `${TASK_SESSION_PREFIX}${taskGid}`;
}

function eventKey(eventKeyHash: string): string {
  return `${EVENT_PREFIX}${eventKeyHash}`;
}

function userPrefsKey(userGid: string): string {
  return `${USER_PREFS_PREFIX}${userGid}`;
}

// ─── Hook Secrets ────────────────────────────────────────────────────────────

export async function storeHookSecret(env: Env, hookId: string, secret: string): Promise<void> {
  await env.ASANA_KV.put(hookSecretKey(hookId), secret);
}

export async function getHookSecret(env: Env, hookId: string): Promise<string | null> {
  try {
    return await env.ASANA_KV.get(hookSecretKey(hookId));
  } catch (e) {
    log.debug("kv.get_hook_secret_failed", {
      hook_id: hookId,
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}

// ─── Webhook Metadata ────────────────────────────────────────────────────────

export async function storeWebhookMeta(env: Env, meta: StoredWebhook): Promise<void> {
  await env.ASANA_KV.put(hookMetaKey(meta.hookId), JSON.stringify(meta));
}

export async function getWebhookMeta(env: Env, hookId: string): Promise<StoredWebhook | null> {
  try {
    const data = await env.ASANA_KV.get(hookMetaKey(hookId), "json");
    if (data && typeof data === "object") return data as StoredWebhook;
  } catch (e) {
    log.debug("kv.get_webhook_meta_failed", {
      hook_id: hookId,
      error: e instanceof Error ? e.message : String(e),
    });
  }
  return null;
}

export async function deleteWebhookMeta(env: Env, hookId: string): Promise<void> {
  await Promise.all([
    env.ASANA_KV.delete(hookMetaKey(hookId)),
    env.ASANA_KV.delete(hookSecretKey(hookId)),
  ]);
}

export async function listWebhookMetas(env: Env): Promise<StoredWebhook[]> {
  try {
    const list = await env.ASANA_KV.list({ prefix: HOOK_META_PREFIX });
    const metas = await Promise.all(
      list.keys.map(async (key) => {
        try {
          const data = await env.ASANA_KV.get(key.name, "json");
          if (data && typeof data === "object") return data as StoredWebhook;
        } catch (e) {
          log.debug("kv.list_webhook_metas_get_failed", {
            key: key.name,
            error: e instanceof Error ? e.message : String(e),
          });
        }
        return null;
      })
    );
    return metas.filter((meta): meta is StoredWebhook => meta !== null);
  } catch (e) {
    log.debug("kv.list_webhook_metas_failed", {
      error: e instanceof Error ? e.message : String(e),
    });
    return [];
  }
}

// ─── Config ──────────────────────────────────────────────────────────────────

export async function getProjectRepoMapping(env: Env): Promise<ProjectRepoMapping> {
  try {
    const data = await env.ASANA_KV.get(PROJECT_REPOS_KEY, "json");
    if (data && typeof data === "object") return data as ProjectRepoMapping;
  } catch (e) {
    log.debug("kv.get_project_repo_mapping_failed", {
      error: e instanceof Error ? e.message : String(e),
    });
  }
  return {};
}

export async function getUserPreferences(
  env: Env,
  userGid: string
): Promise<UserPreferences | null> {
  try {
    const data = await env.ASANA_KV.get(userPrefsKey(userGid), "json");
    if (data && typeof data === "object") return data as UserPreferences;
  } catch (e) {
    log.debug("kv.get_user_preferences_failed", {
      user_gid: userGid,
      error: e instanceof Error ? e.message : String(e),
    });
  }
  return null;
}

// ─── Task Sessions ───────────────────────────────────────────────────────────

export async function lookupTaskSession(env: Env, taskGid: string): Promise<TaskSession | null> {
  try {
    const data = await env.ASANA_KV.get(taskSessionKey(taskGid), "json");
    if (data && typeof data === "object") return data as TaskSession;
  } catch (e) {
    log.debug("kv.lookup_task_session_failed", {
      task_gid: taskGid,
      error: e instanceof Error ? e.message : String(e),
    });
  }
  return null;
}

export async function storeTaskSession(
  env: Env,
  taskGid: string,
  session: TaskSession
): Promise<void> {
  await env.ASANA_KV.put(taskSessionKey(taskGid), JSON.stringify(session), {
    expirationTtl: TASK_SESSION_TTL_SECONDS,
  });
}

export async function deleteTaskSession(env: Env, taskGid: string): Promise<void> {
  await env.ASANA_KV.delete(taskSessionKey(taskGid));
}

// ─── Event Deduplication ─────────────────────────────────────────────────────

/**
 * Check if an event has already been processed (deduplication).
 */
export async function isDuplicateEvent(env: Env, eventKeyHash: string): Promise<boolean> {
  const existing = await env.ASANA_KV.get(eventKey(eventKeyHash));
  if (existing) return true;
  await env.ASANA_KV.put(eventKey(eventKeyHash), "1", {
    expirationTtl: EVENT_DEDUPE_TTL_SECONDS,
  });
  return false;
}

export async function computeEventKey(event: AsanaEvent): Promise<string> {
  const raw = `${event.resource.gid}:${event.action}:${event.created_at}:${event.user?.gid ?? ""}:${event.change?.field ?? ""}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
