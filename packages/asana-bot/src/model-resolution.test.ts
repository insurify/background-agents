import { describe, expect, it } from "vitest";
import { resolveSessionModelSettings } from "./model-resolution";

describe("resolveSessionModelSettings", () => {
  it("falls back to the env default model with its default reasoning effort", () => {
    const result = resolveSessionModelSettings({
      envDefaultModel: "anthropic/claude-sonnet-4-6",
      allowUserPreferenceOverride: true,
    });

    expect(result).toEqual({ model: "anthropic/claude-sonnet-4-6", reasoningEffort: "high" });
  });

  it("prefers the config model over the env default", () => {
    const result = resolveSessionModelSettings({
      envDefaultModel: "anthropic/claude-sonnet-4-6",
      configModel: "anthropic/claude-opus-4-6",
      allowUserPreferenceOverride: true,
    });

    expect(result.model).toBe("anthropic/claude-opus-4-6");
  });

  it("applies the config reasoning effort when valid for the resolved model", () => {
    const result = resolveSessionModelSettings({
      envDefaultModel: "anthropic/claude-sonnet-4-6",
      configModel: "anthropic/claude-opus-4-6",
      configReasoningEffort: "low",
      allowUserPreferenceOverride: true,
    });

    expect(result).toEqual({ model: "anthropic/claude-opus-4-6", reasoningEffort: "low" });
  });

  it("ignores an invalid config reasoning effort and falls back to the model default", () => {
    const result = resolveSessionModelSettings({
      envDefaultModel: "anthropic/claude-sonnet-4-6",
      configModel: "anthropic/claude-opus-4-6",
      configReasoningEffort: "not-a-real-effort",
      allowUserPreferenceOverride: true,
    });

    expect(result).toEqual({ model: "anthropic/claude-opus-4-6", reasoningEffort: "high" });
  });

  it("lets the user's model preference override the config when allowed", () => {
    const result = resolveSessionModelSettings({
      envDefaultModel: "anthropic/claude-sonnet-4-6",
      configModel: "anthropic/claude-opus-4-6",
      allowUserPreferenceOverride: true,
      userModel: "anthropic/claude-haiku-4-5",
    });

    expect(result.model).toBe("anthropic/claude-haiku-4-5");
  });

  it("ignores the user's model preference when overrides are disallowed", () => {
    const result = resolveSessionModelSettings({
      envDefaultModel: "anthropic/claude-sonnet-4-6",
      configModel: "anthropic/claude-opus-4-6",
      allowUserPreferenceOverride: false,
      userModel: "anthropic/claude-haiku-4-5",
    });

    expect(result.model).toBe("anthropic/claude-opus-4-6");
  });

  it("uses the user's reasoning effort over the config's when overrides are allowed", () => {
    const result = resolveSessionModelSettings({
      envDefaultModel: "anthropic/claude-sonnet-4-6",
      configModel: "anthropic/claude-opus-4-6",
      configReasoningEffort: "low",
      allowUserPreferenceOverride: true,
      userReasoningEffort: "max",
    });

    expect(result).toEqual({ model: "anthropic/claude-opus-4-6", reasoningEffort: "max" });
  });

  it("ignores an invalid user reasoning effort and falls back to the config's", () => {
    const result = resolveSessionModelSettings({
      envDefaultModel: "anthropic/claude-sonnet-4-6",
      configModel: "anthropic/claude-opus-4-6",
      configReasoningEffort: "low",
      allowUserPreferenceOverride: true,
      userReasoningEffort: "not-a-real-effort",
    });

    expect(result).toEqual({ model: "anthropic/claude-opus-4-6", reasoningEffort: "low" });
  });

  it("normalizes an invalid model to the system default", () => {
    const result = resolveSessionModelSettings({
      envDefaultModel: "not-a-real-model",
      allowUserPreferenceOverride: true,
    });

    expect(result.model).not.toBe("not-a-real-model");
  });
});
