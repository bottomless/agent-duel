import type { Logger } from "pino";
import type { GetArenaDaemonUrls } from "../arena/daemon-urls.js";
import type { ProviderOptions, ToolPolicy } from "@getpaseo/protocol/agent-types";

import type {
  AgentClient,
  AgentCreateConfigUnattendedInput,
  AgentMode,
  AgentModelDefinition,
  AgentPersistenceHandle,
  AgentProvider,
  AgentRuntimeInfo,
  AgentSession,
  AgentStreamEvent,
  FetchCatalogOptions,
  ProviderRefreshContext,
  ProviderCatalog,
  ResolveAgentCreateConfigInput,
  ResolveAgentCreateConfigResult,
  ResolveAgentDefaultModeInput,
  AgentSessionConfig,
} from "./agent-sdk-types.js";
import {
  isDefaultAgentCreateConfigUnattended,
  resolveDefaultAgentCreateConfig,
} from "./create-agent-mode.js";
import { normalizeAgentModelDefinition } from "./agent-sdk-types.js";
import { runProviderRefreshActivity } from "./provider-refresh-deadline.js";
import type { WorkspaceGitService } from "../workspace-git-service.js";
import type { ManagedProcessRegistry } from "../managed-processes/managed-processes.js";
import type {
  AgentProviderRuntimeSettingsMap,
  ProviderOverride,
  ProviderProfileModel,
  ProviderRuntimeSettings,
} from "./provider-launch-config.js";
import { isOpenCodeArenaBackendConfigured } from "./providers/opencode-agent.js";
import { OpenCodeRuntimeClient } from "./providers/opencode/runtime-client.js";
import { OpenCodeV2AgentClient } from "./providers/opencode/v2/agent.js";
import type { OpenCodeBridge } from "./providers/opencode/bridge.js";
import type { OmpRuntime } from "./providers/omp/runtime.js";
import {
  loadProviderClientModule,
  providerClientModule,
  type ProviderClientModule,
} from "./provider-clients.js";
import { convertLegacyOptions } from "./option-controls.js";
import { ToolPolicyUnsupportedError, mergeProviderOptions } from "./provider-options.js";
import {
  AGENT_PROVIDER_DEFINITIONS,
  BUILTIN_PROVIDER_IDS,
  DEV_AGENT_PROVIDER_DEFINITIONS,
  getAgentProviderDefinition,
  type AgentProviderDefinition,
} from "@getpaseo/protocol/provider-manifest";

function isNonEmptyStringArray(value: string[]): value is [string, ...string[]] {
  return value.length > 0;
}

export type { AgentProviderDefinition };

export { AGENT_PROVIDER_DEFINITIONS, getAgentProviderDefinition };

export interface ProviderDefinition extends AgentProviderDefinition {
  /** Effective inputs after overrides and inheritance; plugin registrations are owned separately. */
  configuration: Omit<ResolvedProvider, "loadClient" | "createBaseClient" | "contract"> | null;
  iconSvg?: string;
  enabled: boolean;
  /**
   * The id of another *registered* provider this one extends (e.g. a Z.AI
   * profile that extends "claude"). null for built-in providers and for
   * generic ACP providers (which only extend the literal "acp" sentinel).
   */
  derivedFromProviderId: string | null;
  supportsExactMcpPreapproval: boolean;
  applyToolPolicy: (
    config: AgentSessionConfig,
    toolPolicy: ToolPolicy | undefined,
  ) => AgentSessionConfig;
  /** Loads the provider's code. Await it before `createClient`, or before enabling the provider. */
  loadClient: () => Promise<void>;
  createClient: (logger: Logger) => AgentClient;
  resolveCreateConfig: (input: ResolveAgentCreateConfigInput) => ResolveAgentCreateConfigResult;
  isCreateConfigUnattended: (input: AgentCreateConfigUnattendedInput) => boolean;
  /**
   * Single catalog discovery call used by ProviderSnapshotManager. Should spawn
   * at most one provider runtime process and return both models and modes.
   */
  fetchCatalog: (
    options: FetchCatalogOptions,
    client?: AgentClient,
    context?: ProviderRefreshContext,
  ) => Promise<ProviderCatalog>;
}

/** Provider metadata and an unconfigured factory; the registry owns override application. */
export interface RegisteredProviderDefinition extends AgentProviderDefinition {
  requiresConfiguration?: boolean;
  iconSvg?: string;
  supportsExactMcpPreapproval: boolean;
  createClient: (logger: Logger, runtimeSettings?: ProviderRuntimeSettings) => AgentClient;
}

export interface BuildProviderRegistryOptions {
  pluginProviders?: Record<string, RegisteredProviderDefinition>;
  runtimeSettings?: AgentProviderRuntimeSettingsMap;
  providerOverrides?: Record<string, ProviderOverride>;
  workspaceGitService?: Pick<WorkspaceGitService, "resolveRepoRoot">;
  managedProcesses?: ManagedProcessRegistry;
  isDev?: boolean;
  ompRuntime?: OmpRuntime;
  openCodeBridge?: OpenCodeBridge;
  getArenaDaemonUrls?: GetArenaDaemonUrls;
  /** The daemon's `$PASEO_HOME/uploads`, whose per-upload directories an agent may open. */
  uploadsRoot?: string;
}

interface ProviderClientFactoryOptions extends Pick<
  BuildProviderRegistryOptions,
  "workspaceGitService" | "managedProcesses" | "ompRuntime" | "getArenaDaemonUrls" | "uploadsRoot"
> {
  openCodeBridge?: OpenCodeBridge;
  customProvider?: {
    id: string;
    label: string;
    extends: string;
  };
}

type ProviderClientFactory = (
  logger: Logger,
  runtimeSettings?: ProviderRuntimeSettings,
  options?: ProviderClientFactoryOptions,
) => AgentClient;

interface ResolvedProvider {
  definition: AgentProviderDefinition;
  runtimeSettings?: ProviderRuntimeSettings;
  profileModels: ProviderProfileModel[];
  additionalModels: ProviderProfileModel[];
  profileModelsAreAdditive: boolean;
  enabled: boolean;
  derivedFromProviderId: string | null;
  providerOptions?: ProviderOptions;
  loadClient: () => Promise<void>;
  createBaseClient: (logger: Logger) => AgentClient;
  contract: ProviderContract;
}

interface ProviderContract {
  supportsExactMcpPreapproval: boolean;
  applyToolPolicy?: (provider: string, toolPolicy: ToolPolicy) => ToolPolicy;
}

const PROVIDER_CONTRACTS: Record<string, ProviderContract> = {
  claude: { supportsExactMcpPreapproval: true },
  codex: { supportsExactMcpPreapproval: true },
  opencode: { supportsExactMcpPreapproval: true },
};

const UNSUPPORTED_PROVIDER_CONTRACT: ProviderContract = {
  supportsExactMcpPreapproval: false,
};

const PROVIDER_CLIENT_FACTORIES: Record<string, ProviderClientFactory> = {
  claude: (logger, runtimeSettings) =>
    new (providerClientModule("claude").ClaudeAgentClient)({
      logger,
      runtimeSettings,
    }),
  codex: (logger, runtimeSettings, options) =>
    new (providerClientModule("codex").CodexAppServerAgentClient)(logger, runtimeSettings, {
      workspaceGitService: options?.workspaceGitService,
      customProvider: options?.customProvider,
    }),
  copilot: (logger, runtimeSettings) =>
    new (providerClientModule("copilot").CopilotACPAgentClient)({
      logger,
      runtimeSettings,
    }),
  cursor: (logger, runtimeSettings) =>
    new (providerClientModule("cursor").CursorACPAgentClient)({
      logger,
      command: getCursorACPCommand(runtimeSettings),
      env: runtimeSettings?.env,
    }),
  opencode: (logger, runtimeSettings, options) => {
    const openCodeOptions = {
      managedProcesses: options?.managedProcesses,
      bridge: options?.openCodeBridge,
      getArenaDaemonUrls: options?.getArenaDaemonUrls,
      uploadsRoot: options?.uploadsRoot,
    };
    // The Arena backend is its own OpenCode build, so a stock binary probe does not select it.
    return isOpenCodeArenaBackendConfigured()
      ? new OpenCodeV2AgentClient({
          logger,
          settings: runtimeSettings,
          managedProcesses: options?.managedProcesses,
          getArenaDaemonUrls: options?.getArenaDaemonUrls,
          uploadsRoot: options?.uploadsRoot,
          arenaMode: true,
        })
      : new OpenCodeRuntimeClient(logger, runtimeSettings, openCodeOptions);
  },
  pi: (logger, runtimeSettings) =>
    new (providerClientModule("pi").PiRpcAgentClient)({
      logger,
      runtimeSettings,
    }),
  omp: (logger, runtimeSettings, options) =>
    new (providerClientModule("omp").OmpAgentClient)({
      logger,
      runtimeSettings,
      runtime: options?.ompRuntime,
    }),
  mock: (logger) => new (providerClientModule("mock").MockLoadTestAgentClient)(logger),
  "mock-slow": () => new (providerClientModule("mock-slow").MockSlowProviderClient)(),
};

/** OpenCode loads with the daemon, because the Arena runs on it. */
async function loadBuiltinClient(provider: string): Promise<void> {
  if (provider !== "opencode") await loadProviderClientModule(provider as ProviderClientModule);
}

const ACP_CLIENT_MODULES: ReadonlySet<string> = new Set<ProviderClientModule>([
  "cursor",
  "kimi",
  "kiro",
  "traecli",
]);

async function loadACPClient(providerId: string): Promise<void> {
  await loadProviderClientModule(
    ACP_CLIENT_MODULES.has(providerId) ? (providerId as ProviderClientModule) : "acp",
  );
}

function getCursorACPCommand(
  runtimeSettings: ProviderRuntimeSettings | undefined,
): [string, ...string[]] {
  if (
    runtimeSettings?.command?.mode === "replace" &&
    isNonEmptyStringArray(runtimeSettings.command.argv)
  ) {
    return runtimeSettings.command.argv;
  }

  return ["cursor-agent", "acp"];
}

function getProviderClientFactory(provider: string): ProviderClientFactory {
  const factory = PROVIDER_CLIENT_FACTORIES[provider];
  if (!factory) {
    throw new Error(`No provider client factory registered for '${provider}'`);
  }
  return factory;
}

function toRuntimeSettings(override?: ProviderOverride): ProviderRuntimeSettings | undefined {
  if (!override?.command && !override?.env && !override?.disallowedTools) {
    return undefined;
  }

  return {
    command: override.command
      ? {
          mode: "replace",
          argv: override.command,
        }
      : undefined,
    env: override.env,
    disallowedTools: override.disallowedTools,
  };
}

function mergeRuntimeSettings(
  base: ProviderRuntimeSettings | undefined,
  override: ProviderRuntimeSettings | undefined,
): ProviderRuntimeSettings | undefined {
  if (!base && !override) {
    return undefined;
  }

  return {
    command: override?.command ?? base?.command,
    env:
      base?.env || override?.env
        ? {
            ...base?.env,
            ...override?.env,
          }
        : undefined,
    disallowedTools:
      base?.disallowedTools || override?.disallowedTools
        ? [...(base?.disallowedTools ?? []), ...(override?.disallowedTools ?? [])]
        : undefined,
  };
}

function applyOverrideToDefinition(
  definition: AgentProviderDefinition,
  override?: ProviderOverride,
): AgentProviderDefinition {
  if (!override) {
    return definition;
  }

  return {
    ...definition,
    label: override.label ?? definition.label,
    description: override.description ?? definition.description,
  };
}

function createDerivedDefinition(
  providerId: string,
  baseDefinition: AgentProviderDefinition,
  override: ProviderOverride,
): AgentProviderDefinition {
  if (!override.label) {
    throw new Error(`Custom provider '${providerId}' requires a label`);
  }

  return {
    ...baseDefinition,
    id: providerId,
    label: override.label,
    description: override.description ?? baseDefinition.description,
  };
}

function mapPersistenceHandle(
  provider: AgentProvider,
  handle: AgentPersistenceHandle | null,
): AgentPersistenceHandle | null {
  if (!handle) {
    return null;
  }

  return {
    ...handle,
    provider,
  };
}

function mapRuntimeInfo(provider: AgentProvider, runtimeInfo: AgentRuntimeInfo): AgentRuntimeInfo {
  return {
    ...runtimeInfo,
    provider,
  };
}

function mapStreamEvent(provider: AgentProvider, event: AgentStreamEvent): AgentStreamEvent {
  return {
    ...event,
    provider,
  };
}

function mapModel(
  provider: AgentProvider,
  model: AgentModelDefinition | ProviderProfileModel,
): AgentModelDefinition {
  return normalizeAgentModelDefinition({ ...model, provider });
}

function resolveConfiguredModels(
  provider: AgentProvider,
  client: AgentClient,
  models: ProviderProfileModel[],
): AgentModelDefinition[] {
  return models.map((model) => {
    const mapped = mapModel(provider, model);
    return client.resolveConfiguredModel?.(mapped) ?? mapped;
  });
}

function mergeModels(
  provider: AgentProvider,
  profileModels: ProviderProfileModel[],
  additionalModels: ProviderProfileModel[],
  runtimeModels: AgentModelDefinition[],
  options?: { profileModelsAreAdditive?: boolean },
): AgentModelDefinition[] {
  const baseModels = runtimeModels.map((model) => mapModel(provider, model));
  if (profileModels.length > 0 && options?.profileModelsAreAdditive !== true) {
    return mergeModelAdditions(
      provider,
      profileModels.map((model) => mapModel(provider, model)),
      additionalModels,
    );
  }

  return mergeModelAdditions(provider, baseModels, [...profileModels, ...additionalModels]);
}

function mergeModelAdditions(
  provider: AgentProvider,
  baseModels: AgentModelDefinition[],
  modelAdditions: Array<ProviderProfileModel | AgentModelDefinition>,
): AgentModelDefinition[] {
  if (modelAdditions.length === 0) {
    return baseModels;
  }

  const mergedModels = [...baseModels];
  let hasAdditionalDefault = false;

  for (const model of modelAdditions) {
    const additionalModel = mapModel(provider, model);
    hasAdditionalDefault ||= additionalModel.isDefault === true;

    const existingIndex = mergedModels.findIndex((candidate) => candidate.id === model.id);
    if (existingIndex === -1) {
      mergedModels.push(additionalModel);
      continue;
    }

    const existingModel = mergedModels[existingIndex];
    const explicitlyEnablesCompatibilityModel =
      existingModel?.isSelectable === false && additionalModel.isSelectable === undefined;
    mergedModels[existingIndex] = {
      ...existingModel,
      ...additionalModel,
      ...(explicitlyEnablesCompatibilityModel ? { isSelectable: true } : {}),
    };
  }

  if (!hasAdditionalDefault) {
    return mergedModels;
  }

  const additionalDefaultIds = new Set(
    modelAdditions.filter((model) => model.isDefault === true).map((model) => model.id),
  );

  return mergedModels.map((model) =>
    additionalDefaultIds.has(model.id) ? model : Object.assign({}, model, { isDefault: false }),
  );
}

// Every session member must cross this boundary, including optional capabilities.
type ForwardedAgentSession = { [K in keyof Required<AgentSession>]: AgentSession[K] };

export function wrapSessionProvider(provider: AgentProvider, inner: AgentSession): AgentSession {
  const replaceHistory = inner.replaceHistory?.bind(inner);
  return {
    provider,
    get id() {
      return inner.id;
    },
    get capabilities() {
      return inner.capabilities;
    },
    get initialTimeline() {
      return inner.initialTimeline;
    },
    get controls() {
      return inner.controls;
    },
    get openOptionsPatch() {
      return inner.openOptionsPatch;
    },
    usageSession: inner.usageSession?.bind(inner),
    run: (prompt, options) => inner.run(prompt, options),
    startTurn: (prompt, options) => inner.startTurn(prompt, options),
    steerActiveTurn: inner.steerActiveTurn?.bind(inner),
    subscribe: (callback) => inner.subscribe((event) => callback(mapStreamEvent(provider, event))),
    async *streamHistory() {
      for await (const event of inner.streamHistory()) {
        yield mapStreamEvent(provider, event);
      }
    },
    replaceHistory: replaceHistory
      ? (replace) =>
          replaceHistory((history) =>
            replace(Array.from(history, (event) => mapStreamEvent(provider, event))),
          )
      : undefined,
    getRuntimeInfo: async () => mapRuntimeInfo(provider, await inner.getRuntimeInfo()),
    get readOnly() {
      return inner.readOnly;
    },
    getAvailableModes: () => inner.getAvailableModes(),
    getCurrentMode: () => inner.getCurrentMode(),
    setMode: (modeId) => inner.setMode(modeId),
    getPendingPermissions: () => inner.getPendingPermissions(),
    respondToPermission: (requestId, response) => inner.respondToPermission(requestId, response),
    describePersistence: () => mapPersistenceHandle(provider, inner.describePersistence()),
    interrupt: () => inner.interrupt(),
    stopBackgroundWork: inner.stopBackgroundWork?.bind(inner),
    close: () => inner.close(),
    reloadProviderSubagents: inner.reloadProviderSubagents?.bind(inner),
    canStopRuntime: inner.canStopRuntime?.bind(inner),
    listCommands: inner.listCommands?.bind(inner),
    setModel: inner.setModel?.bind(inner),
    setThinkingOption: inner.setThinkingOption?.bind(inner),
    applyOptions: inner.applyOptions?.bind(inner),
    revertConversation: inner.revertConversation?.bind(inner),
    revertFiles: inner.revertFiles?.bind(inner),
    revertBoth: inner.revertBoth?.bind(inner),
    get arena() {
      return inner.arena;
    },
    tryHandleOutOfBand: inner.tryHandleOutOfBand?.bind(inner),
  } satisfies ForwardedAgentSession;
}

type ArenaClientExtensions = Pick<
  AgentClient,
  | "forkSession"
  | "archiveArenaChat"
  | "unarchiveArenaChat"
  | "openArenaActivitySource"
  | "openArenaCheckoutCleanupSource"
  | "seedWorktreeIgnoredContent"
  | "writeGitMetadata"
  | "getCloudSyncProvider"
  | "refreshProjectDirectory"
  | "prewarmProject"
>;

interface ArenaClientExtensionsInput {
  provider: AgentProvider;
  inner: AgentClient;
  withDefaults: (own: ProviderOptions | undefined) => ProviderOptions | undefined;
  configuredModelIds: string[];
}

function wrapArenaClientExtensions(input: ArenaClientExtensionsInput): ArenaClientExtensions {
  const { provider, inner, withDefaults, configuredModelIds } = input;
  const forkSession = inner.forkSession?.bind(inner);
  const archiveArenaChat = inner.archiveArenaChat?.bind(inner);
  const unarchiveArenaChat = inner.unarchiveArenaChat?.bind(inner);
  return {
    forkSession: forkSession
      ? async (forkInput) =>
          wrapSessionProvider(
            provider,
            await forkSession({
              ...forkInput,
              source: { ...forkInput.source, provider: inner.provider },
              config: {
                ...forkInput.config,
                provider: inner.provider,
                providerOptions: withDefaults(forkInput.config.providerOptions),
              },
              options: { ...forkInput.options, configuredModelIds },
            }),
          )
      : undefined,
    archiveArenaChat: archiveArenaChat
      ? async (handle) => await archiveArenaChat({ ...handle, provider: inner.provider })
      : undefined,
    unarchiveArenaChat: unarchiveArenaChat
      ? async (handle) => await unarchiveArenaChat({ ...handle, provider: inner.provider })
      : undefined,
    openArenaActivitySource: inner.openArenaActivitySource?.bind(inner),
    openArenaCheckoutCleanupSource: inner.openArenaCheckoutCleanupSource?.bind(inner),
    seedWorktreeIgnoredContent: inner.seedWorktreeIgnoredContent?.bind(inner),
    writeGitMetadata: inner.writeGitMetadata?.bind(inner),
    getCloudSyncProvider: inner.getCloudSyncProvider?.bind(inner),
    refreshProjectDirectory: inner.refreshProjectDirectory?.bind(inner),
    prewarmProject: inner.prewarmProject?.bind(inner),
  };
}

function wrapClientProvider(
  provider: AgentProvider,
  inner: AgentClient,
  profileModels: ProviderProfileModel[],
  additionalModels: ProviderProfileModel[],
  profileModelsAreAdditive: boolean,
  configuredOptions: ProviderOptions | undefined,
): AgentClient {
  const listImportableSessions = inner.listImportableSessions?.bind(inner);
  const importSession = inner.importSession?.bind(inner);
  const listControls = inner.listControls?.bind(inner);
  const archiveNativeSession = inner.archiveNativeSession?.bind(inner);
  const unarchiveNativeSession = inner.unarchiveNativeSession?.bind(inner);
  const configuredModelIds = [...profileModels, ...additionalModels].map((model) => model.id);
  // Converted where it is used, so a malformed configured default fails the call that reads it
  // rather than the registry that holds every provider.
  const configuredDefaults = () =>
    convertLegacyOptions({ provider: inner.provider, options: configuredOptions });
  const withDefaults = (own: ProviderOptions | undefined) =>
    mergeProviderOptions(configuredDefaults(), own);

  return {
    provider,
    get capabilities() {
      return inner.capabilities;
    },
    shutdown: inner.shutdown?.bind(inner),
    createSession: async (config, launchContext, options) =>
      wrapSessionProvider(
        provider,
        await inner.createSession(
          {
            ...config,
            provider: inner.provider,
            providerOptions: withDefaults(config.providerOptions),
          },
          launchContext,
          { ...options, configuredModelIds },
        ),
      ),
    resumeSession: async (handle, overrides, launchContext, options) =>
      wrapSessionProvider(
        provider,
        await inner.resumeSession(
          {
            ...handle,
            provider: inner.provider,
          },
          {
            ...overrides,
            provider: inner.provider,
            providerOptions: withDefaults(overrides?.providerOptions),
          },
          launchContext,
          { ...options, configuredModelIds },
        ),
      ),
    fetchCatalog: async (options, context) => {
      const catalog = await inner.fetchCatalog(
        { ...options, providerOptions: configuredDefaults() },
        context,
      );
      return {
        ...catalog,
        models: mergeModels(provider, profileModels, additionalModels, catalog.models, {
          profileModelsAreAdditive,
        }),
        modes: catalog.modes,
      };
    },
    resolveDefaultModeId: inner.resolveDefaultModeId
      ? async ({ config, env, signal }: ResolveAgentDefaultModeInput) =>
          await inner.resolveDefaultModeId?.({
            config: {
              ...config,
              provider: inner.provider,
              providerOptions: withDefaults(config.providerOptions),
            },
            env,
            signal,
          })
      : undefined,
    resolveCreateConfig: inner.resolveCreateConfig?.bind(inner),
    resolveConfiguredModel: inner.resolveConfiguredModel?.bind(inner),
    isCreateConfigUnattended: inner.isCreateConfigUnattended?.bind(inner),
    effectiveOptions: (own) => withDefaults(own) ?? {},
    listControls: listControls
      ? async (config) =>
          await listControls({
            ...config,
            provider: inner.provider,
            providerOptions: withDefaults(config.providerOptions),
          })
      : undefined,
    listImportableSessions: listImportableSessions
      ? async (options) =>
          await listImportableSessions({ ...options, providerOptions: configuredDefaults() })
      : undefined,
    importSession: importSession
      ? async (input, context) => {
          const imported = await importSession(input, {
            ...context,
            config: {
              ...context.config,
              provider: inner.provider,
              providerOptions: withDefaults(context.config.providerOptions),
            },
            storedConfig: {
              ...context.storedConfig,
              provider: inner.provider,
            },
          });
          const persistence = mapPersistenceHandle(provider, imported.persistence);
          if (!persistence) {
            throw new Error(`Provider '${provider}' import did not return persistence`);
          }
          return {
            ...imported,
            session: wrapSessionProvider(provider, imported.session),
            config: {
              ...imported.config,
              provider,
              providerOptions: context.storedConfig.providerOptions,
            },
            persistence,
          };
        }
      : undefined,
    archiveNativeSession: archiveNativeSession
      ? async (handle) => await archiveNativeSession({ ...handle, provider: inner.provider })
      : undefined,
    unarchiveNativeSession: unarchiveNativeSession
      ? async (handle) => await unarchiveNativeSession({ ...handle, provider: inner.provider })
      : undefined,
    ...wrapArenaClientExtensions({ provider, inner, withDefaults, configuredModelIds }),
    getCatalogCacheKey: inner.getCatalogCacheKey?.bind(inner),
    isAvailable: (signal, options) => inner.isAvailable(signal, options),
    getDiagnostic: inner.getDiagnostic?.bind(inner),
  };
}

function createModelSource(logger: Logger, provider: AgentProvider, resolved: ResolvedProvider) {
  const modelClient = createResolvedProviderClient(logger, provider, resolved);
  const profileModels = resolveConfiguredModels(provider, modelClient, resolved.profileModels);
  const additionalModels = resolveConfiguredModels(
    provider,
    modelClient,
    resolved.additionalModels,
  );
  const hasReplacementModels = profileModels.length > 0 && !resolved.profileModelsAreAdditive;
  const replacementModels = hasReplacementModels
    ? profileModels.map((model) => mapModel(provider, model))
    : [];
  return { modelClient, profileModels, additionalModels, hasReplacementModels, replacementModels };
}

function createRegistryEntry(
  logger: Logger,
  provider: AgentProvider,
  resolved: ResolvedProvider,
): ProviderDefinition {
  let model: ReturnType<typeof createModelSource> | undefined;
  const modelSource = () => (model ??= createModelSource(logger, provider, resolved));

  const decorateModes = (modes: AgentMode[]): AgentMode[] =>
    modes.map((mode) => {
      if (mode.icon && mode.colorTier) return mode;
      const definitionMode = resolved.definition.modes.find((d) => d.id === mode.id);
      if (!definitionMode) return mode;
      return Object.assign({}, mode, {
        icon: mode.icon ?? definitionMode.icon,
        colorTier: mode.colorTier ?? definitionMode.colorTier,
      });
    });

  const hasStaticModes = resolved.definition.modes.length > 0;

  const {
    loadClient,
    createBaseClient: _createBaseClient,
    contract: _contract,
    ...configuration
  } = resolved;
  return {
    ...resolved.definition,
    configuration,
    enabled: resolved.enabled,
    derivedFromProviderId: resolved.derivedFromProviderId,
    supportsExactMcpPreapproval: resolved.contract.supportsExactMcpPreapproval,
    applyToolPolicy: (config, toolPolicy) => {
      if (toolPolicy && !resolved.contract.supportsExactMcpPreapproval) {
        throw new ToolPolicyUnsupportedError(provider);
      }
      return {
        ...config,
        toolPolicy: toolPolicy
          ? (resolved.contract.applyToolPolicy?.(provider, toolPolicy) ?? toolPolicy)
          : undefined,
      };
    },
    loadClient,
    createClient: (providerLogger: Logger) =>
      createResolvedProviderClient(providerLogger, provider, resolved),
    resolveCreateConfig: (input) =>
      (modelSource().modelClient.resolveCreateConfig ?? resolveDefaultAgentCreateConfig)(input),
    isCreateConfigUnattended: (input) =>
      (modelSource().modelClient.isCreateConfigUnattended ?? isDefaultAgentCreateConfigUnattended)(
        input,
      ),
    fetchCatalog: async (
      options: FetchCatalogOptions,
      client?: AgentClient,
      context?: ProviderRefreshContext,
    ) => {
      const {
        modelClient,
        profileModels,
        additionalModels,
        hasReplacementModels,
        replacementModels,
      } = modelSource();
      const catalogClient = client ?? modelClient;
      if (hasReplacementModels) {
        // Replacement models skip runtime model discovery, but additionalModels
        // must still be merged on top. If modes are dynamic, probe for modes via
        // the single catalog API; otherwise use static/empty modes with no runtime.
        const models = mergeModelAdditions(provider, replacementModels, additionalModels);
        if (hasStaticModes) {
          const defaultModeId = await runProviderRefreshActivity(
            context,
            "default-mode",
            async () =>
              await catalogClient.resolveDefaultModeId?.({
                config: {
                  provider,
                  cwd: options.scope === "workspace" ? options.cwd : process.cwd(),
                },
                signal: context?.signal,
              }),
          );
          return {
            models,
            modes: decorateModes(resolved.definition.modes),
            defaultModeId,
          };
        }
        const catalog = await catalogClient.fetchCatalog(options, context);
        return { ...catalog, models, modes: decorateModes(catalog.modes) };
      }

      const catalog = await catalogClient.fetchCatalog(options, context);
      return {
        ...catalog,
        models: mergeModels(provider, profileModels, additionalModels, catalog.models, {
          profileModelsAreAdditive: resolved.profileModelsAreAdditive,
        }),
        modes: decorateModes(catalog.modes),
      };
    },
  };
}

function createResolvedProviderClient(
  logger: Logger,
  provider: AgentProvider,
  resolved: ResolvedProvider,
): AgentClient {
  const inner = resolved.createBaseClient(logger);
  const profileModels = resolveConfiguredModels(provider, inner, resolved.profileModels);
  const additionalModels = resolveConfiguredModels(provider, inner, resolved.additionalModels);
  return wrapClientProvider(
    provider,
    inner,
    profileModels,
    additionalModels,
    resolved.profileModelsAreAdditive,
    resolved.providerOptions,
  );
}

interface RegisteredProvider {
  definition: AgentProviderDefinition;
  loadClient: () => Promise<void>;
  createClient: ProviderClientFactory;
  contract: ProviderContract;
  runtimeSettings?: ProviderRuntimeSettings;
  override?: ProviderOverride;
}

function resolveRegisteredProvider(input: RegisteredProvider): ResolvedProvider {
  const { definition, override, contract } = input;
  const runtimeSettings = mergeRuntimeSettings(input.runtimeSettings, toRuntimeSettings(override));
  return {
    definition: applyOverrideToDefinition(definition, override),
    runtimeSettings,
    profileModels: override?.models ?? [],
    additionalModels: override?.additionalModels ?? [],
    profileModelsAreAdditive: false,
    enabled: override?.enabled ?? definition.enabledByDefault ?? true,
    derivedFromProviderId: null,
    providerOptions: configuredProviderOptions(override),
    loadClient: input.loadClient,
    createBaseClient: (logger) => input.createClient(logger, runtimeSettings),
    contract,
  };
}

function buildResolvedBuiltinProviders(
  providerOverrides: Record<string, ProviderOverride>,
  runtimeSettings: AgentProviderRuntimeSettingsMap | undefined,
  options: Pick<
    BuildProviderRegistryOptions,
    | "workspaceGitService"
    | "managedProcesses"
    | "ompRuntime"
    | "openCodeBridge"
    | "getArenaDaemonUrls"
    | "uploadsRoot"
  >,
  isDev: boolean,
): Map<string, ResolvedProvider> {
  const resolvedProviders = new Map<string, ResolvedProvider>();

  const definitions = isDev
    ? [...AGENT_PROVIDER_DEFINITIONS, ...DEV_AGENT_PROVIDER_DEFINITIONS]
    : AGENT_PROVIDER_DEFINITIONS;

  for (const definition of definitions) {
    const override = providerOverrides[definition.id];
    const factory = getProviderClientFactory(definition.id);
    resolvedProviders.set(
      definition.id,
      resolveRegisteredProvider({
        definition,
        override,
        runtimeSettings: runtimeSettings?.[definition.id],
        loadClient: () => loadBuiltinClient(definition.id),
        createClient: (logger, settings) =>
          factory(logger, settings, {
            workspaceGitService: options.workspaceGitService,
            managedProcesses: options.managedProcesses,
            ompRuntime: options.ompRuntime,
            openCodeBridge: options.openCodeBridge,
            getArenaDaemonUrls: options.getArenaDaemonUrls,
            uploadsRoot: options.uploadsRoot,
          }),
        contract: PROVIDER_CONTRACTS[definition.id] ?? UNSUPPORTED_PROVIDER_CONTRACT,
      }),
    );
  }

  return resolvedProviders;
}

function addDerivedProviders(
  resolvedProviders: Map<string, ResolvedProvider>,
  providerOverrides: Record<string, ProviderOverride>,
  options: Pick<BuildProviderRegistryOptions, "managedProcesses" | "openCodeBridge">,
): void {
  for (const [providerId, override] of Object.entries(providerOverrides)) {
    if (resolvedProviders.has(providerId) || BUILTIN_PROVIDER_IDS.includes(providerId)) {
      continue;
    }

    if (!override.extends) {
      // Plugin overrides can precede registration (including disabled or removed plugins).
      continue;
    }

    if (override.extends === "acp") {
      if (!override.command || !isNonEmptyStringArray(override.command)) {
        throw new Error(`ACP provider '${providerId}' requires a command`);
      }
      // Capture command in const for closure - TypeScript can't track type refinement inside closures
      const command = override.command;

      resolvedProviders.set(providerId, {
        definition: createDerivedDefinition(
          providerId,
          {
            id: providerId,
            label: override.label ?? providerId,
            description: override.description ?? "Custom ACP provider",
            defaultModeId: null,
            modes: [],
          },
          override,
        ),
        runtimeSettings: toRuntimeSettings(override),
        profileModels: override.models ?? [],
        additionalModels: override.additionalModels ?? [],
        profileModelsAreAdditive: false,
        enabled: override.enabled !== false,
        derivedFromProviderId: null,
        providerOptions: configuredProviderOptions(override),
        loadClient: () => loadACPClient(providerId),
        createBaseClient: (logger) => {
          const acpOptions = {
            logger,
            command,
            env: override.env,
            providerId,
            label: override.label ?? providerId,
          };
          if (providerId === "cursor") {
            return new (providerClientModule("cursor").CursorACPAgentClient)(acpOptions);
          }
          if (providerId === "kimi") {
            return new (providerClientModule("kimi").KimiACPAgentClient)(acpOptions);
          }
          if (providerId === "kiro") {
            return new (providerClientModule("kiro").KiroACPAgentClient)(acpOptions);
          }
          if (providerId === "traecli") {
            return new (providerClientModule("traecli").TraeACPAgentClient)(acpOptions);
          }
          return new (providerClientModule("acp").GenericACPAgentClient)(acpOptions);
        },
        contract: UNSUPPORTED_PROVIDER_CONTRACT,
      });
      continue;
    }

    const baseProviderId = override.extends;
    const baseProvider = resolvedProviders.get(baseProviderId);
    if (!baseProvider) {
      throw new Error(
        `Custom provider '${providerId}' extends unknown provider '${baseProviderId}'`,
      );
    }

    const mergedRuntimeSettings = mergeRuntimeSettings(
      baseProvider.runtimeSettings,
      toRuntimeSettings(override),
    );
    const baseDefinition = baseProvider.definition;
    const baseFactory = getProviderClientFactory(baseProviderId);
    const providerOptions = configuredProviderOptions(override) ?? baseProvider.providerOptions;

    resolvedProviders.set(providerId, {
      definition: createDerivedDefinition(providerId, baseDefinition, override),
      runtimeSettings: mergedRuntimeSettings,
      profileModels: override.models ?? [],
      additionalModels: override.additionalModels ?? [],
      profileModelsAreAdditive: false,
      // A profile starts with its base agent's default, so one built on a disabled CLI agent stays
      // off (and its binary unprobed) until it sets `enabled: true`.
      enabled: override.enabled ?? baseDefinition.enabledByDefault ?? true,
      derivedFromProviderId: baseProviderId,
      providerOptions,
      loadClient: baseProvider.loadClient,
      createBaseClient: (logger) =>
        baseFactory(logger, mergedRuntimeSettings, {
          managedProcesses: options.managedProcesses,
          openCodeBridge: options.openCodeBridge,
          customProvider: {
            id: providerId,
            label: override.label ?? providerId,
            extends: baseProviderId,
          },
        }),
      contract: baseProvider.contract,
    });
  }
}

function arenaProviderClientOptions(
  options: BuildProviderRegistryOptions | undefined,
): Pick<ProviderClientFactoryOptions, "getArenaDaemonUrls" | "uploadsRoot"> {
  return {
    getArenaDaemonUrls: options?.getArenaDaemonUrls,
    uploadsRoot: options?.uploadsRoot,
  };
}

export function buildProviderRegistry(
  logger: Logger,
  options?: BuildProviderRegistryOptions,
): Record<AgentProvider, ProviderDefinition> {
  const runtimeSettings = options?.runtimeSettings;
  const providerOverrides = options?.providerOverrides ?? {};
  const resolvedProviders = buildResolvedBuiltinProviders(
    providerOverrides,
    runtimeSettings,
    {
      workspaceGitService: options?.workspaceGitService,
      managedProcesses: options?.managedProcesses,
      ompRuntime: options?.ompRuntime,
      openCodeBridge: options?.openCodeBridge,
      ...arenaProviderClientOptions(options),
    },
    options?.isDev === true,
  );
  for (const [provider, definition] of Object.entries(options?.pluginProviders ?? {})) {
    if (resolvedProviders.has(provider)) {
      throw new Error(`Plugin provider '${provider}' conflicts with a built-in provider`);
    }
    const override = providerOverrides[provider];
    if (definition.requiresConfiguration && !override) continue;

    if (override?.extends) {
      logger.warn({ provider }, "Plugin provider shadowed by configured provider");
      continue;
    }
    resolvedProviders.set(
      provider,
      resolveRegisteredProvider({
        definition,
        override,
        runtimeSettings: runtimeSettings?.[provider],
        loadClient: async () => undefined,
        createClient: definition.createClient,
        contract: {
          supportsExactMcpPreapproval: definition.supportsExactMcpPreapproval,
        },
      }),
    );
  }
  addDerivedProviders(resolvedProviders, providerOverrides, {
    managedProcesses: options?.managedProcesses,
    openCodeBridge: options?.openCodeBridge,
  });

  return Object.fromEntries(
    [...resolvedProviders.entries()].map(([provider, resolved]) => [
      provider,
      createRegistryEntry(logger, provider, resolved),
    ]),
  ) as Record<AgentProvider, ProviderDefinition>;
}

export function getProviderIds(
  registry: Record<AgentProvider, ProviderDefinition>,
): AgentProvider[] {
  return Object.keys(registry);
}

// Deprecated: Use buildProviderRegistry instead
export const PROVIDER_REGISTRY: Record<AgentProvider, ProviderDefinition> =
  null as unknown as Record<AgentProvider, ProviderDefinition>;

export async function createAllClients(
  logger: Logger,
  options?: BuildProviderRegistryOptions,
): Promise<Record<AgentProvider, AgentClient>> {
  const registry = buildProviderRegistry(logger, options);
  await Promise.all(Object.values(registry).map((definition) => definition.loadClient()));
  return createClientsFromRegistry(registry, logger);
}

export function createClientsFromRegistry(
  registry: Record<AgentProvider, ProviderDefinition>,
  logger: Logger,
): Record<AgentProvider, AgentClient> {
  return Object.fromEntries(
    Object.entries(registry).map(([provider, definition]) => [
      provider,
      definition.createClient(logger),
    ]),
  ) as Record<AgentProvider, AgentClient>;
}

export async function shutdownProviders(
  logger: Logger,
  options?: BuildProviderRegistryOptions,
): Promise<void> {
  const clients = await createAllClients(logger, options);
  await shutdownAgentClients(Object.values(clients), logger);
}

export async function shutdownAgentClients(
  clients: Iterable<AgentClient>,
  logger: Logger,
): Promise<void> {
  await Promise.all(
    Array.from(clients).map(async (client) => {
      if (!client.shutdown) return;
      try {
        await client.shutdown();
      } catch (error) {
        logger.warn({ err: error, provider: client.provider }, "Provider client shutdown failed");
      }
    }),
  );
}

function configuredProviderOptions(
  override: ProviderOverride | undefined,
): ProviderOptions | undefined {
  // COMPAT(providerParams): added in v0.10.0, remove after 2027-03-30 once configs use options.
  // options wins as a whole record when both spellings are supplied.
  return override?.options ?? override?.params;
}
