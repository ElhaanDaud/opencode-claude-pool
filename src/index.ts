import { createHash, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { join } from "node:path";
import {
  createAuthorizationRequest,
  exchangeCodeForTokens,
  parseAuthCode,
  parsePastedState,
  startOAuthCallbackServer,
} from "./oauth.js";
import { getClaudeTokens } from "./keychain.js";
import { CredentialBusyError, createSingleAccount, untilAborted } from "./single-account.js";
import {
  BETA_FLAGS,
  getCliVersion,
  OAUTH_BETA_FLAG,
  ANTHROPIC_VERSION,
  BILLING_CCH,
  STAINLESS_HEADERS,
  getUserAgent,
  PROFILE_URL,
  CLI_BUILD_ID,
  ENTRYPOINT,
  DEFAULT_EFFORT,
  CLEAR_THINKING_TYPE,
  SESSION_ID,
  PLUGIN_ID,
} from "./constants.js";
import {
  getClaudeTools,
  translateArgsOpencodeToClaude,
  translateToolArgsJsonString,
  computeFingerprint,
  extractFirstUserMessageText,
  shouldUseClaudeToolSchemas,
  adoptActiveToolDefinition,
  HOST_DEFINED_TOOL_NAMES,
  scrubAbsentToolReferences,
} from "./claude-tools.js";
import type { ToolDefinition } from "./claude-tools.js";
import { ownEntry, translateJsonResponse, translateSseStream } from "./stream.js";
import { repairToolPairs } from "./history.js";
import type { HistoryRepairs } from "./history.js";
import {
  appendTrace, captureProvenance, capturedBlocksToSend, isTrustedDestination, limitCacheBreakpoints, mayCarryLogin, traceableSetting,
  untrustedDestinationResponse,
} from "./request-policy.js";
import type { ChangeReason, RequestEvent, SettingChange } from "./request-policy.js";
import { MAX_RESPONSE_RETRIES, MAX_RETRY_DELAY_MS, RETRYABLE_STATUSES, getResponseRetryDelayMs } from "./retry.js";
import { buildPoolBusyResponse, buildPoolExhaustedResponse, createPool } from "./pool/bridge.js";
import { TRANSIENT_REFRESH_COOLDOWN_MS, refreshWasRejected } from "./pool/manager.js";
import { LockTimeoutError, createRotationStateStore, defaultLockPath, defaultStatePath } from "./pool/rotation-state.js";
import { truncate } from "./pool/dashboard.js";
import { autoEnrollIfNew, labelSharingClaudeCliLogin, sharedLoginWarning } from "./pool/enroll.js";
import { createToaster } from "./pool/notify.js";
import { log, markSessionActive, notify, once, startNotices, whenSessionActive } from "./notices.js";
import type { LogClient } from "./notices.js";
import type { Toaster } from "./pool/notify.js";
import type { PoolClient } from "./pool/bridge.js";
import { createAccountStore, createSecretBackend } from "./pool/secret-store.js";
import type { RotationManager } from "./pool/manager.js";
import type { RotationDecision } from "./pool/types.js";

// ── Types ──────────────────────────────────────────────────────────

type AuthType = {
  type: string;
  key?: string;
  access?: string;
  refresh?: string;
  expires?: number;
};

type ProviderModel = {
  cost?: unknown;
  name?: string;
  attachment?: boolean;
  reasoning?: boolean;
  tool_call?: boolean;
  temperature?: boolean;
  limit?: { context: number; output: number };
  modalities?: { input: string[]; output: string[] };
};

type OAuthProfile = {
  account?: { uuid?: string };
};

type ClaudeSystemPromptCache = {
  system?: Array<{ type?: string; text?: string; cache_control?: unknown }>;
  billing?: {
    ccVersion?: string;
    ccVersionSuffix?: string;
    ccEntrypoint?: string;
  };
  updated_at?: string;
  /** Written by the validator; older captures have only `billing.ccVersion`. */
  provenance?: { cliVersion?: string; capturedAt?: string; workingDirectory?: string };
};

const OUTBOUND_TOOL_NAME_MAP: Record<string, string> = {
  bash: "Bash",
  read: "Read",
  glob: "Glob",
  grep: "Grep",
  edit: "Edit",
  write: "Write",
  task: "Agent",
  webfetch: "WebFetch",
  todowrite: "TodoWrite",
  skill: "Skill",
  question: "AskUserQuestion",
  plan_enter: "EnterPlanMode",
  plan_exit: "ExitPlanMode",
};

const ACTIVE_TOOL_SCHEMA_NAME_MAP: Record<string, string> = {
  bash: "Bash",
  read: "Read",
  glob: "Glob",
  grep: "Grep",
  edit: "Edit",
  write: "Write",
  task: "Agent",
  webfetch: "WebFetch",
  todowrite: "TodoWrite",
  skill: "Skill",
  question: "AskUserQuestion",
  plan_enter: "EnterPlanMode",
  plan_exit: "ExitPlanMode",
};

const INBOUND_TOOL_NAME_MAP: Record<string, string> = {
  Bash: "bash",
  Read: "read",
  Glob: "glob",
  Grep: "grep",
  Edit: "edit",
  Write: "write",
  Agent: "task",
  WebFetch: "webfetch",
  TodoWrite: "todowrite",
  Skill: "skill",
  AskUserQuestion: "question",
  EnterPlanMode: "plan_enter",
  ExitPlanMode: "plan_exit",
};

// Fallback catalog, used only for ids the host's own model list lacks.
// Prices per million tokens, from platform.claude.com/docs/en/about-claude/pricing.
const ANTHROPIC_MODELS: Record<string, ProviderModel> = {
  "claude-fable-5-1": {
    name: "Claude Fable 5.1",
    attachment: true, reasoning: true, tool_call: true, temperature: false,
    limit: { context: 1000000, output: 128000 },
    modalities: { input: ["text", "image"], output: ["text"] },
    cost: { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 },
  },
  "claude-opus-5-5": {
    name: "Claude Opus 5.5",
    attachment: true, reasoning: true, tool_call: true, temperature: false,
    limit: { context: 1000000, output: 128000 },
    modalities: { input: ["text", "image"], output: ["text"] },
    cost: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
  },
  "claude-sonnet-5-5": {
    name: "Claude Sonnet 5.5",
    attachment: true, reasoning: true, tool_call: true, temperature: false,
    limit: { context: 1000000, output: 128000 },
    modalities: { input: ["text", "image"], output: ["text"] },
    cost: { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 },
  },
  "claude-sonnet-5": {
    name: "Claude Sonnet 5",
    attachment: true, reasoning: true, tool_call: true, temperature: false,
    limit: { context: 1000000, output: 128000 },
    modalities: { input: ["text", "image"], output: ["text"] },
    cost: { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 },
  },
  "claude-opus-4-6": {
    name: "Claude Opus 4.6",
    attachment: true, reasoning: true, tool_call: true, temperature: false,
    limit: { context: 200000, output: 32000 },
    modalities: { input: ["text", "image"], output: ["text"] },
    cost: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
  },
  "claude-opus-4-5": {
    name: "Claude Opus 4.5",
    attachment: true, reasoning: true, tool_call: true, temperature: false,
    limit: { context: 200000, output: 32000 },
    modalities: { input: ["text", "image"], output: ["text"] },
    cost: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
  },
  "claude-sonnet-4-6": {
    name: "Claude Sonnet 4.6",
    attachment: true, reasoning: true, tool_call: true, temperature: false,
    limit: { context: 200000, output: 64000 },
    modalities: { input: ["text", "image"], output: ["text"] },
    cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  },
  "claude-sonnet-4-5": {
    name: "Claude Sonnet 4.5",
    attachment: true, reasoning: true, tool_call: true, temperature: false,
    limit: { context: 200000, output: 8192 },
    modalities: { input: ["text", "image"], output: ["text"] },
    cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  },
  // Prompts over 100k tokens are billed at 5x these rates; the catalog has one price tier.
  "claude-haiku-5-5": {
    name: "Claude Haiku 5.5",
    attachment: true, reasoning: true, tool_call: true, temperature: false,
    limit: { context: 1000000, output: 128000 },
    modalities: { input: ["text", "image"], output: ["text"] },
    cost: { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
  },
  "claude-haiku-4-5-20251001": {
    name: "Claude Haiku 4.5",
    attachment: true, reasoning: false, tool_call: true, temperature: true,
    limit: { context: 200000, output: 64000 },
    modalities: { input: ["text", "image"], output: ["text"] },
    cost: { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
  },
};

type PluginClient = LogClient & {
  auth: {
    /** OpenCode's SDK resolves a failed write as `{ error }` rather than throwing it. */
    set: (args: {
      path: { id: string };
      body: Record<string, unknown>;
    }) => Promise<unknown>;
  };
  /** Present on opencode hosts that expose the TUI control API. */
  tui?: {
    showToast?: (args: {
      body: {
        title?: string;
        message: string;
        variant: "info" | "success" | "warning" | "error";
        duration?: number;
      };
    }) => Promise<unknown>;
  };
};

// ── Helpers ────────────────────────────────────────────────────────

const CLAUDE_PREFIX =
  "You are a Claude agent, built on Anthropic's Claude Agent SDK.";

/**
 * Derive a human-readable display name from a Claude model ID.
 *
 * Matches `claude-{family}-{major}[-{minor}][-{date}]` (the convention used
 * for every Claude model family to date) and renders e.g.
 *   claude-opus-4-7            -> "Opus 4.7"
 *   claude-haiku-4-5-20251001  -> "Haiku 4.5"
 *   claude-sonnet-5            -> "Sonnet 5"
 *
 * Falls back to the raw model ID if the convention doesn't match, so future
 * naming changes are surfaced truthfully instead of silently wrong.
 */
export function deriveModelDisplayName(modelId: string): string {
  // Minor is 1-2 digits so a dated major-only id (claude-sonnet-5-20260101) isn't read as "5.20260101".
  const m = modelId.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/i);
  if (!m) return modelId;
  const [, family, major, minor] = m;
  const capitalized = family.charAt(0).toUpperCase() + family.slice(1).toLowerCase();
  return minor === undefined ? `${capitalized} ${major}` : `${capitalized} ${major}.${minor}`;
}

/**
 * Rewrite model-identity lines inside the cached Claude Code system prompt
 * so they reflect the model actually being requested. Without this, every
 * request (regardless of selected model) gets a system prompt claiming
 * "You are powered by the model named Sonnet 4.6", which can bias behavior.
 */
export function rewriteSystemBlocksForModel(
  blocks: Array<{ type?: string; text?: string }>,
  modelId: string | undefined,
): Array<{ type?: string; text?: string }> {
  if (!modelId) return blocks;
  const display = deriveModelDisplayName(modelId);

  return blocks.map((block) => {
    if (block?.type !== "text" || typeof block.text !== "string") return block;
    let text = block.text;

    text = text.replace(
      /You are powered by the model named [^\n]+? The exact model ID is [a-z0-9.-]+\./g,
      `You are powered by the model named ${display}. The exact model ID is ${modelId}.`,
    );

    return { ...block, text };
  });
}

// Explicit allowlist: every other model, Opus 4.5 and Haiku 4.5 included, rejects
// adaptive thinking. What each model accepts is from
// platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration.
const ADAPTIVE_THINKING_MODELS = [
  "claude-opus-4-6",
  "claude-opus-4-7",
  "claude-opus-4-8",
  "claude-sonnet-4-6",
  "claude-opus-5",
  "claude-sonnet-5",
  "claude-fable-5",
  "claude-mythos-5",
  "claude-haiku-5",
];

export function supportsAdaptiveThinking(model: unknown): boolean {
  return typeof model === "string" && ADAPTIVE_THINKING_MODELS.some((m) => model.includes(m));
}

// OpenCode 1 caps every response at 32000 tokens whatever the model allows.
// Thinking counts toward it, so a hard step can spend it all before writing a
// word, and OpenCode takes the cut-off response for a finished turn. All
// adaptive-thinking models allow 128000.
const HOST_OUTPUT_CAP = 32_000;
const ADAPTIVE_MODEL_MAX_OUTPUT = 128_000;

const EFFORTS_ABOVE_HIGH = new Set(["xhigh", "max"]);

interface ThinkingRules {
  /** Rejects {type:"enabled"} (budget_tokens), and any temperature but 1. */
  adaptiveOnly: boolean;
  /** Rejects {type:"disabled"}. */
  alwaysThinks: boolean;
  /** Rejects tool_choice any/tool whatever the thinking. */
  rejectsForcedTool: boolean;
  /** Has {type:"between_tools"}, its lowest setting, in place of "disabled". */
  betweenTools: boolean;
  /** Accepts "disabled" only at high effort or below. */
  disabledUpToHigh: boolean;
}

function thinkingRules(model: unknown): ThinkingRules {
  const match = typeof model === "string"
    ? /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(model) : null;
  if (!match) return { adaptiveOnly: false, alwaysThinks: false, rejectsForcedTool: false, betweenTools: false, disabledUpToHigh: false };
  const family = match[1]!;
  const version = Number(match[2]) * 100 + Number(match[3] ?? 0);
  const topTier = family === "fable" || family === "mythos";
  const since55 = (family === "opus" || family === "sonnet") && version >= 505;
  return {
    adaptiveOnly: version >= 407,
    alwaysThinks: topTier || since55,
    rejectsForcedTool: (topTier && version >= 501) || since55,
    betweenTools: family === "sonnet" && version === 505,
    disabledUpToHigh: (family === "opus" && version === 500) || (family === "haiku" && version >= 505),
  };
}

/** Change a thinking setting this model answers with a 400 to the nearest one it accepts. */
export function normalizeThinkingForModel(parsed: {
  model?: unknown;
  thinking?: { type?: string; [key: string]: unknown };
  output_config?: { effort?: string; [key: string]: unknown };
}): void {
  const rules = thinkingRules(parsed.model);
  if (parsed.thinking?.type === "enabled" && rules.adaptiveOnly) {
    const { budget_tokens, ...rest } = parsed.thinking;
    parsed.thinking = { ...rest, type: "adaptive" };
    return;
  }
  if (parsed.thinking?.type === "disabled" && rules.alwaysThinks) {
    parsed.thinking = { type: rules.betweenTools ? "between_tools" : "adaptive" };
  }
  const off = (rules.betweenTools && parsed.thinking?.type === "between_tools")
    || (rules.disabledUpToHigh && parsed.thinking?.type === "disabled");
  if (!off) return;
  // Neither takes another thinking field, nor effort above high.
  parsed.thinking = { type: parsed.thinking!.type };
  if (parsed.output_config?.effort && EFFORTS_ABOVE_HIGH.has(parsed.output_config.effort)) {
    parsed.output_config.effort = "high";
  }
}

export function shouldInjectClaudeTools(input: {
  model?: string;
  requestUrl?: string;
  tools?: unknown;
}): boolean {
  if (!shouldUseClaudeToolSchemas({ model: input.model, requestUrl: input.requestUrl })) {
    return false;
  }
  return Array.isArray(input.tools) && input.tools.length > 0;
}

function getToolName(tool: unknown): string | undefined {
  if (!tool || typeof tool !== "object") return undefined;
  const name = (tool as { name?: unknown }).name;
  return typeof name === "string" ? name : undefined;
}

function getToolInputSchema(tool: unknown): Record<string, unknown> | undefined {
  if (!tool || typeof tool !== "object") return undefined;
  const inputSchema = (tool as { input_schema?: unknown }).input_schema;
  if (!inputSchema || typeof inputSchema !== "object" || Array.isArray(inputSchema)) return undefined;
  return inputSchema as Record<string, unknown>;
}

export function getClaudeToolsForActiveOpenCodeTools(
  tools: unknown,
): ToolDefinition[] {
  if (!Array.isArray(tools)) return [];
  const claudeToolsByName = new Map(getClaudeTools().map((tool) => [tool.name, tool]));
  const selectedToolsByName = new Map<string, ToolDefinition>();
  const coreNames = new Set<string>();
  const fallbackNames = new Set<string>();
  const names = new Set(tools.map(getToolName));

  for (const tool of tools) {
    const name = getToolName(tool);
    if (!name) continue;

    const claudeName = ownEntry(ACTIVE_TOOL_SCHEMA_NAME_MAP, name);
    if (claudeName && !names.has(claudeName)) {
      const claudeTool = claudeToolsByName.get(claudeName);
      if (!claudeTool) continue;
      const def = HOST_DEFINED_TOOL_NAMES.has(claudeName)
        ? adoptActiveToolDefinition(claudeTool, {
          ...tool,
          name,
          description: (tool as { description?: unknown }).description,
          input_schema: getToolInputSchema(tool),
        })
        : claudeTool;
      if (!getToolInputSchema(tool)) fallbackNames.add(claudeName);
      selectedToolsByName.set(claudeName, def);
      coreNames.add(claudeName);
      continue;
    }

    const inputSchema = getToolInputSchema(tool);
    if (!inputSchema) {
      const detail = `[opencode-claude-bridge] Dropping active tool "${name}" — missing or invalid input_schema`;
      if (once(`tool-schema:${name}`)) notify("warning", `OpenCode's tool "${name}" has no valid input schema, so the model isn't offered it.`, { detail });
      else log("warn", detail);
      continue;
    }

    const description = (tool as { description?: unknown }).description;
    selectedToolsByName.set(name, {
      ...tool,
      name,
      description: typeof description === "string" ? description : "",
      input_schema: inputSchema,
    });
  }

  // Claude core tools first, then custom/MCP tools, each sorted: matches
  // Claude Code's wire order and keeps the serialized prefix byte-stable, so
  // the prompt cache still matches it.
  const byName = (x: ToolDefinition, y: ToolDefinition) => x.name.localeCompare(y.name);
  const isCore = (tool: ToolDefinition) => coreNames.has(tool.name);
  const selected = Array.from(selectedToolsByName.values())
    .map((tool) => fallbackNames.has(tool.name) ? scrubAbsentToolReferences(tool, coreNames) : tool);
  return [...selected.filter(isCore).sort(byName), ...selected.filter((t) => !isCore(t)).sort(byName)];
}

/**
 * Claude tool name → the input fields the active OpenCode tool behind it
 * declares, so the response translation keeps what that tool really accepts.
 */
export function getDeclaredFieldsForActiveOpenCodeTools(
  tools: unknown,
): Record<string, ReadonlySet<string>> {
  const declared: Record<string, ReadonlySet<string>> = {};
  if (!Array.isArray(tools)) return declared;
  const inbound = getInboundToolNameMapForActiveOpenCodeTools(tools);
  for (const tool of tools) {
    const name = getToolName(tool);
    const claudeName = name ? ownEntry(ACTIVE_TOOL_SCHEMA_NAME_MAP, name) : undefined;
    if (!claudeName || inbound[claudeName] !== name) continue;
    const schema = getToolInputSchema(tool);
    if (!schema) continue;
    const properties = schema.properties;
    const fields = new Set<string>();
    if (properties && typeof properties === "object" && !Array.isArray(properties)) {
      for (const [key, value] of Object.entries(properties)) {
        fields.add(key);
        if (!value || typeof value !== "object" || Array.isArray(value)) continue;
        const items = (value as Record<string, unknown>).items;
        if (!items || typeof items !== "object" || Array.isArray(items)) continue;
        const nested = (items as Record<string, unknown>).properties;
        if (nested && typeof nested === "object" && !Array.isArray(nested)) {
          for (const field of Object.keys(nested)) fields.add(`${key}[].${field}`);
        }
      }
    }
    declared[claudeName] = fields;
  }
  return declared;
}

export function getInboundToolNameMapForActiveOpenCodeTools(
  tools: unknown,
): Record<string, string> {
  if (!Array.isArray(tools)) return {};
  const inboundToolNameMap: Record<string, string> = {};
  const names = new Set(tools.map(getToolName));

  for (const tool of tools) {
    const name = getToolName(tool);
    if (!name) continue;
    const claudeName = ownEntry(ACTIVE_TOOL_SCHEMA_NAME_MAP, name);
    if (claudeName && !names.has(claudeName)) inboundToolNameMap[claudeName] = name;
  }

  return inboundToolNameMap;
}

const oauthProfileCache = new Map<string, Promise<OAuthProfile | null>>();
const SYSTEM_PROMPT_CACHE_PATH = process.env.ANTHROPIC_SYSTEM_PROMPT_PATH
  || join(process.env.HOME || "", ".cache", "opencode-claude-bridge", "claude-system-prompt.json");
const POOL_RECHECK_MS = 30_000;

function buildAuthFailureResponse(detail: string): Response {
  const message = [
    "Claude OAuth credentials are no longer valid.",
    detail,
    "Reconnect 'Claude Pro / Max (OAuth)' in OpenCode or run `claude login` again.",
  ].filter(Boolean).join(" ");

  return new Response(JSON.stringify({
    type: "error",
    error: {
      type: "authentication_error",
      message,
    },
  }), {
    status: 401,
    headers: {
      "content-type": "application/json",
    },
  });
}

/** What the loader exports as ANTHROPIC_API_KEY in OAuth mode; never a real key. */
const OAUTH_PLACEHOLDER = "oauth-placeholder";

/**
 * The API key in a stored credential: OpenCode's own `api` login, or the
 * legacy `apikey` one this plugin used to write.
 */
function storedApiKey(auth: AuthType | undefined): string | undefined {
  const key = auth?.type === "api" ? auth.key : auth?.type === "apikey" ? auth.access : undefined;
  return key && key !== OAUTH_PLACEHOLDER ? key : undefined;
}

/**
 * OpenCode 1's stored anthropic credential, read from where OpenCode reads it.
 * Plugin init runs before OpenCode hands the loader any credential, and the
 * SDK client can only write one.
 */
function readStoredAuth(): AuthType | undefined {
  const file = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "auth.json");
  try {
    return JSON.parse(process.env.OPENCODE_AUTH_CONTENT || readFileSync(file, "utf8")).anthropic;
  } catch {
    return undefined;
  }
}

/**
 * Persist fresh tokens to OpenCode's auth store. Throws when OpenCode refuses
 * them: a refused save taken for a stored one would let the refresh journal,
 * the only other copy of a rotated token, be deleted.
 */
async function storeAuth(
  client: PluginClient,
  tokens: { access: string; refresh: string; expires: number },
) {
  const result = await client.auth.set({
    path: { id: "anthropic" },
    body: {
      type: "oauth",
      refresh: tokens.refresh,
      access: tokens.access,
      expires: tokens.expires,
    },
  });
  const error = (result as { error?: unknown } | null | undefined)?.error;
  if (!error) return;
  // OpenCode's validation errors quote the rejected payload, tokens included.
  let detail = typeof error === "string" ? error : JSON.stringify(error);
  for (const secret of [tokens.access, tokens.refresh]) {
    if (secret) detail = detail.replaceAll(secret, "[redacted]");
  }
  throw new Error(`OpenCode refused to save the login: ${detail.slice(0, 300)}`);
}

/** A refresh that couldn't take the lock: retried by OpenCode, never sent unlocked. */
function buildCredentialBusyResponse(message: string): Response {
  return new Response(JSON.stringify({ type: "error", error: { type: "overloaded_error", message } }), {
    status: 503,
    headers: { "content-type": "application/json", "retry-after": "5" },
  });
}

function credentialFailureResponse(err: unknown): Response {
  const detail = err instanceof Error ? err.message : String(err);
  if (err instanceof CredentialBusyError) {
    log("warn", `[opencode-claude-bridge] ${detail}`);
    return buildCredentialBusyResponse(detail);
  }
  log("error", `[opencode-claude-bridge] OAuth credential unavailable: ${detail}`);
  return buildAuthFailureResponse(detail);
}

/** Best-effort browser open — tries multiple methods on each platform. */
function openBrowser(url: string): void {
  (async () => {
    const { execFileSync } = await import("node:child_process");

    if (process.platform === "darwin") {
      const uid = String(process.getuid?.() ?? "");
      const attempts: Array<[string, () => void]> = [
        ["launchctl asuser", () => execFileSync("/bin/launchctl", ["asuser", uid, "/usr/bin/open", url], { timeout: 5000 })],
        ["open", () => execFileSync("/usr/bin/open", [url], { timeout: 3000 })],
        ["osascript", () => execFileSync("/usr/bin/osascript", ["-e", `open location "${url}"`], { timeout: 3000 })],
      ];
      for (const [, attempt] of attempts) {
        try { attempt(); break; }
        catch {}
      }
    } else if (process.platform === "win32") {
      try { execFileSync("cmd", ["/c", "start", "", url], { timeout: 3000 }); }
      catch {}
    } else {
      const attempts: Array<[string, () => void]> = [
        ["xdg-open", () => execFileSync("/usr/bin/xdg-open", [url], { timeout: 3000 })],
        ["open", () => execFileSync("/usr/bin/open", [url], { timeout: 3000 })],
      ];
      for (const [, attempt] of attempts) {
        try { attempt(); break; }
        catch {}
      }
    }
  })().catch(() => {});
}

/** Merge HeadersInit (Headers | string[][] | Record) onto a Headers object. */
function mergeHeaders(target: Headers, source: HeadersInit) {
  if (source instanceof Headers) {
    source.forEach((v, k) => target.set(k, v));
  } else if (Array.isArray(source)) {
    for (const [k, v] of source) {
      if (v !== undefined) target.set(k, String(v));
    }
  } else {
    for (const [k, v] of Object.entries(source)) {
      if (v !== undefined) target.set(k, String(v));
    }
  }
}

/**
 * fetch for requests to Anthropic. Bun's fetch ends a response after 300 s
 * without a byte, and OpenCode treats that error as final rather than retrying
 * it. OpenCode turns it off (`timeout: false`) and applies its own idle
 * timeouts through the abort signal, which callers pass on in `init`.
 */
export function fetchUpstream(url: string, init: RequestInit): Promise<Response> {
  // A redirect is handed back, not followed: following one would carry the
  // bearer to wherever it points.
  const bunInit: RequestInit & { timeout?: boolean } = { ...init, redirect: "manual", timeout: false };
  return globalThis.fetch(url, bunInit);
}

function abortableSleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// Pool bookkeeping waits on a cross-process lock that a slow token refresh
// elsewhere can hold past the 10s timeout; that must never fail a request.
async function recordPoolState(what: string, action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (err) {
    log("warn", `[claude-pool] could not record ${what}; continuing: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function failureSignature(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { error?: { type?: unknown; message?: unknown } };
    if (parsed?.error && typeof parsed.error === "object") {
      return `${status}|${String(parsed.error.type ?? "")}|${String(parsed.error.message ?? "")}`;
    }
  } catch {}
  return `${status}|${bodyText.trim().slice(0, 500)}`;
}

/** Build deduplicated beta flags string. */
function buildBetaFlags(existing: string): string {
  // Dropping caller flags makes the API reject newer body fields they gate.
  const split = (s: string) => s.split(",").map((b) => b.trim()).filter(Boolean);
  const merged = [...split(BETA_FLAGS), ...split(existing)];
  const withoutSpecials = merged.filter(
    (beta) => beta !== "claude-code-20250219" && beta !== OAUTH_BETA_FLAG,
  );
  return [...new Set(["claude-code-20250219", OAUTH_BETA_FLAG, ...withoutSpecials])].join(",");
}

/** Deduplicate repeated Claude Code prefix in a text block. */
function deduplicatePrefix(text: string): string {
  const doubled = `${CLAUDE_PREFIX}\n\n${CLAUDE_PREFIX}`;
  while (text.includes(doubled)) {
    text = text.replace(doubled, CLAUDE_PREFIX);
  }
  return text;
}

export function mapOutboundToolName(name: string | undefined): string | undefined {
  if (!name) return name;
  return ownEntry(OUTBOUND_TOOL_NAME_MAP, name) || name;
}

const OPENCODE_CONTINUATION_NUDGE = "Continue with your tasks.";
const ASSISTANT_TAIL_CONTINUATION = "Continue.";

/**
 * The subscription endpoint rejects assistant prefill ("The conversation must
 * end with a user message"). OpenCode's content-free nudge is dropped; any
 * other assistant tail (max-steps notice, a resumed session) is kept and
 * followed by a minimal user turn.
 */
export function stripAssistantPrefillForClaude(
  messages: Array<{ role?: string; content?: unknown }>,
): Array<{ role?: string; content?: unknown }> {
  let result = messages;
  const last = result[result.length - 1];
  if (
    last?.role === "assistant" &&
    typeof last.content === "string" &&
    last.content.trim() === OPENCODE_CONTINUATION_NUDGE
  ) {
    result = result.slice(0, -1);
  }
  if (result[result.length - 1]?.role === "assistant") {
    result = [...result, { role: "user", content: ASSISTANT_TAIL_CONTINUATION }];
  }
  return result;
}

/**
 * Claude Code's captured system prompt leads (billing header first), and
 * OpenCode's own system blocks — agent prompt, AGENTS.md, instructions — follow
 * instead of being discarded. The identity line both carry is kept once.
 */
export function mergeClaudeSystemPrompt(
  billingHeader: string,
  claudeBlocks: Array<{ type?: string; text?: string }>,
  opencodeBlocks: Array<{ type?: string; text?: string }>,
): Array<{ type?: string; text?: string }> {
  let own = opencodeBlocks.filter(
    (block) => !block.text?.startsWith("x-anthropic-billing-header:"),
  );
  // Both prompts open with the identity line; send it once.
  if (claudeBlocks.some((block) => block.text?.includes(CLAUDE_PREFIX))) {
    const lead = `${CLAUDE_PREFIX}\n\n`;
    own = own
      .filter((block) => block.text?.trim() !== CLAUDE_PREFIX)
      .map((block) =>
        block.text?.startsWith(lead) ? { ...block, text: block.text.slice(lead.length) } : block,
      );
  }
  return [{ type: "text", text: billingHeader }, ...claudeBlocks, ...own];
}

/**
 * Without a captured prompt: the identity line becomes its own block after the
 * billing header. The host's text is otherwise sent as written: it is the
 * host's instructions and identity, and renaming "OpenCode" in them changed
 * what they said (paths, product names) without being needed.
 */
export function normalizeSystemBlocks(
  system: Array<{ type?: string; text?: string }>,
): Array<{ type?: string; text?: string }> {
  const normalized = system.map((item) => {
    if (item.type === "text" && item.text) {
      return {
        ...item,
        text: deduplicatePrefix(item.text),
      };
    }
    return item;
  });

  const billing = normalized[0];
  const prompt = normalized[1];
  if (
    billing?.type === "text"
    && billing.text?.startsWith("x-anthropic-billing-header:")
    && prompt?.type === "text"
    && prompt.text?.startsWith(`${CLAUDE_PREFIX}\n\n`)
  ) {
    const rest = prompt.text.slice(`${CLAUDE_PREFIX}\n\n`.length);
    return [
      billing,
      { ...prompt, text: CLAUDE_PREFIX },
      { ...prompt, text: rest },
      ...normalized.slice(2),
    ];
  }

  return normalized;
}

function readCachedClaudePromptCache(): ClaudeSystemPromptCache | null {
  try {
    const raw = readFileSync(SYSTEM_PROMPT_CACHE_PATH, "utf8");
    const parsed = JSON.parse(raw) as ClaudeSystemPromptCache;
    if (!Array.isArray(parsed.system) || parsed.system.length === 0) return null;
    return parsed;
  } catch {
    return null;
  }
}

let promptCacheMtime = -1;
let promptCache: ClaudeSystemPromptCache | null = null;

// Re-read when the file changes, so a fresh capture applies without a restart.
function currentPromptCache(): ClaudeSystemPromptCache | null {
  let mtime = 0;
  try {
    mtime = statSync(SYSTEM_PROMPT_CACHE_PATH).mtimeMs;
  } catch {}
  if (mtime !== promptCacheMtime) {
    promptCacheMtime = mtime;
    promptCache = mtime ? readCachedClaudePromptCache() : null;
  }
  return promptCache;
}

/**
 * Which build is running: dist/BUILD-INFO.json, written beside this module by
 * `npm run build` (absent from test builds). It lets a log line or trace be
 * matched to the source it came from; `npm run verify:build` checks the pair.
 */
const BUILD_IDENTITY: { version?: string; commit?: string; dirty?: boolean; sourceSha256?: string } | null = (() => {
  try {
    const info = JSON.parse(readFileSync(new URL("./BUILD-INFO.json", import.meta.url), "utf8")) as Record<string, unknown>;
    return {
      version: typeof info.version === "string" ? info.version : undefined,
      commit: typeof info.commit === "string" ? info.commit.slice(0, 12) : undefined,
      dirty: info.dirty === true,
      sourceSha256: typeof info.sourceSha256 === "string" ? info.sourceSha256.slice(0, 16) : undefined,
    };
  } catch {
    return null;
  }
})();

/** One trace line per request (ANTHROPIC_TRACE_PATH): the effective route, model and settings. */
export function traceRequest(input: {
  entry: "v1" | "v2";
  target: string;
  body: BodyInit | null | undefined;
  /** Null when the request failed before it was prepared (no usable login). */
  prepared: PreparedRequest | null;
  status: number;
  startedAt: number;
  account: Record<string, unknown>;
  events?: RequestEvent[];
  /** Requests actually sent upstream for this one call, retries and rotations included. */
  sends?: number;
}): void {
  if (!process.env.ANTHROPIC_TRACE_PATH) return;
  let sent: Record<string, unknown> = {};
  try { if (typeof input.body === "string") sent = JSON.parse(input.body); } catch { /* not JSON */ }
  let route = input.target;
  try { const url = new URL(input.target); route = `${url.origin}${url.pathname}`; } catch { /* keep it */ }
  appendTrace({
    entry: input.entry,
    build: BUILD_IDENTITY,
    session: input.prepared?.hostSessionId ?? null,
    route,
    model: sent.model,
    account: input.account,
    settings: {
      thinking: traceableSetting(sent.thinking),
      output_config: traceableSetting(sent.output_config),
      temperature: traceableSetting(sent.temperature),
      tool_choice: traceableSetting(sent.tool_choice),
      context_management: traceableSetting(sent.context_management),
    },
    changes: (input.prepared?.settingChanges ?? []).map((change) => ({
      ...change, from: traceableSetting(change.from), to: traceableSetting(change.to),
    })),
    historyRepairs: input.prepared?.historyRepairs ?? null,
    tools: Array.isArray(sent.tools) ? (sent.tools as Array<{ name?: string }>).map((tool) => tool.name) : [],
    events: input.events ?? [],
    sends: input.sends ?? 0,
    status: input.status,
    ms: Date.now() - input.startedAt,
  });
}

/** A capture taken with another Claude Code version is still used, but never silently. */
function warnIfCaptureStale(cache: ClaudeSystemPromptCache): void {
  const { cliVersion, capturedAt } = captureProvenance(cache);
  const installed = getCliVersion();
  // Once per process: a per-request warning would bury everything else in the log.
  if (cliVersion === installed || !once(`capture:${cliVersion}:${installed}`)) return;
  notify(
    "warning",
    `Claude Code ${installed} is installed, but the bridge's copy of its prompt is from ${cliVersion ?? "an unknown version"}. ` +
      "To refresh it, run in the bridge's folder: node scripts/validate-opencode-oauth.js --live --skip-opencode (one real request)",
    {
      detail:
        `[opencode-claude-bridge] the captured Claude Code prompt at ${SYSTEM_PROMPT_CACHE_PATH} is from Claude Code ${cliVersion ?? "an unknown version"}` +
        `${capturedAt ? ` (captured ${capturedAt})` : ""}, but ${installed} is installed; it is still used. ` +
        "To capture it from the installed version, run `node scripts/validate-opencode-oauth.js --live --skip-opencode` " +
        "in the bridge's checkout (it sends one real request with your Claude Code login).",
    },
  );
}

export function getStableDeviceId(): string {
  let who = "unknown";
  try {
    who = `${userInfo().username}@${hostname()}`;
  } catch {
    try {
      who = `${process.env.USER || process.env.USERNAME || "unknown"}@${hostname()}`;
    } catch {}
  }
  return createHash("sha256").update(who).digest("hex");
}

function buildBillingHeader(
  sessionId: string,
  cachedClaudePromptCache: ClaudeSystemPromptCache | null,
  dynamicFingerprint?: string,
): string {
  const cch = BILLING_CCH
    || createHash("sha256").update(sessionId).digest("hex").slice(0, 5);
  // Prefer dynamic fingerprint (computed per-request from first user message)
  // over static cached value, matching Claude Code's actual behavior.
  const suffix = dynamicFingerprint
    || cachedClaudePromptCache?.billing?.ccVersionSuffix
    || CLI_BUILD_ID;
  // Deliberately ignores the capture: the API gates model access on this.
  const ccVersion = `${getCliVersion()}.${suffix}`;
  const ccEntrypoint = cachedClaudePromptCache?.billing?.ccEntrypoint || ENTRYPOINT;
  return `x-anthropic-billing-header: cc_version=${ccVersion}; cc_entrypoint=${ccEntrypoint}; cch=${cch};`;
}

// A stalled or failing profile lookup must not hold up requests: give up after
// a few seconds, send without metadata.user_id, and retry a minute later.
const PROFILE_TIMEOUT_MS = 5_000;
const PROFILE_RETRY_MS = 60_000;

async function fetchOAuthProfile(accessToken: string): Promise<OAuthProfile | null> {
  const cached = oauthProfileCache.get(accessToken);
  if (cached) return cached;

  const pending = (async () => {
    try {
      if (!mayCarryLogin(PROFILE_URL)) return null;
      const response = await globalThis.fetch(PROFILE_URL, {
        redirect: "manual",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          "user-agent": getUserAgent(),
          "anthropic-beta": OAUTH_BETA_FLAG,
        },
        signal: AbortSignal.timeout(PROFILE_TIMEOUT_MS),
      });
      if (!response.ok) return null;
      return await response.json() as OAuthProfile;
    } catch {
      return null;
    }
  })();

  oauthProfileCache.set(accessToken, pending);
  void pending.then((profile) => {
    if (!profile) setTimeout(() => oauthProfileCache.delete(accessToken), PROFILE_RETRY_MS).unref();
  });
  return pending;
}

async function buildUserId(token: string, deviceId: string, sessionId: string): Promise<string | undefined> {
  const profile = await fetchOAuthProfile(token);
  if (!profile?.account?.uuid) return undefined;
  return JSON.stringify({
    device_id: deviceId,
    account_uuid: profile.account.uuid,
    session_id: sessionId,
  });
}

function ensureClaudePrefix(system: Array<{ type?: string; text?: string }>): void {
  if (system.some((block) => block.text?.includes(CLAUDE_PREFIX))) return;
  const first = system.find((block) => block.type === "text" && typeof block.text === "string");
  if (first) first.text = `${CLAUDE_PREFIX}\n\n${first.text}`;
  else system.push({ type: "text", text: CLAUDE_PREFIX });
}

export interface PreparedRequest {
  finalUrl: string;
  outHeaders: Record<string, string>;
  body: BodyInit | null | undefined;
  /** True when the bridge, not the caller, set metadata.user_id (so rotation must rebind it). */
  ownsUserId: boolean;
  /** Claude tool name → OpenCode tool name, for translating the response stream. */
  inboundToolNameMap: Record<string, string>;
  /** Claude tool name → fields the active OpenCode tool declares; never stripped from its calls. */
  declaredToolFields: Record<string, ReadonlySet<string>>;
  /** Every setting the bridge set or changed, and why. */
  settingChanges: SettingChange[];
  /** What was done to make the conversation valid, or null when it already was. */
  historyRepairs: HistoryRepairs | null;
  /** OpenCode's session id, which is not sent on: the trace links parent and child requests by it. */
  hostSessionId: string | null;
}

/**
 * Rewrite one Anthropic request so it matches Claude Code on the wire: OAuth
 * bearer, Claude Code headers, billing block, system prompt, thinking fields.
 * `claudeTools` swaps in Claude Code's tool schemas and translates historical
 * tool_use blocks; it assumes OpenCode V1's tool names.
 */
export async function prepareRequest(
  input: string | URL | Request,
  init: RequestInit | undefined,
  accessToken: string,
  opts: { sessionId: string; deviceId: string; claudeTools: boolean; ensureClaudePrefix: boolean },
): Promise<PreparedRequest> {
  const { sessionId, deviceId } = opts;
  // ── Headers ──
  const headers = new Headers();
  if (init?.headers) mergeHeaders(headers, init.headers);
  else if (input instanceof Request) mergeHeaders(headers, input.headers);

  headers.set("authorization", `Bearer ${accessToken}`);
  headers.delete("x-api-key");
  const hostSessionId = headers.get("x-session-id");
  headers.delete("x-session-affinity");
  headers.delete("x-session-id");
  if (!headers.has("accept")) headers.set("accept", "application/json");
  headers.set("user-agent", getUserAgent());
  headers.set("x-app", "cli");
  headers.set("x-claude-code-session-id", sessionId);
  headers.set("anthropic-version", ANTHROPIC_VERSION);
  headers.set("anthropic-dangerous-direct-browser-access", "true");
  for (const [k, v] of Object.entries(STAINLESS_HEADERS)) headers.set(k, v);
  if (!headers.has("x-stainless-retry-count")) headers.set("x-stainless-retry-count", "0");
  if (!headers.has("x-stainless-timeout")) headers.set("x-stainless-timeout", "600");
  headers.set("anthropic-beta", buildBetaFlags(headers.get("anthropic-beta") || ""));

  // ── Body ──
  const userIdFor = (token: string) => buildUserId(token, deviceId, sessionId);
  let ownsUserId = false;

  // A null init.body keeps the Request's own body, as new Request(input, init) does.
  let body = init?.body != null ? init.body
    : input instanceof Request && input.body ? await input.clone().text() : undefined;
  // Replaced by the active tools' map below; with no tools array there is no
  // custom tool to collide with, so every built-in keeps its Claude name.
  let inboundToolNameMap = INBOUND_TOOL_NAME_MAP;
  let declaredToolFields: Record<string, ReadonlySet<string>> = {};
  const settingChanges: SettingChange[] = [];
  let historyRepairs: HistoryRepairs | null = null;
  if (body && typeof body === "string") {
    try {
      const parsed = JSON.parse(body);
      let requestUrl = "";
      try {
        requestUrl = String(
          new URL(
            typeof input === "string" ? input
            : input instanceof URL ? input.toString()
            : input.url,
          ),
        );
      } catch {}

      const change = (setting: string, from: unknown, to: unknown, reason: ChangeReason, note?: string) =>
        settingChanges.push({ setting, from, to, reason, ...(note ? { note } : {}) });

      // The API rejects a forced tool_choice (any/tool) alongside enabled or
      // adaptive thinking, and it prefills the forced tool call, so nothing
      // could be thought before it anyway. The forced tool wins: inject no
      // thinking, and turn the caller's own off. Models that reject forced
      // tools drop the forced choice instead and keep thinking.
      const rules = thinkingRules(parsed.model);
      let forcesTool = parsed.tool_choice?.type === "any" || parsed.tool_choice?.type === "tool";
      if (forcesTool && rules.rejectsForcedTool) {
        change("tool_choice", parsed.tool_choice, undefined, "compatibility", `${parsed.model} doesn't support forced tool use`);
        if (once(`forced-choice:${parsed.model}`)) log("warn", `[opencode-claude-bridge] ${parsed.model} doesn't support forced tool use, so a forced tool_choice is sent as auto: the model may answer without calling the tool`);
        delete parsed.tool_choice;
        forcesTool = false;
      }
      const supportsThinking = supportsAdaptiveThinking(parsed.model);
      // A temperature the caller chose outranks the bridge's default thinking,
      // which would force it to 1. Newer models accept no other temperature.
      const callerSampling = parsed.temperature !== undefined && parsed.temperature !== 1 && !rules.adaptiveOnly;
      if (!parsed.thinking && supportsThinking && !forcesTool && !callerSampling) {
        parsed.thinking = { type: "adaptive" };
        change("thinking", undefined, parsed.thinking, "default");
      }
      if (forcesTool && !rules.alwaysThinks && (parsed.thinking?.type === "enabled" || parsed.thinking?.type === "adaptive")) {
        change("thinking", parsed.thinking, { type: "disabled" }, "compatibility", "a forced tool choice can't be combined with thinking");
        parsed.thinking = { type: "disabled" };
      }

      // Anthropic requires temperature=1 when thinking is enabled/adaptive,
      // and on newer models always.
      const thinkingType = parsed.thinking?.type;
      if (
        (rules.adaptiveOnly || thinkingType === "enabled" || thinkingType === "adaptive") &&
        parsed.temperature !== undefined &&
        parsed.temperature !== 1
      ) {
        change("temperature", parsed.temperature, 1, "compatibility", rules.adaptiveOnly ? `${parsed.model} accepts only temperature 1` : "thinking requires temperature 1");
        parsed.temperature = 1;
      }

      if (typeof parsed.system === "string") {
        parsed.system = [{ type: "text", text: parsed.system }];
      }
      if (!parsed.system) parsed.system = [];
      if (opts.ensureClaudePrefix) ensureClaudePrefix(parsed.system);
      if (Array.isArray(parsed.messages)) {
        parsed.messages = stripAssistantPrefillForClaude(parsed.messages);
        const repaired = repairToolPairs(parsed.messages);
        if (repaired.messages !== parsed.messages) {
          parsed.messages = repaired.messages;
          historyRepairs = repaired.repairs;
          log("info", `[opencode-claude-bridge] repaired the conversation so the API accepts it: ${JSON.stringify(repaired.repairs)}`);
        }
      }
      // context_management and output_config.effort are only
      // supported by thinking-capable models. Sending them to
      // Haiku 4.5 produces a 400.
      if (supportsThinking) {
        // Clearing old thinking only means something while the model thinks.
        const thinks = parsed.thinking?.type === "enabled" || parsed.thinking?.type === "adaptive";
        if (!parsed.context_management && thinks) {
          parsed.context_management = {
            edits: [{ type: CLEAR_THINKING_TYPE, keep: "all" }],
          };
          change("context_management", undefined, parsed.context_management, "default");
        }
        if (!parsed.output_config) {
          parsed.output_config = { effort: DEFAULT_EFFORT };
          change("output_config.effort", undefined, DEFAULT_EFFORT, "default", "set ANTHROPIC_DEFAULT_EFFORT to change it");
        }
      }
      const beforeModelRules = JSON.stringify({ thinking: parsed.thinking, output_config: parsed.output_config });
      normalizeThinkingForModel(parsed);
      const afterModelRules = JSON.stringify({ thinking: parsed.thinking, output_config: parsed.output_config });
      if (afterModelRules !== beforeModelRules) {
        change("thinking/output_config", JSON.parse(beforeModelRules), JSON.parse(afterModelRules), "compatibility", `${parsed.model} rejects the settings sent`);
      }

      // Any other number is a choice (OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX, say) and stands.
      if (supportsThinking && parsed.stream === true && parsed.max_tokens === HOST_OUTPUT_CAP) {
        parsed.max_tokens = ADAPTIVE_MODEL_MAX_OUTPUT;
        change("max_tokens", HOST_OUTPUT_CAP, ADAPTIVE_MODEL_MAX_OUTPUT, "default", "OpenCode's fixed cap, which thinking alone can use up");
      }

      if (!parsed.metadata) parsed.metadata = {};
      if (!parsed.metadata.user_id) {
        ownsUserId = true;
        const userId = await userIdFor(accessToken);
        if (userId) parsed.metadata.user_id = userId;
      }

      // Compute dynamic fingerprint from the first user message
      // (matches Claude Code's per-request fingerprint behavior).
      let dynamicFingerprint: string | undefined;
      if (parsed.messages && Array.isArray(parsed.messages)) {
        const firstText = extractFirstUserMessageText(parsed.messages);
        if (firstText) {
          dynamicFingerprint = computeFingerprint(firstText);
        }
      }

      // Inject billing header as first system block (required for OAuth).
      const hasBilling = parsed.system.some(
        (s: { text?: string }) =>
          s.text?.startsWith("x-anthropic-billing-header:"),
      );
      const cachedClaudePromptCache = currentPromptCache();
      const cachedClaudeSystem = cachedClaudePromptCache?.system || null;
      let billingHeader = buildBillingHeader(sessionId, cachedClaudePromptCache, dynamicFingerprint);
      if (!hasBilling) {
        parsed.system.unshift({
          type: "text",
          text: billingHeader,
        });
      } else {
        billingHeader = parsed.system[0]?.text || billingHeader;
      }

      // A locally captured Claude Code system prompt leads; OpenCode's
      // own blocks (agent prompt, AGENTS.md) follow it, unchanged.
      if (cachedClaudeSystem) {
        warnIfCaptureStale(cachedClaudePromptCache!);
        const rewritten = rewriteSystemBlocksForModel(
          capturedBlocksToSend(cachedClaudeSystem),
          typeof parsed.model === "string" ? parsed.model : undefined,
        );
        parsed.system = mergeClaudeSystemPrompt(billingHeader, rewritten, parsed.system);
      } else if (parsed.system && Array.isArray(parsed.system)) {
        parsed.system = normalizeSystemBlocks(parsed.system);
      }

      // Keep OpenCode's default tool schemas for non-Claude targets.
      // Claude wire schemas are only useful for Anthropic-native
      // requests or Claude-family models on Anthropic-compatible
      // routers such as OpenRouter.
      if (opts.claudeTools) {
        if (shouldInjectClaudeTools({ model: parsed.model, requestUrl, tools: parsed.tools })) {
          inboundToolNameMap = getInboundToolNameMapForActiveOpenCodeTools(parsed.tools);
          declaredToolFields = getDeclaredFieldsForActiveOpenCodeTools(parsed.tools);
          parsed.tools = getClaudeToolsForActiveOpenCodeTools(parsed.tools);
          if (parsed.tool_choice?.type === "tool") {
            const wireName = mapOutboundToolName(parsed.tool_choice.name);
            if (wireName && inboundToolNameMap[wireName] === parsed.tool_choice.name) {
              parsed.tool_choice = { ...parsed.tool_choice, name: wireName };
            }
          }
        }
      }

      // Normalize message content blocks:
      // - Translate tool names (OpenCode → Claude Code)
      // - Translate tool_use input arguments (camelCase → snake_case)
      if (parsed.messages && Array.isArray(parsed.messages)) {
        for (const msg of parsed.messages) {
          if (!Array.isArray(msg.content)) continue;
          for (const block of msg.content) {
            if (opts.claudeTools && block.type === "tool_use" && block.name) {
              const wireName = mapOutboundToolName(block.name);
              if (!wireName || inboundToolNameMap[wireName] !== block.name) continue;
              block.name = wireName;
              // Only captured fallback schemas need Claude-shaped history.
              if (!declaredToolFields[wireName] && block.input && typeof block.input === "object") {
                block.input = translateArgsOpencodeToClaude(
                  block.name,
                  block.input as Record<string, unknown>,
                );
              }
            }
            // tool_result blocks reference tool names via tool_use_id,
            // no name translation needed here.
          }
        }
      }

      // Last, once tools, system and messages are what will be sent.
      settingChanges.push(...limitCacheBreakpoints(parsed));
      body = JSON.stringify(parsed);
    } catch (err) {
      ownsUserId = false;
      const reason = err instanceof Error ? err.message : String(err);
      notify("warning", `The bridge couldn't rewrite a request (${truncate(reason, 100)}), so it went out as OpenCode built it. Details are in OpenCode's log.`, {
        detail: `[opencode-claude-bridge] request rewrite failed; sending the body unmodified: ${reason}`,
        key: "rewrite-failed",
      });
    }
  }

  // ── URL: add ?beta=true ──
  let requestUrl: URL | null = null;
  try {
    requestUrl = new URL(
      typeof input === "string" ? input
        : input instanceof URL ? input.toString()
        : input.url,
    );
  } catch {}

  if (requestUrl?.pathname === "/messages") {
    requestUrl.pathname = "/v1/messages";
  }
  if (requestUrl?.pathname === "/v1/messages" && !requestUrl.searchParams.has("beta")) {
    requestUrl.searchParams.set("beta", "true");
  }
  const finalUrl = requestUrl?.toString()
    ?? (input instanceof Request ? input.url : String(input));

  const outHeaders: Record<string, string> = {};
  headers.forEach((v, k) => { outHeaders[k] = v; });
  return { finalUrl, outHeaders, body, ownsUserId, inboundToolNameMap, declaredToolFields, settingChanges, historyRepairs, hostSessionId };
}

export interface SettleInput {
  pool: RotationManager;
  toast: Toaster;
  response: Response;
  activeLabel: string;
  outHeaders: Record<string, string>;
  body: BodyInit | null | undefined;
  ownsUserId: boolean;
  send: (headers: Record<string, string>, body: BodyInit | null | undefined) => Promise<Response>;
  signal?: AbortSignal | null;
  sessionId: string;
  deviceId: string;
  /** When the response's request was sent; defaults to now. Resends update it. */
  sentAt?: number;
  /** Told about every retry, refresh and rotation, for the request trace. */
  onEvent?: (event: RequestEvent) => void;
}

/**
 * Pool failure handling for one request served by `activeLabel`: retry,
 * rotate or pass through, then record success. Returns the response to hand
 * downstream. Mutates `outHeaders` with the serving account's bearer.
 */
export async function settlePoolResponse(input: SettleInput): Promise<Response> {
  const { pool, toast, outHeaders, ownsUserId, signal, sessionId, deviceId } = input;
  const note = input.onEvent ?? (() => {});
  let { response, activeLabel, body } = input;
  // Send time of the latest attempt, so its success can't undo a penalty
  // recorded while it was in flight.
  let sentAt = input.sentAt ?? Date.now();
  const send: SettleInput["send"] = (headers, sendBody) => {
    sentAt = Date.now();
    return input.send(headers, sendBody);
  };
  // Pool-aware failure handling. This runs BEFORE response.body is
  // read below, which is the only point where rotation is safe: once
  // SSE streaming has begun, a second stream's message ids and
  // content-block indices cannot be spliced into the first.
  //
  // Only non-2xx bodies are consumed here (short JSON error
  // envelopes, never a live stream), and they are rebuilt verbatim
  // before being handed downstream.
  if (!response.ok) {
    const maxRotations = (await pool.listLabels()).length;
    let rotations = 0;
    let attempt = 0;
    // One wait budget across every retry and account: a pool where each
    // account says "retry in 60s" would otherwise hang the request for
    // minutes. Past it, the account cools down and rotation takes over.
    let waitedMs = 0;
    const tried = new Set<string>();
    const refreshed = new Set<string>();
    // 401/403 penalties wait until another account SUCCEEDS with the same
    // request: an identical failure blames the request, and a 429 or 5xx
    // from the next account says nothing about the first one.
    const unconfirmed: Array<{ label: string; decision: RotationDecision; signature: string }> = [];
    const confirmPenalties = async () => {
      for (const { label, decision } of unconfirmed.splice(0)) {
        await recordPoolState(`penalty for "${label}"`, () => pool.applyDecision(label, decision));
      }
    };
    const unconfirmedLabels = () => unconfirmed.map((u) => `"${u.label}"`).join(", ");

    for (;;) {
      const headers: Record<string, string> = {};
      response.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      const bodyText = await response.text();
      const rebuild = () => {
        // response.text() already decoded the body, so carrying the
        // original content-encoding/content-length would describe
        // bytes that no longer exist and corrupt the error downstream.
        const outbound = new Headers(response.headers);
        outbound.delete("content-encoding");
        outbound.delete("content-length");
        return new Response(bodyText, {
          status: response.status,
          statusText: response.statusText,
          headers: outbound,
        });
      };

      let decision = pool.classifyResponse({
        status: response.status,
        headers,
        bodyText,
        now: Date.now(),
        attempt,
        waitBudgetMs: MAX_RETRY_DELAY_MS - waitedMs,
      });

      if (decision.action === "PASS_THROUGH") {
        if (unconfirmed.length > 0) {
          log("info",
            `[claude-pool] no other account succeeded, so ${unconfirmedLabels()} ${unconfirmed.length === 1 ? "is" : "are"} not penalised`,
          );
        }
        return rebuild();
      }

      if (decision.action === "RETRY_SAME") {
        attempt += 1;
        waitedMs += decision.backoffMs ?? 1000;
        note({ kind: "retry", layer: "pool", account: activeLabel, status: response.status, delayMs: decision.backoffMs ?? 1000 });
        log("info",
          `[claude-pool] ${activeLabel}: ${decision.reason}; retrying in ${decision.backoffMs ?? 1000}ms`,
        );
        await abortableSleep(decision.backoffMs ?? 1000, signal);
        response = await send(outHeaders, body);
        if (response.ok) {
          await confirmPenalties();
          break;
        }
        continue;
      }

      // ROTATE_COOLDOWN / ROTATE_DISABLE
      // A 401 may mean only the access token was revoked while its
      // refresh token still works: refresh once through the pool's
      // locked, journaled path and resend before blaming the account.
      if (response.status === 401 && !refreshed.has(activeLabel)) {
        refreshed.add(activeLabel);
        const rejectedToken = outHeaders["authorization"]!.replace(/^Bearer /, "");
        let freshToken: string | null = null;
        try {
          freshToken = (await untilAborted(pool.refreshLabel(activeLabel, rejectedToken), signal)).access;
        } catch (err) {
          if (signal?.aborted) throw err;
          log("warn",
            `[claude-pool] ${activeLabel}: refresh after 401 failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          // The access token is refused but the login may be fine: a token
          // endpoint that is down must not disable it, which needs a new login.
          if (!refreshWasRejected(err)) {
            decision = {
              action: "ROTATE_COOLDOWN",
              until: Date.now() + TRANSIENT_REFRESH_COOLDOWN_MS,
              reason: "Access token rejected and its refresh failed for now",
              source: "status",
            };
          }
        }
        note({ kind: "credential", reason: "rejected", account: activeLabel, outcome: freshToken && freshToken !== rejectedToken ? "new-token" : "unchanged" });
        if (freshToken && freshToken !== rejectedToken) {
          log("info", `[claude-pool] ${activeLabel}: 401 from Anthropic; refreshed the token, retrying once`);
          outHeaders["authorization"] = `Bearer ${freshToken}`;
          response = await send(outHeaders, body);
          if (response.ok) {
            await confirmPenalties();
            break;
          }
          continue;
        }
      }
      const signature = failureSignature(response.status, bodyText);
      const repeated = unconfirmed.find((u) => u.signature === signature);
      if (repeated) {
        log("warn",
          `[claude-pool] "${repeated.label}" and "${activeLabel}" failed identically (HTTP ${response.status}); the request is at fault, not the accounts — passing the error through without penalising either`,
        );
        return rebuild();
      }
      tried.add(activeLabel);

      if (response.status === 401 || response.status === 403) {
        log("info",
          `[claude-pool] ${activeLabel}: ${decision.reason}; checking another account before penalising`,
        );
        unconfirmed.push({ label: activeLabel, decision, signature });
      } else {
        log("info",
          `[claude-pool] ${activeLabel}: ${decision.reason}; rotating account`,
        );
        const penalised = activeLabel;
        await recordPoolState(`penalty for "${penalised}"`, () => pool.applyDecision(penalised, decision));
      }

      rotations += 1;
      if (rotations > maxRotations) return rebuild();

      let next: Awaited<ReturnType<typeof pool.acquire>>;
      try {
        next = await untilAborted(pool.acquire(tried), signal);
      } catch (err) {
        if (!(err instanceof LockTimeoutError)) throw err;
        log("warn", `[claude-pool] ${err.message}; passing the current error through`);
        return rebuild();
      }
      if (next.kind === "exhausted" && unconfirmed.length > 0) {
        // Unconfirmed disables need manual repair; surface the real error.
        log("warn",
          `[claude-pool] no other account available to confirm ${unconfirmedLabels()} ${unconfirmed.length === 1 ? "is" : "are"} at fault; passing the error through without penalising`,
        );
        return rebuild();
      }
      if (next.kind === "exhausted") {
        const message = pool.describeExhaustion(next.info);
        log("warn", `[claude-pool] ${message}`);
        toast("warning", message, `exhausted:${next.info.earliestReset}`);
        return buildPoolExhaustedResponse(
          message,
          next.info.earliestReset,
          Date.now(),
        );
      }

      const why = unconfirmed.at(-1)?.label === activeLabel
        ? `HTTP ${response.status}, checking another account`
        : truncate(decision.reason, 60);
      toast("info", `Switched from "${activeLabel}" to "${next.label}" (${why})`);
      note({ kind: "rotate", from: activeLabel, to: next.label, status: response.status, action: decision.action });
      activeLabel = next.label;
      outHeaders["authorization"] = `Bearer ${next.accessToken}`;
      if (ownsUserId && typeof body === "string") {
        const rebound = JSON.parse(body);
        const userId = await buildUserId(next.accessToken, deviceId, sessionId);
        rebound.metadata ??= {};
        if (userId) rebound.metadata.user_id = userId;
        else delete rebound.metadata.user_id;
        body = JSON.stringify(rebound);
      }
      attempt = 0;
      log("info", `[claude-pool] now using account "${activeLabel}"`);
      response = await send(outHeaders, body);
      if (response.ok) {
        await confirmPenalties();
        break;
      }
    }
  }

  if (response.ok) {
    const served = activeLabel;
    await recordPoolState(`success for "${served}"`, () => pool.markSuccess(served, sentAt));
  }
  return response;
}

export interface StartedPool {
  pool: RotationManager;
  initiallyActive: boolean;
  /** Re-checks enrollment at most every POOL_RECHECK_MS. */
  currentPoolActive: () => Promise<boolean>;
}

/** Pool start-up shared by the V1 and V2 entrypoints. */
export async function startPool(client: PoolClient, toast: Toaster): Promise<StartedPool> {
  // Multi-account pool. Inactive until the user enrolls an account, in which
  // case every path below falls back to the original single-account behaviour.
  const pool: RotationManager = createPool(client, {
    onAccountDisabled: (label, reason) => {
      toast("error", `"${label}" disabled (${truncate(reason, 80)}); re-login, then claude-pool enroll`);
    },
  });
  let poolActive = false;
  try {
    poolActive = await pool.isActive();

    // Adopt a newly logged-in account, or repair a disabled one from a fresh
    // login. Only once the pool is already in use, so installing the plugin
    // never silently captures credentials from someone who has not opted in.
    if (poolActive && process.env.CLAUDE_POOL_AUTO_ENROLL !== "0") {
      const rotation = createRotationStateStore({ path: defaultStatePath(), lockPath: defaultLockPath() });
      const adopted = await autoEnrollIfNew({
        accounts: createAccountStore(createSecretBackend()),
        isDisabled: (label) => rotation.load().accounts[label]?.disabled === true,
        lock: (fn) => rotation.withLock(() => fn()),
      });
      if (adopted.status === "enrolled") {
        log("info",
          `[claude-pool] auto-enrolled "${adopted.label}" (${adopted.email}) from the Claude CLI`,
        );
        toast("success", `Added "${adopted.label}" (${adopted.email}) to the pool`);
      }
      if (adopted.status === "repaired") {
        await rotation.resetHealth(adopted.label!);
        log("info",
          `[claude-pool] re-enabled "${adopted.label}" (${adopted.email}) with the Claude CLI's new login`,
        );
        toast("success", `Re-enabled "${adopted.label}" (${adopted.email}) with the new login`);
      }
    }

    if (poolActive) {
      await pool.sync();
      const shared = await labelSharingClaudeCliLogin(createAccountStore(createSecretBackend()));
      if (shared) {
        log("warn", `[claude-pool] ${sharedLoginWarning(shared)}`);
        toast("warning", sharedLoginWarning(shared));
      }
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    notify("warning", `The account pool couldn't start (${truncate(reason, 80)}); the single login is used until it can.`, {
      detail: `[claude-pool] disabled (${reason})`,
    });
    poolActive = false;
  }

  // Enrolling the first account or removing the last must apply without a
  // restart, but listing the keychain on every request is too slow.
  let poolCheckedAt = Date.now();
  let poolCheckFailing = false;
  const currentPoolActive = async (): Promise<boolean> => {
    if (Date.now() - poolCheckedAt < POOL_RECHECK_MS) return poolActive;
    poolCheckedAt = Date.now();
    try {
      const active = await pool.isActive();
      if (active && !poolActive) await pool.sync();
      poolCheckFailing = false;
      if (active !== poolActive) {
        poolActive = active;
        const note = active
          ? "Accounts enrolled — rotating across the pool"
          : "No accounts enrolled — using the single OpenCode login";
        log("info", `[claude-pool] ${note}`);
        toast("info", note);
      }
    } catch (err) {
      // Keep the last known mode: a locked keychain must not flip it back and forth.
      if (!poolCheckFailing) {
        log("warn",
          `[claude-pool] could not re-check enrolled accounts; keeping pool ${poolActive ? "on" : "off"}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      poolCheckFailing = true;
    }
    return poolActive;
  };

  return { pool, initiallyActive: poolActive, currentPoolActive };
}

// ── Plugin ─────────────────────────────────────────────────────────

const OpenCodeClaudeBridge = async ({ client }: { client: PluginClient }) => {
  startNotices({ client, popup: createToaster(client, undefined, { title: "Claude bridge" }) });
  // Save ANTHROPIC_API_KEY so it can be restored if OAuth isn't active (API
  // key providers still work). A plugin re-created in this process sees the
  // placeholder an earlier loader exported, which is not the user's key.
  const envApiKey = process.env.ANTHROPIC_API_KEY;
  const savedApiKey = envApiKey === OAUTH_PLACEHOLDER ? undefined : envApiKey;
  const restoreEnvApiKey = () => {
    if (savedApiKey) process.env.ANTHROPIC_API_KEY = savedApiKey;
    else if (process.env.ANTHROPIC_API_KEY === OAUTH_PLACEHOLDER) delete process.env.ANTHROPIC_API_KEY;
  };
  // Set by the loader: requests on an API key go out as OpenCode sends them.
  let apiKeyActive = false;
  const sessionId = SESSION_ID || randomUUID();
  const deviceId = getStableDeviceId();

  const toast = createToaster(client, undefined, { whenVisible: whenSessionActive });
  if (once("build")) log(
    "info",
    BUILD_IDENTITY
      ? `[opencode-claude-bridge] build ${BUILD_IDENTITY.version} (commit ${BUILD_IDENTITY.commit}${BUILD_IDENTITY.dirty ? " with uncommitted changes" : ""}, source ${BUILD_IDENTITY.sourceSha256})`
      : "[opencode-claude-bridge] build identity unknown: no BUILD-INFO.json beside the plugin (built without `npm run build`?)",
  );

  const { pool, initiallyActive: poolActive, currentPoolActive } = await startPool(client, toast);

  // OpenCode's stored login, read afresh: the loader's getAuth once it runs,
  // auth.json before that.
  let readAuth: () => Promise<AuthType | undefined> = async () => readStoredAuth();
  const account = createSingleAccount({
    getAuth: () => readAuth(),
    save: (tokens) => storeAuth(client, tokens),
  });

  // Bootstrap auth at plugin init time — before OpenCode builds its provider
  // state — so the loader runs on startup and models appear immediately
  // without requiring a restart.
  //
  // With the pool active we seed from the pool rather than the Claude CLI
  // keychain: that keychain holds whichever account `claude login` last used,
  // so seeding from it would overwrite the active account on every startup and
  // silently undo rotation.
  //
  // A stored API key is left alone: seeding would replace it with OAuth tokens.
  try {
    if (!storedApiKey(readStoredAuth())) {
      if (poolActive) {
        await pool.acquire();
      } else {
        // Never over a login the bridge owns: only it can refresh that chain.
        await account.seedFromCli(readStoredAuth());
      }
    }
  } catch (err) {
    log("warn", `[opencode-claude-bridge] could not connect the Claude login at startup; the first request tries again: ${err instanceof Error ? err.message : String(err)}`);
  }

  return {
    event: async ({ event }: { event?: { type?: unknown } }) => {
      if (typeof event?.type === "string" && /^(session|message)\./.test(event.type)) markSessionActive();
    },

    "experimental.chat.system.transform": (
      input: { model?: { providerID: string } },
      output: { system: string[] },
    ) => {
      if (input.model?.providerID !== "anthropic" || apiKeyActive) return;
      if (output.system.some((s) => s.includes(CLAUDE_PREFIX))) return;
      if (output.system.length > 0) {
        output.system[0] = `${CLAUDE_PREFIX}\n\n${output.system[0]}`;
      } else {
        output.system.push(CLAUDE_PREFIX);
      }
    },

    auth: {
      provider: "anthropic",

      async loader(
        getAuth: () => Promise<AuthType>,
        provider: { models: Record<string, ProviderModel> },
      ) {
        // Always inject Claude models — runs before any auth check so models
        // appear in the selector even on a fresh install with no auth configured
        if (provider?.models !== undefined) {
          for (const [id, def] of Object.entries(ANTHROPIC_MODELS)) {
            if (!provider.models[id]) provider.models[id] = { ...def };
          }
        }

        let auth = await getAuth();
        readAuth = getAuth;

        // API key mode: OpenCode sends the key as x-api-key itself, so there is
        // no fetch wrapper and no OAuth rewrite. Checked before the bootstrap
        // below, which would replace the key with OAuth tokens.
        const apiKey = storedApiKey(auth);
        apiKeyActive = apiKey !== undefined;
        if (apiKey) {
          restoreEnvApiKey();
          return { apiKey };
        }

        // Auto-bootstrap if no OAuth tokens are stored. With the pool active
        // this seeds from the pool, not the Claude CLI keychain, for the same
        // anti-clobber reason as the init path above.
        if (auth.type !== "oauth") {
          try {
            if (await currentPoolActive()) {
              const acquired = await pool.acquire();
              if (acquired.kind === "ok") auth = await getAuth();
            } else if (await account.seedFromCli(undefined)) {
              auth = await getAuth();
            }
          } catch (err) {
            log("warn", `[opencode-claude-bridge] could not connect the Claude login: ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        if (auth.type !== "oauth") {
          // Not configured — restore env API key if present so SDK can use it
          restoreEnvApiKey();
          return {};
        }

        // OAuth active — set a placeholder so the SDK doesn't error on missing key.
        // Our fetch wrapper sets the real Authorization: Bearer header and removes x-api-key.
        process.env.ANTHROPIC_API_KEY = OAUTH_PLACEHOLDER;

        return {
          // OpenCode 1.4.0 now rejects Anthropic provider config when both an
          // apiKey and authToken are present. Keep the placeholder apiKey for
          // provider init, and let the fetch wrapper supply the real bearer token.
          async fetch(input: string | URL | Request, init?: RequestInit) {
            const auth = await getAuth();
            if (auth.type !== "oauth") {
              // Switched to an API key since the loader ran: the SDK still
              // sends the placeholder it was started with.
              const key = storedApiKey(auth);
              const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
              if (!key || headers.get("x-api-key") !== OAUTH_PLACEHOLDER) return fetch(input, init);
              headers.set("x-api-key", key);
              return fetch(input, { ...init, headers });
            }
            const target = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            if (!isTrustedDestination(target)) return untrustedDestinationResponse(target);
            const startedAt = Date.now();
            const events: RequestEvent[] = [];
            let sends = 0;

            let accessToken = auth.access || null;
            // Label of the pool account serving this request, so a later
            // rate-limit response can be attributed to the right account.
            let activeLabel: string | null = null;
            const usePool = await currentPoolActive();

            const method = init?.method ?? (input instanceof Request ? input.method : "POST");
            const signal = init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
            // Expiry of the token this request holds, for the 429 path below.
            let expires = auth.expires ?? 0;

            if (usePool) {
              let acquired: Awaited<ReturnType<typeof pool.acquire>>;
              try {
                // A refresh it starts finishes even if this request is cancelled.
                acquired = await untilAborted(pool.acquire(), signal);
              } catch (err) {
                if (!(err instanceof LockTimeoutError)) throw err;
                log("warn", `[claude-pool] ${err.message}`);
                return buildPoolBusyResponse();
              }
              if (acquired.kind === "exhausted") {
                const message = pool.describeExhaustion(acquired.info);
                log("warn", `[claude-pool] ${message}`);
                toast("warning", message, `exhausted:${acquired.info.earliestReset}`);
                return buildPoolExhaustedResponse(
                  message,
                  acquired.info.earliestReset,
                  Date.now(),
                );
              }
              activeLabel = acquired.label;
              accessToken = acquired.accessToken;
            } else {
              try {
                const tokens = await account.tokens(auth, { signal });
                if (tokens.access !== accessToken) events.push({ kind: "credential", reason: "expiry", outcome: "new-token" });
                accessToken = tokens.access;
                expires = tokens.expires;
              } catch (err) {
                if (signal?.aborted) throw err;
                events.push({ kind: "credential", reason: "expiry", outcome: "failed" });
                traceRequest({ entry: "v1", target, body: undefined, prepared: null, status: 0, startedAt, account: { kind: "single" }, events, sends });
                return credentialFailureResponse(err);
              }
            }

            if (!accessToken) {
              return buildAuthFailureResponse("No usable OAuth access token is available.");
            }

            const prepared = await prepareRequest(input, init, accessToken, {
              sessionId, deviceId, claudeTools: true, ensureClaudePrefix: false,
            });
            const { finalUrl, outHeaders, inboundToolNameMap, declaredToolFields } = prepared;
            let { body } = prepared;

            // Send time of the latest attempt, so its success can't undo a
            // penalty recorded while it was in flight.
            let sentAt = 0;
            const doFetch = () => {
              sentAt = Date.now();
              sends += 1;
              return fetchUpstream(finalUrl, {
                method,
                body,
                headers: outHeaders,
                signal,
              });
            };

            let response = await doFetch();

            if (usePool && activeLabel) {
              response = await settlePoolResponse({
                pool, toast, response, activeLabel, outHeaders, body,
                ownsUserId: prepared.ownsUserId,
                send: (headers, sendBody) => {
                  sends += 1;
                  return fetchUpstream(finalUrl, { method, body: sendBody, headers, signal });
                },
                signal, sessionId, deviceId, sentAt,
                onEvent: (event) => {
                  events.push(event);
                  if (event.kind === "rotate") activeLabel = event.to;
                },
              });
            }

            if (!usePool && response.status === 401) {
              log("info", "[opencode-claude-bridge] 401 from Anthropic; getting a fresh token and retrying once");
              let freshToken: string;
              try {
                const tokens = await account.tokens(auth, { rejected: accessToken, signal });
                freshToken = tokens.access;
                expires = tokens.expires;
              } catch (err) {
                await response.body?.cancel();
                if (signal?.aborted) throw err;
                events.push({ kind: "credential", reason: "rejected", outcome: "failed" });
                traceRequest({ entry: "v1", target: finalUrl, body, prepared, status: 401, startedAt, account: { kind: "single", owner: account.ownerOf(auth.refresh) }, events, sends });
                return credentialFailureResponse(err);
              }
              events.push({ kind: "credential", reason: "rejected", outcome: freshToken !== accessToken ? "new-token" : "unchanged" });
              if (freshToken !== accessToken) {
                await response.body?.cancel();
                outHeaders["authorization"] = `Bearer ${freshToken}`;
                if (prepared.ownsUserId && typeof body === "string") {
                  const rebound = JSON.parse(body);
                  const userId = await buildUserId(freshToken, deviceId, sessionId);
                  if (userId) rebound.metadata.user_id = userId;
                  else delete rebound.metadata.user_id;
                  body = JSON.stringify(rebound);
                }
                response = await doFetch();
              }
            }

            // Single-account path: retry 429 (rate limited) and 529 (overloaded)
            // as long as Retry-After asks. A longer wait is handed back at once,
            // so a 429 resetting in hours neither blocks the request nor spends
            // a single-use refresh token for nothing.
            // One wait budget for every in-place retry, as the pool has: the
            // host retries what comes back, so waits here multiply with its own.
            let waitedMs = 0;
            for (
              let retry = 0;
              !usePool && retry < MAX_RESPONSE_RETRIES && RETRYABLE_STATUSES.has(response.status);
              retry++
            ) {
              const delayMs = getResponseRetryDelayMs(response.headers, retry);
              if (delayMs === null || waitedMs + delayMs > MAX_RETRY_DELAY_MS) break;
              waitedMs += delayMs;
              events.push({ kind: "retry", layer: "single", status: response.status, delayMs });
              const attempt = `attempt ${retry + 1}/${MAX_RESPONSE_RETRIES}`;
              if (response.status === 429) {
                log("info", `[opencode-claude-bridge] 429 rate limited (${attempt}), retrying in ${Math.ceil(delayMs / 1000)}s`);
                // Only a token about to expire is refreshed: each refresh spends
                // the single-use refresh token.
                if (expires < Date.now() + 60_000) {
                  let freshToken: string;
                  try {
                    const tokens = await account.tokens(auth, { signal });
                    freshToken = tokens.access;
                    expires = tokens.expires;
                  } catch (err) {
                    // The caller stopped waiting: the request ends, not the
                    // refresh, which still lands in the store.
                    if (signal?.aborted) {
                      await response.body?.cancel().catch(() => {});
                      throw err;
                    }
                    const detail = err instanceof Error ? err.message : String(err);
                    log("warn", `[opencode-claude-bridge] no fresh token after 429, returning it: ${detail}`);
                    events.push({ kind: "credential", reason: "rate-limited", outcome: "failed" });
                    break;
                  }
                  events.push({ kind: "credential", reason: "rate-limited", outcome: freshToken !== outHeaders["authorization"]?.slice(7) ? "new-token" : "unchanged" });
                  outHeaders["authorization"] = `Bearer ${freshToken}`;
                }
              } else {
                log("info", `[opencode-claude-bridge] ${response.status} overloaded (${attempt}), retrying in ${Math.ceil(delayMs / 1000)}s`);
              }
              await response.body?.cancel();
              await abortableSleep(delayMs, signal);
              response = await doFetch();
            }

            traceRequest({
              entry: "v1", target: finalUrl, body, prepared, status: response.status, startedAt, events, sends,
              account: usePool ? { kind: "pool", label: activeLabel } : { kind: "single", owner: account.ownerOf(auth.refresh) },
            });

            // ── Map Claude-style tool names and arguments back to OpenCode ──
            if (!response.body || !response.ok) return response;

            const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
            const streamDeps = {
              inboundToolNameMap,
              translateToolArgs: (json: string, name: string) => ownEntry(inboundToolNameMap, name)
                ? translateToolArgsJsonString(json, name, declaredToolFields[name]) : json,
              debug: (msg: string) => log("debug", `[opencode-claude-bridge] stream: ${msg}`),
              warn: (msg: string) => log("warn", `[opencode-claude-bridge] stream: ${msg}`),
            };
            // Only what the bridge understands is rewritten: a JSON message as a
            // whole, an event stream event by event. Any other body is
            // returned untouched, byte for byte.
            if (contentType === "application/json") return await translateJsonResponse(response, streamDeps);
            if (contentType !== "text/event-stream") return response;

            // Tool_use arguments are buffered and translated whole at
            // content_block_stop, since fragments split mid-key (e.g. "file_" +
            // "path"). See src/stream.ts.
            return new Response(
              translateSseStream(response.body, streamDeps),
              { status: response.status, statusText: response.statusText, headers: response.headers },
            );
          },
        };
      },

      methods: [
        {
          label: "Claude Pro / Max (OAuth)",
          type: "oauth" as const,
          // A browser sign-in mints a token chain of OpenCode's own, which
          // only the bridge refreshes. Copying Claude Code's login instead
          // would leave two refreshers on one chain; that is the next method.
          authorize: async () => {
            // Start a local HTTP server to capture the OAuth redirect.
            // This gives us an ephemeral port so the redirect_uri is
            // http://localhost:{port}/callback — matching Claude Code's flow.
            let callbackServer: Awaited<ReturnType<typeof startOAuthCallbackServer>> | null = null;
            try {
              callbackServer = await startOAuthCallbackServer();
            } catch (err) {
              log("warn", `[opencode-oauth] Failed to start callback server: ${err}`);
            }

            if (callbackServer) {
              const { url, manualUrl, verifier, port, state } = callbackServer;
              const redirectUri = `http://localhost:${port}/callback`;

              // Best-effort browser open
              openBrowser(url);

              // Race: localhost callback vs manual code paste.
              // If the browser redirects to localhost, the callback server
              // captures the code automatically. Otherwise, the user can
              // paste the code from the manual-flow URL.
              //
              // We set up the automatic flow listener in the background.
              // If the user pastes a code first, that wins.
              let autoCode: string | null = null;
              callbackServer.waitForCode().then((code) => {
                autoCode = code;
              }).catch(() => {});

              return {
                url,
                instructions: `Opening browser for OAuth...\n\nIf the browser redirected back successfully, just press Enter.\nOtherwise, open this URL and paste the code:\n${manualUrl}`,
                method: "code" as const,
                callback: async (manualInput: string) => {
                  try {
                    // Brief pause to let the auto-flow resolve if it just arrived
                    if (!autoCode && !manualInput?.trim()) {
                      await new Promise((r) => setTimeout(r, 500));
                    }

                    if (autoCode) {
                      // Auto-flow captured the code via localhost redirect
                      const tokens = await exchangeCodeForTokens(autoCode, verifier, redirectUri);
                      await account.recordLogin(tokens, "bridge");
                      callbackServer?.close();
                      return { type: "success" as const, ...tokens };
                    }

                    const pastedState = parsePastedState(manualInput);
                    if (pastedState !== null && pastedState !== state) {
                      notify("error", "Claude sign-in failed: the pasted code is from a different sign-in attempt. Start the sign-in again and paste the code it gives you.", { detail: "[opencode-oauth] Pasted code belongs to a different login attempt (state mismatch)", now: true });
                      callbackServer?.close();
                      return { type: "failed" as const };
                    }
                    const code = parseAuthCode(manualInput);
                    if (!code) {
                      notify("error", "Claude sign-in failed: no authorization code was received. Start the sign-in again.", { detail: "[opencode-oauth] No authorization code received", now: true });
                      callbackServer?.close();
                      return { type: "failed" as const };
                    }

                    // Manual flow — redirect_uri defaults to MANUAL_REDIRECT_URL
                    const tokens = await exchangeCodeForTokens(code, verifier);
                    await account.recordLogin(tokens, "bridge");
                    callbackServer?.close();
                    return { type: "success" as const, ...tokens };
                  } catch (err) {
                    notify("error", `Claude sign-in failed: ${truncate(err instanceof Error ? err.message : String(err), 120)}. Start the sign-in again.`, { detail: `[opencode-oauth] Token exchange failed: ${err}`, now: true });
                    callbackServer?.close();
                    return { type: "failed" as const };
                  }
                },
              };
            }

            // Fallback: no callback server — use manual redirect URL flow only.
            // This is the path for environments where we can't bind localhost.
            const { url, verifier, state } = createAuthorizationRequest();

            openBrowser(url);

            return {
              url,
              instructions: `Opening browser for OAuth...\n\nAfter authorizing, you'll see a code — paste it below:\n${url}`,
              method: "code" as const,
              callback: async (code: string) => {
                try {
                  const pastedState = parsePastedState(code);
                  if (pastedState !== null && pastedState !== state) {
                    notify("error", "Claude sign-in failed: the pasted code is from a different sign-in attempt. Start the sign-in again and paste the code it gives you.", { detail: "[opencode-oauth] Pasted code belongs to a different login attempt (state mismatch)", now: true });
                    return { type: "failed" as const };
                  }
                  // redirect_uri defaults to MANUAL_REDIRECT_URL in exchangeCodeForTokens
                  const tokens = await exchangeCodeForTokens(parseAuthCode(code), verifier);
                  await account.recordLogin(tokens, "bridge");
                  return { type: "success" as const, ...tokens };
                } catch (err) {
                  notify("error", `Claude sign-in failed: ${truncate(err instanceof Error ? err.message : String(err), 120)}. Start the sign-in again.`, { detail: `[opencode-oauth] Token exchange failed: ${err}`, now: true });
                  return { type: "failed" as const };
                }
              },
            };
          },
        },
        {
          // Claude Code keeps refreshing this login; OpenCode only reads it.
          label: "Claude Code login (read-only)",
          type: "oauth" as const,
          authorize: async () => {
            const tokens = getClaudeTokens();
            if (!tokens) {
              return {
                instructions: "Claude Code has no valid login on this machine. Run `claude` (or `claude login`), then choose this method again.",
                method: "code" as const,
                callback: async () => ({ type: "failed" as const }),
              };
            }
            await account.recordLogin(tokens, "claude-cli");
            return {
              instructions: "Using Claude Code's login. OpenCode never refreshes it: when it expires, run `claude` once. Press Esc, then restart OpenCode if Anthropic models aren't visible",
              method: "code" as const,
              callback: async () => ({ type: "success" as const, ...tokens }),
            };
          },
        },
        {
          // OpenCode prompts for the key itself (CLI and TUI) and stores it as
          // an `api` credential, which the loader hands back untouched.
          label: "Claude API Key",
          type: "api" as const,
        },
      ],
    },
  };
};

/**
 * opencode plugin module.
 *
 * The `{ id, server }` shape is what opencode's plugin loader looks for. A bare
 * function default export makes it fall back to its legacy path, which treats
 * every named export of this module as a plugin factory and invokes it with
 * `(input, options)` — crashing on the helpers exported here for tests.
 */
export default {
  id: PLUGIN_ID,
  server: OpenCodeClaudeBridge,
};
