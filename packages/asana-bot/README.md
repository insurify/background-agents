# Open-Inspect Asana Bot

Cloudflare Worker that integrates [Asana](https://asana.com) with Open-Inspect. Users can assign
tasks to the bot user or @mention the bot in comments to trigger background coding sessions.

For day-to-day usage, see the user-facing
[Asana integration guide](../../docs/integrations/ASANA.md).

## How It Works

```
Task assigned to bot user → User-task-list webhook →
  Repo resolution → Session created →
  "Working on owner/repo..." comment → Agent codes in sandbox →
  Completion callback → PR-link comment
```

1. A user assigns a task to the bot user, or mentions the bot in a task comment
2. Asana sends a webhook (user-task-list for assignment, task for comment) to this worker
3. The worker emits a "Working on..." comment
4. Resolves the target GitHub repo (see [Repo Resolution](#repo-resolution) below)
5. Creates an Open-Inspect coding session and sends the task as a prompt
6. When the agent completes, emits a final comment with the PR link
7. Unassigning or marking the task complete stops the session

Follow-up comments on a task with an active session are sent as additional prompts to the existing
session rather than creating a new one. Each active task has a dedicated per-task story webhook that
forwards new comments as prompts (fired via Asana's webhook batching, typically within one minute).

## Setup

### 1. Create a Dedicated Asana Bot User

Create either:

- A dedicated regular Asana user account for the bot (requires a paid Asana workspace)
- An Enterprise service account (Asana Business tier) — recommended for production

You'll need the bot's **user GID** and your workspace's **GID** for the next steps.

### 2. Generate a Personal Access Token

In Asana, navigate to the bot user's **Profile Settings → Apps → Personal access tokens** and
generate a new PAT with scopes:

- `tasks:read` — read task details and custom fields
- `tasks:write` — post comments on tasks
- `webhooks:manage` — create and delete webhooks

Note the token.

### 3. Get Bot User and Workspace GIDs

Using the PAT, fetch the bot user's GID and workspace GID:

```bash
curl -H "Authorization: Bearer <PAT>" \
  https://app.asana.com/api/1.0/users/me
```

Response contains:

```json
{
  "data": {
    "gid": "1234567890",
    "name": "OpenInspect Bot",
    "workspaces": [
      {
        "gid": "9876543210",
        "name": "Your Workspace"
      }
    ]
  }
}
```

Note the bot user's `gid` and your workspace's `gid`.

### 4. Deploy via Terraform

Set `enable_asana_bot = true` and add to your `terraform.tfvars`:

```hcl
enable_asana_bot      = true
asana_pat             = "your-personal-access-token"
asana_bot_user_gid    = "1234567890"
asana_workspace_gid   = "9876543210"
```

The worker also requires these secrets (set via `wrangler secret put` or Terraform):

- **`ANTHROPIC_API_KEY`** — used by the LLM classifier for repo resolution fallback
- **`INTERNAL_CALLBACK_SECRET`** — HMAC auth for config endpoints and callback verification

Then `terraform apply`.

### 5. Establish Webhooks

After Terraform applies, register the webhooks:

```bash
curl -X POST https://<your-asana-bot-worker>/admin/webhooks/setup \
  -H "Authorization: Bearer <INTERNAL_CALLBACK_SECRET>" \
  -H "Content-Type: application/json"
```

This creates:

- A **user-task-list webhook** on the bot user's task list (catches assignments)
- **Per-task webhooks** as tasks are assigned (catches follow-up comments via story updates)

If webhooks fail Asana-side for more than 24 hours, Asana automatically deletes them. Re-run the
setup endpoint to re-establish them.

### 6. Configure Repo Mapping (Optional)

The agent resolves repos automatically in most cases (see [Repo Resolution](#repo-resolution)).
Static mappings are optional overrides. All `/config/*` endpoints require an `Authorization` header
with an HMAC-signed bearer token (from `INTERNAL_CALLBACK_SECRET`).

**Project → repo mapping:**

```bash
curl -X PUT https://<your-asana-bot-worker>/config/project-repos \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "ASANA_PROJECT_GID": { "owner": "your-org", "name": "my-repo" }
  }'
```

Project GIDs take the highest priority during repo resolution. A task can belong to multiple
projects; the first project with a configured mapping is used.

### 7. Configure Integration Settings (Optional)

In the Open-Inspect web UI, go to **Settings → Integrations → Asana** to configure:

- Default model and reasoning effort
- Whether users can override the model via preferences
- Task session instructions appended to Asana prompts

These can also be set per-repo as overrides.

### 8. Use It

On any Asana task:

- Assign the task to the bot user → agent picks it up
- In a comment on a task with an active session, mention the bot or add a follow-up question → agent
  continues work

## Repo Resolution

When a task is triggered, the agent resolves the target GitHub repo using a 3-step cascade:

1. **Project → repo mapping** — static mapping from Asana project GIDs (highest priority). A task
   may belong to multiple projects; the first with a configured mapping is used.
2. **Custom field lookup** — if the task has a custom field named "repo" or similar (set by the task
   creator), parse it as `owner/name`.
3. **LLM classifier** — uses Claude Haiku to classify based on task content, project name, and
   available repo descriptions. Asks the user to clarify if confidence is low.

## API Endpoints

All `/config/*` and `/admin/*` endpoints require HMAC auth via `Authorization: Bearer <token>`.

| Endpoint                     | Method  | Description                               |
| ---------------------------- | ------- | ----------------------------------------- |
| `/health`                    | GET     | Health check                              |
| `/webhook/:hookId`           | POST    | Asana webhook receiver (authenticated)    |
| `/admin/webhooks/setup`      | POST    | Create/update bot and per-task webhooks   |
| `/admin/webhooks/list`       | GET     | List registered webhooks                  |
| `/admin/webhooks/delete`     | POST    | Delete a webhook by Asana GID             |
| `/config/project-repos`      | GET/PUT | Project → repo mapping                    |
| `/config/user-prefs/:userId` | GET/PUT | Per-user model and reasoning preferences  |
| `/callbacks/complete`        | POST    | Completion callback from control plane    |
| `/callbacks/tool_call`       | POST    | Tool progress callback from control plane |

## Webhook Handshake and Signature

Asana webhooks use a two-phase handshake per endpoint:

1. **Handshake**: Asana sends a `GET` request with `X-Hook-Secret` header. The worker responds with
   the same `X-Hook-Secret` in the response header. The secret is stored in KV under
   `hook_secret:<hookId>` for later verification.

2. **Delivery**: Asana sends webhook deliveries as `POST` requests with `X-Hook-Signature` header
   containing an HMAC-SHA256 signature over the request body using the stored secret as the key. The
   worker verifies this signature before processing events.

Per-webhook secrets are stored so each webhook is independently verified. Webhook metadata (our
hookId, Asana's webhookGid, resource type) is stored under `hook:<hookId>` in KV.

## Task-to-Session Mapping

When a task is assigned to the bot, the worker stores a `TaskSession` in KV under `task:<taskGid>`:

```
{
  "sessionId": "...",
  "taskGid": "...",
  "taskName": "...",
  "repoOwner": "...",
  "repoName": "...",
  "model": "...",
  "storyHookId": "...",
  "storyWebhookGid": "..."
}
```

A per-task story webhook is created to track follow-up comments on that specific task. When the
session ends (completion callback or task unassignment), both the task mapping and the per-task
webhook are cleaned up.

## Stop Semantics

Sessions stop when:

- The task is unassigned from the bot user (user removes the bot from the assignees field)
- The task is marked complete (completed state changes to true)
- The session naturally completes (agent finishes work)

The worker handles unassignment and completion via webhook events. Unassignment/completion stops the
sandbox session and cleans up the per-task webhook and task mapping in KV.

## Webhook Batching

Asana batches webhook deliveries — events are not delivered instantly. A single delivery may contain
multiple events from a time window (typically up to one minute of accumulated events). The worker
deduplicates events using a hash-based marker in KV with a 1-hour TTL to avoid re-processing the
same event across batch retries.

This means:

- Follow-up comments on a task may have up to ~1 minute latency before being forwarded to the
  session
- Tasks assigned to the bot while the user-task-list webhook is momentarily down may be missed;
  re-running `/admin/webhooks/setup` re-establishes the webhook

## Development

```bash
cd packages/asana-bot
npm install
npm run build
wrangler dev  # Local development
```

## Architecture

Built on Asana's Webhooks API:

- **Personal Access Token (PAT)** — bot identity, used for all Asana API calls
- **Webhooks** — user-task-list webhook (assignments), per-task webhooks (comments)
- **Handshake + HMAC signature** — webhook verification (secrets per webhook)
- **KV** — hook secrets, task-to-session mappings, project-repo config, user preferences
- **Service binding** to the control plane for session management
- **Hono** for HTTP routing
