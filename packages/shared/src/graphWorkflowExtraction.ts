/**
 * YAML-aware GitHub Actions workflow verification extraction (Slice 4B).
 * Pure: no filesystem, no process execution, no providers.
 */
import yaml from "js-yaml";
import type { VerificationCommandCategory } from "./graphVerificationMap.js";

export const WORKFLOW_EXTRACTION_VERSION = "1.0";
export const WORKFLOW_MAX_BYTES = 256 * 1024;
export const WORKFLOW_MAX_DEPTH = 32;
export const WORKFLOW_MAX_VISITED_NODES = 4_000;
export const WORKFLOW_MAX_JOBS = 64;
export const WORKFLOW_MAX_STEPS_PER_JOB = 128;
export const WORKFLOW_MAX_ACCEPTED_COMMANDS = 256;
export const WORKFLOW_MAX_REJECTED_SAMPLES = 64;

export type VerificationCommandPhase =
  | "setup"
  | "build"
  | "test"
  | "lint"
  | "typecheck"
  | "other";

export type VerificationCommandRecord = {
  command: string;
  workingDirectory: string;
  sourceFile: string;
  jobId: string;
  stepIndex: number;
  stepName?: string;
  shell?: string;
  phase: VerificationCommandPhase;
  confidence: "high" | "medium" | "low";
  categoryHint?: VerificationCommandCategory;
};

export type VerificationRejectReasonCode =
  | "yaml_parse_error"
  | "yaml_key_or_metadata"
  | "env_assignment"
  | "shell_control_flow"
  | "heredoc_opener"
  | "heredoc_body"
  | "heredoc_terminator"
  | "comment_or_blank"
  | "non_executable_fragment"
  | "working_directory_escape"
  | "working_directory_absolute"
  | "unsupported_shell"
  | "empty_run"
  | "workflow_too_large"
  | "resource_limit"
  | "invalid_structure"
  | "compound_unexpanded"
  | "non_string_run";

export type VerificationRejectedCandidate = {
  raw: string;
  reasonCode: VerificationRejectReasonCode;
  detail: string;
  sourceFile: string;
  jobId?: string;
  stepIndex?: number;
};

export type WorkflowExtractionResult = {
  accepted: VerificationCommandRecord[];
  rejected: VerificationRejectedCandidate[];
};

const RUNNER_PREFIX =
  /^(npm|npx|pnpm|yarn|node|dotnet|go|cargo|make|cmake|ctest|mvn|gradle|\.\/gradlew|pytest|python|python3|pip|pip3|dart|flutter|eslint|tsc|vitest|jest|ruff|mypy|flake8|pylint|bash|sh|pwsh|powershell|cmd)\b/i;

const CONTROL_FLOW_LINE =
  /^(if|then|else|elif|fi|for|while|until|do|done|case|esac|select|function)\b/;

const SHELL_OPTION_LINE = /^(set\s+-[a-zA-Z]+|export\s+[A-Za-z_][A-Za-z0-9_]*=.*|unset\s+\S+)$/;

const ENV_ASSIGN_LINE = /^[A-Za-z_][A-Za-z0-9_]*=(?:[^=].*)?$/;

const GHA_METADATA_LINE =
  /^(working-directory|name|uses|with|env|id|if|timeout-minutes|continue-on-error|shell)\s*:/i;

function pushRejected(
  rejected: VerificationRejectedCandidate[],
  entry: VerificationRejectedCandidate
) {
  if (rejected.length >= WORKFLOW_MAX_REJECTED_SAMPLES) return;
  rejected.push({
    ...entry,
    raw: entry.raw.slice(0, 120),
    detail: entry.detail.slice(0, 200),
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function ownEntries(value: Record<string, unknown>): Array<[string, unknown]> {
  return Object.keys(value).map((key) => [key, value[key]]);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * Normalize working-directory to workspace-relative POSIX form.
 * Rejects absolute / UNC / drive / NUL / escape paths.
 */
export function normalizeWorkingDirectory(raw: string | undefined): {
  ok: true;
  value: string;
} | {
  ok: false;
  reason: VerificationRejectReasonCode;
  detail: string;
} {
  const input = (raw ?? ".").trim() || ".";
  if (input.includes("\0")) {
    return { ok: false, reason: "working_directory_escape", detail: "NUL byte in working-directory." };
  }
  let value = input.replace(/\\/g, "/").replace(/^\.\//, "");
  if (value.startsWith("/") || value.startsWith("//") || /^[a-zA-Z]:/.test(value)) {
    return { ok: false, reason: "working_directory_absolute", detail: "Absolute working-directory is not allowed." };
  }
  const segments = value.split("/").filter((s) => s.length > 0 && s !== ".");
  let depth = 0;
  for (const seg of segments) {
    if (seg === "..") {
      depth -= 1;
      if (depth < 0) {
        return { ok: false, reason: "working_directory_escape", detail: "working-directory escapes workspace." };
      }
    } else {
      depth += 1;
    }
  }
  value = segments.length === 0 ? "." : segments.join("/");
  return { ok: true, value };
}

function resolveWorkingDirectory(input: {
  stepCwd?: string;
  jobDefaultCwd?: string;
  workflowDefaultCwd?: string;
}): ReturnType<typeof normalizeWorkingDirectory> {
  const raw = input.stepCwd ?? input.jobDefaultCwd ?? input.workflowDefaultCwd ?? ".";
  return normalizeWorkingDirectory(raw);
}

function classifyPhaseAndCategory(command: string): {
  phase: VerificationCommandPhase;
  categoryHint: VerificationCommandCategory;
} {
  if (/npm (?:ci|install)\b|pnpm install|yarn install|pip install|pip3 install|dotnet restore|cargo fetch/i.test(command)) {
    return { phase: "setup", categoryHint: "install" };
  }
  if (/npm run install\b/.test(command)) {
    return { phase: "setup", categoryHint: "install" };
  }
  if (/npm (?:run )?test|vitest|jest|pytest|go test|cargo test|dotnet test|dart test|flutter test|mvn test|gradle test|ctest/i.test(command)) {
    return {
      phase: "test",
      categoryHint: /integration|e2e/i.test(command) ? "integration_test" : "unit_test",
    };
  }
  if (/npm run lint|eslint\b|ruff check|clippy/i.test(command)) {
    return { phase: "lint", categoryHint: "lint" };
  }
  if (/typecheck|tsc --noEmit|mypy\b/i.test(command)) {
    return { phase: "typecheck", categoryHint: "typecheck" };
  }
  if (/npm run (?:build|compile)|cargo build|dotnet build|go build|cmake\b|make\b|mvn package|gradle build/i.test(command)) {
    return { phase: "build", categoryHint: "build" };
  }
  if (/verify:graph|graph:check|verify:ci/i.test(command)) {
    return { phase: "other", categoryHint: "graph_verification" };
  }
  if (/graph:docs:check|docs:check/i.test(command)) {
    return { phase: "other", categoryHint: "docs_check" };
  }
  return { phase: "other", categoryHint: "build" };
}

function looksExecutable(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (GHA_METADATA_LINE.test(trimmed)) return false;
  if (CONTROL_FLOW_LINE.test(trimmed)) return false;
  if (SHELL_OPTION_LINE.test(trimmed)) return false;
  if (ENV_ASSIGN_LINE.test(trimmed) && !RUNNER_PREFIX.test(trimmed)) return false;
  if (/^(then|else|do|done|fi|esac)\s*$/i.test(trimmed)) return false;
  if (/^[{}()\[\]]+$/.test(trimmed)) return false;
  // Prefer known runners; also allow make targets / relative scripts with ./
  if (RUNNER_PREFIX.test(trimmed)) return true;
  if (/^\.\/[A-Za-z0-9._/-]+/.test(trimmed)) return true;
  return false;
}

/**
 * Conservative shell line filter: no full shell interpreter.
 * Returns accepted command lines and reject diagnostics for suppressed lines.
 */
export function filterShellScriptLines(
  script: string,
  meta: { sourceFile: string; jobId: string; stepIndex: number }
): { commands: string[]; rejected: VerificationRejectedCandidate[] } {
  const commands: string[] = [];
  const rejected: VerificationRejectedCandidate[] = [];
  const lines = script.replace(/\r\n/g, "\n").split("\n");
  let heredocTerminator: string | null = null;
  let continued = "";

  const flushContinued = () => {
    if (!continued.trim()) {
      continued = "";
      return;
    }
    const line = continued.trim();
    continued = "";
    considerLine(line);
  };

  const considerLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line) {
      pushRejected(rejected, {
        raw: rawLine,
        reasonCode: "comment_or_blank",
        detail: "Blank line suppressed.",
        sourceFile: meta.sourceFile,
        jobId: meta.jobId,
        stepIndex: meta.stepIndex,
      });
      return;
    }
    if (line.startsWith("#")) {
      pushRejected(rejected, {
        raw: line,
        reasonCode: "comment_or_blank",
        detail: "Comment suppressed.",
        sourceFile: meta.sourceFile,
        jobId: meta.jobId,
        stepIndex: meta.stepIndex,
      });
      return;
    }
    if (GHA_METADATA_LINE.test(line) || /^run:\s+/i.test(line)) {
      pushRejected(rejected, {
        raw: line,
        reasonCode: "yaml_key_or_metadata",
        detail: "YAML/step metadata fragment suppressed.",
        sourceFile: meta.sourceFile,
        jobId: meta.jobId,
        stepIndex: meta.stepIndex,
      });
      return;
    }

    const heredocMatch = line.match(/<<(-)?\s*['"]?(\w+)['"]?\s*$/);
    if (heredocMatch) {
      heredocTerminator = heredocMatch[2] ?? null;
      pushRejected(rejected, {
        raw: line,
        reasonCode: "heredoc_opener",
        detail: "Heredoc opener suppressed (body not verification product).",
        sourceFile: meta.sourceFile,
        jobId: meta.jobId,
        stepIndex: meta.stepIndex,
      });
      return;
    }

    if (CONTROL_FLOW_LINE.test(line) || /;\s*then\s*$/.test(line) || line === "then" || line.endsWith(" then")) {
      // "if …; then" and bare keywords
      if (/^if\b/.test(line) || /^(then|else|elif|fi|for|while|until|do|done|case|esac)\b/.test(line)) {
        pushRejected(rejected, {
          raw: line,
          reasonCode: "shell_control_flow",
          detail: "Shell control-flow scaffolding suppressed.",
          sourceFile: meta.sourceFile,
          jobId: meta.jobId,
          stepIndex: meta.stepIndex,
        });
        return;
      }
    }

    if (SHELL_OPTION_LINE.test(line)) {
      pushRejected(rejected, {
        raw: line,
        reasonCode: "shell_control_flow",
        detail: "Shell option/assignment suppressed.",
        sourceFile: meta.sourceFile,
        jobId: meta.jobId,
        stepIndex: meta.stepIndex,
      });
      return;
    }

    if (ENV_ASSIGN_LINE.test(line) && !RUNNER_PREFIX.test(line)) {
      pushRejected(rejected, {
        raw: line,
        reasonCode: "env_assignment",
        detail: "Environment assignment suppressed.",
        sourceFile: meta.sourceFile,
        jobId: meta.jobId,
        stepIndex: meta.stepIndex,
      });
      return;
    }

    // Strip simple trailing control noise: "npm test; fi" already split by lines typically
    let candidate = line.replace(/\s*(?:&&|\|\|)\s*$/, "").trim();
    // Drop leading "then " if any slipped through
    candidate = candidate.replace(/^then\s+/, "");

    if (!looksExecutable(candidate)) {
      pushRejected(rejected, {
        raw: line,
        reasonCode: "non_executable_fragment",
        detail: "Line is not a recognized executable verification command.",
        sourceFile: meta.sourceFile,
        jobId: meta.jobId,
        stepIndex: meta.stepIndex,
      });
      return;
    }

    // Too complex compound with nested ifs — reject
    if (/\b(if|for|while|case)\b/.test(candidate) && !RUNNER_PREFIX.test(candidate)) {
      pushRejected(rejected, {
        raw: line,
        reasonCode: "compound_unexpanded",
        detail: "Complex compound/control-flow line rejected.",
        sourceFile: meta.sourceFile,
        jobId: meta.jobId,
        stepIndex: meta.stepIndex,
      });
      return;
    }

    commands.push(candidate);
  };

  for (const rawLine of lines) {
    if (heredocTerminator !== null) {
      const trimmed = rawLine.trim();
      if (trimmed === heredocTerminator) {
        pushRejected(rejected, {
          raw: trimmed,
          reasonCode: "heredoc_terminator",
          detail: "Heredoc terminator suppressed.",
          sourceFile: meta.sourceFile,
          jobId: meta.jobId,
          stepIndex: meta.stepIndex,
        });
        heredocTerminator = null;
      } else {
        pushRejected(rejected, {
          raw: rawLine,
          reasonCode: "heredoc_body",
          detail: "Heredoc body line suppressed.",
          sourceFile: meta.sourceFile,
          jobId: meta.jobId,
          stepIndex: meta.stepIndex,
        });
      }
      continue;
    }

    // Line continuation with trailing backslash
    if (/\\\s*$/.test(rawLine) && !rawLine.trimStart().startsWith("#")) {
      continued += rawLine.replace(/\\\s*$/, " ");
      continue;
    }
    if (continued) {
      continued += rawLine;
      flushContinued();
      continue;
    }

    considerLine(rawLine);
  }
  flushContinued();
  if (heredocTerminator !== null) {
    pushRejected(rejected, {
      raw: heredocTerminator,
      reasonCode: "heredoc_body",
      detail: "Unterminated heredoc body suppressed at EOF.",
      sourceFile: meta.sourceFile,
      jobId: meta.jobId,
      stepIndex: meta.stepIndex,
    });
  }

  return { commands, rejected };
}

type WalkState = {
  visited: WeakSet<object>;
  visitCount: number;
  depth: number;
  exceeded: boolean;
};

function walkAllowed(
  value: unknown,
  state: WalkState,
  depth: number
): boolean {
  if (state.exceeded) return false;
  if (depth > WORKFLOW_MAX_DEPTH) {
    state.exceeded = true;
    return false;
  }
  if (value !== null && typeof value === "object") {
    if (state.visited.has(value as object)) {
      // Alias cycle — stop descending this branch without hard-failing whole workflow
      return false;
    }
    state.visitCount += 1;
    if (state.visitCount > WORKFLOW_MAX_VISITED_NODES) {
      state.exceeded = true;
      return false;
    }
    state.visited.add(value as object);
  }
  return true;
}

function readDefaultsRunCwd(defaults: unknown, state: WalkState, depth: number): string | undefined {
  if (!isPlainObject(defaults) || !walkAllowed(defaults, state, depth)) return undefined;
  const run = defaults.run;
  if (!isPlainObject(run) || !walkAllowed(run, state, depth + 1)) return undefined;
  return asString(run["working-directory"]);
}

/**
 * Extract verification commands from a GitHub Actions workflow YAML document.
 */
export function extractGitHubActionsVerificationCommands(
  text: string,
  sourceFile: string
): WorkflowExtractionResult {
  const accepted: VerificationCommandRecord[] = [];
  const rejected: VerificationRejectedCandidate[] = [];

  if (Buffer.byteLength(text, "utf8") > WORKFLOW_MAX_BYTES) {
    pushRejected(rejected, {
      raw: sourceFile,
      reasonCode: "workflow_too_large",
      detail: `Workflow exceeds ${WORKFLOW_MAX_BYTES} byte cap.`,
      sourceFile,
    });
    return { accepted, rejected };
  }

  let doc: unknown;
  try {
    // DEFAULT_SCHEMA: built-in safe schema, no custom JS types/functions.
    // Retained (not CORE_SCHEMA-only) so ordinary GHA scalars and merge keys parse
    // as expected; we never execute tags and only walk own jobs/steps string `run` fields.
    // YAML 1.1 boolean-ish keys: we do not iterate workflow root for commands—only
    // `jobs` mapping—so an `on` trigger key cannot become a command even if coerced.
    // Pin js-yaml >=4.3.1 for GHSA-52cp-r559-cp3m; caps remain defense-in-depth.
    doc = yaml.load(text, {
      schema: yaml.DEFAULT_SCHEMA,
      json: false,
      onWarning: () => {
        /* ignore non-fatal warnings */
      },
    });
  } catch {
    pushRejected(rejected, {
      raw: sourceFile,
      reasonCode: "yaml_parse_error",
      detail: "Workflow YAML failed to parse; no commands extracted.",
      sourceFile,
    });
    return { accepted, rejected };
  }

  const state: WalkState = {
    visited: new WeakSet(),
    visitCount: 0,
    depth: 0,
    exceeded: false,
  };

  if (!isPlainObject(doc) || !walkAllowed(doc, state, 0)) {
    pushRejected(rejected, {
      raw: sourceFile,
      reasonCode: "invalid_structure",
      detail: "Workflow root must be a mapping.",
      sourceFile,
    });
    return { accepted, rejected };
  }

  const jobs = doc.jobs;
  if (!isPlainObject(jobs)) {
    pushRejected(rejected, {
      raw: sourceFile,
      reasonCode: "invalid_structure",
      detail: "Workflow missing jobs mapping.",
      sourceFile,
    });
    return { accepted, rejected };
  }
  if (!walkAllowed(jobs, state, 1)) {
    pushRejected(rejected, {
      raw: sourceFile,
      reasonCode: "resource_limit",
      detail: "Jobs node failed traversal bounds.",
      sourceFile,
    });
    return { accepted, rejected };
  }

  const workflowDefaultCwd = readDefaultsRunCwd(doc.defaults, state, 1);
  const jobEntries = ownEntries(jobs);
  if (jobEntries.length > WORKFLOW_MAX_JOBS) {
    pushRejected(rejected, {
      raw: sourceFile,
      reasonCode: "resource_limit",
      detail: `Job count exceeds ${WORKFLOW_MAX_JOBS}.`,
      sourceFile,
    });
    return { accepted, rejected };
  }

  for (const [jobId, jobValue] of jobEntries) {
    if (state.exceeded) break;
    if (!isPlainObject(jobValue) || !walkAllowed(jobValue, state, 2)) continue;
    const jobDefaultCwd = readDefaultsRunCwd(jobValue.defaults, state, 3);
    const steps = jobValue.steps;
    if (!Array.isArray(steps)) continue;
    if (!walkAllowed(steps, state, 3)) continue;
    if (steps.length > WORKFLOW_MAX_STEPS_PER_JOB) {
      pushRejected(rejected, {
        raw: jobId,
        reasonCode: "resource_limit",
        detail: `Step count for job exceeds ${WORKFLOW_MAX_STEPS_PER_JOB}.`,
        sourceFile,
        jobId,
      });
      continue;
    }

    let stepIndex = -1;
    for (const step of steps) {
      if (state.exceeded) break;
      stepIndex += 1;
      if (!isPlainObject(step) || !walkAllowed(step, state, 4)) continue;
      const run = step.run;
      if (run === undefined || run === null) continue;
      if (typeof run !== "string") {
        pushRejected(rejected, {
          raw: typeof run,
          reasonCode: "non_string_run",
          detail: "step.run must be a string scalar.",
          sourceFile,
          jobId,
          stepIndex,
        });
        continue;
      }
      if (!run.trim()) {
        pushRejected(rejected, {
          raw: "",
          reasonCode: "empty_run",
          detail: "Empty run body.",
          sourceFile,
          jobId,
          stepIndex,
        });
        continue;
      }

      const stepCwd = asString(step["working-directory"]);
      const shell = asString(step.shell);
      const stepName = asString(step.name);
      const cwdResult = resolveWorkingDirectory({
        stepCwd,
        jobDefaultCwd,
        workflowDefaultCwd,
      });
      if (!cwdResult.ok) {
        pushRejected(rejected, {
          raw: stepCwd ?? jobDefaultCwd ?? workflowDefaultCwd ?? ".",
          reasonCode: cwdResult.reason,
          detail: cwdResult.detail,
          sourceFile,
          jobId,
          stepIndex,
        });
        continue;
      }

      const filtered = filterShellScriptLines(run, { sourceFile, jobId, stepIndex });
      for (const r of filtered.rejected) pushRejected(rejected, r);

      for (const command of filtered.commands) {
        if (accepted.length >= WORKFLOW_MAX_ACCEPTED_COMMANDS) {
          pushRejected(rejected, {
            raw: command,
            reasonCode: "resource_limit",
            detail: "Accepted command cap reached.",
            sourceFile,
            jobId,
            stepIndex,
          });
          break;
        }
        const { phase, categoryHint } = classifyPhaseAndCategory(command);
        accepted.push({
          command,
          workingDirectory: cwdResult.value,
          sourceFile,
          jobId,
          stepIndex,
          stepName,
          shell,
          phase,
          confidence: "high",
          categoryHint,
        });
      }
    }
  }

  if (state.exceeded) {
    pushRejected(rejected, {
      raw: sourceFile,
      reasonCode: "resource_limit",
      detail: "Traversal depth or visit bound exceeded; partial extraction discarded for safety.",
      sourceFile,
    });
    // Fail closed on resource limits: do not return partial accepted list
    return { accepted: [], rejected };
  }

  return { accepted, rejected };
}

export function commandsFromWorkflowTextsSafe(
  workflowTexts: Record<string, string>
): {
  records: VerificationCommandRecord[];
  rejected: VerificationRejectedCandidate[];
} {
  const records: VerificationCommandRecord[] = [];
  const rejected: VerificationRejectedCandidate[] = [];
  const paths = Object.keys(workflowTexts).sort((a, b) => a.localeCompare(b));
  for (const sourceFile of paths) {
    const result = extractGitHubActionsVerificationCommands(workflowTexts[sourceFile] ?? "", sourceFile);
    records.push(...result.accepted);
    for (const r of result.rejected) pushRejected(rejected, r);
  }
  return { records, rejected };
}
