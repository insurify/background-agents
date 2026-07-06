/**
 * Type definitions for the Asana bot.
 *
 * KV key scheme (ASANA_KV):
 *   hook_secret:<hookId>   — per-webhook X-Hook-Secret captured at handshake
 *   hook:<hookId>          — StoredWebhook metadata (our hookId → Asana webhook)
 *   task:<taskGid>         — TaskSession (active task → session mapping)
 *   event:<hash>           — event dedup marker (1h TTL)
 *   config:project-repos   — ProjectRepoMapping
 *   user_prefs:<userGid>   — UserPreferences
 */

/**
 * Cloudflare Worker environment bindings.
 */
export interface Env {
  // KV namespace for hook secrets, task-to-session mapping, and configuration
  ASANA_KV: KVNamespace;

  // Service binding to control plane
  CONTROL_PLANE: Fetcher;

  // Environment variables
  DEPLOYMENT_NAME: string;
  CONTROL_PLANE_URL: string;
  WEB_APP_URL: string;
  DEFAULT_MODEL: string;
  APP_NAME?: string;

  // Worker public URL (webhook target base)
  WORKER_URL: string;

  // Asana bot identity
  ASANA_BOT_USER_GID: string;
  ASANA_WORKSPACE_GID: string;

  // Secrets
  ASANA_PAT: string;
  ANTHROPIC_API_KEY: string;
  INTERNAL_CALLBACK_SECRET?: string;
  LOG_LEVEL?: string;
}

// ─── Asana API Types ─────────────────────────────────────────────────────────

export interface AsanaRef {
  gid: string;
  resource_type: string;
  resource_subtype?: string;
}

/**
 * A single compact event from an Asana webhook delivery. Events carry GIDs
 * only — full objects must be fetched via the API.
 */
export interface AsanaEvent {
  user?: { gid: string; resource_type: string } | null;
  resource: AsanaRef;
  parent?: AsanaRef | null;
  action: "added" | "changed" | "removed" | "deleted" | "undeleted" | string;
  change?: { field: string; action: string } | null;
  created_at: string;
}

/** Webhook delivery body. An empty/missing events array is a heartbeat. */
export interface AsanaWebhookDelivery {
  events?: AsanaEvent[];
}

export interface AsanaUser {
  gid: string;
  name: string;
  email?: string | null;
}

export interface AsanaCustomField {
  gid: string;
  name: string;
  display_value?: string | null;
}

export interface AsanaTask {
  gid: string;
  name: string;
  notes?: string | null;
  permalink_url: string;
  completed: boolean;
  assignee?: { gid: string; name: string } | null;
  projects: Array<{ gid: string; name: string }>;
  custom_fields?: AsanaCustomField[];
  created_by?: { gid: string; name: string } | null;
}

export interface AsanaStory {
  gid: string;
  resource_subtype: string;
  text?: string | null;
  html_text?: string | null;
  created_by?: { gid: string; name: string } | null;
  created_at: string;
}

export interface AsanaWebhookInfo {
  gid: string;
  active: boolean;
  resource: AsanaRef;
  target: string;
}

// ─── Webhook Registration ────────────────────────────────────────────────────

export type WebhookKind = "user-task-list" | "project" | "task";

/**
 * Metadata for a webhook we registered with Asana, stored under
 * `hook:<hookId>`. `hookId` is a UUID we mint before creation so the
 * handshake secret can be stored against the target URL path.
 */
export interface StoredWebhook {
  hookId: string;
  webhookGid: string;
  kind: WebhookKind;
  resourceGid: string;
  createdAt: number;
}

// ─── Config Types ────────────────────────────────────────────────────────────

/**
 * Project→repo mapping stored in KV under "config:project-repos".
 * Keys are Asana project GIDs.
 */
export interface ProjectRepoMapping {
  [projectGid: string]: { owner: string; name: string };
}

/**
 * Dynamic repo config from control plane.
 */
export type {
  RepoConfig,
  RepoMetadata,
  ControlPlaneRepo,
  ControlPlaneReposResponse,
} from "@open-inspect/shared";

// ─── Task-to-Session Mapping ─────────────────────────────────────────────────

export interface TaskSession {
  sessionId: string;
  taskGid: string;
  taskName: string;
  repoOwner: string;
  repoName: string;
  model: string;
  /** Our hookId for the per-task story webhook (follow-up comments). */
  storyHookId?: string;
  /** Asana webhook GID for the per-task story webhook. */
  storyWebhookGid?: string;
  createdAt: number;
}

// Re-export CallbackContext types from shared
export type { AsanaCallbackContext, CallbackContext } from "@open-inspect/shared";
import type { AsanaCallbackContext } from "@open-inspect/shared";

/**
 * Completion callback payload from control-plane.
 */
export interface CompletionCallback {
  sessionId: string;
  messageId: string;
  success: boolean;
  error?: string;
  timestamp: number;
  signature: string;
  context: AsanaCallbackContext;
}

/**
 * Tool call callback payload from control-plane (ephemeral, best-effort).
 * Accepted and acknowledged but not surfaced in Asana (no ephemeral
 * activity primitive — each would be a real comment).
 */
export interface ToolCallCallback {
  sessionId: string;
  tool: string;
  args: Record<string, unknown>;
  callId: string;
  status?: string;
  timestamp: number;
  context: AsanaCallbackContext;
  signature: string;
}

// ─── Classification Types ────────────────────────────────────────────────────

export type { ClassificationResult, ConfidenceLevel } from "@open-inspect/shared";

// ─── Event / Artifact Types ──────────────────────────────────────────────────

export type {
  EventResponse,
  ListEventsResponse,
  ArtifactResponse,
  ListArtifactsResponse,
  ToolCallSummary,
  ArtifactInfo,
  AgentResponse,
} from "@open-inspect/shared";

// ─── User Preferences ────────────────────────────────────────────────────────

export type { UserPreferences } from "@open-inspect/shared";
