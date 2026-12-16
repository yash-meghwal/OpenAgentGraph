/**
 * TEST-ONLY isolated child for the Roslyn relevance baseline.
 * Production modules must never import this file.
 */
import { isProxy as nodeIsProxy } from "node:util/types";
import { evaluateGraphRelevanceBaseline } from "@openagentgraph/shared";
import { runKernelWorkspaceScan } from "../scanner/kernel/scanKernel.js";

const fixtureAbs = process.argv[2];
const fixtureName = process.argv[3];
if (!fixtureAbs || !fixtureName) {
  process.stderr.write("usage: graphRelevanceBaselineFixture.child.ts <fixtureAbs> <fixtureName>\n");
  process.exit(2);
}

function formatChildFailure(e: unknown): string {
  try {
    if (e === null || e === undefined) return "failed";
    if (typeof e === "string") return e.slice(0, 2000);
    if (typeof e === "number" || typeof e === "boolean" || typeof e === "bigint") return `${e}`;
    if (typeof e !== "object" && typeof e !== "function") return "failed";
    try {
      if (nodeIsProxy(e)) return "failed: proxy";
    } catch {
      return "failed: proxy";
    }
    const stack = ownDataString(e, "stack");
    const message = ownDataString(e, "message");
    return (stack ?? message ?? "failed").slice(0, 2000);
  } catch {
    return "failed";
  }
}

function ownDataString(obj: object, key: string): string | null {
  let d: PropertyDescriptor | undefined;
  try {
    d = Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    return null;
  }
  if (!d || d.get !== undefined || d.set !== undefined || typeof d.value !== "string") return null;
  return d.value;
}

async function main(): Promise<void> {
  const scan = await runKernelWorkspaceScan(fixtureAbs, { captureStageTimings: true });
  const baseline = evaluateGraphRelevanceBaseline({
    fixture: fixtureName,
    graph: scan.unifiedGraph,
    stageTimings: scan.stageTimings,
  });
  const payload = {
    ok: true as const,
    fixture: fixtureName,
    stageIds: scan.stageTimings?.stages.map((entry) => entry.stage) ?? [],
    totalMs: scan.stageTimings?.totalMs ?? 0,
    baseline: {
      version: baseline.version,
      pathQuality: baseline.pathQuality.map((entry) => ({
        from: entry.from,
        to: entry.to,
        passed: entry.passed,
        metrics: { endpointFidelityOk: entry.metrics.endpointFidelityOk },
      })),
      queryMode: baseline.queryMode.map((entry) => ({ passed: entry.passed })),
      pathQualityPassRate: baseline.pathQualityPassRate,
      queryModePassRate: baseline.queryModePassRate,
    },
    symbols: scan.unifiedGraph.nodes.filter((node) => node.kind === "symbol").map((node) => node.label),
    paths: scan.unifiedGraph.nodes.map((node) => node.path ?? node.label),
  };
  process.stdout.write(Buffer.from(`${JSON.stringify(payload)}\n`, "utf8"));
}

void main().catch((e: unknown) => {
  process.stderr.write(`${formatChildFailure(e)}\n`);
  process.exit(1);
});
