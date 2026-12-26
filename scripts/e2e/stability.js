// Stability runs: `--repeat N` reruns the whole gate and summarizes flakiness.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../../e2e/helpers/profile.js";
import { ARTIFACT_DIR, reportSelfHashMatches } from "./common.js";
import {
  buildCoreRunPlan,
  createE2eRunId,
  partialRunKind,
  runArtifactPaths,
} from "./core.js";
import { EXPECTED_SCENARIOS } from "./manifest.js";

/**
 * The report file the gate writes for one run: the canonical full-suite report,
 * or the latest-report path of the core or ad-hoc evidence directory.
 */
export function gateReportFile({
  profile = null,
  fullSuite,
  platform,
  arch,
  root = ARTIFACT_DIR,
  runId,
}) {
  const kind = partialRunKind({ profileName: profile, fullSuite });
  if (kind) {
    return runArtifactPaths({ kind, root, platform, arch, runId })
      .latestReportPath;
  }
  return path.join(root, `e2e-report-${platform}-${arch}.json`);
}

/** `--repeat N` (or ROSI_E2E_REPEAT=N) reruns the whole suite N times. */
export function parseRepeat(argv, env = process.env) {
  const index = argv.indexOf("--repeat");
  const raw = index >= 0 ? argv[index + 1] : env.ROSI_E2E_REPEAT;
  if (raw === undefined) return 1;
  const times = Number(raw);
  if (!Number.isInteger(times) || times < 1 || times > 100) {
    throw new Error(`--repeat needs a whole number from 1 to 100, got ${raw}`);
  }
  return times;
}

/** Return only a parseable gate report written by this exact invocation. */
export function reportForRun(file, runId) {
  if (!fs.existsSync(file)) return null;
  try {
    const report = JSON.parse(fs.readFileSync(file, "utf8"));
    return report?.runId === runId ? report : null;
  } catch {
    return null;
  }
}

/**
 * Per-scenario outcome across repeated runs. A scenario that passed in some
 * runs and failed or never reported in others is flaky.
 */
export function summarizeStability(runs) {
  const names = new Set([
    ...runs.flatMap((run) => run.expected ?? EXPECTED_SCENARIOS),
    ...runs.flatMap((run) => run.passed),
    ...runs.flatMap((run) => run.skipped),
    ...runs.flatMap((run) => run.failed ?? []),
  ]);
  const scenarios = [...names].sort().map((name) => {
    const eligible = runs.filter(
      (run) =>
        (run.expected ?? EXPECTED_SCENARIOS).includes(name) ||
        run.passed.includes(name) ||
        run.skipped.includes(name) ||
        (run.failed ?? []).includes(name),
    );
    const passed = eligible.filter((run) => run.passed.includes(name)).length;
    const skipped = eligible.filter((run) => run.skipped.includes(name)).length;
    const failed = eligible.filter(
      (run) => !run.passed.includes(name) && !run.skipped.includes(name),
    ).length;
    return { name, passed, skipped, failed };
  });
  return {
    runs: runs.length,
    failedRuns: runs.filter((run) => run.error).map((run) => run.run),
    flaky: scenarios
      .filter((scenario) => scenario.passed > 0 && scenario.failed > 0)
      .map((scenario) => scenario.name),
    alwaysFailing: scenarios
      .filter((scenario) => scenario.passed === 0 && scenario.failed > 0)
      .map((scenario) => scenario.name),
    scenarios,
  };
}

/**
 * Throws unless a stability summary describes the full suite. Only a summary
 * that passes this check may be written to the canonical
 * e2e-stability-<platform>-<arch>.json, and release evidence must reject any
 * summary that fails it.
 */
export function assertFullStabilitySummary(summary) {
  const scope = summary?.scope ?? {};
  const problems = [];
  if (summary?.fullSuite !== true) problems.push("fullSuite is not true");
  if (scope.kind !== "full") problems.push(`scope is ${scope.kind ?? "unset"}`);
  if (summary?.profile) problems.push(`profile is ${summary.profile}`);
  if (scope.onlySpec) problems.push(`ROSI_E2E_ONLY is ${scope.onlySpec}`);
  if ((scope.groups ?? []).length > 0) {
    problems.push(`groups are ${scope.groups.join(",")}`);
  }
  if (problems.length > 0) {
    throw new Error(
      `refusing to record a partial stability run as full-suite evidence: ${problems.join("; ")}`,
    );
  }
  return summary;
}

const digest = (bytes) =>
  crypto.createHash("sha256").update(bytes).digest("hex");

export function archiveRunEvidence(report, dir, root = REPO_ROOT) {
  const entries = [];
  const seen = new Set();
  function archive(relative, bytes, expected) {
    if (seen.has(relative)) return;
    seen.add(relative);
    const file = path.join(dir, relative);
    const hash = digest(bytes);
    if (expected && hash !== expected)
      throw new Error("Screenshot changed before archive: " + relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes, { flag: "wx" });
    entries.push({
      file: path.relative(root, file).split(path.sep).join("/"),
      sha256: hash,
    });
  }
  archive("report.json", Buffer.from(JSON.stringify(report, null, 2) + "\n"));
  const evidence = (relative, expected) => {
    if (!relative) return;
    const from = path.resolve(root, relative);
    const prefix = path.join(root, "e2e", "artifacts") + path.sep;
    if (
      !from.startsWith(prefix) ||
      !fs.realpathSync(from).startsWith(fs.realpathSync(prefix) + path.sep)
    )
      throw new Error("Invalid evidence path " + relative);
    archive(path.relative(root, from), fs.readFileSync(from), expected);
  };
  for (const shot of report.screenshots ?? []) evidence(shot.path, shot.sha256);
  for (const item of report.scenarios ?? []) {
    for (const record of [item, ...(item.reports ?? [])]) {
      if (typeof record.report === "string") evidence(record.report);
      evidence(record.reportPath);
    }
  }
  return {
    runId: report.runId,
    commit: report.commit,
    sourceTree: report.sourceTree,
    worktreeDirty: report.worktreeDirty,
    worktreeStatusSha256: report.worktreeStatusSha256,
    binarySha256: report.binarySha256,
    identity: runEvidenceIdentity(report),
    entries,
  };
}

export function runEvidenceIdentity(report) {
  const keys = [
    "commit",
    "sourceTree",
    "worktreeStatusSha256",
    "worktreeDirty",
    "localCargoConfigSha256",
    "cargoRustflags",
    "binarySha256",
    "sidecarSha256",
    "node",
    "packageLockSha256",
    "cargoLockSha256",
    "npmInstallIdentity",
    "expectedScenarios",
  ];
  return digest(JSON.stringify(keys.map((key) => report[key])));
}

export function verifyArchivedRun(archive, identity, root = REPO_ROOT) {
  if (!archive || archive.identity !== identity)
    throw new Error("Stability inputs changed between runs");
  for (const { file, sha256 } of archive.entries) {
    if (digest(fs.readFileSync(path.resolve(root, file))) !== sha256)
      throw new Error("Archived evidence changed: " + file);
  }
}

export async function runStability(
  times,
  runGate,
  { profile = null, fullSuite = true, onlySpec = null, groups = [] } = {},
) {
  const stabilityId = `stability-${createE2eRunId()}`;
  // Core, ad-hoc (ROSI_E2E_ONLY) and group repeats write under their own run
  // directory. Only a full-suite repeat may touch the canonical summary.
  const partialKind = partialRunKind({ profileName: profile, fullSuite });
  const partialPaths = partialKind
    ? runArtifactPaths({
        kind: partialKind,
        platform: process.platform,
        arch: process.arch,
        runId: stabilityId,
      })
    : null;
  const reportFile = gateReportFile({
    profile,
    fullSuite,
    platform: process.platform,
    arch: process.arch,
    runId: stabilityId,
  });
  const runDir = partialPaths
    ? path.join(partialPaths.runDir, "runs")
    : path.join(
        ARTIFACT_DIR,
        "stability",
        `${process.platform}-${process.arch}`,
        stabilityId,
        "runs",
      );
  fs.mkdirSync(runDir, { recursive: true });
  const runs = [];
  const previousRunId = process.env.ROSI_E2E_RUN_ID;
  const previousReuse = process.env.ROSI_E2E_REUSE;
  for (let run = 1; run <= times; run += 1) {
    console.log(`\n=== E2E stability run ${run}/${times} ===`);
    // Later runs request reuse, but the build policy honors it only for an
    // explicit fresh ROSI_E2E_ONLY spec; full and core runs rebuild incrementally.
    if (run > 1) process.env.ROSI_E2E_REUSE = "1";
    const runId = createE2eRunId();
    process.env.ROSI_E2E_RUN_ID = runId;
    let error = null;
    try {
      await runGate();
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
    }
    const report = reportForRun(reportFile, runId);
    if (!report) {
      const reason = `E2E report for run ${runId} was not written; refusing stale evidence`;
      error = error ? `${error}; ${reason}` : reason;
    }
    const snapshot = report ?? {
      run,
      runId,
      reportUnavailable: true,
      error,
      scenarios: [],
    };
    fs.writeFileSync(
      path.join(runDir, `run-${run}.json`),
      `${JSON.stringify(snapshot, null, 2)}\n`,
    );
    let archive;
    if (report) {
      try {
        if (!reportSelfHashMatches(report))
          throw new Error("Gate report digest did not match");
        archive = archiveRunEvidence(report, path.join(runDir, runId));
        if (!report.passed) error ??= "Gate report records a failure";
      } catch (problem) {
        error = [error, problem.message].filter(Boolean).join("; ");
      }
    }
    runs.push({
      run,
      archive,
      error,
      passed: (report?.scenarios ?? [])
        .filter((scenario) => scenario.status === "passed")
        .map((scenario) => scenario.name),
      skipped: (report?.scenarios ?? [])
        .filter((scenario) => scenario.status === "skipped")
        .map((scenario) => scenario.name),
      failed: (report?.scenarios ?? [])
        .filter((scenario) => scenario.status === "failed")
        .map((scenario) => scenario.name),
      expected:
        report?.expectedScenarios ??
        (profile === "core"
          ? buildCoreRunPlan().expectedScenarios
          : EXPECTED_SCENARIOS),
    });
  }
  if (previousRunId === undefined) delete process.env.ROSI_E2E_RUN_ID;
  else process.env.ROSI_E2E_RUN_ID = previousRunId;
  if (previousReuse === undefined) delete process.env.ROSI_E2E_REUSE;
  else process.env.ROSI_E2E_REUSE = previousReuse;
  const reference = runs.find((run) => run.archive)?.archive;
  for (const run of runs) {
    try {
      verifyArchivedRun(run.archive, reference?.identity);
    } catch (error) {
      run.error ??= error.message;
    }
  }
  const summary = {
    evidence: runs.map(({ run, error, archive }) => ({ run, error, archive })),
    app: "ROSI",
    ...(profile ? { profile } : {}),
    platform: process.platform,
    arch: process.arch,
    commit: reference?.commit ?? null,
    worktreeDirty: reference?.worktreeDirty ?? null,
    worktreeStatusSha256: reference?.worktreeStatusSha256 ?? null,
    finishedAt: new Date().toISOString(),
    fullSuite: partialKind === null,
    scope: {
      kind: partialKind ?? "full",
      profile,
      onlySpec,
      groups: [...groups],
    },
    ...summarizeStability(runs),
  };
  summary.reportSha256 = crypto
    .createHash("sha256")
    .update(JSON.stringify(summary, null, 2))
    .digest("hex");
  const file = partialPaths
    ? path.join(partialPaths.runDir, "stability-report.json")
    : path.join(
        ARTIFACT_DIR,
        `e2e-stability-${process.platform}-${process.arch}.json`,
      );
  if (!partialPaths) {
    assertFullStabilitySummary(summary);
    fs.writeFileSync(
      path.join(runDir, "..", "stability-report.json"),
      JSON.stringify(summary, null, 2) + "\n",
    );
  }
  fs.writeFileSync(file, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(
    `\nStability: ${times - summary.failedRuns.length}/${times} runs passed; ` +
      `flaky: ${summary.flaky.join(", ") || "none"}; ` +
      `always failing: ${summary.alwaysFailing.join(", ") || "none"}`,
  );
  console.log(
    `Stability evidence written to ${path.relative(REPO_ROOT, file)}`,
  );
  if (summary.failedRuns.length > 0) {
    throw new Error(`E2E failed in run(s) ${summary.failedRuns.join(", ")}`);
  }
}
