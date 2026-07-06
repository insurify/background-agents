/**
 * Repository classifier for the Asana bot.
 * Uses raw Anthropic API (no SDK) to classify which repo a task belongs to.
 */

import type { Env, RepoConfig, ClassificationResult } from "../types";
import type { ConfidenceLevel } from "@open-inspect/shared";
import { getAvailableRepos, buildRepoDescriptions } from "./repos";
import { createLogger } from "../logger";

const log = createLogger("classifier");

const CLASSIFY_REPO_TOOL_NAME = "classify_repository";
const CLASSIFIER_MODEL = "claude-haiku-4-5";
const CLASSIFIER_MAX_TOKENS = 500;

interface ClassifyToolInput {
  repoId: string | null;
  confidence: ConfidenceLevel;
  reasoning: string;
  alternatives: string[];
}

interface AnthropicContentBlock {
  type: string;
  id?: string;
  name?: string;
  input?: unknown;
  text?: string;
}

interface AnthropicResponse {
  content: AnthropicContentBlock[];
}

function escapeUntrusted(s: string): string {
  return s
    .replaceAll("<user_content", "<\\user_content")
    .replaceAll("</user_content>", "<\\/user_content>");
}

/**
 * Build classification prompt from Asana task context.
 */
async function buildClassificationPrompt(
  env: Env,
  taskName: string,
  taskNotes: string | null | undefined,
  projectNames: string[],
  traceId?: string
): Promise<string> {
  const repoDescriptions = await buildRepoDescriptions(env, traceId);

  let contextSection = "";
  if (projectNames.length > 0) {
    contextSection += `\n**Projects**: ${projectNames.map(escapeUntrusted).join(", ")}`;
  }

  return `You are a repository classifier for a coding agent. Your job is to determine which code repository an Asana task belongs to.

## Available Repositories
${repoDescriptions}

## Task
**Name**: ${escapeUntrusted(taskName)}
${taskNotes ? `**Notes**: ${escapeUntrusted(taskNotes)}` : ""}
${contextSection}

## Your Task

Analyze the task to determine which repository it belongs to.

Consider:
1. Explicit mentions of repository names or aliases
2. Technical keywords that match repository technologies or languages
3. File paths or code patterns mentioned
4. Project name associations

Return your decision by calling the ${CLASSIFY_REPO_TOOL_NAME} tool.`;
}

/**
 * Call Anthropic API directly (no SDK — Workers can't use CJS imports).
 */
async function callAnthropic(apiKey: string, prompt: string): Promise<ClassifyToolInput> {
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: CLASSIFIER_MODEL,
      max_tokens: CLASSIFIER_MAX_TOKENS,
      temperature: 0,
      tools: [
        {
          name: CLASSIFY_REPO_TOOL_NAME,
          description: "Classify which repository a task belongs to.",
          input_schema: {
            type: "object" as const,
            properties: {
              repoId: {
                type: ["string", "null"],
                description: "Repository ID (owner/name) if confident, otherwise null.",
              },
              confidence: {
                type: "string",
                enum: ["high", "medium", "low"],
              },
              reasoning: {
                type: "string",
                description: "Brief explanation.",
              },
              alternatives: {
                type: "array",
                items: { type: "string" },
                description: "Alternative repo IDs when not confident.",
              },
            },
            required: ["repoId", "confidence", "reasoning", "alternatives"],
          },
        },
      ],
      tool_choice: { type: "tool", name: CLASSIFY_REPO_TOOL_NAME },
      messages: [{ role: "user", content: prompt }],
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Anthropic API error ${response.status}: ${errText}`);
  }

  const data = (await response.json()) as AnthropicResponse;
  const toolBlock = data.content.find(
    (b) => b.type === "tool_use" && b.name === CLASSIFY_REPO_TOOL_NAME
  );

  if (!toolBlock) throw new Error("No tool_use block in Anthropic response");

  const input = toolBlock.input as Record<string, unknown>;
  return {
    repoId: input.repoId === null ? null : typeof input.repoId === "string" ? input.repoId : null,
    confidence: (input.confidence as ConfidenceLevel) || "low",
    reasoning: String(input.reasoning || ""),
    alternatives: Array.isArray(input.alternatives)
      ? input.alternatives.filter((a): a is string => typeof a === "string")
      : [],
  };
}

/**
 * Classify which repository an Asana task belongs to.
 */
export async function classifyRepo(
  env: Env,
  taskName: string,
  taskNotes: string | null | undefined,
  projectNames: string[],
  traceId?: string
): Promise<ClassificationResult> {
  const repos = await getAvailableRepos(env, traceId);

  if (repos.length === 0) {
    return {
      repo: null,
      confidence: "low",
      reasoning: "No repositories are currently available.",
      needsClarification: true,
    };
  }

  if (repos.length === 1) {
    return {
      repo: repos[0],
      confidence: "high",
      reasoning: "Only one repository is available.",
      needsClarification: false,
    };
  }

  try {
    const prompt = await buildClassificationPrompt(env, taskName, taskNotes, projectNames, traceId);

    const result = await callAnthropic(env.ANTHROPIC_API_KEY, prompt);

    let matchedRepo: RepoConfig | null = null;
    if (result.repoId) {
      matchedRepo =
        repos.find(
          (r) =>
            r.id.toLowerCase() === result.repoId!.toLowerCase() ||
            r.fullName.toLowerCase() === result.repoId!.toLowerCase()
        ) || null;
    }

    const alternatives: RepoConfig[] = [];
    for (const altId of result.alternatives) {
      const alt = repos.find(
        (r) =>
          r.id.toLowerCase() === altId.toLowerCase() ||
          r.fullName.toLowerCase() === altId.toLowerCase()
      );
      if (alt && alt.id !== matchedRepo?.id) alternatives.push(alt);
    }

    return {
      repo: matchedRepo,
      confidence: result.confidence,
      reasoning: result.reasoning,
      alternatives: alternatives.length > 0 ? alternatives : undefined,
      needsClarification:
        !matchedRepo ||
        result.confidence === "low" ||
        (result.confidence === "medium" && alternatives.length > 0),
    };
  } catch (e) {
    log.error("classifier.classify", {
      trace_id: traceId,
      outcome: "error",
      error: e instanceof Error ? e : new Error(String(e)),
    });

    return {
      repo: null,
      confidence: "low",
      reasoning:
        "Could not classify repository automatically. Please reply with the repository name (e.g., `owner/repo`).",
      alternatives: repos.slice(0, 5),
      needsClarification: true,
    };
  }
}
