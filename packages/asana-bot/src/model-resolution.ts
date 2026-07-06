/**
 * Pure functions for resolving session model settings from configuration and
 * user preferences. Asana has no label-based override mechanism (unlike
 * Linear), so this is simpler than linear-bot's equivalent.
 */

import {
  getDefaultReasoningEffort,
  getValidModelOrDefault,
  isValidReasoningEffort,
} from "@open-inspect/shared";

export interface ResolveSessionModelInput {
  envDefaultModel: string;
  configModel?: string;
  configReasoningEffort?: string;
  allowUserPreferenceOverride: boolean;
  userModel?: string;
  userReasoningEffort?: string;
}

export function resolveSessionModelSettings(input: ResolveSessionModelInput): {
  model: string;
  reasoningEffort?: string;
} {
  let model = input.configModel ?? input.envDefaultModel;
  let modelSource: "config" | "env" | "user" = input.configModel ? "config" : "env";

  if (input.allowUserPreferenceOverride && input.userModel) {
    model = input.userModel;
    modelSource = "user";
  }

  const normalizedModel = getValidModelOrDefault(model);

  if (
    input.allowUserPreferenceOverride &&
    input.userReasoningEffort &&
    isValidReasoningEffort(normalizedModel, input.userReasoningEffort)
  ) {
    return { model: normalizedModel, reasoningEffort: input.userReasoningEffort };
  }

  if (
    modelSource !== "user" &&
    input.configReasoningEffort &&
    isValidReasoningEffort(normalizedModel, input.configReasoningEffort)
  ) {
    return { model: normalizedModel, reasoningEffort: input.configReasoningEffort };
  }

  return { model: normalizedModel, reasoningEffort: getDefaultReasoningEffort(normalizedModel) };
}
