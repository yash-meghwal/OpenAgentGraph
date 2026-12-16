/**
 * @openagentgraph/kernel — deterministic offline scanning / graph construction.
 * No HTTP servers, MCP, providers, or databases.
 */

// Primary scan entrypoint
export {
  SCAN_KERNEL_VERSION,
  runKernelWorkspaceScan,
  type KernelScanResult,
} from "./scanner/kernel/scanKernel.js";

// Explicit scan policy (Slice 3B)
export {
  SCAN_POLICY_SCHEMA_VERSION,
  SCAN_POLICY_DIAGNOSTICS_VERSION,
  SCAN_POLICY_DIAGNOSTIC_SAMPLE_LIMIT,
  SCAN_POLICY_DIAGNOSTIC_SAMPLE_HARD_MAX,
  ALL_SCAN_IGNORE_SOURCES,
  DEFAULT_SCAN_IGNORE_SOURCES,
  createDefaultScanPolicy,
  fingerprintScanPolicy,
  parseScanPolicyFromArgv,
  parseScanPolicyFromUnknown,
  assertValidScanPolicy,
  normalizeIgnoreSources,
  normalizeCliPathPattern,
  matchCliPattern,
  findMatchingPattern,
  isNestedRepositoryRoot,
  isGitMetadataName,
  hasGitMetadataSegment,
  evaluateRequestedCoverage,
  evaluateScanPolicyPath,
  createEmptyScanPolicyDiagnostics,
  finalizeScanPolicyDiagnostics,
  SCAN_POLICY_HELP_LINES,
  type ScanIgnoreSourceId,
  type ScanPathPattern,
  type ScanPathPatternOrigin,
  type ScanPolicy,
  type ScanRequestedCoverage,
  type ScanRequestedCoverageKind,
  type ScanPathDecision,
  type ScanDecisionSource,
  type ScanPolicyDiagnostics,
  type ScanPolicyDiagnosticSample,
  type ScanCoverageDiagnostic,
} from "./scanPolicy.js";

// Codebase scan used by offline + server routes
export {
  scanWorkspaceCodebase,
  scanWorkspaceRelativePaths,
  type CodebaseScanPlan,
  type CodebaseScanSummary,
} from "./scanner/codeScanner.js";

// Ignore / workspace detection
export {
  IGNORE_ENGINE_VERSION,
  IgnoreEngine,
  createIgnoreEngine,
  parseIgnoreFileContent,
  patternMatchesScopedPath,
  type CompiledIgnorePattern,
  type SkipDecision,
} from "./scanner/kernel/ignoreEngine.js";

export {
  WORKSPACE_DETECTION_VERSION,
  detectWorkspaceKernelProfile,
  kernelProfileDiagnostics,
  kernelProfileToLegacyTypes,
} from "./scanner/kernel/workspaceDetection.js";

// Scan limits / progress (shared by CLI + server config)
export {
  DEFAULT_LIGHTWEIGHT_SCAN_LIMITS,
  DEFAULT_SEMANTIC_SCAN_LIMITS,
  normalizeScanBreakerLimits,
  createScanBreakerStatus,
  markScanBreakerHit,
  updateScanBreakerNear,
  cloneScanBreakerStatus,
  scanBreakerDiagnostics,
  buildScanProgressSnapshot,
} from "./scanner/scanProgress.js";

// Hygiene helpers used by routes/tests
export {
  SCANNER_HYGIENE_VERSION,
  BASE_SKIPPED_DIRECTORIES,
  normalizeScannerProjectPath,
  detectWorkspaceScanProfile,
  workspaceProfileDiagnostics,
  workspaceProfileToMetadata,
  isProductGraphScannableExtension,
  isTypeScriptScannableExtension,
  isDotNetSourceExtension,
  isDotNetConfigExtension,
  isScriptScannableExtension,
  pathContainsSkippedDirectory,
  isSkippedDirectoryName,
  type WorkspaceScanProfile,
  type DetectedProjectType,
} from "./scanner/scannerHygiene.js";

// Optional Roslyn helper discovery (capability, not server)
export {
  DOTNET_ROSLYN_ANALYZER_ID,
  DEFAULT_ROSLYN_HELPER_BUILD_TIMEOUT_MS,
  resolveRoslynHelperDllCandidates,
  findRoslynHelperDllPath,
  resolveRoslynHelperProjectPath,
  buildRoslynAnalyzerAvailability,
  probeDotNetSdkAvailability,
  buildRoslynHelper,
  resetRoslynHelperPreparedCache,
  ensureRoslynHelperPrepared,
} from "./scanner/kernel/roslynHelperPreparation.js";

export { buildUnifiedCodeGraph } from "./scanner/kernel/unifiedGraph.js";

export {
  SCANNER_REGISTRY_VERSION,
  SCANNER_REGISTRY,
  getScannerPlugin,
  listScannerPlugins,
  resolveActiveScanners,
  scannerHasCapability,
  highestTierForScanners,
  scannerRegistryDiagnostics,
} from "./scanner/kernel/scannerRegistry.js";
