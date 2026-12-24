import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { currentReleaseIdentity } from "./release-session.js";
import githubCli from "./github-cli.cjs";
import {
  isIgnorableReleaseDirtyPath,
  porcelainPaths,
} from "./release-session.js";

const require = createRequire(import.meta.url);
const {
  REQUIRED_CHECK_APP_ID,
  repositoryTarget,
} = require("./release-branch-protection.cjs");
const {
  assertStableReleaseOverridesAllowed,
  isExplicitTruthy,
} = require("./release-policy.cjs");

const CI_GATE_CHECK = "ci-gate";
const UNVERIFIED_CI_OVERRIDE = "ROSI_RELEASE_ALLOW_UNVERIFIED_CI";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, "..");
const packageJson = JSON.parse(
  fs.readFileSync(path.join(root, "package.json"), "utf8"),
);

function expectedReleaseBranch(version) {
  const numeric = "(?:0|[1-9]\\d*)";
  if (
    new RegExp(`^${numeric}\\.${numeric}\\.${numeric}-beta\\.${numeric}$`).test(
      version,
    )
  ) {
    return "beta";
  }
  if (new RegExp(`^${numeric}\\.${numeric}\\.${numeric}$`).test(version)) {
    return "main";
  }
  throw new Error(
    `Unsupported release version '${version}'; ROSI releases use beta or stable only.`,
  );
}

function git(args) {
  // trimEnd only  -  see release-session.js command() for porcelain reasons.
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

function assertZstdRunnable() {
  try {
    execFileSync("zstd", ["--version"], { stdio: "ignore" });
  } catch {
    throw new Error(
      "zstd was not found or cannot run. Install it with: brew install zstd",
    );
  }
}

// Workflow events whose ci-gate proves the exact commit: a push to a release
// branch, or a manual run. Pull request runs test a merge ref, and scheduled
// runs skip the heavy jobs.
const RELEASE_PROOF_EVENTS = new Set(["push", "workflow_dispatch"]);
const CI_WORKFLOW_PATH = ".github/workflows/ci.yml";

// Returns { event, path, headSha } of the workflow run behind a check run, or
// null when it cannot be resolved. Callers treat null as a failure.
function workflowRunOf({ run, owner, repo, api }) {
  const suiteId = Number(run.check_suite?.id);
  if (!Number.isSafeInteger(suiteId) || suiteId <= 0) return null;
  const response = api(
    "GET",
    `/repos/${owner}/${repo}/actions/runs?check_suite_id=${suiteId}&per_page=100`,
  );
  const workflowRuns = (
    Array.isArray(response?.workflow_runs) ? response.workflow_runs : []
  ).filter((entry) => Number(entry?.check_suite_id) === suiteId);
  if (workflowRuns.length !== 1) return null;
  const { event, path: workflowPath, head_sha: headSha } = workflowRuns[0];
  if (typeof event !== "string" || !event) return null;
  return {
    event,
    path: typeof workflowPath === "string" ? workflowPath : "",
    headSha: typeof headSha === "string" ? headSha.toLowerCase() : "",
  };
}

/**
 * Reads the hosted `ci-gate` check runs for `sha` and returns a reason string
 * when they do not prove a green CI run, or null when they do. Only runs from
 * the GitHub Actions app count, so a same-named check from another app cannot
 * stand in. Of those, only runs of ci.yml for this exact commit started by a
 * push or workflow_dispatch count, and the newest of them decides: a newer
 * green pull request run cannot hide a failed push run. A run whose workflow
 * cannot be resolved fails closed.
 */
function hostedCiProblem({ sha, owner, repo, api }) {
  const endpoint =
    `/repos/${owner}/${repo}/commits/${sha}/check-runs` +
    `?check_name=${CI_GATE_CHECK}&filter=all&per_page=100`;
  const response = api("GET", endpoint);
  const runs = (Array.isArray(response?.check_runs) ? response.check_runs : [])
    .filter(
      (run) =>
        run?.name === CI_GATE_CHECK &&
        String(run.head_sha || "").toLowerCase() === sha.toLowerCase() &&
        Number(run.app?.id) === REQUIRED_CHECK_APP_ID,
    )
    .sort((left, right) => Number(right.id) - Number(left.id));
  if (runs.length === 0) {
    return `no ${CI_GATE_CHECK} check run from GitHub Actions exists for this commit`;
  }
  let run = null;
  for (const candidate of runs) {
    const workflow = workflowRunOf({ run: candidate, owner, repo, api });
    if (!workflow) {
      return `could not resolve the workflow run of ${CI_GATE_CHECK} run ${candidate.id}`;
    }
    if (
      RELEASE_PROOF_EVENTS.has(workflow.event) &&
      workflow.path === CI_WORKFLOW_PATH &&
      workflow.headSha === sha.toLowerCase()
    ) {
      run = candidate;
      break;
    }
  }
  if (!run) {
    return `no ${CI_GATE_CHECK} run of ${CI_WORKFLOW_PATH} from a push or workflow_dispatch exists for this commit (pull request and scheduled runs do not count)`;
  }
  if (run.status !== "completed") {
    return `${CI_GATE_CHECK} is ${run.status || "not completed"}`;
  }
  if (run.conclusion !== "success") {
    return `${CI_GATE_CHECK} concluded ${run.conclusion || "without a conclusion"}`;
  }
  return null;
}

/**
 * Reads the hosted `ci-gate` on the exact release commit. Hosted CI is
 * advisory for release:[os]: a missing, pending, failed, or unreadable
 * ci-gate logs a warning and returns { verified: false }. It never throws, so
 * the heavy hosted matrix cannot block a local release. The source checks in
 * runPreflight (branch, clean tree, pushed upstream, gh auth, zstd) stay strict.
 */
function assertHostedCiPassed({ sha, owner, repo, api, log = console }) {
  let problem = null;
  try {
    problem = hostedCiProblem({ sha, owner, repo, api });
  } catch (error) {
    problem = `could not read check runs (${error instanceof Error ? error.message : String(error)})`;
  }
  if (!problem) {
    return { verified: true };
  }
  log.warn(
    `WARNING: hosted ${CI_GATE_CHECK} is not green for ${sha.slice(0, 12)}: ${problem}. ` +
      "Continuing with UNVERIFIED CI; hosted CI does not block release:[os]. " +
      "Review the ci.yml run for this commit on GitHub Actions.",
  );
  return { verified: false };
}

/**
 * Release source checks: the right branch, a clean tree, HEAD pushed to its
 * upstream, and a green hosted `ci-gate` on that HEAD commit. Dependencies are
 * injectable so tests can stub git and GitHub.
 */
function runPreflight({
  git: runGit = git,
  github = githubCli,
  identity = () => currentReleaseIdentity(root),
  env = process.env,
  log = console,
  platform = process.platform,
  version = String(packageJson.version ?? ""),
  assertZstd = assertZstdRunnable,
} = {}) {
  // macOS updater archives need the zstd CLI; fail before any mac build starts.
  if (platform === "darwin") {
    assertZstd();
  }
  assertStableReleaseOverridesAllowed(env, version);

  const expectedBranch = expectedReleaseBranch(version);
  const branch = runGit(["branch", "--show-current"]);
  if (branch !== expectedBranch) {
    throw new Error(
      `${version} must be released from ${expectedBranch}, not ${branch || "detached HEAD"}.`,
    );
  }

  const dirty = runGit(["status", "--porcelain=v1", "--untracked-files=all"]);
  if (dirty) {
    const dirtyPaths = porcelainPaths(dirty).filter(
      (filePath) => !isIgnorableReleaseDirtyPath(filePath),
    );
    if (dirtyPaths.length > 0) {
      throw new Error(
        `Working tree is not clean. Commit and push the exact release source first:\n${dirty}`,
      );
    }
  }

  runGit(["fetch", "--quiet", "origin"]);
  const upstream = runGit(["rev-parse", "--abbrev-ref", "@{upstream}"]);
  const expectedUpstream = `origin/${expectedBranch}`;
  if (upstream !== expectedUpstream) {
    throw new Error(
      `${expectedBranch} must track ${expectedUpstream}; current upstream is ${upstream}.`,
    );
  }

  const head = runGit(["rev-parse", "HEAD"]);
  const upstreamHead = runGit(["rev-parse", "@{upstream}"]);
  if (head !== upstreamHead) {
    throw new Error(
      `HEAD ${head.slice(0, 12)} does not match pushed ${expectedUpstream} ${upstreamHead.slice(0, 12)}.`,
    );
  }

  github.assertGitHubCliAuthenticated();
  const releaseIdentity = identity();
  if (releaseIdentity.commit !== head) {
    throw new Error(
      "Local release identity changed while preflight was running.",
    );
  }

  if (isExplicitTruthy(env[UNVERIFIED_CI_OVERRIDE])) {
    log.warn(
      `release-preflight: ${UNVERIFIED_CI_OVERRIDE} is set but no longer needed; hosted CI does not block releases.`,
    );
  }

  const { owner, repo } = repositoryTarget(env);
  const ci = assertHostedCiPassed({
    sha: head,
    owner,
    repo,
    api: github.githubApi,
    log,
  });
  if (ci.verified) {
    log.log(
      `release-preflight: ${CI_GATE_CHECK} is green on ${head.slice(0, 12)}`,
    );
  }

  log.log(
    `release-preflight: ok (${version}, ${expectedBranch}@${head.slice(0, 12)}${ci.verified ? "" : ", UNVERIFIED CI"})`,
  );
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
}

if (isDirectExecution()) {
  try {
    runPreflight();
  } catch (error) {
    console.error(
      `release-preflight: FAILED: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

export { assertHostedCiPassed, expectedReleaseBranch, runPreflight };
