import {
  queryUnifiedCodeGraph,
  summarizeEcosystemSupportForAgents,
} from "@openagentgraph/shared";
import {
  joinGraphCliPositionals,
  loadWorkspaceUnifiedGraph,
  parseGraphWorkspaceArgv,
  requireWorkspaceOption,
  warnIgnoredGraphCliOptions,
} from "./graphWorkspace.js";

export async function runGraphQueryCli(argv = process.argv.slice(2)) {
  const { options, positionals } = parseGraphWorkspaceArgv(argv, "query");
  if (!options.json) warnIgnoredGraphCliOptions("query", options);
  const workspaceRoot = requireWorkspaceOption(options.workspace);
  const query = joinGraphCliPositionals(positionals);
  if (!query) {
    throw new Error('graph:query requires a question, e.g. graph:query -- --workspace "<path>" "how does auth work?"');
  }

  const loaded = await loadWorkspaceUnifiedGraph(workspaceRoot, { refresh: options.refresh, scanPolicy: options.scanPolicy });
  const result = queryUnifiedCodeGraph(loaded.graph, query, {
    mode: options.dfs ? "dfs" : "bfs",
    budget: options.budget,
    lens: options.lens,
    intentMode: options.queryMode ?? "balanced",
  });

  const ecosystemSupport = summarizeEcosystemSupportForAgents({
    graph: loaded.graph,
    kernelProfile: loaded.kernelProfile,
  });

  const payload = {
    status: "graph_query_complete",
    workspaceRoot,
    fromCache: loaded.fromCache,
    lens: options.lens ?? "all",
    activeScannerIds: loaded.graph.activeScannerIds,
    ecosystemSupport,
    analyzers: loaded.graph.analyzers ?? [],
    query: result.query,
    mode: result.mode,
    queryMode: result.intent?.requestedMode ?? options.queryMode ?? "balanced",
    traversalMode: result.mode,
    intent: result.intent,
    truncated: result.truncated,
    seeds: result.seeds,
    nodes: result.nodes,
    edges: result.edges,
    communities: result.communities ?? [],
  };

  if (options.json) {
    console.log(JSON.stringify(payload, null, 2));
    return payload;
  }

  console.log(`Workspace: ${workspaceRoot}`);
  if (ecosystemSupport.length > 0) {
    console.log(`Ecosystem support: ${ecosystemSupport.map((row) => `${row.scannerId} (${row.tier})`).join(", ")}`);
  }
  console.log(`Query: ${result.query}`);
  console.log(`Query mode: ${payload.queryMode} (effective: ${result.intent?.effectiveMode ?? payload.queryMode})`);
  console.log(`Traversal: ${result.mode}${result.truncated ? " (truncated)" : ""}`);
  if (result.intent) {
    console.log(`Top selection: ${result.intent.topSelectionReason}`);
    if (result.intent.fallbackUsed) {
      console.log(`Fallback: ${result.intent.fallbackReason ?? "preferred surface unavailable"}`);
    }
    console.log(`Result mix: code=${result.intent.codeResultCount} docs=${result.intent.docResultCount}`);
  }
  if (result.seeds.length === 0) {
    console.log("No matching seed nodes.");
    return payload;
  }
  console.log(`Seeds: ${result.seeds.map((node) => node.label).join(", ")}`);
  if (payload.communities.length > 0) {
    console.log("Communities:");
    for (const community of payload.communities) {
      console.log(`- ${community.label}${community.path ? ` (${community.path})` : ""}: ${community.summary}`);
    }
  }
  for (const node of result.nodes) {
    const nodePath = node.path ? ` (${node.path})` : "";
    console.log(`- [${node.kind}] ${node.label}${nodePath}`);
  }
  return payload;
}

const invokedPath = process.argv[1]?.replace(/\\/g, "/") ?? "";
if (!process.env.VITEST && /\/(?:src|dist)\/cli\/graphQuery\.(?:ts|js)$/.test(invokedPath)) {
  runGraphQueryCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}