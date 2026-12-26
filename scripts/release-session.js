import crypto from "crypto";
import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import { fileURLToPath, pathToFileURL } from "url";
import {
  npmInstallIdentityProblems,
  readNpmInstallIdentity,
} from "./npm-install-identity.js";
import {
  discoverV5Fixes,
  e2eRunPlan,
  SCREENSHOT_SCENARIO_NAMES,
  scenarioOutcomeProblems,
} from "./test-e2e.js";
import {
  QUALITY_GATE_RELATIVE_PATH,
  RELEASE_SESSION_RELATIVE_PATH,
  isIgnorableReleaseDirtyPath,
  localCargoConfigSha256,
  cargoRustflagsFingerprint,
  gitWorktreeState,
  porcelainPaths,
} from "./e2e/common.js";
import {
  archiveRunEvidence,
  runEvidenceIdentity,
  verifyArchivedRun,
} from "./e2e/stability.js";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(scriptDirectory, "..");
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const HEX_SHA256 = /^[a-f0-9]{64}$/i;
const HEX_GIT = /^[a-f0-9]{40}$/i;

function command(commandName, args, root) {
  // trimEnd only: git porcelain uses " M path" / "M  path". trim() would turn
  // the first into "M path" and break XY/path parsing (schema ignore fails).
  return execFileSync(commandName, args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

function sha256File(filePath) {
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(filePath))
    .digest("hex");
}

function sha256Text(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function checkedNpmInstallHash(root) {
  const installed = readNpmInstallIdentity(root);
  const problems = npmInstallIdentityProblems(installed);
  if (problems.length)
    throw new Error(
      "Installed build tools differ from the lock. Run npm ci. " +
        problems.join("; "),
    );
  return sha256Text(JSON.stringify(installed));
}

export function qualityGateInputs(root = defaultRoot) {
  const state = gitWorktreeState(root);
  if (!state.worktreeStatusSha256)
    throw new Error("Cannot identify the quality gate working tree.");
  return {
    ...currentReleaseIdentity(root),
    worktreeDirty: state.worktreeDirty,
    worktreeStatusSha256: state.worktreeStatusSha256,
  };
}

function currentReleaseIdentity(root = defaultRoot) {
  const packageJson = JSON.parse(
    fs.readFileSync(path.join(root, "package.json"), "utf8"),
  );
  return {
    version: String(packageJson.version ?? ""),
    commit: command("git", ["rev-parse", "HEAD"], root),
    sourceTree: command("git", ["rev-parse", "HEAD^{tree}"], root),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    npmInstallSha256: checkedNpmInstallHash(root),
    cargoFlagsSha256: sha256Text(JSON.stringify(cargoRustflagsFingerprint())),
    localCargoConfigSha256: localCargoConfigSha256(root),
    rustc: command("rustc", ["--version"], root),
    packageLockSha256: sha256File(path.join(root, "package-lock.json")),
    cargoLockSha256: sha256File(path.join(root, "src-tauri", "Cargo.lock")),
  };
}

function validateIdentity(record, expected, label) {
  for (const [key, value] of Object.entries(expected)) {
    if (record[key] !== value) {
      throw new Error(
        `${label} ${key} does not match this checkout/environment.`,
      );
    }
  }
}

function validateReleaseSession(
  session,
  expected,
  { now = Date.now(), maxAgeMs = DEFAULT_MAX_AGE_MS } = {},
) {
  if (!session || typeof session !== "object") {
    throw new Error("Release build session is not an object.");
  }
  if (!Number.isFinite(session.startedAt)) {
    throw new Error("Release build session has no valid start time.");
  }
  const age = now - session.startedAt;
  if (age < 0 || age > maxAgeMs) {
    throw new Error(
      "Release build session is expired; run release:prepare again.",
    );
  }

  validateIdentity(session, expected, "Release build session");
  if (!["full", "build-vm-partial"].includes(session.qualityGateScope)) {
    throw new Error(
      "Release build session has no accepted quality-gate scope.",
    );
  }
  if (!HEX_SHA256.test(session.qualityGateArtifactSha256 || "")) {
    throw new Error(
      "Release build session has no quality-gate artifact identity.",
    );
  }
  if (
    !Number.isFinite(session.qualityGateCompletedAt) ||
    session.qualityGateCompletedAt >= session.startedAt
  ) {
    throw new Error("Release build session has no valid quality-gate proof.");
  }
  return session;
}

function validateQualityGate(
  qualityGate,
  expected,
  { now = Date.now(), maxAgeMs = DEFAULT_MAX_AGE_MS } = {},
) {
  if (!qualityGate || typeof qualityGate !== "object") {
    throw new Error("Release quality-gate proof is not an object.");
  }
  if (!Number.isFinite(qualityGate.completedAt)) {
    throw new Error("Release quality-gate proof has no valid completion time.");
  }
  const age = now - qualityGate.completedAt;
  if (age < 0 || age > maxAgeMs) {
    throw new Error(
      "Release quality-gate proof is expired; run test:all again.",
    );
  }
  validateIdentity(qualityGate, expected, "Release quality-gate proof");
  if (!HEX_GIT.test(qualityGate.sourceTree || "")) {
    throw new Error("Release quality-gate proof has no source-tree identity.");
  }
  if (qualityGate.scope === "full") {
    const e2e = qualityGate.e2e;
    if (
      e2e?.status !== "passed" ||
      e2e.platform !== expected.platform ||
      e2e.arch !== expected.arch ||
      !HEX_SHA256.test(e2e.reportSha256 || "") ||
      !HEX_SHA256.test(e2e.binarySha256 || "") ||
      !Number.isFinite(e2e.finishedAt) ||
      e2e.finishedAt > qualityGate.completedAt ||
      now - e2e.finishedAt > maxAgeMs
    ) {
      throw new Error(
        "Full release proof requires fresh same-platform E2E and binary artifacts.",
      );
    }
  } else if (qualityGate.scope === "build-vm-partial") {
    // Build VMs skip the GUI E2E suite, so no E2E report binds the local Cargo
    // config here. The proof records its hash instead, and
    // verifyQualityGateEvidence compares it with the config on disk.
    if (qualityGate.e2e?.status !== "skipped") {
      throw new Error(
        "Skipped-E2E build-VM proof must record the skipped E2E suite.",
      );
    }
  } else {
    throw new Error("Release quality-gate proof has no accepted scope.");
  }
  return qualityGate;
}

function clearQualityGateProof(root = defaultRoot) {
  fs.rmSync(path.join(root, QUALITY_GATE_RELATIVE_PATH), { force: true });
}

function qualityArchiveRoot(root, digest) {
  if (!HEX_SHA256.test(digest)) throw new Error("Missing E2E report hash.");
  return path.join(root, "e2e", "artifacts", "quality", digest);
}

export function retainFullE2eEvidence(root, e2e, report) {
  const dir = qualityArchiveRoot(root, e2e.reportSha256);
  const archive = archiveRunEvidence(report, dir, root);
  return {
    ...e2e,
    reportPath: path
      .relative(root, path.join(dir, "report.json"))
      .split(path.sep)
      .join("/"),
    archive,
  };
}

function expectedE2eEvidencePaths(root, identity) {
  const binary = process.platform === "win32" ? "rosi.exe" : "rosi";
  return {
    reportPath: path.join(
      root,
      "e2e",
      "artifacts",
      `e2e-report-${identity.platform}-${identity.arch}.json`,
    ),
    binaryPath: path.join(root, "src-tauri", "target", "debug", binary),
  };
}

function fullSuiteExpectedScenarios(root) {
  const v5AreaNames = discoverV5Fixes(path.join(root, "e2e", "v5-fixes")).map(
    (area) => area.area,
  );
  return e2eRunPlan({ onlySpec: null, v5AreaNames }).expectedScenarios;
}

/**
 * A git-ignored local Cargo config changes how the binary is built. The report
 * records its hash, and it must equal the one on disk now. A report from an
 * older gate has no hash, which only matches a checkout with no such config.
 */
export function localCargoConfigProblem(report, root) {
  let current;
  try {
    current = localCargoConfigSha256(root);
  } catch (error) {
    return `The local Cargo config cannot be read: ${error instanceof Error ? error.message : String(error)}`;
  }
  if ((report.localCargoConfigSha256 ?? null) !== current) {
    return "Release evidence was built with a different local Cargo config than this checkout has; rerun the quality gate.";
  }
  return null;
}

export function verifyFullE2eEvidence(proof, root, identity) {
  const paths = expectedE2eEvidencePaths(root, identity);
  const { binaryPath } = paths;
  const archive = proof.e2e.archive;
  const evidenceRoot = archive
    ? qualityArchiveRoot(root, proof.e2e.reportSha256)
    : root;
  const reportPath = archive
    ? path.join(evidenceRoot, "report.json")
    : paths.reportPath;
  let report;
  try {
    report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Full E2E evidence report is missing or invalid: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const { reportSha256: embeddedSha, ...reportBody } = report;
  if (archive) {
    if (
      archive.runId !== report.runId ||
      !archive.entries?.length ||
      archive.entries.some(
        ({ file }) =>
          !path.resolve(root, file).startsWith(evidenceRoot + path.sep),
      )
    )
      throw new Error("Invalid retained E2E evidence.");
    verifyArchivedRun(archive, runEvidenceIdentity(report), root);
  }
  if (report.worktreeDirty === true) {
    throw new Error(
      "Full E2E evidence was recorded from a dirty worktree; rerun the E2E gate from a clean checkout.",
    );
  }
  if (
    report.worktreeDirty !== false ||
    !HEX_SHA256.test(report.worktreeStatusSha256 || "")
  ) {
    throw new Error(
      "Full E2E evidence has no worktree state; rerun the E2E gate with this version of the gate.",
    );
  }
  const cargoConfigProblem = localCargoConfigProblem(report, root);
  if (cargoConfigProblem) throw new Error(cargoConfigProblem);
  let installedNpmIdentity;
  try {
    installedNpmIdentity = readNpmInstallIdentity(root);
  } catch (error) {
    throw new Error(
      `Installed npm package identity is missing or unreadable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const npmProblems = npmInstallIdentityProblems(installedNpmIdentity);
  if (
    npmProblems.length > 0 ||
    JSON.stringify(report.npmInstallIdentity) !==
      JSON.stringify(installedNpmIdentity) ||
    JSON.stringify(report.npmInstallIdentityAtEnd) !==
      JSON.stringify(installedNpmIdentity)
  ) {
    const details = npmProblems.length
      ? npmProblems.join("; ")
      : "the E2E report does not match the currently installed package versions";
    throw new Error(
      `Full E2E evidence has a different or stale installed npm package identity: ${details}. Rerun the quality gate after a clean npm ci.`,
    );
  }
  // The same full-suite inventory the gate builds: the manifest scenarios plus
  // one scenario per discovered v5-fixes area.
  const expectedScenarios = fullSuiteExpectedScenarios(root);
  const scenarioProblems = Array.isArray(report.scenarios)
    ? scenarioOutcomeProblems(
        report.scenarios,
        identity.platform,
        expectedScenarios,
      )
    : ["scenario results are missing"];
  // Every screenshot scenario's shots count: the main UI pass, the setup
  // wizard and the ui-polish area, so a missing shot in any of them fails the
  // same count and name checks.
  const screenshotScenarios = Array.isArray(report.scenarios)
    ? report.scenarios.filter((scenario) =>
        SCREENSHOT_SCENARIO_NAMES.includes(scenario?.name),
      )
    : [];
  const screenshotScenario =
    screenshotScenarios.length > 0
      ? {
          shots: screenshotScenarios.flatMap((scenario) =>
            Array.isArray(scenario.shots) ? scenario.shots : [],
          ),
        }
      : null;
  const screenshotArtifactProblems = verifyScreenshotArtifacts(
    report.screenshots,
    evidenceRoot,
    identity,
    screenshotScenario,
  );
  if (
    proof.e2e.reportPath !==
      path.relative(root, reportPath).split(path.sep).join("/") ||
    proof.e2e.binaryPath !==
      path.relative(root, binaryPath).split(path.sep).join("/") ||
    sha256File(reportPath) !== proof.e2e.reportSha256 ||
    sha256Text(JSON.stringify(reportBody, null, 2)) !== embeddedSha ||
    report.passed !== true ||
    report.fullSuite !== true ||
    report.version !== identity.version ||
    report.commit !== identity.commit ||
    report.sourceTree !== identity.sourceTree ||
    report.packageLockSha256 !== identity.packageLockSha256 ||
    report.cargoLockSha256 !== identity.cargoLockSha256 ||
    report.platform !== identity.platform ||
    report.arch !== identity.arch ||
    report.node !== identity.node ||
    JSON.stringify(report.expectedScenarios) !==
      JSON.stringify(expectedScenarios) ||
    scenarioProblems.length > 0 ||
    !Array.isArray(report.missingScenarios) ||
    report.missingScenarios.length > 0 ||
    !Array.isArray(report.scenarioProblems) ||
    report.scenarioProblems.length > 0 ||
    !Array.isArray(report.uncoveredLegacyImportFailureModes) ||
    report.uncoveredLegacyImportFailureModes.length > 0 ||
    !Array.isArray(report.screenshotProblems) ||
    report.screenshotProblems.length > 0 ||
    screenshotArtifactProblems.length > 0 ||
    !HEX_SHA256.test(report.binarySha256 || "")
  ) {
    throw new Error(
      "Full E2E evidence does not match the successful complete suite for this exact source and platform.",
    );
  }
  const startedAt = Date.parse(report.startedAt);
  const finishedAt = Date.parse(report.finishedAt);
  if (
    !Number.isFinite(proof.gateStartedAt) ||
    !Number.isFinite(startedAt) ||
    !Number.isFinite(finishedAt) ||
    startedAt < proof.gateStartedAt ||
    finishedAt > proof.completedAt ||
    finishedAt !== proof.e2e.finishedAt
  ) {
    throw new Error(
      "Full E2E artifact timestamps are outside this quality-gate run.",
    );
  }
  if (
    !fs.existsSync(binaryPath) ||
    sha256File(binaryPath) !== proof.e2e.binarySha256 ||
    report.binarySha256 !== proof.e2e.binarySha256
  ) {
    throw new Error(
      "The E2E binary does not match the artifact recorded by the quality gate.",
    );
  }
}

function verifyScreenshotArtifacts(screenshots, root, identity, scenario) {
  if (
    !Array.isArray(screenshots) ||
    !scenario ||
    !Array.isArray(scenario.shots) ||
    scenario.shots.length === 0 ||
    screenshots.length !== scenario.shots.length
  ) {
    return ["screenshot evidence is missing or does not match its scenario"];
  }
  const expectedDirectory = `e2e/artifacts/screenshots/${identity.platform}-${identity.arch}/`;
  const rootPath = path.resolve(root);
  const problems = [];
  const shotsByName = new Map(scenario.shots.map((shot) => [shot?.name, shot]));
  const screenshotNames = screenshots.map((screenshot) => screenshot?.name);
  if (
    screenshots.some((screenshot) => !screenshot?.name) ||
    new Set(screenshotNames).size !== screenshotNames.length ||
    screenshotNames.some((name) => !shotsByName.has(name)) ||
    shotsByName.size !== screenshots.length
  ) {
    problems.push("screenshot evidence does not match the UI scenario names");
  }
  for (const screenshot of screenshots) {
    if (
      typeof screenshot?.path !== "string" ||
      !screenshot.path.startsWith(expectedDirectory) ||
      !HEX_SHA256.test(screenshot.sha256 || "") ||
      !Number.isSafeInteger(screenshot.bytes) ||
      screenshot.bytes <= 0
    ) {
      problems.push("screenshot identity is malformed");
      continue;
    }
    const absolute = path.resolve(root, screenshot.path);
    if (!absolute.startsWith(`${rootPath}${path.sep}`)) {
      problems.push("screenshot path escapes the checkout");
      continue;
    }
    try {
      const stat = fs.statSync(absolute);
      const scenarioShot = shotsByName.get(screenshot.name);
      if (
        !stat.isFile() ||
        stat.size !== screenshot.bytes ||
        sha256File(absolute) !== screenshot.sha256 ||
        scenarioShot?.file !== path.basename(screenshot.path) ||
        scenarioShot?.sha256 !== screenshot.sha256
      ) {
        problems.push(
          `${screenshot.path} does not match its artifact identity`,
        );
      }
    } catch {
      problems.push(`${screenshot.path} is missing`);
    }
  }
  return problems;
}

function recordSuccessfulQualityGate(
  root = defaultRoot,
  { skipE2e = false, gateStartedAt = Date.now(), initialInputs } = {},
) {
  let status;
  try {
    status = command(
      "git",
      ["status", "--porcelain=v1", "--untracked-files=all"],
      root,
    );
  } catch {
    return { recorded: false, dirtyFiles: null };
  }
  if (status) {
    const dirtyPaths = porcelainPaths(status).filter(
      (filePath) => !isIgnorableReleaseDirtyPath(filePath),
    );
    if (dirtyPaths.length > 0) {
      return { recorded: false, dirtyFiles: status };
    }
  }
  const identity = qualityGateInputs(root);
  if (
    !initialInputs ||
    initialInputs.worktreeDirty ||
    JSON.stringify(identity) !== JSON.stringify(initialInputs)
  ) {
    return {
      recorded: false,
      dirtyFiles:
        "Source, installed dependencies or build settings changed during the gate.",
    };
  }
  const completedAt = Date.now();
  let evidence;
  if (skipE2e) {
    let cargoConfigSha256;
    try {
      cargoConfigSha256 = localCargoConfigSha256(root);
    } catch (error) {
      return {
        recorded: false,
        dirtyFiles: `The local Cargo config cannot be read: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    evidence = {
      scope: "build-vm-partial",
      e2e: { status: "skipped" },
      localCargoConfigSha256: cargoConfigSha256,
    };
  } else {
    const { reportPath, binaryPath } = expectedE2eEvidencePaths(root, identity);
    try {
      const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
      evidence = {
        scope: "full",
        e2e: {
          status: "passed",
          platform: identity.platform,
          arch: identity.arch,
          reportPath: path.relative(root, reportPath).split(path.sep).join("/"),
          binaryPath: path.relative(root, binaryPath).split(path.sep).join("/"),
          reportSha256: sha256File(reportPath),
          binarySha256: sha256File(binaryPath),
          finishedAt: Date.parse(report.finishedAt),
        },
      };
    } catch (error) {
      return {
        recorded: false,
        dirtyFiles: `A complete E2E report and binary are required: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  const proof = {
    ...identity,
    ...evidence,
    gateStartedAt,
    completedAt,
  };
  try {
    validateQualityGate(proof, identity, { now: completedAt });
    if (proof.scope === "full") {
      verifyFullE2eEvidence(proof, root, identity);
      const report = JSON.parse(
        fs.readFileSync(path.join(root, proof.e2e.reportPath), "utf8"),
      );
      proof.e2e = retainFullE2eEvidence(root, proof.e2e, report);
      verifyFullE2eEvidence(proof, root, identity);
    }
  } catch (error) {
    return {
      recorded: false,
      dirtyFiles: error instanceof Error ? error.message : String(error),
    };
  }
  const proofPath = path.join(root, QUALITY_GATE_RELATIVE_PATH);
  fs.mkdirSync(path.dirname(proofPath), { recursive: true });
  fs.writeFileSync(proofPath, `${JSON.stringify(proof, null, 2)}\n`, {
    mode: 0o600,
  });
  return { recorded: true, dirtyFiles: null };
}

function assertReleaseTreeClean(root = defaultRoot) {
  let status;
  try {
    status = command(
      "git",
      ["status", "--porcelain=v1", "--untracked-files=all"],
      root,
    );
  } catch (error) {
    throw new Error(
      `Could not inspect the release working tree: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!status) return;
  const dirtyPaths = porcelainPaths(status).filter(
    (filePath) => !isIgnorableReleaseDirtyPath(filePath),
  );
  if (dirtyPaths.length > 0) {
    throw new Error(
      `Release working tree changed after the quality gate; run test:all again before continuing:\n${status}`,
    );
  }
}

/**
 * Checks the scope-specific evidence behind an already validated quality-gate
 * proof: the full E2E report and binary, or for a build-VM proof the local
 * Cargo config hash recorded at gate time.
 */
export function verifyQualityGateEvidence(qualityGate, root, identity) {
  if (qualityGate.scope === "full") {
    verifyFullE2eEvidence(qualityGate, root, identity);
    return;
  }
  const cargoConfigProblem = localCargoConfigProblem(qualityGate, root);
  if (cargoConfigProblem) throw new Error(cargoConfigProblem);
}

function verifyQualityGate(root = defaultRoot, options) {
  const proofPath = path.join(root, QUALITY_GATE_RELATIVE_PATH);
  let proof;
  try {
    proof = JSON.parse(fs.readFileSync(proofPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Release quality-gate proof is missing or invalid. Run test:all first: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const identity = currentReleaseIdentity(root);
  const validated = validateQualityGate(proof, identity, options);
  verifyQualityGateEvidence(validated, root, identity);
  return validated;
}

function createReleaseSession(root = defaultRoot) {
  const qualityGate = verifyQualityGate(root);
  return {
    ...currentReleaseIdentity(root),
    qualityGateCompletedAt: qualityGate.completedAt,
    qualityGateScope: qualityGate.scope,
    qualityGateArtifactSha256: sha256File(
      path.join(root, QUALITY_GATE_RELATIVE_PATH),
    ),
    startedAt: Date.now(),
  };
}

function verifyReleaseSession(root = defaultRoot, options) {
  const sessionPath = path.join(root, RELEASE_SESSION_RELATIVE_PATH);
  let session;
  try {
    session = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Release build session is missing or invalid. Run release:prepare first: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const validated = validateReleaseSession(
    session,
    currentReleaseIdentity(root),
    options,
  );
  const qualityGate = verifyQualityGate(root, options);
  const qualityGatePath = path.join(root, QUALITY_GATE_RELATIVE_PATH);
  if (
    qualityGate.scope !== validated.qualityGateScope ||
    qualityGate.completedAt !== validated.qualityGateCompletedAt ||
    sha256File(qualityGatePath) !== validated.qualityGateArtifactSha256
  ) {
    throw new Error(
      "Release build session no longer matches its quality-gate scope and evidence artifact.",
    );
  }
  assertReleaseTreeClean(root);
  return validated;
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
}

if (isDirectExecution()) {
  try {
    const session = verifyReleaseSession();
    console.log(
      `release-session: ok (${session.version}, ${session.commit.slice(0, 12)}, ${session.platform}-${session.arch})`,
    );
  } catch (error) {
    console.error(
      `release-session: FAILED: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

export {
  DEFAULT_MAX_AGE_MS,
  QUALITY_GATE_RELATIVE_PATH,
  RELEASE_SESSION_RELATIVE_PATH,
  assertReleaseTreeClean,
  clearQualityGateProof,
  createReleaseSession,
  currentReleaseIdentity,
  isIgnorableReleaseDirtyPath,
  porcelainPaths,
  recordSuccessfulQualityGate,
  validateQualityGate,
  validateReleaseSession,
  verifyQualityGate,
  verifyReleaseSession,
};
