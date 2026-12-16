import {
  buildGraphAgentContextPack,
  parseContextTaskIntent,
  renderGraphAgentContextMarkdown,
  type ContextTaskIntent,
  type GraphAgentContextPack,
} from "@openagentgraph/shared";

/** Omitted --budget for graph:context; an explicit value (including 40) is used exactly. */
const DEFAULT_CONTEXT_CLI_BUDGET = 12_000;
import { buildHarnessContextNoiseDiagnostics, loadHarnessWorkspaceMetadata } from "./graphHarnessMetadata.js";
import { collectWorkspaceFileFingerprints } from "../scanner/kernel/graphFingerprints.js";
import { collectScanPolicyDiagnostics } from "../scanner/codeScanner.js";
import { detectWorkspaceKernelProfile } from "../scanner/kernel/workspaceDetection.js";
import {
  loadWorkspaceUnifiedGraph,
  normalizeGraphCliText,
  parseGraphWorkspaceArgv,
  readHandoffFreshness,
  requireWorkspaceOption,
  warnIgnoredGraphCliOptions,
} from "./graphWorkspace.js";
import {
  createDefaultScanPolicy,
  fingerprintScanPolicy,
  type ScanPolicy,
} from "../scanPolicy.js";

interface GraphContextCliOptions {
  goal?: string;
  redactRoot: boolean;
  includeVerification: boolean;
  intent: ContextTaskIntent;
}

function parseGraphContextArgv(argv: string[]) {
  const contextOptions: GraphContextCliOptions = {
    redactRoot: false,
    includeVerification: true,
    intent: "auto",
  };
  const stripped: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--goal") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("--goal requires a value.");
      }
      contextOptions.goal = normalizeGraphCliText(value);
      index += 1;
    } else if (arg === "--intent") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("--intent requires a value (auto|code|tests|security|docs|setup|graph|general).");
      }
      contextOptions.intent = parseContextTaskIntent(value);
      index += 1;
    } else if (arg === "--redact-root") {
      contextOptions.redactRoot = true;
    } else if (arg === "--include-verification") {
      contextOptions.includeVerification = true;
    } else if (arg === "--no-verification") {
      contextOptions.includeVerification = false;
    } else {
      stripped.push(arg);
    }
  }

  const parsed = parseGraphWorkspaceArgv(stripped, "context");
  if (parsed.positionals.length > 0) {
    throw new Error(`Unknown graph:context arguments: ${parsed.positionals.join(" ")}`);
  }

  return { graphOptions: parsed.options, contextOptions };
}

function buildRequestedCoverageForIntent(intent: ContextTaskIntent, goal?: string): ScanPolicy["requestedCoverage"] {
  if (intent === "docs") return { kinds: ["docs"] };
  if (intent === "security" || intent === "tests" || intent === "code") {
    return { kinds: ["tests", "docs", "security_source"] };
  }
  if (goal && /security|capability|ipc|preload/i.test(goal)) {
    return { kinds: ["tests", "docs", "security_source"] };
  }
  return undefined;
}

export async function runGraphContextCli(
  argv = process.argv.slice(2),
  emit: (document: string) => void = (document) => console.log(document)
) {
  const { graphOptions, contextOptions } = parseGraphContextArgv(argv);
  if (!graphOptions.json) warnIgnoredGraphCliOptions("context", graphOptions);
  const workspaceRoot = requireWorkspaceOption(graphOptions.workspace);
  const basePolicy = graphOptions.scanPolicy ?? createDefaultScanPolicy();
  const requestedCoverage = buildRequestedCoverageForIntent(contextOptions.intent, contextOptions.goal)
    ?? basePolicy.requestedCoverage;
  const scanPolicy: ScanPolicy = { ...basePolicy, requestedCoverage: undefined };
  // Reuse only observations from this invocation and the exact same workspace and policy.
  const observations = new Map<string, ReturnType<typeof collectWorkspaceFileFingerprints>>();
  const readFingerprints: typeof collectWorkspaceFileFingerprints = (root, options) => {
    const key = JSON.stringify([root, fingerprintScanPolicy(options?.scanPolicy ?? createDefaultScanPolicy())]);
    const existing = observations.get(key);
    if (existing) return existing;
    const pending = collectWorkspaceFileFingerprints(root, options);
    observations.set(key, pending);
    return pending;
  };
  const loaded = await loadWorkspaceUnifiedGraph(workspaceRoot, {
    refresh: graphOptions.refresh,
    scanPolicy,
    requestedCoverage,
    readFingerprints,
  });
  const { graph, fromCache } = loaded;
  const kernelProfile = loaded.kernelProfile ?? await detectWorkspaceKernelProfile(workspaceRoot);
  const diagnostics = requestedCoverage
    ? fromCache
      ? await collectScanPolicyDiagnostics(workspaceRoot, { ...scanPolicy, requestedCoverage })
      : loaded.scanPolicyDiagnostics
    : undefined;

  const handoffFreshness = await readHandoffFreshness(workspaceRoot, graph.generatedAt, undefined, readFingerprints);

  const harnessMetadata = loadHarnessWorkspaceMetadata(workspaceRoot);

  // The budget limits the document actually emitted (pretty JSON or Markdown, including the CLI fields added
  // below), measured in UTF-16 code units and excluding console.log's trailing newline.
  const toPayload = (candidate: GraphAgentContextPack) => ({
    ...candidate,
    fromCache,
    status: candidate.status,
    scanPolicyFingerprint: diagnostics?.policyFingerprint,
  });
  const renderDocument = graphOptions.json
    ? (candidate: GraphAgentContextPack) => JSON.stringify(toPayload(candidate), null, 2)
    : (candidate: GraphAgentContextPack) => renderGraphAgentContextMarkdown(toPayload(candidate));

  // Throws GraphContextBudgetError (nothing printed) when protected content cannot fit.
  const pack = buildGraphAgentContextPack(graph, {
    goal: contextOptions.goal,
    queryMode: graphOptions.queryMode,
    intent: contextOptions.intent,
    lens: graphOptions.lens,
    budget: graphOptions.budgetExplicit ? graphOptions.budget : DEFAULT_CONTEXT_CLI_BUDGET,
    renderForBudget: renderDocument,
    budgetRepresentation: graphOptions.json ? "pretty JSON" : "Markdown",
    workspaceRoot,
    redactRoot: contextOptions.redactRoot,
    kernelProfile,
    handoffFreshness,
    includeVerification: contextOptions.includeVerification,
    harnessMetadata: contextOptions.includeVerification ? harnessMetadata : undefined,
    contextNoiseDiagnostics: buildHarnessContextNoiseDiagnostics(workspaceRoot, graph, {
      metadata: harnessMetadata,
      kernelProfile,
    }),
    scanPolicyDiagnostics: diagnostics
      ? {
        policyFingerprint: diagnostics.policyFingerprint,
        coverage: diagnostics.coverage,
        skippedCountsByReason: diagnostics.skippedCountsByReason as Record<string, number>,
      }
      : undefined,
  });

  const payload = toPayload(pack);
  emit(renderDocument(pack));
  return payload;
}

const invokedPath = process.argv[1]?.replace(/\\/g, "/") ?? "";
if (!process.env.VITEST && /\/(?:src|dist)\/cli\/graphContext\.(?:ts|js)$/.test(invokedPath)) {
  runGraphContextCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
