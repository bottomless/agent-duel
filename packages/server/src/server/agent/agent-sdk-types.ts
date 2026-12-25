import type { ArenaSessionActivity } from "@getpaseo/protocol/arena/activity";
import type { ArenaEnvironmentTrim } from "@getpaseo/protocol/arena/rpc-schemas";
import type { ArenaStreamFrame, ArenaStreamTarget } from "@getpaseo/protocol/arena/stream";
import type {
  AgentOptionControl,
  AgentOptionSelectControl,
  AgentOptionToggleControl,
  AgentProviderNotice,
  AgentTaskItem,
  JsonValue,
  ProviderOptions,
  ToolPolicy,
} from "@getpaseo/protocol/agent-types";
import type { AgentMessage } from "@getpaseo/protocol/agent-message";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import type {
  ArenaResolveStopOptions,
  ArenaRetryMode,
  ArenaReviewAnswer,
  ArenaComparisonDiff,
  ArenaComparisonFileDiff,
  ArenaReviewEvent,
  ArenaReviewIngestResult,
  ArenaSnapshot,
  ArenaVote,
  ArenaVoteContext,
} from "@getpaseo/protocol/arena/rpc-schemas";
import type { ArenaPromptAttachment } from "../arena/prompt-attachments.js";
import type { PaseoToolCatalog } from "./tools/types.js";

export type {
  AgentOptionControl,
  AgentOptionSelectControl,
  AgentOptionToggleControl,
  AgentProviderNotice,
  AgentTaskItem,
};

export type AgentProvider = string;

export interface AgentMetadata {
  [key: string]: unknown;
}

/**
 * Stdio-based MCP server (spawns a subprocess).
 */
export interface McpStdioServerConfig {
  type: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /**
   * When true, all tools from this server are always included in the prompt
   * and never deferred behind tool search. Honored by the Claude provider.
   */
  alwaysLoad?: boolean;
}

/**
 * HTTP-based MCP server.
 */
export interface McpHttpServerConfig {
  type: "http";
  url: string;
  headers?: Record<string, string>;
  /**
   * When true, all tools from this server are always included in the prompt
   * and never deferred behind tool search. Honored by the Claude provider.
   */
  alwaysLoad?: boolean;
}

/**
 * SSE-based MCP server (Server-Sent Events over HTTP).
 */
export interface McpSseServerConfig {
  type: "sse";
  url: string;
  headers?: Record<string, string>;
  /**
   * When true, all tools from this server are always included in the prompt
   * and never deferred behind tool search. Honored by the Claude provider.
   */
  alwaysLoad?: boolean;
}

/**
 * Canonical MCP server configuration.
 * Discriminated union by `type` field.
 * Each provider normalizes this to their expected format.
 */
export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig | McpSseServerConfig;

export interface AgentMode {
  id: string;
  label: string;
  description?: string;
  icon?: string;
  colorTier?: string;
  isUnattended?: boolean;
}

export type ProviderStatus = "ready" | "loading" | "error" | "unavailable";

export interface AgentModelDefinition {
  provider: AgentProvider;
  id: string;
  aliases?: string[];
  isSelectable?: boolean;
  label: string;
  description?: string;
  isDefault?: boolean;
  metadata?: AgentMetadata;
  contextWindowMaxTokens?: number;
  thinkingOptions?: AgentSelectOption[];
  defaultThinkingOptionId?: string;
}

export interface AgentSelectOption {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
  metadata?: AgentMetadata;
}

export function normalizeAgentModelDefinition(model: AgentModelDefinition): AgentModelDefinition {
  const defaultThinkingOptionId =
    model.defaultThinkingOptionId ?? model.thinkingOptions?.find((option) => option.isDefault)?.id;
  if (!defaultThinkingOptionId || defaultThinkingOptionId === model.defaultThinkingOptionId) {
    return model;
  }
  return { ...model, defaultThinkingOptionId };
}

export function filterSelectableAgentModels(
  models: AgentModelDefinition[] | undefined,
): AgentModelDefinition[] {
  return models?.filter((model) => model.isSelectable !== false) ?? [];
}

export interface ProviderSnapshotEntry {
  provider: AgentProvider;
  status: ProviderStatus;
  enabled: boolean;
  source?: "builtin" | "custom";
  error?: string;
  models?: AgentModelDefinition[];
  modes?: AgentMode[];
  fetchedAt?: string;
  label?: string;
  description?: string;
  iconSvg?: string;
  defaultModeId?: string | null;
}

export interface AgentCreateConfigParent {
  provider: AgentProvider;
  modeId: string | null;
  isUnattended: boolean;
}

export interface ResolveAgentCreateConfigInput {
  provider: AgentProvider;
  requestedMode: string | undefined;
  providerOptions: ProviderOptions | undefined;
  parent: AgentCreateConfigParent | null;
  unattended: boolean;
  availableModes: AgentMode[] | undefined;
}

export interface ResolveAgentCreateConfigResult {
  modeId: string | undefined;
  providerOptions: ProviderOptions | undefined;
}

export interface AgentCreateConfigUnattendedInput {
  modeId: string | null;
  config: AgentSessionConfig;
  controls?: AgentOptionControl[];
  availableModes: AgentMode[];
}

export interface AgentCapabilityFlags {
  [capability: string]: boolean | undefined;
  supportsStreaming: boolean;
  supportsSessionPersistence: boolean;
  supportsSessionListing?: boolean;
  supportsDynamicModes: boolean;
  supportsMcpServers: boolean;
  supportsNativePaseoTools?: boolean;
  supportsReasoningStream: boolean;
  supportsToolInvocations: boolean;
  supportsRewindConversation?: boolean;
  supportsRewindFiles?: boolean;
  supportsRewindBoth?: boolean;
}

export interface AgentPersistenceHandle {
  provider: AgentProvider;
  sessionId: string;
  /** Provider specific handle (Codex thread id, Claude resume token, etc). */
  nativeHandle?: string;
  metadata?: AgentMetadata;
}

export type AgentPromptContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | AgentAttachment;

export type AgentPromptInput = string | AgentPromptContentBlock[];

export interface AgentRunOptions {
  outputSchema?: unknown;
  resumeFrom?: AgentPersistenceHandle;
  maxThinkingTokens?: number;
  clientMessageId?: string;
}

export interface AgentSteerOptions extends AgentRunOptions {
  /** Deny permissions that block this steer. An accepted steer must honor this contract. */
  clearPendingPermissions?: boolean;
}

// providerMessageId names the steered message in the provider's own history, when the provider
// mints one. Rewinding to the message needs it.
export type SteerResult =
  | { status: "accepted"; providerMessageId?: string }
  | { status: "unavailable" };

export interface SteerActiveTurnOptions extends AgentSteerOptions {
  expectedTurnId: string;
}

export interface AgentUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalCostUsd?: number;
  contextWindowMaxTokens?: number;
  contextWindowUsedTokens?: number;
}

export const TOOL_CALL_ICON_NAMES = [
  "wrench",
  "square_terminal",
  "eye",
  "pencil",
  "search",
  "bot",
  "sparkles",
  "brain",
  "mic_vocal",
] as const;

export type ToolCallIconName = (typeof TOOL_CALL_ICON_NAMES)[number];

export type ToolCallDetail =
  | {
      type: "shell";
      command: string;
      cwd?: string;
      output?: string;
      exitCode?: number | null;
    }
  | {
      type: "read";
      filePath: string;
      content?: string;
      offset?: number;
      limit?: number;
    }
  | {
      type: "edit";
      filePath: string;
      oldString?: string;
      newString?: string;
      unifiedDiff?: string;
    }
  | {
      type: "write";
      filePath: string;
      content?: string;
    }
  | {
      type: "search";
      query: string;
      toolName?: "search" | "grep" | "glob" | "web_search";
      content?: string;
      filePaths?: string[];
      webResults?: Array<{
        title: string;
        url: string;
      }>;
      annotations?: string[];
      numFiles?: number;
      numMatches?: number;
      durationMs?: number;
      durationSeconds?: number;
      truncated?: boolean;
      mode?: "content" | "files_with_matches" | "count";
    }
  | {
      type: "fetch";
      url: string;
      prompt?: string;
      result?: string;
      code?: number;
      codeText?: string;
      bytes?: number;
      durationMs?: number;
    }
  | {
      type: "worktree_setup";
      worktreePath: string;
      branchName: string;
      log: string;
      commands: Array<{
        index: number;
        command: string;
        cwd: string;
        log: string;
        status: "running" | "completed" | "failed";
        exitCode: number | null;
        durationMs?: number;
      }>;
      truncated?: boolean;
    }
  | {
      type: "sub_agent";
      subAgentType?: string;
      description?: string;
      childSessionId?: string;
      // COMPAT(subagent-log): added in v0.14.1, remove after 2027-04-30. Apps before v0.14.1
      // require `log`; every producer sends it empty and carries the same tag. Optional here because
      // protocol timeline items, where `log` is optional, flow into this type.
      log?: string;
      actions?: Array<{
        index: number;
        toolName: string;
        summary?: string;
      }>;
    }
  | {
      type: "plain_text";
      label?: string;
      text?: string;
      icon?: ToolCallIconName;
    }
  | {
      type: "plan";
      text: string;
    }
  | {
      type: "unknown";
      input: unknown;
      output: unknown;
    };

interface ToolCallBase {
  [key: string]: unknown;
  type: "tool_call";
  callId: string;
  name: string;
  detail: ToolCallDetail;
  metadata?: Record<string, unknown>;
  /** Set when the row is a delivered agent message rather than a provider tool call. */
  agentMessage?: AgentMessage;
}

type ToolCallRunningTimelineItem = ToolCallBase & {
  status: "running";
  error: null;
};

type ToolCallCompletedTimelineItem = ToolCallBase & {
  status: "completed";
  error: null;
};

type ToolCallFailedTimelineItem = ToolCallBase & {
  status: "failed";
  error: unknown;
};

type ToolCallCanceledTimelineItem = ToolCallBase & {
  status: "canceled";
  error: null;
};

export type ToolCallTimelineItem =
  | ToolCallRunningTimelineItem
  | ToolCallCompletedTimelineItem
  | ToolCallFailedTimelineItem
  | ToolCallCanceledTimelineItem;

export interface CompactionTimelineItem {
  [key: string]: unknown;
  type: "compaction";
  status: "loading" | "completed";
  trigger?: "auto" | "manual";
  preTokens?: number;
}

export interface PluginTimelineItem {
  type: "plugin";
  id: string;
  pluginId: string;
  kind: string;
  version: number;
  data: JsonValue;
}

export type AgentTimelineItem =
  | {
      type: "user_message";
      text: string;
      messageId?: string;
      clientMessageId?: string;
      images?: Array<{ mimeType: string; data: string }>;
      /** What a history page sends in place of `images`; see `withHistoryImageRefs`. */
      imageRefs?: Array<{
        agentId: string;
        messageId: string;
        index: number;
        mimeType: string;
        byteSize: number;
      }>;
      labeledAttachments?: Array<{
        label: string;
        kind?: "file" | "text";
        /** Where an uploaded file is, so a rewound message can send it again. */
        upload?: { id: string; path: string; mimeType: string; size: number };
        /** The text any other attachment sent the agent, for the same reason. */
        text?: string;
      }>;
    }
  | { type: "assistant_message"; text: string; messageId?: string }
  | { type: "reasoning"; text: string }
  | ToolCallTimelineItem
  | { type: "todo"; items: AgentTaskItem[] }
  | { type: "error"; message: string }
  | {
      type: "notification";
      level: "info" | "warning" | "error";
      message: string;
    }
  | CompactionTimelineItem
  | PluginTimelineItem;

export type AgentStreamEvent =
  | { type: "thread_started"; sessionId: string; provider: AgentProvider }
  | { type: "turn_started"; provider: AgentProvider; turnId?: string }
  | {
      type: "turn_completed";
      provider: AgentProvider;
      usage?: AgentUsage;
      turnId?: string;
    }
  | {
      type: "usage_updated";
      provider: AgentProvider;
      usage: AgentUsage;
      turnId?: string;
    }
  | {
      type: "mode_changed";
      provider: AgentProvider;
      currentModeId: string | null;
      availableModes: AgentMode[];
    }
  | {
      type: "model_changed";
      provider: AgentProvider;
      runtimeInfo: AgentRuntimeInfo;
    }
  | {
      type: "thinking_option_changed";
      provider: AgentProvider;
      thinkingOptionId: string | null;
    }
  /**
   * The provider changed options on its own: after `createSession`/`resumeSession` or
   * `applyOptions` it ended up different from what it was given, or later it changed a setting
   * itself. The daemon stores the patch and forwards it; it does not undo it. `null` removes the
   * agent's own value. Only for changes that happen on the provider's own initiative: the result
   * of opening goes in `openOptionsPatch` and the result of `applyOptions` is its return value.
   */
  | { type: "options_changed"; provider: AgentProvider; patch: Record<string, unknown> }
  | {
      type: "turn_failed";
      provider: AgentProvider;
      error: string;
      code?: string;
      diagnostic?: string;
      turnId?: string;
    }
  | {
      type: "turn_canceled";
      provider: AgentProvider;
      reason: string;
      turnId?: string;
    }
  | {
      type: "timeline";
      item: AgentTimelineItem;
      provider: AgentProvider;
      turnId?: string;
      timestamp?: string;
    }
  | {
      type: "permission_requested";
      provider: AgentProvider;
      request: AgentPermissionRequest;
      turnId?: string;
    }
  | {
      type: "permission_resolved";
      provider: AgentProvider;
      requestId: string;
      resolution: AgentPermissionResponse;
      turnId?: string;
    }
  | {
      type: "attention_required";
      provider: AgentProvider;
      reason: "finished" | "error" | "permission";
      timestamp: string;
    }
  | {
      type: "provider_subagent";
      provider: AgentProvider;
      event: import("./provider-subagents/store.js").ProviderSubagentInputEvent;
    }
  | {
      /** Full replacement of the agent's live background work (shells, monitors…). */
      type: "background_work";
      provider: AgentProvider;
      items: import("./background-work/index.js").AgentBackgroundWorkInput[] | null;
    };

export function getAgentStreamEventTurnId(event: AgentStreamEvent): string | undefined {
  return "turnId" in event ? event.turnId : undefined;
}

export type AgentPermissionRequestKind = "tool" | "plan" | "question" | "mode" | "other";

export type AgentPermissionUpdate = AgentMetadata;

export interface AgentPermissionAction {
  id: string;
  label: string;
  behavior: "allow" | "deny";
  variant?: "primary" | "secondary" | "danger";
  intent?: "implement" | "implement_resume" | "dismiss";
}

export interface AgentPermissionRequest {
  id: string;
  provider: AgentProvider;
  name: string;
  kind: AgentPermissionRequestKind;
  title?: string;
  description?: string;
  input?: AgentMetadata;
  detail?: ToolCallDetail;
  suggestions?: AgentPermissionUpdate[];
  actions?: AgentPermissionAction[];
  metadata?: AgentMetadata;
}

export type AgentPermissionResponse =
  | {
      behavior: "allow";
      selectedActionId?: string;
      updatedInput?: AgentMetadata;
      updatedPermissions?: AgentPermissionUpdate[];
    }
  | {
      behavior: "deny";
      selectedActionId?: string;
      message?: string;
      interrupt?: boolean;
    };

export interface AgentRunResult {
  sessionId: string;
  finalText: string;
  usage?: AgentUsage;
  timeline: AgentTimelineItem[];
  canceled?: boolean;
}

export interface AgentRuntimeInfo {
  provider: AgentProvider;
  sessionId: string | null;
  model?: string | null;
  thinkingOptionId?: string | null;
  modeId?: string | null;
  extra?: AgentMetadata;
}

export type AgentSlashCommandKind = "command" | "skill";

/**
 * Represents a slash command available in an agent session.
 * Commands are executed by sending them as prompts with / prefix.
 */
export interface AgentSlashCommand {
  name: string;
  description: string;
  argumentHint: string;
  kind?: AgentSlashCommandKind;
}

export interface ListImportableSessionsOptions {
  providerOptions?: ProviderOptions;
  limit?: number;
  /** Optional case-insensitive descriptor search text. */
  query?: string;
  /**
   * Maximum number of cheap persisted-session candidates to inspect before
   * applying the result limit. Providers must cap this at 500.
   */
  scanLimit?: number;
  /**
   * Optional cwd hint. Providers that can cheaply pre-filter importable
   * sessions by working directory should do so before doing expensive work.
   */
  cwd?: string;
}

export interface ImportableProviderSession {
  providerHandleId: string;
  cwd: string;
  title: string | null;
  firstPromptPreview: string | null;
  lastPromptPreview: string | null;
  lastActivityAt: Date;
}

export interface ImportProviderSessionInput {
  providerHandleId: string;
  cwd: string;
}

export interface ImportProviderSessionContext {
  config: AgentSessionConfig;
  storedConfig: AgentSessionConfig;
  launchContext?: AgentLaunchContext;
}

export interface ImportedTimelineEntry {
  item: AgentTimelineItem;
  timestamp?: string;
}

export interface ImportedProviderSession {
  session: AgentSession;
  config: AgentSessionConfig;
  persistence: AgentPersistenceHandle;
  timeline: ImportedTimelineEntry[];
  providerSubagentEvents?: Extract<AgentStreamEvent, { type: "provider_subagent" }>[];
}

export interface AgentSessionConfig {
  provider: AgentProvider;
  cwd: string;
  /**
   * Provider-agnostic system/developer instruction string.
   * Mapped by each provider to its native instruction field.
   */
  systemPrompt?: string;
  /**
   * Daemon-level instructions appended at runtime. This is deliberately not
   * persisted into agent config so daemon setting changes apply cleanly.
   */
  daemonAppendSystemPrompt?: string;
  modeId?: string;
  model?: string;
  thinkingOptionId?: string;
  title?: string | null;
  providerOptions?: ProviderOptions;
  toolPolicy?: ToolPolicy;
  mcpServers?: Record<string, McpServerConfig>;
  /**
   * Internal agents are hidden from listings and don't trigger notifications.
   * They are used for ephemeral system tasks like commit/PR generation.
   */
  internal?: boolean;
}

export interface AgentLaunchContext {
  /** Launch-only plugin MCP servers and their owners; never persisted. */
  mcpServers?: Record<string, McpServerConfig>;
  mcpServerOwners?: Record<string, string>;
  agentId?: string;
  env?: Record<string, string>;
  /**
   * Runtime-only internal Paseo tools. This must never be persisted into
   * AgentSessionConfig; providers may adapt it to their native tool surface.
   */
  paseoTools?: PaseoToolCatalog;
}

export interface AgentCreateSessionOptions {
  /**
   * Whether the provider should leave a durable native session behind.
   * Defaults to true. Providers that cannot honor false should no-op.
   */
  persistSession?: boolean;
  /**
   * Model ids added by provider configuration (`models` / `additionalModels`).
   * Providers that validate against runtime-advertised models must accept these.
   */
  configuredModelIds?: readonly string[];
}

export interface AgentForkSessionInput {
  source: AgentPersistenceHandle;
  sourceCwd: string;
  throughMessageId?: string;
  config: AgentSessionConfig;
  launchContext?: AgentLaunchContext;
  options?: AgentCreateSessionOptions;
}

/** What a resumed session is for: driving the agent, or reading what it already did. */
export type AgentResumePurpose = "interactive" | "history";

/** Runtime-only intent for a persisted-session resume. Never persist this option. */
export interface AgentResumeSessionOptions {
  /** Defaults to interactive. History loading may be read-only for archived native sessions. */
  purpose?: AgentResumePurpose;
  /** See AgentCreateSessionOptions.configuredModelIds. */
  configuredModelIds?: readonly string[];
}

/**
 * Returned by respondToPermission when the permission resolution requires
 * a follow-up turn (e.g. Codex plan approval → implementation).
 */
export interface AgentPermissionResult {
  followUpPrompt?: AgentPromptInput;
}

export interface AgentUsageSession {
  provider: string;
  model?: string;
  env: Record<string, string>;
  sessionKey: string;
}

export interface AgentSession {
  /** An Arena transcript reader: never persist runtime state or retain it after reading. */
  readonly readOnly?: boolean;
  usageSession?(): AgentUsageSession | null;
  readonly provider: AgentProvider;
  readonly id: string | null;
  readonly capabilities: AgentCapabilityFlags;
  /** Composer controls over top-level option keys. Values come from the agent's effective options. */
  readonly controls?: AgentOptionControl[];
  /**
   * How the session ended up different from the options it was opened with, as a patch (`null`
   * removes a key). Set by the time `createSession`/`resumeSession` resolves; the daemon stores it
   * before the agent is published.
   */
  readonly openOptionsPatch?: Record<string, unknown>;
  /** New provider-owned rows to commit on registration. streamHistory must also
   * replay them at their original timestamps; restored sessions omit old rows. */
  readonly initialTimeline?: ImportedTimelineEntry[];
  run(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<AgentRunResult>;
  /** Returns an ID unique across the agent lifetime, including resumed sessions and daemon restarts. */
  startTurn(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<{ turnId: string }>;
  steerActiveTurn?(prompt: AgentPromptInput, options: SteerActiveTurnOptions): Promise<SteerResult>;
  subscribe(callback: (event: AgentStreamEvent) => void): () => void;
  streamHistory(): AsyncGenerator<AgentStreamEvent>;
  /** Replace the consumer's history and seed live cursors from the same snapshot,
   * with native reconciliation excluded until replacement has finished. */
  replaceHistory?(replace: (history: Iterable<AgentStreamEvent>) => Promise<void>): Promise<void>;
  getRuntimeInfo(): Promise<AgentRuntimeInfo>;
  getAvailableModes(): Promise<AgentMode[]>;
  getCurrentMode(): Promise<string | null>;
  setMode(modeId: string): Promise<void | AgentProviderNotice>;
  getPendingPermissions(): AgentPermissionRequest[];
  respondToPermission(
    requestId: string,
    response: AgentPermissionResponse,
  ): Promise<AgentPermissionResult | void>;
  /** Null until a new provider process could resume this session; see docs/providers.md. */
  describePersistence(): AgentPersistenceHandle | null;
  /**
   * Resolve once every foreground turn that predates this call can no longer run or become active.
   * Calling while already idle is a successful no-op. Reject only when foreground ownership is
   * still uncertain.
   */
  interrupt(): Promise<void>;
  /** Stop one currently owned background item and wait for provider confirmation. */
  stopBackgroundWork?(id: string): Promise<void>;
  /** True only when releasing this runtime loses no background work or pending replies.
   * An optional additional veto: missing methods use daemon baseline eligibility;
   * implemented checks that reject or return false keep the runtime resident. */
  canStopRuntime?(): Promise<boolean>;
  /** Release live runtime resources without archiving or deleting the durable native session. */
  close(): Promise<void>;
  /**
   * Load the session's provider subagents again. The daemon calls it after rebuilding a timeline
   * from history, which drops the subagents it knew of when history carries none of its own.
   */
  reloadProviderSubagents?(): Promise<void>;
  listCommands?(): Promise<AgentSlashCommand[]>;
  /** A returned model is the effective selection committed by this mutation.
   * Returning void means the requested selection was accepted. No status read is required. */
  setModel?(modelId: string | null): Promise<void | { model: string | null }>;
  setThinkingOption?(thinkingOptionId: string | null): Promise<void | AgentProviderNotice>;
  /**
   * Apply an options patch. `options` holds only the keys the patch touches, resolved against
   * the `config.json` defaults; `null` means nothing is set for the key, so return it to the
   * session's own default if that can be done. Leave every other setting alone. Throw to reject a
   * value, or a key the running session cannot apply (one the provider reads only when it
   * opens): the daemon stores the patch only when this resolves, so a stored option always
   * describes what runs, and the call is all-or-nothing.
   * Emit nothing from here. Return the options the session ended up with when they differ from
   * the request (a patch, `null` removes a key), for example a value it kept because it could not
   * be reverted; the daemon stores it together with the patch. When a throw leaves the session's
   * state moved anyway, report the moved values once as `options_changed` after the call has
   * ended, so the stored options still match what runs.
   */
  applyOptions?(options: ProviderOptions): Promise<Record<string, unknown> | void>;
  revertConversation?(input: { messageId: string }): Promise<void>;
  revertFiles?(input: { messageId: string }): Promise<void>;
  revertBoth?(input: { messageId: string }): Promise<void>;
  /** Optional blind-battle control plane exposed by Arena-capable OpenCode runtimes. */
  readonly arena?: {
    readonly streamKey: string;
    stream(
      target: ArenaStreamTarget,
      signal: AbortSignal,
      userId?: string,
    ): AsyncIterable<ArenaStreamFrame>;
    /**
     * Resolving creates the Arena chat, so `userId` is where a battle tree gets
     * its owner. It is the signed-in account the daemon resolved for the
     * connection; a client never supplies it.
     */
    resolve(userId?: string): Promise<ArenaSnapshot>;
    singleAgentVote(
      ratingId: string,
      vote: "up" | "down",
      participantId: string,
      token?: string,
    ): Promise<ArenaSnapshot>;
    archive(options?: { onlyIfEmpty: true }): Promise<ArenaSnapshot | null>;
    snapshot(chatId: string): Promise<ArenaSnapshot>;
    turn(turnId: string): Promise<ArenaSnapshot>;
    start(
      chatId: string,
      prompt: string,
      participantId: string,
      autoAccept: boolean,
      attachments?: readonly ArenaPromptAttachment[],
      /** The length of the largest text paste in the prompt, as paste-size metadata for the hosted service. */
      pastedChars?: number,
    ): Promise<ArenaSnapshot>;
    reply(
      turnId: string,
      prompt: string,
      target: "a" | "b" | "both",
      attachments?: readonly ArenaPromptAttachment[],
      replyID?: string,
    ): Promise<ArenaSnapshot>;
    interruptSteer(runId: string, messageId: string): Promise<ArenaSnapshot>;
    discardSteer(runId: string, messageIds: string[]): Promise<ArenaSnapshot>;
    retryBattle(turnId: string): Promise<ArenaSnapshot>;
    vote(
      turnId: string,
      vote: ArenaVote,
      participantId: string,
      acceptFailed?: boolean,
      token?: string,
      context?: ArenaVoteContext,
      pushChoiceId?: string,
      dismissPush?: boolean,
    ): Promise<ArenaSnapshot>;
    /**
     * Append what a voter did while reviewing. Idempotent on event id, so the
     * app may replay a flush it could not confirm.
     */
    recordReview(
      turnId: string,
      events: readonly ArenaReviewEvent[],
      participantId: string,
      /** The socket's peer, resolved by the daemon. A client never supplies it. */
      ipAddress?: string,
    ): Promise<ArenaReviewIngestResult>;
    stop(turnId: string): Promise<ArenaSnapshot>;
    resolveStop(
      turnId: string,
      resolution: "discard" | "apply_a" | "apply_b",
      revision: number,
      options?: ArenaResolveStopOptions,
    ): Promise<ArenaSnapshot>;
    retryComparison(turnId: string): Promise<ArenaSnapshot>;
    retryResolution(
      turnId: string,
      mode?: ArenaRetryMode,
      answers?: readonly ArenaReviewAnswer[],
    ): Promise<ArenaSnapshot>;
    diff(turnId: string): Promise<ArenaComparisonDiff>;
    fileDiff(turnId: string, file: string): Promise<ArenaComparisonFileDiff>;
    runPart(
      runId: string,
      partId: string,
      location?: { sessionId?: string; messageId?: string },
    ): Promise<unknown>;
    replyQuestion(runId: string, requestId: string, answers: string[][]): Promise<ArenaSnapshot>;
    rejectQuestion(runId: string, requestId: string): Promise<ArenaSnapshot>;
    replyPermission(
      runId: string,
      requestId: string,
      response: "once" | "always" | "reject",
    ): Promise<ArenaSnapshot>;
  };
  /**
   * Out-of-band prompt handler. When non-null, the manager runs the returned
   * handler instead of allocating a turn. The handler emits stream events
   * directly via the provided `emit` callback, which routes through the
   * manager's persistence + broadcast pipeline. The active foreground turn
   * (if any) is left untouched, so this is how mid-turn side-effect commands
   * (e.g. /goal pause) reach the provider without canceling the running turn.
   */
  tryHandleOutOfBand?(prompt: AgentPromptInput): {
    run(ctx: { emit: (event: AgentStreamEvent) => void }): Promise<void>;
  } | null;
}

export type FetchCatalogOptions = { providerOptions?: ProviderOptions } & (
  | {
      scope: "global";
      force: boolean;
    }
  | {
      scope: "workspace";
      cwd: string;
      force: boolean;
    }
);

export interface ProviderRefreshContext {
  readonly signal: AbortSignal;
  /** Track an upstream operation so timeout errors identify the work still pending. */
  runActivity<T>(name: string, operation: () => Promise<T>): Promise<T>;
}

export interface ProviderCatalog {
  models: AgentModelDefinition[];
  modes: AgentMode[];
  defaultModeId?: string | null;
}

export interface ResolveAgentDefaultModeInput {
  config: AgentSessionConfig;
  env?: Record<string, string>;
  signal?: AbortSignal;
}

export interface ArenaActivitySource {
  read(sessionIDs: string[]): Promise<ArenaSessionActivity[]>;
  close(): Promise<void>;
}

export interface ArenaCheckoutCleanupSource {
  inspect(worktreeRoot: string): Promise<{
    eligible: boolean;
    lastActivityAt: string | null;
    reason?: string;
  }>;
  prepare(worktreeRoot: string): Promise<void>;
  release(worktreeRoot: string): Promise<void>;
  /**
   * Release every idle chat's battle environments past the `keep` most recently active. Covers
   * all chats, whichever checkout the source was opened for, or with `volumeOf` only the chats
   * whose environments are on that path's volume.
   */
  trimEnvironments(keep: number, volumeOf?: string): Promise<ArenaEnvironmentTrim>;
  /**
   * Delete battle worktree pools no Arena home owns under these checkouts and the backend's own
   * chats' checkouts. Returns how many pools went.
   */
  removeOrphanPools(checkouts: readonly string[]): Promise<number>;
  close(): Promise<void>;
}

export interface GitMetadataRequest {
  kind: "commit_message" | "pull_request" | "branch_name" | "chat_title";
  /** The file list and patch, as text. */
  changes: string;
  /** The project's own style for this kind of text, from Project Settings. */
  instructions?: string;
}

export type GitMetadataResult =
  | { message: string }
  | { title: string; body: string }
  | { branch: string }
  | { title: string };

export interface AgentDraftControls {
  controls: AgentOptionControl[];
  options: ProviderOptions;
}

export interface AgentClient {
  openArenaActivitySource?(cwd: string): Promise<ArenaActivitySource | null>;
  openArenaCheckoutCleanupSource?(
    sourceRepoRoot: string,
  ): Promise<ArenaCheckoutCleanupSource | null>;
  readonly provider: AgentProvider;
  readonly capabilities: AgentCapabilityFlags;
  /**
   * Create the agent with `config.providerOptions` (defaults already merged in). Emit nothing
   * about options while creating. If the agent ended up different from the options, say so in the
   * session's `openOptionsPatch`.
   */
  createSession(
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
    options?: AgentCreateSessionOptions,
  ): Promise<AgentSession>;
  forkSession?(input: AgentForkSessionInput): Promise<AgentSession>;
  /** Same contract as `createSession`: open with the options, report any difference in `openOptionsPatch`. */
  resumeSession(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
    launchContext?: AgentLaunchContext,
    options?: AgentResumeSessionOptions,
  ): Promise<AgentSession>;
  /** Equal keys share availability and catalogue discovery within this configured client.
   * Include the execution environment and effective configuration; omit to use target identity.
   * force must not affect identity. Resolve before every cache lookup. */
  getCatalogCacheKey?(options: FetchCatalogOptions): Promise<string | undefined>;
  /**
   * Discover models and modes together. Implementations may use one upstream
   * process, separate upstream calls, static modes, or private helpers; callers
   * outside the provider do not get separate runtime model/mode probes.
   * The registry is responsible for merging configured model overrides.
   * ProviderSnapshotManager supplies a shared context. Providers must pass its
   * signal downstream and finish resource cleanup before rejecting on abort.
   */
  fetchCatalog(
    options: FetchCatalogOptions,
    context?: ProviderRefreshContext,
  ): Promise<ProviderCatalog>;
  /** Apply provider-owned defaults to a model supplied through provider configuration. */
  resolveConfiguredModel?(model: AgentModelDefinition): AgentModelDefinition;
  resolveDefaultModeId?(input: ResolveAgentDefaultModeInput): Promise<string | undefined>;
  resolveCreateConfig?(input: ResolveAgentCreateConfigInput): ResolveAgentCreateConfigResult;
  isCreateConfigUnattended?(input: AgentCreateConfigUnattendedInput): boolean;
  listCommands?(config: AgentSessionConfig): Promise<AgentSlashCommand[]>;
  /**
   * The controls of a draft, with the options a session opened from `config` would run with:
   * `config.providerOptions` (defaults already merged in) plus what the provider resolves
   * natively for the ones nobody set.
   */
  listControls?(config: AgentSessionConfig): Promise<AgentDraftControls>;
  /** Effective options: provider defaults from `config.json` deep-merged with the agent's own. */
  effectiveOptions?(own: ProviderOptions | undefined): ProviderOptions;
  listImportableSessions?(
    options?: ListImportableSessionsOptions,
  ): Promise<ImportableProviderSession[]>;
  /**
   * Fill a freshly created worktree with its source checkout's ignored content, the way a
   * battle contestant is seeded. Only a provider that owns that clone machinery implements it.
   */
  seedWorktreeIgnoredContent?(input: { sourceCwd: string; worktreePath: string }): Promise<void>;
  /**
   * Write a commit message, pull request text or a branch name on Arena's summary model, so no agent runs for
   * it. Only the provider that runs Arena implements it; it answers null when Arena is off.
   */
  writeGitMetadata?(
    cwd: string,
    request: GitMetadataRequest,
    signal: AbortSignal,
  ): Promise<GitMetadataResult | null>;
  /**
   * Start preparing a project's first battle in the background, so the battle does not copy the
   * checkout's ignored content while the user waits. Only a provider that owns that clone
   * machinery implements it.
   */
  prewarmProject?(cwd: string): Promise<void>;
  /**
   * The cloud sync client that syncs a project's folder on Windows (`OneDrive - Personal`, or empty
   * when it names none), or null when none does or Windows cannot say. Only the provider that runs
   * Arena implements it, since its engine makes the Win32 call.
   */
  getCloudSyncProvider?(cwd: string): Promise<string | null>;
  /** Drop what the provider cached about a directory's repository after Git changed under it. */
  refreshProjectDirectory?(cwd: string): Promise<void>;
  importSession?(
    input: ImportProviderSessionInput,
    context: ImportProviderSessionContext,
  ): Promise<ImportedProviderSession>;
  /**
   * Check availability in the catalogue target when supplied (CLI binary is installed).
   * Returns true if available, false otherwise.
   */
  isAvailable(signal?: AbortSignal, options?: FetchCatalogOptions): Promise<boolean>;
  getDiagnostic?(): Promise<{ diagnostic: string }>;
  /**
   * Archive a durable native session (best-effort). Runtime release belongs to AgentSession.close().
   * Called when Paseo archives an agent so the provider's own UI reflects the same state.
   */
  archiveNativeSession?(handle: AgentPersistenceHandle): Promise<void>;
  /**
   * Unarchive a durable native session in the provider.
   * Called before Paseo clears its archived flag so provider resume can succeed.
   */
  unarchiveNativeSession?(handle: AgentPersistenceHandle): Promise<void>;
  /**
   * Make the session's battle chat usable again. Archiving a workspace archives its battle chats
   * in the engine, which then refuses every send to them.
   * Called after Paseo clears its archived flag.
   */
  unarchiveArenaChat?(handle: AgentPersistenceHandle): Promise<void>;
  /**
   * Archive the session's battle chat in the engine without a live session: one the daemon never
   * loaded, because its folder is gone, say. Archiving a workspace archives its battle chats first.
   */
  archiveArenaChat?(handle: AgentPersistenceHandle): Promise<void>;
  /**
   * Release any provider-owned resources held by this client (background
   * processes, sockets, cached subprocesses, etc.). Called when the daemon
   * shuts down. Must be idempotent.
   */
  shutdown?(): Promise<void>;
}
