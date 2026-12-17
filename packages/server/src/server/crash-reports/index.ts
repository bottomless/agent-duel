// `@getpaseo/server/crash-reports`: what Electron's main process needs to record its own crashes.
// The package root re-exports the whole daemon, which would load it into that process too.
export {
  claimRunningMarker,
  describeError,
  describeUncleanShutdown,
  recordCrashReport,
  recordSessionEnding,
  releaseRunningMarker,
  releaseStoppedMarker,
  withdrawSessionEnding,
  type CrashReportSection,
} from "./store.js";
export { formatBytes, formatDuration, startSystemStateSampling } from "./system-state.js";
export { resolvePaseoHome } from "../paseo-home.js";
