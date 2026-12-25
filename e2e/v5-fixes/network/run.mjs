import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  createE2eProfile,
  e2eBinaryPath,
  e2eStampPath,
  REPO_ROOT,
} from "../../helpers/profile.js";
import { cleanupProfile, gitCommit } from "../../../scripts/e2e/common.js";
import { spawnSyncTree } from "../../../scripts/e2e/process-tree.js";

// The gate sets ROSI_E2E_ARTIFACT_DIR and ROSI_E2E_BINARY; standalone runs use
// the defaults.
const artifactDirectory =
  process.env.ROSI_E2E_ARTIFACT_DIR ??
  path.join(REPO_ROOT, "e2e", "artifacts", "v5-fixes-network");
const artifactRoot = path.join(
  path.resolve(REPO_ROOT, artifactDirectory),
  `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`,
);
const binary = process.env.ROSI_E2E_BINARY ?? e2eBinaryPath();
const stamp = e2eStampPath();
if (
  !fs.existsSync(binary) ||
  !fs.existsSync(stamp) ||
  fs.statSync(stamp).mtimeMs < fs.statSync(binary).mtimeMs
) {
  throw new Error(
    "Build a fresh E2E binary with npm run test:e2e before running this suite.",
  );
}
const hash = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const sourceFiles = [
  "e2e/v5-fixes/network/run.mjs",
  "e2e/v5-fixes/network/network-policy.spec.js",
  "e2e/v5-fixes/network/network-policy.failure-modes.md",
  "e2e/v5-fixes/network/preview-cookies.spec.js",
  "e2e/v5-fixes/network/failure-modes.md",
  "e2e/v5-fixes/network/lookup-context.spec.js",
  "e2e/v5-fixes/network/lookup-context.failure-modes.md",
  "src-tauri/src/ip_policy.rs",
  "src-tauri/src/validation.rs",
  "src-tauri/src/network_security.rs",
  "src-tauri/src/media_info.rs",
  "src-tauri/src/preview_cache.rs",
  "docs/NETWORK-POLICY.md",
];
fs.mkdirSync(artifactRoot, { recursive: true });
for (const source of sourceFiles) {
  const from = path.join(REPO_ROOT, source);
  if (!fs.existsSync(from)) continue;
  const destination = path.join(artifactRoot, "sources", source);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(from, destination);
}
fs.writeFileSync(
  path.join(artifactRoot, "working-tree.patch"),
  spawnSync("git", ["diff", "--binary", "HEAD"], {
    cwd: REPO_ROOT,
    maxBuffer: 256 * 1024 * 1024,
  }).stdout,
);

const startedAt = new Date().toISOString();
const profile = createE2eProfile();
const resultsDirectory = path.join(artifactRoot, "app");
const result = spawnSyncTree(
  process.execPath,
  [
    path.join(REPO_ROOT, "node_modules", "@wdio", "cli", "bin", "wdio.js"),
    "run",
    "e2e/wdio.conf.js",
  ],
  {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      ...profile.env,
      ROSI_E2E_BINARY: binary,
      ROSI_E2E_DOWNLOADS: profile.downloads,
      ROSI_E2E_XDG_DOWNLOADS: profile.xdgDownloads,
      ROSI_E2E_PROFILE: profile.profileDir,
      ROSI_E2E_SPECS: [
        "./v5-fixes/network/network-policy.spec.js",
        "./v5-fixes/network/preview-cookies.spec.js",
        "./v5-fixes/network/lookup-context.spec.js",
      ].join(","),
      ROSI_V5_NETWORK_RESULTS_DIR: resultsDirectory,
      ROSI_E2E_YTDLP_ARGS_LOG: path.join(artifactRoot, "ytdlp-args.jsonl"),
    },
    encoding: "utf8",
    windowsHide: true,
    timeout: 300_000,
    maxBuffer: 8 * 1024 * 1024,
  },
);
// Removal retries on Windows and never throws, so a locked profile cannot stop
// the report from being written.
cleanupProfile(profile.profileDir);
const launchError = result.error
  ? {
      message: result.error.message,
      code: result.error.code ?? null,
    }
  : null;
fs.writeFileSync(
  path.join(artifactRoot, "wdio.log"),
  `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? `\n[WDIO launcher error]\n${result.error.stack ?? result.error.message}\n` : ""}`,
);

let observations = [];
try {
  observations = JSON.parse(
    fs.readFileSync(path.join(resultsDirectory, "observations.json"), "utf8"),
  );
} catch {}
// preview-cookies.spec.js writes its own observations next to the policy ones.
let previewCookieObservations = [];
try {
  previewCookieObservations = JSON.parse(
    fs.readFileSync(
      path.join(resultsDirectory, "preview-cookies.observations.json"),
      "utf8",
    ),
  );
} catch {}
let previewRendererObservations = [];
try {
  previewRendererObservations = JSON.parse(
    fs.readFileSync(
      path.join(resultsDirectory, "preview-renderer.observations.json"),
      "utf8",
    ),
  );
} catch {}
let lookupObservations = [];
try {
  lookupObservations = JSON.parse(
    fs.readFileSync(
      path.join(resultsDirectory, "lookup-context.observations.json"),
      "utf8",
    ),
  );
} catch {}
const body = {
  suite: "v5-fixes-network-policy",
  commit: gitCommit(),
  version: JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
  ).version,
  platform: process.platform,
  arch: process.arch,
  startedAt,
  finishedAt: new Date().toISOString(),
  exitStatus: result.status,
  signal: result.signal ?? null,
  launchError,
  binarySha256: hash(fs.readFileSync(binary)),
  workingTreeDiffSha256: hash(
    fs.readFileSync(path.join(artifactRoot, "working-tree.patch")),
  ),
  sources: sourceFiles
    .filter((source) =>
      fs.existsSync(path.join(artifactRoot, "sources", source)),
    )
    .map((source) => ({
      path: source,
      sha256: hash(fs.readFileSync(path.join(artifactRoot, "sources", source))),
    })),
  observations,
  previewCookieObservations,
  previewRendererObservations,
  lookupObservations,
};
const passed =
  result.status === 0 &&
  observations.length === 4 &&
  observations.every((entry) => entry.invariantPassed === true) &&
  previewCookieObservations.length === 5 &&
  previewCookieObservations.every((entry) => entry.invariantPassed === true) &&
  previewRendererObservations.length === 2 &&
  previewRendererObservations.every((entry) => entry.invariantPassed === true) &&
  lookupObservations.length === 19 &&
  lookupObservations.every((entry) => entry.invariantPassed === true);
// The self-hash covers `passed`, so the verdict cannot be edited after the run.
const unsigned = { ...body, passed };
const report = {
  ...unsigned,
  reportSha256: hash(JSON.stringify(unsigned, null, 2)),
};
fs.writeFileSync(
  path.join(artifactRoot, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);
console.log(
  `V5 network policy evidence: ${path.join(artifactRoot, "report.json")}`,
);
if (!passed) {
  process.exitCode = 1;
}
