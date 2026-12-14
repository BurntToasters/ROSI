import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const INTENDED_REPOSITORY = "BurntToasters/ROSI";
const HEAD_SHA = /^[0-9a-f]{40}$/i;
const BETA_VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-beta\.(0|[1-9]\d*)$/u;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function repositoryName(value, label) {
  const match = /^([^/\s]+)\/([^/\s]+)$/u.exec(String(value || "").trim());
  if (!match) {
    throw new Error(`${label} must be a GitHub owner/repository name.`);
  }
  return `${match[1]}/${match[2]}`;
}

export function expectedPromotionBranch(version) {
  const value = String(version || "").trim();
  const match = BETA_VERSION.exec(value);
  if (!match) {
    throw new Error(
      `Promotion head package version ${JSON.stringify(value)} must be a beta version. ` +
        "Stable promotion uses a release/X.Y.Z metadata pull request.",
    );
  }
  return `next-${match[1]}.${match[2]}.${match[3]}`;
}

export function validateReleasePromotion({
  headSha,
  headRef,
  headRepository,
  baseRepository,
  headVersion,
}) {
  if (!HEAD_SHA.test(String(headSha || ""))) {
    throw new Error(
      "Promotion head SHA must be the exact 40-character pull request head commit.",
    );
  }

  const base = repositoryName(baseRepository, "Promotion base repository");
  if (base.toLowerCase() !== INTENDED_REPOSITORY.toLowerCase()) {
    throw new Error(
      `Main promotion CI must run in ${INTENDED_REPOSITORY}, not ${base}.`,
    );
  }

  const head = repositoryName(
    headRepository,
    "Main promotion pull request head repository",
  );
  if (head.toLowerCase() !== base.toLowerCase()) {
    throw new Error(
      `Main promotion pull request head repository ${head} is not ${base}; fork promotions are not accepted.`,
    );
  }

  const expectedBranch = expectedPromotionBranch(headVersion);
  if (String(headRef || "").trim() !== expectedBranch) {
    throw new Error(
      `Main promotion pull request head branch ${JSON.stringify(String(headRef || "").trim())} ` +
        `must be exactly ${JSON.stringify(expectedBranch)} for ${String(headVersion).trim()}.`,
    );
  }

  return { expectedBranch };
}

export function packageVersionAt(sha, cwd = root) {
  if (!HEAD_SHA.test(String(sha || ""))) {
    throw new Error("Promotion head SHA must be an exact 40-character commit.");
  }
  const result = spawnSync("git", ["show", `${sha}:package.json`], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `Could not read package.json from promotion head ${sha}: ${String(
        result.stderr || "",
      ).trim()}`,
    );
  }
  try {
    return String(JSON.parse(result.stdout)?.version || "").trim();
  } catch (error) {
    throw new Error(
      `package.json at promotion head ${sha} is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

function main() {
  const inputs = {
    headSha: process.env.PR_HEAD_SHA,
    headRef: process.env.PR_HEAD_REF,
    headRepository: process.env.PR_HEAD_REPO,
    baseRepository: process.env.PR_BASE_REPO,
  };
  const headVersion = packageVersionAt(inputs.headSha);
  const { expectedBranch } = validateReleasePromotion({
    ...inputs,
    headVersion,
  });
  console.log(`Main promotion source is valid: ${expectedBranch}.`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath && pathToFileURL(invokedPath).href === import.meta.url) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
