/**
 * Asana API client — raw fetch against the Asana REST API.
 *
 * Every helper here logs and returns a safe empty value (null / false / [])
 * on failure instead of throwing, so callers in the webhook handler never
 * need try/catch around these calls.
 */

import type { Env, AsanaTask, AsanaStory, AsanaUser, AsanaWebhookInfo } from "../types";
import { createLogger } from "../logger";

const log = createLogger("asana-client");

const ASANA_API_URL = "https://app.asana.com/api/1.0";

const TASK_OPT_FIELDS =
  "name,notes,permalink_url,completed,assignee.name,projects.name,custom_fields.name,custom_fields.display_value,created_by.name";
const STORY_OPT_FIELDS = "resource_subtype,text,html_text,created_by.name,created_at";
const USER_OPT_FIELDS = "name,email";

/**
 * Perform a request against the Asana API and unwrap the `{data: ...}`
 * envelope. Throws on network errors or non-2xx responses — callers catch
 * and translate to their own failure return value.
 */
async function asanaFetch<T>(env: Env, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${ASANA_API_URL}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.ASANA_PAT}`,
      "Content-Type": "application/json",
      ...init?.headers,
    },
  });

  if (!res.ok) {
    const bodySnippet = await res.text().catch(() => "");
    throw new Error(`Asana API error: ${res.status} ${bodySnippet.slice(0, 500)}`);
  }

  const json = (await res.json()) as { data: T };
  return json.data;
}

export async function getTask(env: Env, taskGid: string): Promise<AsanaTask | null> {
  try {
    return await asanaFetch<AsanaTask>(env, `/tasks/${taskGid}?opt_fields=${TASK_OPT_FIELDS}`);
  } catch (err) {
    log.error("asana.get_task_failed", {
      task_gid: taskGid,
      error: err instanceof Error ? err : new Error(String(err)),
    });
    return null;
  }
}

export async function getStory(env: Env, storyGid: string): Promise<AsanaStory | null> {
  try {
    return await asanaFetch<AsanaStory>(env, `/stories/${storyGid}?opt_fields=${STORY_OPT_FIELDS}`);
  } catch (err) {
    log.error("asana.get_story_failed", {
      story_gid: storyGid,
      error: err instanceof Error ? err : new Error(String(err)),
    });
    return null;
  }
}

export async function getTaskStories(
  env: Env,
  taskGid: string,
  limit?: number
): Promise<AsanaStory[]> {
  try {
    const limitParam = limit ? `&limit=${limit}` : "";
    return await asanaFetch<AsanaStory[]>(
      env,
      `/tasks/${taskGid}/stories?opt_fields=${STORY_OPT_FIELDS}${limitParam}`
    );
  } catch (err) {
    log.error("asana.get_task_stories_failed", {
      task_gid: taskGid,
      error: err instanceof Error ? err : new Error(String(err)),
    });
    return [];
  }
}

export async function createTaskComment(env: Env, taskGid: string, text: string): Promise<boolean> {
  try {
    await asanaFetch(env, `/tasks/${taskGid}/stories`, {
      method: "POST",
      body: JSON.stringify({ data: { text } }),
    });
    return true;
  } catch (err) {
    log.error("asana.create_task_comment_failed", {
      task_gid: taskGid,
      error: err instanceof Error ? err : new Error(String(err)),
    });
    return false;
  }
}

export async function getUser(env: Env, userGid: string): Promise<AsanaUser | null> {
  try {
    return await asanaFetch<AsanaUser>(env, `/users/${userGid}?opt_fields=${USER_OPT_FIELDS}`);
  } catch (err) {
    log.error("asana.get_user_failed", {
      user_gid: userGid,
      error: err instanceof Error ? err : new Error(String(err)),
    });
    return null;
  }
}

export async function getUserTaskListGid(
  env: Env,
  userGid: string,
  workspaceGid: string
): Promise<string | null> {
  try {
    const data = await asanaFetch<{ gid: string }>(
      env,
      `/users/${userGid}/user_task_list?workspace=${workspaceGid}`
    );
    return data.gid;
  } catch (err) {
    log.error("asana.get_user_task_list_failed", {
      user_gid: userGid,
      workspace_gid: workspaceGid,
      error: err instanceof Error ? err : new Error(String(err)),
    });
    return null;
  }
}

export async function createWebhook(
  env: Env,
  resourceGid: string,
  targetUrl: string,
  filters: Array<{
    resource_type: string;
    resource_subtype?: string;
    action?: string;
    fields?: string[];
  }>
): Promise<{ gid: string } | null> {
  try {
    return await asanaFetch<{ gid: string }>(env, `/webhooks`, {
      method: "POST",
      body: JSON.stringify({
        data: { resource: resourceGid, target: targetUrl, filters },
      }),
    });
  } catch (err) {
    log.error("asana.create_webhook_failed", {
      resource_gid: resourceGid,
      target_url: targetUrl,
      error: err instanceof Error ? err : new Error(String(err)),
    });
    return null;
  }
}

export async function deleteWebhook(env: Env, webhookGid: string): Promise<boolean> {
  try {
    await asanaFetch(env, `/webhooks/${webhookGid}`, { method: "DELETE" });
    return true;
  } catch (err) {
    log.error("asana.delete_webhook_failed", {
      webhook_gid: webhookGid,
      error: err instanceof Error ? err : new Error(String(err)),
    });
    return false;
  }
}

export async function listWebhooks(env: Env, workspaceGid: string): Promise<AsanaWebhookInfo[]> {
  try {
    return await asanaFetch<AsanaWebhookInfo[]>(
      env,
      `/webhooks?workspace=${workspaceGid}&limit=100&opt_fields=active,resource,target`
    );
  } catch (err) {
    log.error("asana.list_webhooks_failed", {
      workspace_gid: workspaceGid,
      error: err instanceof Error ? err : new Error(String(err)),
    });
    return [];
  }
}
