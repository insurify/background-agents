/**
 * Fetches resolved Asana integration settings (global defaults merged with
 * per-repo overrides) from the control plane.
 */

import type { Env } from "../types";
import { buildInternalAuthHeaders } from "./internal";

export interface ResolvedAsanaConfig {
  enabledRepos: string[] | null;
  model?: string;
  reasoningEffort?: string;
  allowUserPreferenceOverride: boolean;
  taskSessionInstructions?: string;
}

const DEFAULT_CONFIG: ResolvedAsanaConfig = {
  enabledRepos: null,
  allowUserPreferenceOverride: true,
};

export async function getAsanaConfig(
  env: Env,
  repoFullName?: string
): Promise<ResolvedAsanaConfig> {
  if (!env.INTERNAL_CALLBACK_SECRET || !repoFullName) {
    return DEFAULT_CONFIG;
  }

  const [owner, name] = repoFullName.split("/");
  if (!owner || !name) {
    return DEFAULT_CONFIG;
  }

  const headers = await buildInternalAuthHeaders(env.INTERNAL_CALLBACK_SECRET);

  let response: Response;
  try {
    response = await env.CONTROL_PLANE.fetch(
      `https://internal/integration-settings/asana/resolved/${owner}/${name}`,
      { headers }
    );
  } catch {
    return DEFAULT_CONFIG;
  }

  if (!response.ok) {
    return DEFAULT_CONFIG;
  }

  const data = (await response.json()) as { config: ResolvedAsanaConfig | null };
  if (!data.config) {
    return DEFAULT_CONFIG;
  }

  return data.config;
}
