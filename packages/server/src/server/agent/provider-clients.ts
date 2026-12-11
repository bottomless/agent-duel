/**
 * Every chat runs on the Arena, and the other agents start disabled, so their code loads when one is
 * enabled rather than when the daemon starts. Together they and their SDKs hold about 30 MB.
 */
const CLIENT_MODULES = {
  claude: () => import("./providers/claude/agent.js"),
  codex: () => import("./providers/codex-app-server-agent.js"),
  copilot: () => import("./providers/copilot-acp-agent.js"),
  cursor: () => import("./providers/cursor-acp-agent.js"),
  acp: () => import("./providers/generic-acp-agent.js"),
  kimi: () => import("./providers/kimi-acp-agent.js"),
  kiro: () => import("./providers/kiro-acp-agent.js"),
  traecli: () => import("./providers/trae-acp-agent.js"),
  pi: () => import("./providers/pi/agent.js"),
  omp: () => import("./providers/omp/agent.js"),
  mock: () => import("./providers/mock-load-test-agent.js"),
  "mock-slow": () => import("./providers/mock-slow-provider.js"),
};

export type ProviderClientModule = keyof typeof CLIENT_MODULES;
type LoadedModules = {
  [K in ProviderClientModule]?: Awaited<ReturnType<(typeof CLIENT_MODULES)[K]>>;
};

const loadedModules: LoadedModules = {};

export async function loadProviderClientModule<K extends ProviderClientModule>(
  name: K,
): Promise<void> {
  loadedModules[name] ??= (await CLIENT_MODULES[name]()) as LoadedModules[K];
}

export async function loadAllProviderClientModules(): Promise<void> {
  const names = Object.keys(CLIENT_MODULES) as ProviderClientModule[];
  await Promise.all(names.map((name) => loadProviderClientModule(name)));
}

/** Building a client is synchronous, so whoever enables a provider loads its module first. */
export function providerClientModule<K extends ProviderClientModule>(
  name: K,
): NonNullable<LoadedModules[K]> {
  const loaded = loadedModules[name];
  if (!loaded) throw new Error(`Provider client '${name}' is used before it is loaded`);
  return loaded;
}
