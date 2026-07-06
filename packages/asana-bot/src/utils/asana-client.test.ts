import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getTask,
  getStory,
  getTaskStories,
  createTaskComment,
  getUser,
  getUserTaskListGid,
  createWebhook,
  deleteWebhook,
  listWebhooks,
} from "./asana-client";
import type { Env } from "../types";

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    ASANA_KV: {} as unknown as Env["ASANA_KV"],
    CONTROL_PLANE: {} as unknown as Env["CONTROL_PLANE"],
    DEPLOYMENT_NAME: "test",
    CONTROL_PLANE_URL: "https://control-plane.example.test",
    WEB_APP_URL: "https://web.example.test",
    DEFAULT_MODEL: "anthropic/claude-haiku-4-5",
    WORKER_URL: "https://asana-bot.example.test",
    ASANA_BOT_USER_GID: "bot-user-gid",
    ASANA_WORKSPACE_GID: "workspace-gid",
    ASANA_PAT: "test-pat",
    ANTHROPIC_API_KEY: "anthropic-key",
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

// ─── getTask ─────────────────────────────────────────────────────────────────

describe("getTask", () => {
  it("returns the unwrapped task on success", async () => {
    const task = { gid: "task-1", name: "Fix bug", completed: false };
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ data: task }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await getTask(makeEnv(), "task-1");
    expect(result).toEqual(task);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      "https://app.asana.com/api/1.0/tasks/task-1?opt_fields=name,notes,permalink_url,completed,assignee.name,projects.name,custom_fields.name,custom_fields.display_value,created_by.name"
    );
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer test-pat");
  });

  it("returns null on non-2xx response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("nope", { status: 500 })));
    expect(await getTask(makeEnv(), "task-1")).toBeNull();
  });

  it("returns null when fetch throws", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")));
    expect(await getTask(makeEnv(), "task-1")).toBeNull();
  });
});

// ─── getStory ────────────────────────────────────────────────────────────────

describe("getStory", () => {
  it("returns the unwrapped story on success", async () => {
    const story = { gid: "story-1", resource_subtype: "comment_added", text: "hi" };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ data: story })));
    expect(await getStory(makeEnv(), "story-1")).toEqual(story);
  });

  it("returns null on failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("err", { status: 404 })));
    expect(await getStory(makeEnv(), "story-1")).toBeNull();
  });
});

// ─── getTaskStories ──────────────────────────────────────────────────────────

describe("getTaskStories", () => {
  it("returns the unwrapped stories array on success", async () => {
    const stories = [{ gid: "s1", resource_subtype: "comment_added" }];
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ data: stories }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await getTaskStories(makeEnv(), "task-1");
    expect(result).toEqual(stories);
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://app.asana.com/api/1.0/tasks/task-1/stories?opt_fields=resource_subtype,text,html_text,created_by.name,created_at"
    );
  });

  it("appends a limit param when provided", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ data: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await getTaskStories(makeEnv(), "task-1", 5);
    expect(fetchMock.mock.calls[0][0]).toContain("&limit=5");
  });

  it("returns [] on failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("err", { status: 500 })));
    expect(await getTaskStories(makeEnv(), "task-1")).toEqual([]);
  });

  it("returns [] when fetch throws", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("boom")));
    expect(await getTaskStories(makeEnv(), "task-1")).toEqual([]);
  });
});

// ─── createTaskComment ───────────────────────────────────────────────────────

describe("createTaskComment", () => {
  it("posts a story and returns true on success", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ data: { gid: "story-new" } }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await createTaskComment(makeEnv(), "task-1", "hello world");
    expect(result).toBe(true);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://app.asana.com/api/1.0/tasks/task-1/stories");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ data: { text: "hello world" } });
  });

  it("returns false on failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("err", { status: 400 })));
    expect(await createTaskComment(makeEnv(), "task-1", "hello")).toBe(false);
  });

  it("returns false when fetch throws", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("boom")));
    expect(await createTaskComment(makeEnv(), "task-1", "hello")).toBe(false);
  });
});

// ─── getUser ─────────────────────────────────────────────────────────────────

describe("getUser", () => {
  it("returns the unwrapped user on success", async () => {
    const user = { gid: "user-1", name: "Ada Lovelace", email: "ada@example.com" };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ data: user })));
    expect(await getUser(makeEnv(), "user-1")).toEqual(user);
  });

  it("returns null on failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("err", { status: 404 })));
    expect(await getUser(makeEnv(), "user-1")).toBeNull();
  });
});

// ─── getUserTaskListGid ──────────────────────────────────────────────────────

describe("getUserTaskListGid", () => {
  it("returns the task list gid on success", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ data: { gid: "utl-1" } }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await getUserTaskListGid(makeEnv(), "user-1", "workspace-1");
    expect(result).toBe("utl-1");
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://app.asana.com/api/1.0/users/user-1/user_task_list?workspace=workspace-1"
    );
  });

  it("returns null on failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("err", { status: 500 })));
    expect(await getUserTaskListGid(makeEnv(), "user-1", "workspace-1")).toBeNull();
  });
});

// ─── createWebhook ───────────────────────────────────────────────────────────

describe("createWebhook", () => {
  it("posts the webhook payload and returns the gid on success", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ data: { gid: "wh-1" } }));
    vi.stubGlobal("fetch", fetchMock);

    const filters = [{ resource_type: "task", action: "added" }];
    const result = await createWebhook(
      makeEnv(),
      "resource-1",
      "https://asana-bot.example.test/callbacks/asana",
      filters
    );
    expect(result).toEqual({ gid: "wh-1" });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://app.asana.com/api/1.0/webhooks");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      data: {
        resource: "resource-1",
        target: "https://asana-bot.example.test/callbacks/asana",
        filters,
      },
    });
  });

  it("returns null on failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("err", { status: 400 })));
    expect(await createWebhook(makeEnv(), "resource-1", "https://example.test", [])).toBeNull();
  });
});

// ─── deleteWebhook ───────────────────────────────────────────────────────────

describe("deleteWebhook", () => {
  it("returns true on success", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ data: {} }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await deleteWebhook(makeEnv(), "wh-1");
    expect(result).toBe(true);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://app.asana.com/api/1.0/webhooks/wh-1");
    expect(init.method).toBe("DELETE");
  });

  it("returns false on failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("err", { status: 404 })));
    expect(await deleteWebhook(makeEnv(), "wh-1")).toBe(false);
  });
});

// ─── listWebhooks ────────────────────────────────────────────────────────────

describe("listWebhooks", () => {
  it("returns the unwrapped webhook list on success", async () => {
    const webhooks = [
      {
        gid: "wh-1",
        active: true,
        resource: { gid: "r1", resource_type: "task" },
        target: "https://x",
      },
    ];
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ data: webhooks }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await listWebhooks(makeEnv(), "workspace-1");
    expect(result).toEqual(webhooks);
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://app.asana.com/api/1.0/webhooks?workspace=workspace-1&limit=100&opt_fields=active,resource,target"
    );
  });

  it("returns [] on failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("err", { status: 500 })));
    expect(await listWebhooks(makeEnv(), "workspace-1")).toEqual([]);
  });
});
