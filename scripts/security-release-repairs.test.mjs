import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  validateQualityGate,
  validateReleaseSession,
  verifyFullE2eEvidence,
  verifyQualityGateEvidence,
} from "./release-session.js";
import { localCargoConfigSha256 } from "./e2e/common.js";
import { E2E_SUITE_MANIFEST } from "./e2e/manifest.js";
import { REVIEWED_SOURCE_OMISSIONS } from "./generate-cargo-licenses.js";
import {
  EXPECTED_SCENARIOS,
  mayReuseE2eBinary,
  scenarioOutcomeProblems,
} from "./test-e2e.js";
import {
  buildCommitAssetName,
  buildCommitRecord,
  buildUploadList,
  findAssetConflicts,
  signFile,
  uploadAllAssets,
  writeBuildCommitRecords,
} from "./gpg-sign.js";
import {
  assertBuildCommitRecords,
  assertDraftReleaseShape,
  assertGpgValidSignature,
  requiredDraftAssetNames,
  requiredDraftBuildCommitNames,
  requiredDraftChecksumNames,
  resolveExpectedGpgSigner,
  verifyGpgDetachedSignature,
} from "./verify-release-draft.js";
import { parseShimTarget, resolveChocolateyTarget } from "./e2e/fixtures.js";
import { resolveWindowsSigningArtifacts } from "./windows-signing-artifacts.js";
import {
  npmInstallIdentityProblems,
  readNpmInstallIdentity,
} from "./npm-install-identity.js";
import {
  macosRuntimeEntitlementPlan,
  macosSigningPlan,
} from "./macos-entitlements.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const now = Date.parse("2026-10-03T12:00:00Z");
const expected = {
  version: "5.0.0-beta.2",
  commit: "a".repeat(40),
  sourceTree: "b".repeat(40),
  platform: "darwin",
  arch: "arm64",
  node: "v24.16.0",
  rustc: "rustc 1.98.1 (test)",
  packageLockSha256: "c".repeat(64),
  cargoLockSha256: "d".repeat(64),
};

function successfulScenarios(overrides = {}) {
  return EXPECTED_SCENARIOS.map((name) => ({
    name,
    status: overrides[name] ?? "passed",
  }));
}

test("canonical outcomes allow the Linux-only XDG skip only off Linux", () => {
  for (const platform of ["darwin", "win32"]) {
    assert.deepEqual(
      scenarioOutcomeProblems(
        successfulScenarios({ "xdg-download-dir": "skipped" }),
        platform,
      ),
      [],
    );
  }

  const linuxSkipProblems = scenarioOutcomeProblems(
    successfulScenarios({ "xdg-download-dir": "skipped" }),
    "linux",
  );
  assert.ok(
    linuxSkipProblems.some((problem) => problem.includes("xdg-download-dir")),
    JSON.stringify(linuxSkipProblems),
  );

  const failedProblems = scenarioOutcomeProblems(
    successfulScenarios({ "xdg-download-dir": "failed" }),
    "darwin",
  );
  assert.ok(
    failedProblems.some((problem) =>
      problem.includes("unacceptable status failed"),
    ),
    JSON.stringify(failedProblems),
  );

  const missingProblems = scenarioOutcomeProblems(
    successfulScenarios().filter(
      (scenario) => scenario.name !== "xdg-download-dir",
    ),
    "darwin",
  );
  assert.ok(
    missingProblems.some((problem) =>
      problem.includes("xdg-download-dir reported 0 times"),
    ),
    JSON.stringify(missingProblems),
  );

  const unexpectedProblems = scenarioOutcomeProblems(
    [
      ...successfulScenarios(),
      { name: "unexpected-scenario", status: "passed" },
    ],
    "darwin",
  );
  assert.ok(
    unexpectedProblems.some((problem) =>
      problem.includes("unexpected scenario"),
    ),
    JSON.stringify(unexpectedProblems),
  );
});

function fullGate(overrides = {}) {
  return {
    ...expected,
    scope: "full",
    e2e: {
      status: "passed",
      platform: expected.platform,
      arch: expected.arch,
      reportSha256: "e".repeat(64),
      binarySha256: "f".repeat(64),
      finishedAt: now - 60_000,
    },
    completedAt: now - 30_000,
    ...overrides,
  };
}

function buildVmGate(overrides = {}) {
  return {
    ...expected,
    scope: "build-vm-partial",
    e2e: { status: "skipped" },
    completedAt: now - 30_000,
    ...overrides,
  };
}

test("a full local gate must bind fresh same-platform E2E and binary artifacts", () => {
  assert.doesNotThrow(() => validateQualityGate(fullGate(), expected, { now }));
  for (const gate of [
    fullGate({ e2e: { status: "skipped" } }),
    fullGate({ e2e: { ...fullGate().e2e, platform: "linux" } }),
    fullGate({ e2e: { ...fullGate().e2e, reportSha256: "invalid" } }),
    fullGate({ e2e: { ...fullGate().e2e, binarySha256: null } }),
    fullGate({
      e2e: { ...fullGate().e2e, finishedAt: now - 26 * 60 * 60 * 1000 },
    }),
  ]) {
    assert.throws(() => validateQualityGate(gate, expected, { now }));
  }
});

test("a skipped-E2E build-VM proof does not require hosted CI", () => {
  assert.doesNotThrow(() =>
    validateQualityGate(buildVmGate(), expected, { now }),
  );
  assert.throws(() =>
    validateQualityGate(buildVmGate({ e2e: { status: "passed" } }), expected, {
      now,
    }),
  );
});

test("a gate proof is rejected for a different source tree, lock, or stale timestamp", () => {
  assert.throws(
    () =>
      validateQualityGate(
        fullGate(),
        { ...expected, sourceTree: "9".repeat(40) },
        { now },
      ),
    /sourceTree/,
  );
  assert.throws(
    () =>
      validateQualityGate(
        fullGate(),
        { ...expected, packageLockSha256: "9".repeat(64) },
        { now },
      ),
    /packageLockSha256/,
  );
  assert.throws(
    () =>
      validateQualityGate(
        fullGate({ completedAt: now - 26 * 60 * 60 * 1000 }),
        expected,
        { now },
      ),
    /expired/,
  );
});

test("only an ad-hoc E2E spec may reuse an existing native binary", () => {
  assert.equal(
    mayReuseE2eBinary({
      onlySpec: false,
      reuseRequested: true,
      binaryFresh: true,
    }),
    false,
  );
  assert.equal(
    mayReuseE2eBinary({
      onlySpec: true,
      reuseRequested: true,
      binaryFresh: true,
    }),
    true,
  );
  assert.equal(
    mayReuseE2eBinary({
      onlySpec: true,
      reuseRequested: true,
      binaryFresh: false,
    }),
    false,
  );
});

test("release sessions retain an accepted gate scope and evidence identity", () => {
  const session = {
    ...expected,
    qualityGateCompletedAt: now - 30_000,
    qualityGateScope: "build-vm-partial",
    qualityGateArtifactSha256: "2".repeat(64),
    startedAt: now - 10_000,
  };
  assert.doesNotThrow(() => validateReleaseSession(session, expected, { now }));
  assert.throws(() =>
    validateReleaseSession(
      { ...session, qualityGateScope: "skipped-e2e" },
      expected,
      { now },
    ),
  );
  assert.throws(() =>
    validateReleaseSession(
      { ...session, qualityGateArtifactSha256: null },
      expected,
      { now },
    ),
  );
});

test("selectors 0.38.0 omission is bound to its exact immutable source", () => {
  const review = REVIEWED_SOURCE_OMISSIONS.get("selectors@0.38.0");
  assert.ok(review, "selectors 0.38.0 source review is missing");
  assert.equal(review.repository, "https://github.com/servo/stylo");
  assert.equal(review.revision, "572ecba2d1600e7c3d490586692a209faf703baa");
  assert.equal(review.pathInRepository, "selectors");
  assert.match(
    review.reason,
    /no license text under selectors or at the repository root.*MPL-2\.0/i,
  );
  assert.equal(REVIEWED_SOURCE_OMISSIONS.has("selectors@0.38.1"), false);
});

function hash(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

// The verifier resolves the debug binary by the host OS, not the report's platform.
const hostBinaryName = process.platform === "win32" ? "rosi.exe" : "rosi";

function writeFullE2eFixture(directory, mutate = () => {}) {
  const binaryPath = path.join(
    directory,
    "src-tauri",
    "target",
    "debug",
    hostBinaryName,
  );
  const reportPath = path.join(
    directory,
    "e2e",
    "artifacts",
    "e2e-report-darwin-arm64.json",
  );
  const screenshotPath = path.join(
    directory,
    "e2e",
    "artifacts",
    "screenshots",
    "darwin-arm64",
    "proof.png",
  );
  fs.mkdirSync(path.dirname(binaryPath), { recursive: true });
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
  writeNpmInstallFixture(directory);
  fs.writeFileSync(binaryPath, "fixture app binary");
  const screenshotBytes = Buffer.from("fixture screenshot bytes");
  fs.writeFileSync(screenshotPath, screenshotBytes);
  const wizardBytes = Buffer.from("fixture wizard screenshot bytes");
  fs.writeFileSync(
    path.join(path.dirname(screenshotPath), "wizard-welcome.png"),
    wizardBytes,
  );
  const wizardShot = {
    name: "wizard-welcome",
    file: "wizard-welcome.png",
    sha256: hash(wizardBytes),
    bytes: wizardBytes.length,
  };
  // The full gate needs every v5-fixes area its feature groups name, on disk and
  // reported. Each area gets one spec and one passing scenario.
  const v5Areas = Object.values(E2E_SUITE_MANIFEST.dynamicV5Fixes.groupAreas)
    .flat()
    .sort((left, right) => left.localeCompare(right));
  for (const area of v5Areas) {
    const areaDirectory = path.join(directory, "e2e", "v5-fixes", area);
    fs.mkdirSync(areaDirectory, { recursive: true });
    fs.writeFileSync(path.join(areaDirectory, "area.spec.js"), "// fixture\n");
  }
  const v5ScenarioNames = v5Areas.map((area) => `v5-fixes/${area}`);
  const polishBytes = Buffer.from("fixture ui-polish screenshot bytes");
  fs.writeFileSync(
    path.join(path.dirname(screenshotPath), "ui-polish.png"),
    polishBytes,
  );
  const polishShot = {
    name: "ui-polish",
    file: "ui-polish.png",
    sha256: hash(polishBytes),
    bytes: polishBytes.length,
  };
  const startedAt = new Date(now - 120_000).toISOString();
  const finishedAt = new Date(now - 60_000).toISOString();
  const identity = {
    version: expected.version,
    commit: expected.commit,
    sourceTree: expected.sourceTree,
    platform: expected.platform,
    arch: expected.arch,
    node: expected.node,
    packageLockSha256: expected.packageLockSha256,
    cargoLockSha256: expected.cargoLockSha256,
    npmInstallIdentity: readNpmInstallIdentity(directory),
  };
  const reportBody = {
    app: "ROSI",
    fullSuite: true,
    ...identity,
    npmInstallIdentityAtEnd: readNpmInstallIdentity(directory),
    startedAt,
    finishedAt,
    passed: true,
    worktreeDirty: false,
    worktreeStatusSha256: hash(""),
    expectedScenarios: [...EXPECTED_SCENARIOS, ...v5ScenarioNames],
    scenarios: [...EXPECTED_SCENARIOS, ...v5ScenarioNames].map((name) => ({
      name,
      status: "passed",
      ...(name === "ui-screenshots"
        ? {
            shots: [
              {
                name: "proof",
                file: "proof.png",
                sha256: hash(screenshotBytes),
              },
            ],
          }
        : {}),
      ...(name === "setup-wizard" ? { shots: [wizardShot] } : {}),
      ...(name === "v5-fixes/ui-polish" ? { shots: [polishShot] } : {}),
    })),
    missingScenarios: [],
    scenarioProblems: [],
    uncoveredLegacyImportFailureModes: [],
    screenshots: [
      {
        name: "proof",
        path: "e2e/artifacts/screenshots/darwin-arm64/proof.png",
        sha256: hash(screenshotBytes),
        bytes: screenshotBytes.length,
      },
      {
        name: "wizard-welcome",
        path: "e2e/artifacts/screenshots/darwin-arm64/wizard-welcome.png",
        sha256: wizardShot.sha256,
        bytes: wizardBytes.length,
      },
      {
        name: "ui-polish",
        path: "e2e/artifacts/screenshots/darwin-arm64/ui-polish.png",
        sha256: polishShot.sha256,
        bytes: polishBytes.length,
      },
    ],
    screenshotProblems: [],
    binarySha256: hash(fs.readFileSync(binaryPath)),
  };
  mutate(reportBody);
  const reportSha256 = hash(JSON.stringify(reportBody, null, 2));
  fs.writeFileSync(
    reportPath,
    `${JSON.stringify({ ...reportBody, reportSha256 }, null, 2)}\n`,
  );
  return {
    identity,
    binaryPath,
    reportPath,
    proof: {
      ...identity,
      gateStartedAt: now - 180_000,
      completedAt: now - 30_000,
      e2e: {
        status: "passed",
        platform: expected.platform,
        arch: expected.arch,
        reportPath: "e2e/artifacts/e2e-report-darwin-arm64.json",
        binaryPath: `src-tauri/target/debug/${hostBinaryName}`,
        reportSha256: hash(fs.readFileSync(reportPath)),
        binarySha256: hash(fs.readFileSync(binaryPath)),
        finishedAt: Date.parse(finishedAt),
      },
    },
    root: directory,
  };
}

test("full E2E proof checks the canonical suite, successful outcomes, and exact binary", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "rosi-full-e2e-proof-"),
  );
  try {
    const fixture = writeFullE2eFixture(directory);
    assert.doesNotThrow(() =>
      verifyFullE2eEvidence(fixture.proof, fixture.root, fixture.identity),
    );
    for (const mutate of [
      (report) => {
        report.expectedScenarios = ["forged-suite"];
      },
      (report) => {
        report.scenarios[0].status = "failed";
      },
      (report) => {
        report.scenarios[0].status = "skipped";
      },
      (report) => {
        report.missingScenarios = ["launch"];
      },
      (report) => {
        report.uncoveredLegacyImportFailureModes = ["missing-case"];
      },
      (report) => {
        report.screenshotProblems = ["missing screenshot"];
      },
      (report) => {
        report.binarySha256 = "0".repeat(64);
      },
      (report) => {
        report.screenshots.pop();
      },
      (report) => {
        delete report.npmInstallIdentity.lockPackages;
        delete report.npmInstallIdentityAtEnd.lockPackages;
      },
      (report) => {
        const pathKey = "node_modules/@npmcli/promise-spawn";
        report.npmInstallIdentity.lockPackages[pathKey].installed = "9.0.2";
        report.npmInstallIdentityAtEnd.lockPackages[pathKey].installed =
          "9.0.2";
      },
    ]) {
      fs.rmSync(directory, { recursive: true, force: true });
      fs.mkdirSync(directory, { recursive: true });
      const altered = writeFullE2eFixture(directory, mutate);
      assert.throws(() =>
        verifyFullE2eEvidence(altered.proof, altered.root, altered.identity),
      );
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a full release proof keeps the original report and evidence across later runs", async (t) => {
  const { retainFullE2eEvidence } = await import("./release-session.js");
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "rosi-proof-repeat-"),
  );
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const subordinate = "e2e/artifacts/probe.json";
  const fixture = writeFullE2eFixture(directory, (body) => {
    body.scenarios[0].reports = [{ reportPath: subordinate }];
  });
  const { proof, identity, reportPath, binaryPath } = fixture;
  fs.writeFileSync(path.join(directory, subordinate), "{}");
  const report = JSON.parse(fs.readFileSync(reportPath));
  proof.e2e = retainFullE2eEvidence(directory, proof.e2e, report);
  const verify = () => verifyFullE2eEvidence(proof, directory, identity);
  const shot = report.screenshots[0].path;
  for (const file of [
    reportPath,
    path.join(directory, shot),
    path.join(directory, subordinate),
  ])
    fs.writeFileSync(file, "later run");
  assert.doesNotThrow(verify);
  const retained = path.dirname(path.join(directory, proof.e2e.reportPath));
  for (const file of [
    path.join(retained, subordinate),
    path.join(retained, shot),
    binaryPath,
  ]) {
    const bytes = fs.readFileSync(file);
    fs.writeFileSync(file, "changed");
    assert.throws(verify);
    fs.writeFileSync(file, bytes);
  }
  assert.doesNotThrow(verify);
});

test("V3: full E2E proof rejects a stale or missing installed build tool", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "rosi-full-e2e-npm-"),
  );
  try {
    const fixture = writeFullE2eFixture(directory);
    assert.doesNotThrow(() =>
      verifyFullE2eEvidence(fixture.proof, fixture.root, fixture.identity),
    );
    fs.writeFileSync(
      path.join(directory, "node_modules", "vite", "package.json"),
      JSON.stringify({ name: "vite", version: "7.0.0" }),
    );
    assert.throws(
      () =>
        verifyFullE2eEvidence(fixture.proof, fixture.root, fixture.identity),
      /vite.*package lock|package lock.*vite/i,
    );
    fs.rmSync(directory, { recursive: true, force: true });
    fs.mkdirSync(directory, { recursive: true });
    const missing = writeFullE2eFixture(directory);
    fs.rmSync(
      path.join(
        directory,
        "node_modules",
        "@tauri-apps",
        "cli",
        "package.json",
      ),
    );
    assert.throws(
      () =>
        verifyFullE2eEvidence(missing.proof, missing.root, missing.identity),
      /@tauri-apps\/cli/,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a skipped-E2E build-VM proof is bound to the local Cargo config it was gated with", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "rosi-build-vm-cargo-config-"),
  );
  try {
    const configDirectory = path.join(directory, "src-tauri", ".cargo");
    const configFile = path.join(configDirectory, "config.toml");
    const noConfigProof = buildVmGate({ localCargoConfigSha256: null });
    // No local config: a proof recording none verifies.
    assert.doesNotThrow(() =>
      verifyQualityGateEvidence(noConfigProof, directory),
    );
    // A config appears after the gate: the recorded null no longer matches.
    fs.mkdirSync(configDirectory, { recursive: true });
    fs.writeFileSync(configFile, "[build]\nrustflags = []\n");
    assert.throws(
      () => verifyQualityGateEvidence(noConfigProof, directory),
      /different local Cargo config/,
    );
    // A proof gated with the same config verifies.
    const withConfigProof = buildVmGate({
      localCargoConfigSha256: localCargoConfigSha256(directory),
    });
    assert.doesNotThrow(() =>
      verifyQualityGateEvidence(withConfigProof, directory),
    );
    // A config edited after the gate no longer matches the recorded hash.
    fs.writeFileSync(configFile, '[build]\nrustflags = ["-Dwarnings"]\n');
    assert.throws(
      () => verifyQualityGateEvidence(withConfigProof, directory),
      /different local Cargo config/,
    );
    // A proof from before this check recorded no hash, so it fails here.
    assert.throws(
      () => verifyQualityGateEvidence(buildVmGate(), directory),
      /different local Cargo config/,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("full E2E proof rejects evidence from a dirty or unrecorded worktree", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "rosi-full-e2e-worktree-"),
  );
  try {
    const cases = [
      [
        "dirty worktree",
        (report) => {
          report.worktreeDirty = true;
        },
        /dirty worktree/,
      ],
      [
        "missing dirty flag",
        (report) => {
          delete report.worktreeDirty;
        },
        /worktree state/,
      ],
      [
        "missing status hash",
        (report) => {
          delete report.worktreeStatusSha256;
        },
        /worktree state/,
      ],
    ];
    for (const [label, mutate, pattern] of cases) {
      fs.rmSync(directory, { recursive: true, force: true });
      fs.mkdirSync(directory, { recursive: true });
      const altered = writeFullE2eFixture(directory, mutate);
      assert.throws(
        () =>
          verifyFullE2eEvidence(altered.proof, altered.root, altered.identity),
        pattern,
        label,
      );
    }
    fs.rmSync(directory, { recursive: true, force: true });
    fs.mkdirSync(directory, { recursive: true });
    const clean = writeFullE2eFixture(directory);
    assert.doesNotThrow(() =>
      verifyFullE2eEvidence(clean.proof, clean.root, clean.identity),
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("the two beta-2 unreviewed dev advisories no longer resolve to affected lock nodes", () => {
  const lock = JSON.parse(
    fs.readFileSync(path.join(root, "package-lock.json"), "utf8"),
  );
  const basicFtp = lock.packages["node_modules/basic-ftp"];
  const braces = lock.packages["node_modules/braces"];
  assert.ok(basicFtp, "basic-ftp must remain in the reviewed test-tool graph");
  assert.ok(braces, "braces must remain in the reviewed test-tool graph");
  assert.equal(basicFtp.dev, true);
  assert.equal(braces.dev, true);
  assert.equal(basicFtp.version, "6.2.6");
  assert.equal(braces.version, "3.0.3");
  const audit = fs.readFileSync(
    path.join(root, "scripts", "npm-dev-audit.cjs"),
    "utf8",
  );
  assert.match(audit, /GHSA-C475-QRG2-PJ4R/);
  assert.match(audit, /GHSA-VFJ7-8CJW-P6XM/);
  assert.match(audit, /deeply nested brace|stack overflow/i);
  assert.match(audit, /2026-12-01/);
});

test("D8: every locked tar package uses the currently patched development release", () => {
  const packageJson = JSON.parse(
    fs.readFileSync(path.join(root, "package.json"), "utf8"),
  );
  const lock = JSON.parse(
    fs.readFileSync(path.join(root, "package-lock.json"), "utf8"),
  );
  assert.equal(packageJson.overrides.tar, "8.0.2");
  const tarNodes = Object.entries(lock.packages)
    .filter(
      ([name]) =>
        name === "node_modules/tar" || name.endsWith("/node_modules/tar"),
    )
    .map(([name, info]) => ({ name, version: info.version }));
  assert.ok(tarNodes.length > 0, "the current development graph includes tar");
  for (const node of tarNodes) {
    assert.equal(node.version, "8.0.2", `${node.name} must be patched`);
  }
});

test("D6: only yt-dlp receives the hardened-runtime exceptions and release rebuilds signed outputs", () => {
  const host = {};
  const ytDlp = {
    "com.apple.security.cs.disable-library-validation": true,
    "com.apple.security.cs.allow-unsigned-executable-memory": true,
  };
  assert.deepEqual(macosRuntimeEntitlementPlan({ host, ytDlp }), [
    { name: "rosi", entitlements: host },
    { name: "rosi-yt-dlp", entitlements: ytDlp },
    { name: "rosi-ffmpeg", entitlements: host },
    { name: "rosi-ffprobe", entitlements: host },
  ]);
  assert.deepEqual(
    macosSigningPlan({
      appPath: "Fixture.app",
      identity: "Developer ID Application: Fixture",
      hostEntitlementsPath: "host.plist",
      ytDlpEntitlementsPath: "sidecar.plist",
    }).map(({ target, entitlementsPath }) => ({
      target: path.basename(target),
      entitlementsPath,
    })),
    [
      { target: "rosi-yt-dlp", entitlementsPath: "sidecar.plist" },
      { target: "rosi-ffmpeg", entitlementsPath: "host.plist" },
      { target: "rosi-ffprobe", entitlementsPath: "host.plist" },
      { target: "rosi", entitlementsPath: "host.plist" },
      { target: "Fixture.app", entitlementsPath: "host.plist" },
    ],
  );
  const hostPlist = fs.readFileSync(
    path.join(root, "src-tauri", "entitlements.plist"),
    "utf8",
  );
  assert.match(hostPlist, /<dict>\s*<\/dict>/);
  assert.doesNotMatch(
    hostPlist,
    /disable-library-validation|allow-unsigned-executable-memory/,
  );
  const scripts = JSON.parse(
    fs.readFileSync(path.join(root, "package.json"), "utf8"),
  ).scripts;
  assert.match(scripts["release:mac:continue"], /macos-entitlements-finalize/);
  const zipSource = fs.readFileSync(
    path.join(root, "scripts", "zip-macos.js"),
    "utf8",
  );
  assert.match(zipSource, /entitlements\.sidecar\.plist/);
  const updaterSource = fs.readFileSync(
    path.join(root, "scripts", "pack-macos-updater-zst.js"),
    "utf8",
  );
  assert.match(updaterSource, /entitlements\.sidecar\.plist/);
});

const BUILD_COMMIT = "c".repeat(40);
const BUILD_VERSION = "5.1.0-beta.3";
const BUILD_TAG = `v${BUILD_VERSION}`;
const PLATFORM_KEYS = requiredDraftChecksumNames()
  .filter((name) => name.endsWith(".txt"))
  .map((name) => name.slice("SHA256SUMS-".length, -".txt".length));

function buildRecordsFor(keys, commit = BUILD_COMMIT) {
  return new Map(
    keys.map((key) => [
      buildCommitAssetName(`SHA256SUMS-${key}.txt`),
      JSON.stringify({
        commit,
        version: BUILD_VERSION,
        tag: BUILD_TAG,
        platform: key,
      }),
    ]),
  );
}

test("R2: every per-platform checksum key has a build record and GPG signature in the draft", () => {
  const names = new Set(requiredDraftAssetNames());
  const expected = PLATFORM_KEYS.map(
    (key) => `build-commit-${key}.json`,
  ).sort();
  assert.deepEqual(requiredDraftBuildCommitNames(), expected);
  for (const name of expected) {
    assert.ok(names.has(name), `${name} must be a required draft asset`);
    assert.ok(names.has(`${name}.asc`), `${name} needs a GPG signature`);
  }
});

test("R2: build record names follow the platform checksum keys and reject other names", () => {
  assert.equal(
    buildCommitAssetName("SHA256SUMS-windows-x86_64.txt"),
    "build-commit-windows-x86_64.json",
  );
  assert.equal(
    buildCommitAssetName("SHA256SUMS-darwin-beta-aarch64.txt"),
    "build-commit-darwin-beta-aarch64.json",
  );
  for (const bad of [
    "latest-windows-x86_64.json",
    "SHA256SUMS-windows-x86_64.txt.asc",
    "SHA256SUMS-.txt",
    "SHA256SUMS-win dows.txt",
  ]) {
    assert.throws(() => buildCommitAssetName(bad), /SHA256SUMS/, bad);
  }
});

test("R2: a build record carries exactly commit, version, tag and platform, and needs a real SHA", () => {
  assert.deepEqual(
    buildCommitRecord({
      commit: BUILD_COMMIT,
      version: BUILD_VERSION,
      tag: BUILD_TAG,
      platform: "linux-x86_64",
    }),
    {
      commit: BUILD_COMMIT,
      version: BUILD_VERSION,
      tag: BUILD_TAG,
      platform: "linux-x86_64",
    },
  );
  for (const commit of ["", "abc", "g".repeat(40), "c".repeat(41), undefined]) {
    assert.throws(
      () =>
        buildCommitRecord({
          commit,
          version: BUILD_VERSION,
          tag: BUILD_TAG,
          platform: "linux-x86_64",
        }),
      /commit/i,
      String(commit),
    );
  }
});

test("R2: writing build records uses the commit passed in, one file per checksum key", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "rosi-build-commit-"),
  );
  try {
    const checksumFiles = [
      "SHA256SUMS-windows-x86_64.txt",
      "SHA256SUMS-linux-x86_64.txt",
    ].map((name) => path.join(directory, name));
    for (const file of checksumFiles) fs.writeFileSync(file, "");
    const written = writeBuildCommitRecords({
      checksumFiles,
      commit: BUILD_COMMIT,
      version: BUILD_VERSION,
      tag: BUILD_TAG,
      directory,
    });
    assert.deepEqual(written.map((file) => path.basename(file)).sort(), [
      "build-commit-linux-x86_64.json",
      "build-commit-windows-x86_64.json",
    ]);
    assert.deepEqual(
      JSON.parse(
        fs.readFileSync(
          path.join(directory, "build-commit-windows-x86_64.json"),
          "utf8",
        ),
      ),
      {
        commit: BUILD_COMMIT,
        version: BUILD_VERSION,
        tag: BUILD_TAG,
        platform: "windows-x86_64",
      },
    );
    assert.throws(
      () =>
        writeBuildCommitRecords({
          checksumFiles: [path.join(directory, "latest-linux-x86_64.json")],
          commit: BUILD_COMMIT,
          version: BUILD_VERSION,
          tag: BUILD_TAG,
          directory,
        }),
      /SHA256SUMS/,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("R2: the upload list admits build records and their signatures only from staging", () => {
  const stagingDirectory = path.join(os.tmpdir(), "rosi-upload-staging");
  const record = path.join(stagingDirectory, "build-commit-linux-x86_64.json");
  const signature = `${record}.asc`;
  assert.deepEqual(
    buildUploadList({
      artifacts: [],
      checksumFiles: [],
      buildCommitFiles: [record],
      signatureFiles: [signature],
      stagingDirectory,
    }),
    [record, signature],
  );
  assert.throws(
    () =>
      buildUploadList({
        artifacts: [],
        checksumFiles: [],
        buildCommitFiles: [
          path.join(os.tmpdir(), "elsewhere", "build-commit-linux-x86_64.json"),
        ],
        signatureFiles: [],
        stagingDirectory,
      }),
    /Refusing unvetted/,
  );
  assert.throws(
    () =>
      buildUploadList({
        artifacts: [record],
        checksumFiles: [],
        signatureFiles: [],
        stagingDirectory,
      }),
    /Refusing unvetted/,
  );
  assert.throws(
    () =>
      buildUploadList({
        artifacts: [],
        checksumFiles: [],
        buildCommitFiles: [],
        signatureFiles: [signature],
        stagingDirectory,
      }),
    /Refusing unvetted/,
  );
});

test("R2: the draft gate requires one build record per platform at the draft target commit", () => {
  const complete = buildRecordsFor(PLATFORM_KEYS);
  assert.doesNotThrow(() =>
    assertBuildCommitRecords({
      targetCommitish: BUILD_COMMIT,
      records: complete,
    }),
  );

  const staleName = buildCommitAssetName(`SHA256SUMS-${PLATFORM_KEYS[0]}.txt`);
  const stale = new Map(complete);
  stale.set(
    staleName,
    JSON.stringify({
      commit: "d".repeat(40),
      version: BUILD_VERSION,
      tag: BUILD_TAG,
      platform: PLATFORM_KEYS[0],
    }),
  );
  assert.throws(
    () =>
      assertBuildCommitRecords({
        targetCommitish: BUILD_COMMIT,
        records: stale,
      }),
    (error) =>
      error.message.includes(staleName) && /commit/i.test(error.message),
    "a record from another commit",
  );

  const extra = new Map(complete);
  extra.set(
    "build-commit-generic.json",
    JSON.stringify({
      commit: "d".repeat(40),
      version: BUILD_VERSION,
      tag: BUILD_TAG,
      platform: "generic",
    }),
  );
  assert.throws(
    () =>
      assertBuildCommitRecords({
        targetCommitish: BUILD_COMMIT,
        records: extra,
      }),
    /build-commit-generic\.json/,
    "an extra record from another commit",
  );

  const missing = new Map(complete);
  missing.delete(staleName);
  assert.throws(
    () =>
      assertBuildCommitRecords({
        targetCommitish: BUILD_COMMIT,
        records: missing,
      }),
    (error) => error.message.includes(staleName),
    "a missing platform record",
  );

  for (const [label, text] of [
    ["malformed JSON", "{not json"],
    ["no commit field", JSON.stringify({ version: BUILD_VERSION })],
    [
      "platform that does not match the file name",
      JSON.stringify({
        commit: BUILD_COMMIT,
        version: BUILD_VERSION,
        tag: BUILD_TAG,
        platform: "some-other-key",
      }),
    ],
  ]) {
    const broken = new Map(complete);
    broken.set(staleName, text);
    assert.throws(
      () =>
        assertBuildCommitRecords({
          targetCommitish: BUILD_COMMIT,
          records: broken,
        }),
      (error) => error.message.includes(staleName),
      label,
    );
  }

  for (const target of ["main", "", undefined]) {
    assert.throws(
      () =>
        assertBuildCommitRecords({
          targetCommitish: target,
          records: complete,
        }),
      /target/i,
      String(target),
    );
  }
});

test("R2: the draft shape gate fails when a platform build record is absent", () => {
  const target = BUILD_COMMIT;
  const dropped = buildCommitAssetName(`SHA256SUMS-${PLATFORM_KEYS[0]}.txt`);
  assert.throws(
    () =>
      assertDraftReleaseShape({
        release: { draft: true, prerelease: true, target_commitish: target },
        assetNames: requiredDraftAssetNames().filter(
          (name) => name !== dropped,
        ),
        version: BUILD_VERSION,
        headCommit: target,
      }),
    (error) => error.message.includes(dropped),
  );
});

test("D1: Windows signing selects only the fixed ROSI runtime executables", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "rosi-windows-signing-selection-"),
  );
  try {
    for (const name of [
      "rosi.exe",
      "rosi-yt-dlp.exe",
      "rosi-ffmpeg.exe",
      "rosi-ffprobe.exe",
      "unrelated.exe",
    ]) {
      fs.writeFileSync(path.join(directory, name), name);
    }
    assert.deepEqual(
      resolveWindowsSigningArtifacts(directory).map((file) =>
        path.basename(file),
      ),
      ["rosi.exe", "rosi-yt-dlp.exe", "rosi-ffmpeg.exe", "rosi-ffprobe.exe"],
    );
    fs.rmSync(path.join(directory, "rosi-ffprobe.exe"));
    assert.throws(
      () => resolveWindowsSigningArtifacts(directory),
      /rosi-ffprobe\.exe/,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("D2: release draft rejects duplicate and unmanaged assets and incomplete optional ARM64 set", () => {
  const base = {
    release: {
      draft: true,
      prerelease: true,
      target_commitish: BUILD_COMMIT,
    },
    version: BUILD_VERSION,
    headCommit: BUILD_COMMIT,
  };
  const complete = requiredDraftAssetNames();
  assert.throws(
    () =>
      assertDraftReleaseShape({
        ...base,
        assetNames: [...complete, "mystery.exe"],
      }),
    /unmanaged.*mystery\.exe/i,
  );
  assert.throws(
    () =>
      assertDraftReleaseShape({
        ...base,
        assetNames: [...complete, complete[0]],
      }),
    /duplicate.*asset/i,
  );
  const withOptionalArm = requiredDraftAssetNames({
    requireLinuxAarch64: true,
  });
  assert.throws(
    () =>
      assertDraftReleaseShape({
        ...base,
        assetNames: [...complete, "ROSI-Linux-arm64.AppImage"],
      }),
    /missing required assets.*arm64/i,
  );
  assert.doesNotThrow(() =>
    assertDraftReleaseShape({
      ...base,
      assetNames: withOptionalArm,
      requireLinuxAarch64: true,
    }),
  );
});

function writeInstalledPackage(directory, lockPath, name, version) {
  const packageDirectory = path.join(directory, ...lockPath.split("/"));
  fs.mkdirSync(packageDirectory, { recursive: true });
  fs.writeFileSync(
    path.join(packageDirectory, "package.json"),
    JSON.stringify({ name, version }),
  );
}

function writeNpmInstallFixture(directory, { viteInstalled = "8.3.6" } = {}) {
  // A package for the other desktop OS exercises a missing host-incompatible
  // lock entry without depending on the machine running the test.
  const otherHostOs = process.platform === "darwin" ? "win32" : "darwin";
  const packageJson = {
    dependencies: {},
    devDependencies: {
      vite: "8.3.6",
      "@tauri-apps/cli": "2.12.4",
      "string-width-cjs": "npm:string-width@4.2.3",
    },
  };
  const packageLock = {
    name: "fixture",
    lockfileVersion: 3,
    packages: {
      "": { devDependencies: packageJson.devDependencies },
      "node_modules/vite": { version: "8.3.6", dev: true },
      "node_modules/@tauri-apps/cli": { version: "2.12.4", dev: true },
      "node_modules/@npmcli/promise-spawn": { version: "9.0.3", dev: true },
      "node_modules/vite/node_modules/isexe": { version: "4.0.0", dev: true },
      "node_modules/@tauri-apps/cli/node_modules/isexe": {
        version: "3.0.0",
        dev: true,
      },
      "node_modules/string-width-cjs": {
        name: "string-width",
        version: "4.2.3",
        dev: true,
      },
      "node_modules/fsevents": {
        version: "2.3.3",
        optional: true,
        os: ["darwin"],
      },
      "node_modules/host-excluded-native": {
        version: "1.0.0",
        os: [otherHostOs],
      },
    },
  };
  fs.writeFileSync(
    path.join(directory, "package.json"),
    JSON.stringify(packageJson),
  );
  fs.writeFileSync(
    path.join(directory, "package-lock.json"),
    JSON.stringify(packageLock),
  );
  writeInstalledPackage(directory, "node_modules/vite", "vite", viteInstalled);
  writeInstalledPackage(
    directory,
    "node_modules/@tauri-apps/cli",
    "@tauri-apps/cli",
    "2.12.4",
  );
  writeInstalledPackage(
    directory,
    "node_modules/@npmcli/promise-spawn",
    "@npmcli/promise-spawn",
    "9.0.3",
  );
  writeInstalledPackage(
    directory,
    "node_modules/vite/node_modules/isexe",
    "isexe",
    "4.0.0",
  );
  writeInstalledPackage(
    directory,
    "node_modules/@tauri-apps/cli/node_modules/isexe",
    "isexe",
    "3.0.0",
  );
  writeInstalledPackage(
    directory,
    "node_modules/string-width-cjs",
    "string-width",
    "4.2.3",
  );
}

test("V3: installed npm build tools are recorded and compared with the lock", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "rosi-npm-identity-"),
  );
  try {
    writeNpmInstallFixture(directory);
    const matching = readNpmInstallIdentity(directory);
    assert.equal(matching.packages.vite.installed, "8.3.6");
    assert.deepEqual(npmInstallIdentityProblems(matching), []);
    writeNpmInstallFixture(directory, { viteInstalled: "7.0.0" });
    const stale = readNpmInstallIdentity(directory);
    assert.ok(
      npmInstallIdentityProblems(stale).some((problem) => /vite/.test(problem)),
    );
    fs.rmSync(
      path.join(
        directory,
        "node_modules",
        "@tauri-apps",
        "cli",
        "package.json",
      ),
    );
    assert.throws(() => readNpmInstallIdentity(directory), /@tauri-apps\/cli/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("V3: transitive packages are recorded by lock path, including nested duplicates and aliases", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "rosi-npm-identity-paths-"),
  );
  try {
    writeNpmInstallFixture(directory);
    const identity = readNpmInstallIdentity(directory);
    assert.equal(identity.format, "rosi-npm-install-identity-v2");
    assert.deepEqual(npmInstallIdentityProblems(identity), []);
    // The same package name appears at two depths. Both lock paths survive.
    assert.deepEqual(
      identity.lockPackages["node_modules/vite/node_modules/isexe"],
      {
        locked: "4.0.0",
        installed: "4.0.0",
      },
    );
    assert.deepEqual(
      identity.lockPackages["node_modules/@tauri-apps/cli/node_modules/isexe"],
      { locked: "3.0.0", installed: "3.0.0" },
    );
    // The install path is an alias for a differently named package.
    assert.deepEqual(identity.lockPackages["node_modules/string-width-cjs"], {
      locked: "4.2.3",
      installed: "4.2.3",
      name: "string-width",
    });
    assert.equal(identity.packages["string-width-cjs"].installed, "4.2.3");
    // Optional and host-incompatible packages may be absent, but the locked
    // version is still recorded.
    assert.deepEqual(identity.lockPackages["node_modules/fsevents"], {
      locked: "2.3.3",
      installed: null,
      allowedMissing: "optional",
    });
    assert.deepEqual(
      identity.lockPackages["node_modules/host-excluded-native"],
      {
        locked: "1.0.0",
        installed: null,
        allowedMissing: "platform",
      },
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("V3: a transitive version drift is rejected while direct packages still match", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "rosi-npm-identity-transitive-"),
  );
  try {
    writeNpmInstallFixture(directory);
    writeInstalledPackage(
      directory,
      "node_modules/@npmcli/promise-spawn",
      "@npmcli/promise-spawn",
      "9.0.2",
    );
    const stale = readNpmInstallIdentity(directory);
    assert.equal(stale.packages.vite.installed, "8.3.6");
    const problems = npmInstallIdentityProblems(stale);
    assert.ok(
      problems.some(
        (problem) =>
          problem.includes("node_modules/@npmcli/promise-spawn") &&
          problem.includes("9.0.2") &&
          problem.includes("9.0.3"),
      ),
      JSON.stringify(problems),
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("V3: a missing required transitive package fails by lock path", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "rosi-npm-identity-missing-"),
  );
  try {
    writeNpmInstallFixture(directory);
    fs.rmSync(
      path.join(
        directory,
        "node_modules",
        "vite",
        "node_modules",
        "isexe",
        "package.json",
      ),
    );
    assert.throws(
      () => readNpmInstallIdentity(directory),
      /node_modules\/vite\/node_modules\/isexe/,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("V3: a direct-only identity is rejected as stale", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "rosi-npm-identity-stale-"),
  );
  try {
    writeNpmInstallFixture(directory);
    const current = readNpmInstallIdentity(directory);
    const stale = {
      packageLockSha256: current.packageLockSha256,
      packages: current.packages,
    };
    const problems = npmInstallIdentityProblems(stale);
    assert.ok(
      problems.some((problem) =>
        /format|transitive|lock package/i.test(problem),
      ),
      JSON.stringify(problems),
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("B1: workspace bootstrap refreshes every tracked yt-dlp asset", () => {
  const scripts = JSON.parse(
    fs.readFileSync(path.join(root, "package.json"), "utf8"),
  ).scripts;
  const bootstrap = scripts["workspace:bootstrap"];
  assert.match(bootstrap, /npm run ytdlp:fetch:all(?:\s|&&|$)/);
  assert.doesNotMatch(bootstrap, /npm run ytdlp:fetch(?:\s|&&|$)/);
  assert.match(bootstrap, /npm run ytdlp:check/);
});

test("R2: the type declarations export the build-record API", () => {
  const gpgTypes = fs.readFileSync(
    path.join(root, "scripts", "gpg-sign.d.ts"),
    "utf8",
  );
  for (const name of [
    "buildCommitAssetName",
    "buildCommitRecord",
    "writeBuildCommitRecords",
  ]) {
    assert.match(gpgTypes, new RegExp(`export function ${name}\\b`), name);
  }
  assert.match(gpgTypes, /buildCommitFiles\?: string\[\]/);

  const verifyTypes = fs.readFileSync(
    path.join(root, "scripts", "verify-release-draft.d.ts"),
    "utf8",
  );
  for (const name of [
    "requiredDraftBuildCommitNames",
    "assertBuildCommitRecords",
  ]) {
    assert.match(verifyTypes, new RegExp(`export function ${name}\\b`), name);
  }
});

// T7 failure modes: a published release with a clashing asset name must be
// refused before any upload; the replace flag must reach each upload; a draft
// replaces without the flag; no conflict means nothing is refused.
function uploadHarness({ existingNames = [], draft = true }) {
  const uploads = [];
  return {
    uploads,
    release: { id: 7, draft, upload_url: "https://uploads.example/assets" },
    listAssets: async () => existingNames.map((name, id) => ({ id, name })),
    upload: async (release, filePath, options) => {
      uploads.push({ name: path.basename(filePath), options });
    },
  };
}

const RELEASE_FILES = ["a.exe", "a.exe.asc", "latest.json"].map((name) =>
  path.join(os.tmpdir(), "rosi-t7-release", name),
);

test("T7: a published release with a conflict is refused before any upload", async () => {
  const h = uploadHarness({ existingNames: ["latest.json"], draft: false });
  await assert.rejects(
    uploadAllAssets(h.release, RELEASE_FILES, {
      allowReplace: false,
      listAssets: h.listAssets,
      upload: h.upload,
    }),
    (error) =>
      error.message.includes("latest.json") &&
      error.message.includes("ALLOW_ASSET_REPLACE"),
  );
  assert.deepEqual(h.uploads, []);
});

// A published release is live: a clashing asset is swapped in by the staged
// upload-then-rename path, never deleted before its replacement is uploaded.
test("T7: a published release replaces clashing assets transactionally", async () => {
  const h = uploadHarness({ existingNames: ["latest.json"], draft: false });
  const swaps = [];
  await uploadAllAssets(h.release, RELEASE_FILES, {
    allowReplace: true,
    listAssets: h.listAssets,
    upload: h.upload,
    replaceTransactionally: async (release, files) => {
      swaps.push({
        release: release.id,
        files: files.map((f) => path.basename(f)),
      });
    },
  });
  assert.deepEqual(
    h.uploads.map((upload) => upload.name),
    ["a.exe", "a.exe.asc"],
  );
  assert.deepEqual(swaps, [{ release: 7, files: ["latest.json"] }]);
});

test("T7: a draft replaces without the flag and a clean publish needs none", async () => {
  const draft = uploadHarness({ existingNames: ["a.exe"], draft: true });
  await uploadAllAssets(draft.release, RELEASE_FILES, {
    allowReplace: false,
    listAssets: draft.listAssets,
    upload: draft.upload,
  });
  assert.equal(draft.uploads.length, 3);
  assert.equal(draft.uploads[0].options.allowPublishedReplace, false);

  const clean = uploadHarness({ existingNames: ["other.zip"], draft: false });
  await uploadAllAssets(clean.release, RELEASE_FILES, {
    allowReplace: false,
    listAssets: clean.listAssets,
    upload: clean.upload,
  });
  assert.equal(clean.uploads.length, 3);
});

test("T7: conflicts are found across the whole list, not file by file", () => {
  assert.deepEqual(
    findAssetConflicts(
      [{ name: "latest.json" }, { name: "a.exe" }, { name: "zzz" }],
      RELEASE_FILES,
    ),
    ["a.exe", "latest.json"],
  );
  assert.deepEqual(findAssetConflicts([], RELEASE_FILES), []);
});

// T14 failure modes: Git's usr\bin gpg needs /c/ paths; PATH gpg keeps plain
// paths; the chosen executable is the one that is spawned.
const GIT_GPG = "C:\\Program Files\\Git\\usr\\bin\\gpg.exe";

test("T14: signing spawns the resolved gpg with MSYS paths for Git gpg", () => {
  const calls = [];
  const spawn = (command, args) => {
    calls.push({ command, args });
    return { status: 0, stdout: "", stderr: "" };
  };
  const asc = signFile("C:\\release\\ROSI.dmg", {
    spawn,
    gpg: GIT_GPG,
    platform: "win32",
  });
  assert.equal(calls[0].command, GIT_GPG);
  assert.ok(calls[0].args.includes("/c/release/ROSI.dmg.asc"), calls[0].args);
  assert.ok(calls[0].args.includes("/c/release/ROSI.dmg"), calls[0].args);
  assert.equal(asc, "C:\\release\\ROSI.dmg.asc");
});

test("T14: signing keeps plain paths for other platforms and gpg builds", () => {
  const calls = [];
  const spawn = (command, args) => {
    calls.push({ command, args });
    return { status: 0, stdout: "", stderr: "" };
  };
  signFile("/tmp/r/ROSI.dmg", { spawn, gpg: "gpg", platform: "linux" });
  assert.equal(calls[0].command, "gpg");
  assert.ok(calls[0].args.includes("/tmp/r/ROSI.dmg.asc"));
});

test("GPG status with an expired, revoked, or bad signature is never accepted", () => {
  const fingerprint = "A".repeat(40);
  const validLine = `[GNUPG:] VALIDSIG ${"B".repeat(40)} 2026-01-01 1 0 4 0 1 10 00 ${fingerprint}`;
  assert.doesNotThrow(() =>
    assertGpgValidSignature({
      statusOutput: `[GNUPG:] GOODSIG 1 x\n${validLine}\n`,
      expectedFingerprint: fingerprint,
    }),
  );
  for (const keyword of ["EXPKEYSIG", "REVKEYSIG", "EXPSIG", "BADSIG"]) {
    assert.throws(
      () =>
        assertGpgValidSignature({
          statusOutput: `${validLine}\n[GNUPG:] ${keyword} 1 x\n`,
          expectedFingerprint: fingerprint,
        }),
      new RegExp(keyword),
      keyword,
    );
  }
});

test("T14: draft verification uses the resolved gpg and converts paths", () => {
  const calls = [];
  const spawn = (command, args) => {
    calls.push({ command, args });
    return { status: 0, stdout: "", stderr: "" };
  };
  assert.throws(
    () =>
      verifyGpgDetachedSignature({
        signaturePath: "C:\\tmp\\x.asc",
        signedPath: "C:\\tmp\\x",
        expectedFingerprint: "A".repeat(40),
        spawn,
        gpg: GIT_GPG,
        platform: "win32",
      }),
    /exactly one/,
  );
  assert.equal(calls[0].command, GIT_GPG);
  assert.ok(calls[0].args.includes("/c/tmp/x.asc"), calls[0].args);
  assert.ok(calls[0].args.includes("/c/tmp/x"), calls[0].args);

  const listCalls = [];
  assert.throws(
    () =>
      resolveExpectedGpgSigner({
        keyId: "ABCDEF0123456789",
        spawn: (command, args) => {
          listCalls.push({ command, args });
          return { status: 1, stdout: "", stderr: "" };
        },
        gpg: GIT_GPG,
        platform: "win32",
      }),
    /not present/,
  );
  assert.equal(listCalls[0].command, GIT_GPG);
});

// T9 failure modes: a Chocolatey shim resolves to its real binary; a path
// outside the shim directory and non-Windows hosts pass through; an
// unresolvable shim fails loudly instead of being handed to the app.
const CHOCO = "C:\\ProgramData\\chocolatey";
const SHIM = `${CHOCO}\\bin\\ffmpeg.exe`;
const REAL = `${CHOCO}\\lib\\ffmpeg\\tools\\ffmpeg\\bin\\ffmpeg.exe`;

function shimDeps(overrides = {}) {
  return {
    platform: "win32",
    env: { ChocolateyInstall: CHOCO },
    spawn: () => ({ stdout: `path to executable: ${REAL}\n`, stderr: "" }),
    exists: (candidate) => candidate === REAL,
    readdir: () => [],
    ...overrides,
  };
}

test("T9: the shim output names the real executable", () => {
  assert.equal(parseShimTarget(`x\n path to executable: ${REAL} \ny`), REAL);
  assert.equal(parseShimTarget("nothing useful"), null);
});

test("T9: a Chocolatey shim resolves to the real binary", () => {
  assert.equal(resolveChocolateyTarget(SHIM, shimDeps()), REAL);
});

test("T9: other paths and other platforms are returned unchanged", () => {
  assert.equal(
    resolveChocolateyTarget("D:\\tools\\ffmpeg.exe", shimDeps()),
    "D:\\tools\\ffmpeg.exe",
  );
  assert.equal(
    resolveChocolateyTarget("/usr/bin/ffmpeg", shimDeps({ platform: "linux" })),
    "/usr/bin/ffmpeg",
  );
});

test("T9: a shim that reports nothing falls back to the package tools folder", () => {
  const found = resolveChocolateyTarget(
    SHIM,
    shimDeps({
      spawn: () => ({ stdout: "", stderr: "" }),
      exists: () => false,
      readdir: (directory) => {
        const normalized = directory.replace(/\\/g, "/").toLowerCase();
        if (normalized.endsWith("/chocolatey/lib")) {
          return [
            { name: "ffmpeg", isDirectory: () => true, isFile: () => false },
          ];
        }
        if (normalized.endsWith("/lib/ffmpeg/tools")) {
          return [
            {
              name: "ffmpeg.exe",
              isDirectory: () => false,
              isFile: () => true,
            },
          ];
        }
        return [];
      },
    }),
  );
  assert.equal(found, `${CHOCO}\\lib\\ffmpeg\\tools\\ffmpeg.exe`);
});

test("T9: an unresolvable shim throws", () => {
  assert.throws(
    () =>
      resolveChocolateyTarget(
        SHIM,
        shimDeps({
          spawn: () => ({ stdout: "", stderr: "" }),
          exists: () => false,
        }),
      ),
    /Chocolatey shim/,
  );
});

test("GPG release downloads are time-bounded through the shared fetch helper", () => {
  const source = fs.readFileSync(
    path.join(root, "scripts", "gpg-sign.js"),
    "utf8",
  );
  assert.doesNotMatch(source, /(?<![\w.])fetch\(/u);
  assert.match(source, /githubCli\.fetchWithTimeout\(\s*url,/u);
  assert.match(source, /timeoutMs: 10 \* 60 \* 1000/u);
});

test("partial build proof also rejects direct and nested installed tool drift", async (t) => {
  const { checkedNpmInstallHash } = await import("./release-session.js");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rosi-resume-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const [where, name] of [
    ["node_modules/vite", "vite"],
    ["node_modules/vite/node_modules/isexe", "isexe"],
  ]) {
    writeNpmInstallFixture(directory);
    assert.match(checkedNpmInstallHash(directory), /^[a-f0-9]{64}$/);
    writeInstalledPackage(directory, where, name, "1.0.0");
    assert.throws(() => checkedNpmInstallHash(directory), /package lock pins/);
  }
});

test("AppImage report replaces earlier success even on missing and malformed input", async (t) => {
  const { checkAppImage } = await import("./check-appimage-compression.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rosi-image-report-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const reportFile = path.join(dir, "report.json");
  const file = path.join(dir, "missing.AppImage");
  fs.writeFileSync(reportFile, JSON.stringify({ ok: true, sha256: "stale" }));
  assert.throws(() => checkAppImage(() => file, reportFile));
  const first = JSON.parse(fs.readFileSync(reportFile, "utf8"));
  assert.equal(first.ok, false);
  assert.ok(first.runId);
  assert.equal(first.sha256, null);
  fs.writeFileSync(file, "not an image");
  assert.throws(() => checkAppImage(() => file, reportFile));
  const second = JSON.parse(fs.readFileSync(reportFile, "utf8"));
  assert.equal(second.ok, false);
  assert.notEqual(second.runId, first.runId);
  assert.equal(
    second.sha256,
    crypto.createHash("sha256").update("not an image").digest("hex"),
  );
});
