import "./audit4-release.test.mjs";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { copyBundledNotices } from "./copy-bundled-licenses.js";
import { parseFfmpegNoticeSummary } from "./ffmpeg-notice-summary.js";
import { validateStableMetadataChange } from "./check-stable-metadata-pr.mjs";
import {
  macBundleVersionFromSemver,
  syncChangelogForVersion,
} from "./sync-version-helpers.js";
import { run as updateMetainfo } from "./update-metainfo.js";
import { validateChangelogForVersion } from "./validate-changelog-version.js";
import {
  assertGpgValidSignature,
  assertDraftReleaseShape,
  buildDraftAssetSnapshot,
  requiredDraftBetaManifestNames,
  requiredDraftAssetNames,
  requiredDraftChecksumNames,
  requiredDraftStableManifestNames,
  resolveExpectedGpgSigner,
  validateSha256Sums,
} from "./verify-release-draft.js";
import { RELEASE_LICENSE_SCRIPTS } from "./release-licenses.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const beta = "1.2.3-beta.4";
const stable = "1.2.3";
const primaryFingerprint = "1234567890ABCDEF1234567890ABCDEF12345678";

test("D5: the FFmpeg viewer summary follows linked and not-linked sections in the packaged notice", () => {
  const notice = fs.readFileSync(
    path.join(root, "resources", "ffmpeg", "NOTICE.txt"),
    "utf8",
  );
  const summary = parseFfmpegNoticeSummary(notice);
  assert.ok(summary.linked.some((component) => component.name === "FFmpeg"));
  assert.ok(summary.notLinked.some((component) => component === "Enca"));
  assert.ok(!summary.linked.some((component) => /enca/i.test(component.name)));
  assert.throws(
    () => parseFfmpegNoticeSummary("no component inventory"),
    /Statically linked components|not linked/i,
  );
  const flatpakMetadata = fs.readFileSync(
    path.join(root, "run.rosie.rosi.metainfo.xml"),
    "utf8",
  );
  assert.match(
    flatpakMetadata,
    /Flatpak[^<]*browser-cookie extraction[^<]*not supported/i,
  );
});

function json(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function metadataFiles() {
  const base = {
    "package.json": json({
      name: "rosi",
      version: beta,
      dependencies: { tauri: "2" },
    }),
    "package-lock.json": json({
      name: "rosi",
      version: beta,
      packages: {
        "": { name: "rosi", version: beta },
        "node_modules/tauri": { version: "2" },
      },
    }),
    "src-tauri/Cargo.toml": `[package]\nname = "rosi"\nversion = "${beta}"\n\n[dependencies]\ntauri = "2"\n`,
    "src-tauri/Cargo.lock": `[[package]]\nname = "rosi"\nversion = "${beta}"\n\n[[package]]\nname = "tauri"\nversion = "2.0.0"\n`,
    "src-tauri/Info.plist": `<?xml version="1.0"?><plist><dict><key>CFBundleShortVersionString</key><string>${beta}</string><key>CFBundleVersion</key><string>${beta}</string></dict></plist>\n`,
    "src-tauri/tauri.conf.json": json({
      productName: "ROSI",
      version: beta,
      bundle: {
        resources: {},
        macOS: { bundleVersion: macBundleVersionFromSemver(beta) },
      },
    }),
    "CHANGELOG.md": `# ROSI\n\n## Changes in \`v${beta}:\`\n\n- Beta notes.\n`,
    "run.rosie.rosi.metainfo.xml": `<component>\n  <launchable type="desktop-id">run.rosie.rosi.desktop</launchable>\n  <url type="homepage">https://example.invalid/rosi</url>\n  <releases>\n    <release version="${beta}" date="2026-01-01"/>\n    <release version="1.2.2-beta.1" date="2025-12-01"/>\n    <release version="1.2.2" date="2025-11-01"/>\n  </releases>\n</component>\n`,
  };
  const head = { ...base };
  head["package.json"] = json({
    ...JSON.parse(base["package.json"]),
    version: stable,
  });
  head["package-lock.json"] = json({
    ...JSON.parse(base["package-lock.json"]),
    version: stable,
    packages: {
      "": { name: "rosi", version: stable },
      "node_modules/tauri": { version: "2" },
    },
  });
  head["src-tauri/Cargo.toml"] = base["src-tauri/Cargo.toml"].replace(
    beta,
    stable,
  );
  head["src-tauri/Cargo.lock"] = base["src-tauri/Cargo.lock"].replace(
    beta,
    stable,
  );
  head["src-tauri/Info.plist"] = base["src-tauri/Info.plist"].replaceAll(
    beta,
    stable,
  );
  head["src-tauri/tauri.conf.json"] = json({
    ...JSON.parse(base["src-tauri/tauri.conf.json"]),
    version: stable,
    bundle: {
      resources: {},
      macOS: { bundleVersion: macBundleVersionFromSemver(stable) },
    },
  });
  head["CHANGELOG.md"] =
    `# ROSI\n\n## Changes in \`v${stable}:\`\n\n- Stable notes.\n\n${base["CHANGELOG.md"]}`;
  head["run.rosie.rosi.metainfo.xml"] =
    `<component>\n  <launchable type="desktop-id">run.rosie.rosi.desktop</launchable>\n  <url type="homepage">https://example.invalid/rosi</url>\n  <releases>\n    <release version="${stable}" date="2026-02-01"/>\n    <release version="1.2.2-beta.1" date="2025-12-01"/>\n    <release version="1.2.2" date="2025-11-01"/>\n  </releases>\n</component>\n`;
  return { base, head };
}

function metadataChanges({ base, head } = metadataFiles()) {
  return Object.keys(base).map((file) => ({
    path: file,
    status: "M",
    baseText: base[file],
    headText: head[file],
  }));
}

/**
 * Mirror the CHANGELOG.md shape a beta release leaves behind: Beta callout,
 * download table, intro anchor, real beta notes, and older release history.
 * It is built inline so the fixture never depends on the live release state.
 */
function betaChangelogFixture(betaVersion) {
  const download = (asset) =>
    `https://github.com/BurntToasters/ROSI/releases/download/v${betaVersion}/${asset}`;
  return [
    "> [!NOTE]",
    "> 🅱️ This is a Beta build.",
    "",
    "# ⬇️ Downloads",
    "",
    "| Windows | macOS | Linux |",
    "| :-- | :-- | :-- |",
    `| **[x64](${download("ROSI-Windows-x64.exe")})** | **[Universal DMG](${download("ROSI-MacOS-universal.dmg")})** | **[x64](${download("ROSI-Linux-x64.AppImage")})** |`,
    "",
    "> macOS downloads require macOS 15 or later.",
    "",
    "ROSI! A cross platform yt-dlp GUI built on Tauri V2!",
    "",
    `## Changes in \`v${betaVersion}:\``,
    "",
    "- **Fix:** Beta promotion fixture notes.",
    "",
    "## Changes in `v1.2.2:`",
    "",
    "- **NEW - Tauri V2:** ROSI moved from Electron to Tauri V2 with a Rust backend.",
    "",
  ].join("\n");
}

/**
 * The live package.json version only chooses the version numbers. A stable
 * tree gets a synthetic `X.Y.Z-beta.4` starting point, so no assertion reads
 * the live CHANGELOG.md or metainfo and the test passes on beta and stable.
 */
function realStablePromotionFixture() {
  const liveVersion = JSON.parse(
    fs.readFileSync(path.join(root, "package.json"), "utf8"),
  ).version;
  const stableVersion = liveVersion.replace(/-beta\.\d+$/u, "");
  const betaVersion = /-beta\.\d+$/u.test(liveVersion)
    ? liveVersion
    : `${stableVersion}-beta.4`;
  assert.match(stableVersion, /^\d+\.\d+\.\d+$/u);
  assert.match(betaVersion, /^\d+\.\d+\.\d+-beta\.\d+$/u);

  const { base, head } = metadataFiles();
  for (const files of [base, head]) {
    for (const file of Object.keys(files)) {
      files[file] = files[file]
        .replaceAll(beta, betaVersion)
        .replaceAll(stable, stableVersion);
    }
  }
  for (const [files, version] of [
    [base, betaVersion],
    [head, stableVersion],
  ]) {
    const conf = JSON.parse(files["src-tauri/tauri.conf.json"]);
    conf.bundle.macOS.bundleVersion = macBundleVersionFromSemver(version);
    files["src-tauri/tauri.conf.json"] = json(conf);
  }

  const betaCallout =
    /^> \[!NOTE\]\r?\n> 🅱️ This is a Beta build\.\r?\n(?:\r?\n)?/mu;
  const betaChangelog = betaChangelogFixture(betaVersion);
  assert.match(betaChangelog, betaCallout);
  const calloutRemoved = betaChangelog.replace(betaCallout, "");
  const synced = syncChangelogForVersion(calloutRemoved, stableVersion);
  const placeholder = "- **Fix:** (add release notes)";
  assert.equal(synced.split(placeholder).length - 1, 1);
  const stableNotes =
    "- **Fix:** Stable promotion release notes.\n" +
    "- **Security:** Stable release metadata and updater signatures verified.";
  const stableChangelog = synced.replace(placeholder, stableNotes);
  assert.deepEqual(
    validateChangelogForVersion(stableChangelog, stableVersion),
    [],
  );
  base["CHANGELOG.md"] = betaChangelog;
  head["CHANGELOG.md"] = stableChangelog;
  return { base, head, betaVersion, stableVersion, stableChangelog };
}

test("stable metadata accepts the actual sync-version changelog promotion", () => {
  const { base, head, betaVersion, stableVersion } =
    realStablePromotionFixture();
  assert.doesNotThrow(() =>
    validateStableMetadataChange({
      baseVersion: betaVersion,
      headVersion: stableVersion,
      changedFiles: metadataChanges({ base, head }),
    }),
  );
});

test("stable metadata rejects edits to existing changelog release history", () => {
  const { base, head, betaVersion, stableVersion, stableChangelog } =
    realStablePromotionFixture();
  const tampered = stableChangelog.replace(
    "ROSI moved from Electron to Tauri V2",
    "ROSI moved from another framework to Tauri V2",
  );
  assert.notEqual(tampered, stableChangelog);
  const changedHead = { ...head, "CHANGELOG.md": tampered };
  assert.throws(
    () =>
      validateStableMetadataChange({
        baseVersion: betaVersion,
        headVersion: stableVersion,
        changedFiles: metadataChanges({ base, head: changedHead }),
      }),
    /CHANGELOG.*only|only.*CHANGELOG|non-release/i,
  );
});

test("stable metainfo permits only insertion of the expected release element", () => {
  const { base, head, betaVersion, stableVersion } =
    realStablePromotionFixture();
  const changedMetainfo = {
    ...head,
    "run.rosie.rosi.metainfo.xml": head["run.rosie.rosi.metainfo.xml"].replace(
      "</component>",
      '<launchable type="desktop-id">attacker.desktop</launchable></component>',
    ),
  };

  assert.throws(
    () =>
      validateStableMetadataChange({
        baseVersion: betaVersion,
        headVersion: stableVersion,
        changedFiles: metadataChanges({ base, head: changedMetainfo }),
      }),
    /metainfo.*only|only.*metainfo|non-release/i,
  );
});

test("stable metadata accepts the exact AppStream updater promotion output", () => {
  const { base, head, betaVersion, stableVersion } =
    realStablePromotionFixture();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "rosi-round2-metainfo-"));
  try {
    const packagePath = path.join(temp, "package.json");
    const metadataPath = path.join(temp, "run.rosie.rosi.metainfo.xml");
    fs.writeFileSync(
      packagePath,
      json({ name: "rosi", version: stableVersion }),
    );
    fs.writeFileSync(metadataPath, base["run.rosie.rosi.metainfo.xml"]);
    updateMetainfo({
      now: new Date("2026-02-01T00:00:00.000Z"),
      packagePath,
      metadataPath,
    });
    const generatedMetainfo = fs.readFileSync(metadataPath, "utf8");
    const generatedHead = {
      ...head,
      "run.rosie.rosi.metainfo.xml": generatedMetainfo,
    };
    validateStableMetadataChange({
      baseVersion: betaVersion,
      headVersion: stableVersion,
      changedFiles: metadataChanges({ base, head: generatedHead }),
    });
    assert.match(generatedMetainfo, /version="1\.2\.2-beta\.1"/u);
    assert.doesNotMatch(
      generatedMetainfo,
      new RegExp(betaVersion.replaceAll(".", "\\."), "u"),
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("stable metadata rejects dependency/config changes and every deletion", () => {
  const { base, head, betaVersion, stableVersion } =
    realStablePromotionFixture();
  const dependencyHead = {
    ...head,
    "package.json": json({
      ...JSON.parse(head["package.json"]),
      dependencies: { tauri: "3" },
    }),
  };
  assert.throws(
    () =>
      validateStableMetadataChange({
        baseVersion: betaVersion,
        headVersion: stableVersion,
        changedFiles: metadataChanges({ base, head: dependencyHead }),
      }),
    /package\.json.*non-version|non-version.*package\.json/i,
  );
  assert.throws(
    () =>
      validateStableMetadataChange({
        baseVersion: betaVersion,
        headVersion: stableVersion,
        changedFiles: [
          ...metadataChanges({ base, head }),
          {
            path: "scripts/release.js",
            status: "M",
            baseText: "old",
            headText: "new",
          },
        ],
      }),
    /unexpected|not release metadata/i,
  );
  assert.throws(
    () =>
      validateStableMetadataChange({
        baseVersion: betaVersion,
        headVersion: stableVersion,
        changedFiles: [
          ...metadataChanges({ base, head }),
          {
            path: "src-tauri/tauri.conf.json",
            status: "D",
            baseText: "present",
          },
        ],
      }),
    /delet/i,
  );
});

test("release checksum entries must match the released asset bytes", () => {
  const contents = Buffer.from("signed release artifact\n");
  const digest = crypto.createHash("sha256").update(contents).digest("hex");
  const assets = new Map([["ROSI-Windows-x64.exe", contents]]);
  assert.deepEqual(
    validateSha256Sums({
      checksumName: "SHA256SUMS-windows-x86_64.txt",
      text: `${digest}  ROSI-Windows-x64.exe\n`,
      assets,
    }),
    ["ROSI-Windows-x64.exe"],
  );
  for (const text of [
    `${"0".repeat(64)}  ROSI-Windows-x64.exe\n`,
    `${digest}  missing.exe\n`,
    `${digest}  ../ROSI-Windows-x64.exe\n`,
    `${digest}  ROSI-Windows-x64.exe\n${digest}  ROSI-Windows-x64.exe\n`,
    "not a checksum line\n",
  ]) {
    assert.throws(() =>
      validateSha256Sums({
        checksumName: "SHA256SUMS-windows-x86_64.txt",
        text,
        assets,
      }),
    );
  }
});

test("every required stable and beta manifest has a signed checksum bucket", () => {
  const checksums = new Set(requiredDraftChecksumNames());
  const manifests = [
    ...requiredDraftStableManifestNames(),
    ...requiredDraftBetaManifestNames(),
  ];

  for (const manifest of manifests) {
    const target = manifest.slice("latest-".length, -".json".length);
    const checksum = `SHA256SUMS-${target}.txt`;
    assert.ok(checksums.has(checksum), `${manifest} needs ${checksum}`);
    assert.ok(
      checksums.has(`${checksum}.asc`),
      `${checksum} needs a GPG signature`,
    );
  }
});

test("draft GPG trust resolves only one configured key and validates signer identity", () => {
  assert.throws(() => resolveExpectedGpgSigner({ keyId: "" }), /GPG_KEY_ID/i);
  const keyListing = [
    "pub:u:1:22:ABCDEF1234567890:0:0:::::sc:",
    `fpr:::::::::${primaryFingerprint}:`,
    "sub:u:1:22:9999AAAABBBBCCCC:0:0:::::s:",
    "fpr:::::::::9999AAAABBBBCCCC9999AAAABBBBCCCC9999AAAA:",
  ].join("\n");
  assert.equal(
    resolveExpectedGpgSigner({
      keyId: "ABCDEF1234567890",
      spawn: () => ({ status: 0, stdout: keyListing, stderr: "" }),
    }),
    primaryFingerprint,
  );
  assert.doesNotThrow(() =>
    assertGpgValidSignature({
      statusOutput: `[GNUPG:] VALIDSIG 9999AAAABBBBCCCC9999AAAABBBBCCCC9999AAAA 2026-01-01 1 0 4 0 1 10 00 ${primaryFingerprint}`,
      expectedFingerprint: primaryFingerprint,
    }),
  );
  assert.throws(
    () =>
      assertGpgValidSignature({
        statusOutput: `[GNUPG:] VALIDSIG ${"9".repeat(40)} 2026-01-01 1 0 4 0 1 10 00 ${"9".repeat(40)}`,
        expectedFingerprint: primaryFingerprint,
      }),
    /trusted|signer|fingerprint/i,
  );
  assert.throws(
    () =>
      assertGpgValidSignature({
        statusOutput: "[GNUPG:] BADSIG ABCDEF1234567890 Wrong Signer",
        expectedFingerprint: primaryFingerprint,
      }),
    /valid|signature|signer/i,
  );
});

test("bundled notices copy version-matched yt-dlp text to frontend assets", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "rosi-round2-licenses-"));
  try {
    fs.mkdirSync(path.join(temp, "assets"), { recursive: true });
    fs.mkdirSync(path.join(temp, "resources", "ffmpeg"), { recursive: true });
    fs.writeFileSync(
      path.join(temp, "assets", "YT-DLP-NOTICES.txt"),
      "yt-dlp notice\n",
    );
    fs.writeFileSync(
      path.join(temp, "assets", "yt-dlp-2026.08.19-THIRD_PARTY_LICENSES.txt"),
      "yt-dlp upstream bundled component licenses, 2026.08.19\n",
    );
    // copy-bundled-licenses.js reads the pinned version from this manifest.
    fs.writeFileSync(
      path.join(temp, "assets", "ytdlp-checksums.json"),
      JSON.stringify({
        version: "2026.08.19",
        files: {},
        license: {
          file: "yt-dlp-2026.08.19-THIRD_PARTY_LICENSES.txt",
          sha256: "0".repeat(64),
        },
      }),
    );
    for (const file of [
      "NOTICE.txt",
      "ffmpeg_license.txt",
      "SOURCE_OFFER.txt",
    ]) {
      fs.writeFileSync(
        path.join(temp, "resources", "ffmpeg", file),
        file === "NOTICE.txt"
          ? "Statically linked components\n---------------------------\n  FFmpeg  9.0.2\nBuilt in the builder but not linked into these binaries: XZ Utils, libxml2 and Enca. Build-time tools are not included.\nCopyright and permission notices (verbatim)\n============================================\n"
          : `${file}\n`,
      );
    }
    const entries = copyBundledNotices(temp);
    const packagedNotice = path.join(
      temp,
      "public",
      "yt-dlp-third-party-licenses.txt",
    );
    assert.equal(
      fs.readFileSync(packagedNotice, "utf8"),
      "yt-dlp upstream bundled component licenses, 2026.08.19\n",
    );
    assert.ok(
      entries.some((entry) => entry.file === "yt-dlp-third-party-licenses.txt"),
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("release license gate keeps strict Cargo 3.9 source coverage mandatory", () => {
  assert.ok(RELEASE_LICENSE_SCRIPTS.includes("licenses:cargo:strict"));
  assert.match(
    fs.readFileSync(path.join(root, "scripts", "release-licenses.js"), "utf8"),
    /licenses:cargo:strict/,
  );
});

test("draft release rejects a tag peeled to a different commit than HEAD", () => {
  const head = "a".repeat(40);
  assert.throws(
    () =>
      assertDraftReleaseShape({
        release: {
          draft: true,
          prerelease: true,
          target_commitish: head,
        },
        assetNames: requiredDraftAssetNames(),
        version: "5.0.0-beta.2",
        headCommit: head,
        tagCommit: "b".repeat(40),
      }),
    /tag.*commit|commit.*tag/i,
  );
});

test("release tag resolution peels annotated tags and fails closed on mismatch", () => {
  const {
    resolveReleaseTagCommit,
    assertReleaseTagMatchesHead,
  } = require("./release-git-tag.cjs");
  const head = "a".repeat(40);
  const tagObject = "b".repeat(40);
  const nestedTagObject = "c".repeat(40);
  const calls = [];
  const api = (method, endpoint) => {
    calls.push(endpoint);
    if (endpoint.endsWith("/git/ref/tags/v5.0.0-beta.2")) {
      return { object: { type: "tag", sha: tagObject } };
    }
    if (endpoint.endsWith(`/git/tags/${tagObject}`)) {
      return { object: { type: "tag", sha: nestedTagObject } };
    }
    if (endpoint.endsWith(`/git/tags/${nestedTagObject}`)) {
      return { object: { type: "commit", sha: head } };
    }
    throw new Error(`unexpected GitHub request ${method} ${endpoint}`);
  };
  assert.equal(
    resolveReleaseTagCommit({
      owner: "BurntToasters",
      repo: "ROSI",
      tag: "v5.0.0-beta.2",
      api,
    }),
    head,
  );
  assert.equal(calls.length, 3, "all annotated tag objects must be peeled");
  assert.throws(
    () =>
      assertReleaseTagMatchesHead({
        owner: "BurntToasters",
        repo: "ROSI",
        tag: "v5.0.0-beta.2",
        headCommit: "d".repeat(40),
        api,
      }),
    /tag.*commit|commit.*tag/i,
  );
  assert.equal(
    resolveReleaseTagCommit({
      owner: "BurntToasters",
      repo: "ROSI",
      tag: "v5.0.0-beta.2",
      api: () => {
        const missing = new Error("HTTP 404");
        missing.statusCode = 404;
        throw missing;
      },
    }),
    null,
    "a not-yet-created draft tag can be distinguished from API failure",
  );
});

test("direct release publication runs shared preflight after draft verification and before PATCH", () => {
  const source = fs.readFileSync(
    path.join(root, "scripts", "publish-release.cjs"),
    "utf8",
  );
  const mainStart = source.indexOf("async function main()");
  assert.notEqual(mainStart, -1, "publisher main function must be inspectable");
  const mainBody = source.slice(mainStart);
  const verify = mainBody.indexOf("runVerifyDraft();");
  const preflight = mainBody.indexOf("runReleasePreflight();");
  const patch = mainBody.indexOf('"PATCH"');
  assert.match(source, /release-preflight\.js/u);
  assert.ok(verify >= 0 && verify < preflight);
  assert.ok(preflight >= 0 && preflight < patch);
});

test("draft asset downloads are time-bounded through the shared fetch helper", () => {
  const source = fs.readFileSync(
    path.join(root, "scripts", "verify-release-draft.js"),
    "utf8",
  );
  assert.doesNotMatch(source, /(?<![\w.])fetch\(/u);
  assert.match(source, /fetchWithTimeout\(\s*url,/u);
  assert.match(source, /timeoutMs: 10 \* 60 \* 1000/u);
});

test("draft verification snapshots each asset's id, name, size and updated_at", () => {
  const snapshot = buildDraftAssetSnapshot(42, [
    {
      id: 9,
      name: "b.txt",
      size: 2,
      updated_at: "2026-01-02T00:00:00Z",
      browser_download_url: "https://example.test/b",
      label: "",
    },
    {
      id: 3,
      name: "a.txt",
      size: 1,
      updated_at: "2026-01-01T00:00:00Z",
      uploader: { login: "x" },
    },
  ]);
  assert.deepEqual(snapshot, {
    releaseId: 42,
    assets: [
      { id: 3, name: "a.txt", size: 1, updated_at: "2026-01-01T00:00:00Z" },
      { id: 9, name: "b.txt", size: 2, updated_at: "2026-01-02T00:00:00Z" },
    ],
  });
  assert.throws(
    () =>
      buildDraftAssetSnapshot(42, [
        { name: "a.txt", size: 1, updated_at: "2026-01-01T00:00:00Z" },
      ]),
    /has no id/,
  );
});

test("publication refuses a draft whose asset set changed after verification", () => {
  const publish = createRequire(import.meta.url)("./publish-release.cjs");
  const snapshot = buildDraftAssetSnapshot(42, [
    { id: 3, name: "a.txt", size: 1, updated_at: "2026-01-01T00:00:00Z" },
    { id: 9, name: "b.txt", size: 2, updated_at: "2026-01-02T00:00:00Z" },
  ]);
  const same = [
    { id: 9, name: "b.txt", size: 2, updated_at: "2026-01-02T00:00:00Z", x: 1 },
    { id: 3, name: "a.txt", size: 1, updated_at: "2026-01-01T00:00:00Z" },
  ];
  assert.doesNotThrow(() =>
    publish.assertDraftAssetsUnchanged({
      snapshot,
      releaseId: 42,
      currentAssets: same,
    }),
  );
  const check = (currentAssets, releaseId = 42) =>
    publish.assertDraftAssetsUnchanged({
      snapshot,
      releaseId,
      currentAssets,
    });
  assert.throws(
    () =>
      check([
        ...same,
        { id: 11, name: "c.exe", size: 5, updated_at: "2026-01-03T00:00:00Z" },
      ]),
    /added: c\.exe/,
  );
  assert.throws(() => check([same[0]]), /removed: a\.txt/);
  assert.throws(
    () => check([same[0], { ...same[1], size: 99 }]),
    /changed: a\.txt/,
  );
  assert.throws(
    () => check([same[0], { ...same[1], updated_at: "2026-02-01T00:00:00Z" }]),
    /changed: a\.txt/,
  );
  assert.throws(
    () => check([same[0], { ...same[1], id: 77 }]),
    /added: a\.txt|removed: a\.txt/,
  );
  assert.throws(() => check(same, 43), /release id 43/);
});

test("direct publication re-checks the draft asset set after preflight and before PATCH", () => {
  const source = fs.readFileSync(
    path.join(root, "scripts", "publish-release.cjs"),
    "utf8",
  );
  const mainBody = source.slice(source.indexOf("async function main()"));
  const preflight = mainBody.indexOf("runReleasePreflight();");
  const recheck = mainBody.indexOf("assertDraftAssetsUnchanged(");
  const patch = mainBody.indexOf('"PATCH"');
  assert.ok(preflight >= 0 && preflight < recheck, "recheck follows preflight");
  assert.ok(recheck < patch, "recheck precedes the PATCH");
});

test("stable metadata checks reject option-like refs and allow large git output", async () => {
  const script = path.join(root, "scripts", "check-stable-metadata-pr.mjs");
  const checker = await import("./check-stable-metadata-pr.mjs");
  assert.ok(checker.GIT_MAX_BUFFER >= 64 * 1024 * 1024);
  assert.throws(
    () => checker.assertSafeGitRef("--output=/tmp/x"),
    /must not start with "-"/,
  );
  assert.doesNotThrow(() => checker.assertSafeGitRef("origin/main"));
  const result = spawnSync(
    process.execPath,
    [script, "--output=/tmp/x", "HEAD"],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /must not start with "-"/);
});

test("beta validation and stable promotion require the same single callout", () => {
  const version = "1.2.3-beta.2";
  const valid = betaChangelogFixture(version);
  const note = "> [!NOTE]\n> 🅱️ This is a Beta build.\n";
  for (const text of [valid, valid.replaceAll("\n", "\r\n")]) {
    assert.deepEqual(validateChangelogForVersion(text, version), []);
  }
  for (const broken of [
    valid.replace(note, ""),
    note + valid,
    valid.replace("NOTE", "TIP"),
    valid + "this IS a beta build",
  ]) {
    assert.match(
      validateChangelogForVersion(broken, version).join(" "),
      /exactly one Beta callout/,
    );
  }
});

test("a failed app or image notary submission discards tool output and credentials", async (t) => {
  const { notarizationArgs, submitForNotarization } =
    await import("./macos-notary.mjs");
  const password = "test-fixture-password";
  const env = {
    APPLE_ID: "nobody@example.invalid",
    APPLE_TEAM_ID: "team",
    APPLE_PASSWORD: password,
  };
  assert.equal(notarizationArgs(env), null);
  const profile = notarizationArgs({
    ...env,
    APPLE_NOTARY_PROFILE: "ROSI-test",
  });
  assert.deepEqual(profile, ["--keychain-profile", "ROSI-test"]);
  const api = notarizationArgs({
    APPLE_API_KEY: "id",
    APPLE_API_ISSUER: "issuer",
    APPLE_API_KEY_PATH: "test.p8",
  });
  assert.deepEqual(api, [
    "--key",
    "test.p8",
    "--key-id",
    "id",
    "--issuer",
    "issuer",
  ]);
  if (process.platform === "win32") return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rosi-notary-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const probe = path.join(dir, "xcrun");
  fs.writeFileSync(
    probe,
    '#!/bin/sh\n[ -z "$APPLE_PASSWORD" ] || exit 66\ncase "$*" in *password*) exit 67;; esac\necho test-fixture-password\necho test-fixture-password >&2\nexit 17\n',
    { mode: 0o755 },
  );
  for (const [asset, args] of [
    ["ROSI.zip", profile],
    ["ROSI.dmg", api],
  ]) {
    assert.throws(
      () => submitForNotarization(asset, args, { ...env, PATH: dir }),
      (error) => {
        assert.match(error.message, /notarytool.*17/);
        assert.doesNotMatch(
          error.stack + JSON.stringify(error),
          /test-fixture-password|ROSI-test|test\.p8/,
        );
        assert.equal(error.cause, undefined);
        return true;
      },
    );
  }
});

test("live aliases of one artifact agree on its signature in both orders", async () => {
  const { collectManifestArtifactRefs } =
    await import("./validate-updater-live.js");
  const ref = (name, signature) =>
    JSON.stringify({
      platforms: {
        [name]: { url: "https://example.invalid/ROSI.exe", signature },
      },
    });
  const a = ref("a", "abc"),
    b = ref("b", "def");
  for (const pair of [
    [a, b],
    [b, a],
  ])
    assert.throws(
      () => collectManifestArtifactRefs(pair),
      /conflicting signatures/,
    );
  assert.equal(collectManifestArtifactRefs([a, ref("b", "abc")]).size, 1);
});
