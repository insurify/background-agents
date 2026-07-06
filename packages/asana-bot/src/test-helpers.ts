import { vi } from "vitest";
import type { Env } from "./types";

export interface PutCall {
  key: string;
  value: string;
  options?: { expirationTtl?: number };
}

export function createFakeKV(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  const putCalls: PutCall[] = [];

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
    }),
    list: vi.fn(async (options?: { prefix?: string }) => {
      const prefix = options?.prefix ?? "";
      const keys = Array.from(store.keys())
        .filter((key) => key.startsWith(prefix))
        .map((name) => ({ name }));
      return { keys, list_complete: true, cursor: undefined };
    }),
  };

  return { kv: kv as unknown as KVNamespace, store, putCalls };
}

export function makeAsanaBotEnv(kv: KVNamespace, overrides: Partial<Env> = {}): Env {
  return {
    ASANA_KV: kv,
    CONTROL_PLANE: { fetch: vi.fn() } as unknown as Fetcher,
    DEPLOYMENT_NAME: "test",
    CONTROL_PLANE_URL: "https://control-plane.example.test",
    WEB_APP_URL: "https://web.example.test",
    DEFAULT_MODEL: "anthropic/claude-haiku-4-5",
    WORKER_URL: "https://asana-bot.example.test",
    ASANA_BOT_USER_GID: "bot-user-1",
    ASANA_WORKSPACE_GID: "workspace-1",
    ASANA_PAT: "asana-pat-test",
    ANTHROPIC_API_KEY: "anthropic-key-test",
    INTERNAL_CALLBACK_SECRET: "internal-secret-test",
    ...overrides,
  };
}

export function makeExecutionContext() {
  return {
    props: {},
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn(),
  } as unknown as ExecutionContext & { waitUntil: ReturnType<typeof vi.fn> };
}

/**
 * Sign a raw webhook delivery body the same way Asana does: lowercase hex
 * HMAC-SHA256 of the raw body using the per-webhook secret captured at
 * handshake time.
 */
export async function signAsanaWebhookBody(body: string, secret: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  return Array.from(new Uint8Array(signature))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
