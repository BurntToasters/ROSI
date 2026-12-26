// Failure modes for scripts/get-ffmpeg.cjs, update-ffmpeg.cjs and check-ffmpeg.cjs.
// Written before the code. Network and 7z are never used; get() is injected.

// F1  the server URL is http, not a URL, empty, or carries credentials.
// F2  the first request would go out over http.
// F3  a redirect downgrades to http (or another scheme).
// F4  a redirect has no Location, loops past the limit, or the status is not 200.
// F5  the body is shorter than Content-Length (truncated download).
// F6  a failed download leaves a partial file behind.
// F7  an extracted binary differs from resources/ffmpeg/checksums.json.
// F8  one binary matches and the other does not (nothing may be installed).
// F9  the manifest lists a binary the archive did not contain.
// F10 the manifest is unreadable JSON, or holds a malformed hash or path.
// F11 a mismatch must leave the previous install byte for byte unchanged.

// F12 no manifest entry for a file: install it and report it as unverified.
// F13 the legacy single-binary entry shape still verifies ffmpeg.
// F14 a symlink inside the extracted archive is refused.
// F15 update-ffmpeg must refuse a non-https server before backing anything up.
// F16 the version parser must not accept ffprobe or garbage output.
// F17 regenerating checksums must keep a known version when it cannot be probed.
// F21 the FFmpeg notices must name the checksums.json version.

// D3 failure inventory additions (fixtures remain offline and disposable):
// F22 update without an exact FFmpeg version or authenticated builder source
//     ref must fail before creating a stage or touching the current install.
// F23 GitHub attestation verification is unavailable, invalid, or names a
//     different repository/source ref; fail clearly before executing bytes.
// F24 every staged ffmpeg and ffprobe for all six targets needs an accepted
//     independent attestation; one missing member or digest must block promotion.
// F25 a previous full installation plus any incomplete/unexpected new archive
//     keeps the old tree and its complete byte/hash inventory unchanged.
// F26 non-ffmpeg archive files, symlinks, or special files are rejected before
//     promotion; no archive member beyond the exact 12 expected files is kept.

// F27 a stale ffprobe next to the expected FFmpeg and notices must never be
//     called verified, even without the strict switch. Refuse pin generation.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

const require = createRequire(import.meta.url);
const getFfmpeg = require("./get-ffmpeg.cjs");
const updateFfmpeg = require("./update-ffmpeg.cjs");
const checkFfmpeg = require("./check-ffmpeg.cjs");

const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `rosi-ffmpeg-test-${label}-`));
}

function fakeGet(routes) {
  const calls = [];
  const get = (url, onResponse) => {
    calls.push(url);
    const route = routes[url];
    const res = Readable.from(route?.body ? [Buffer.from(route.body)] : []);
    res.statusCode = route?.status ?? 404;
    res.headers = route?.headers ?? {};
    setImmediate(() => onResponse(res));
    return { on() {} };
  };
  return { get, calls };
}

test("F1: only a plain https server URL is accepted", () => {
  assert.equal(
    getFfmpeg.assertHttpsUrl("https://dl.example/ffmpeg/", "server"),
    "https://dl.example/ffmpeg/",
  );
  for (const bad of [
    "http://dl.example/ffmpeg",
    "ftp://dl.example/ffmpeg",
    "file:///c:/x",
    "dl.example/ffmpeg",
    "",
    "https://user:pw@dl.example/ffmpeg",
  ]) {
    assert.throws(
      () => getFfmpeg.assertHttpsUrl(bad, "server"),
      /https|URL|credentials/i,
    );
  }
});

test("F1: the FFMPEG_DL_SERVER variable is checked by name", () => {
  assert.equal(
    getFfmpeg.assertHttpsServer({ FFMPEG_DL_SERVER: "https://dl.example/x/" }),
    "https://dl.example/x",
  );
  assert.throws(
    () =>
      getFfmpeg.assertHttpsServer({ FFMPEG_DL_SERVER: "http://dl.example" }),
    /FFMPEG_DL_SERVER/,
  );
  assert.throws(() => getFfmpeg.assertHttpsServer({}), /FFMPEG_DL_SERVER/);
});

test("F2: download never sends an http request", async () => {
  const dir = tempDir("f2");
  const { get, calls } = fakeGet({});
  await assert.rejects(
    getFfmpeg.download("http://dl.example/a.7z", path.join(dir, "a.7z"), {
      get,
    }),
    /https/i,
  );
  assert.deepEqual(calls, []);
});

test("F3: a redirect to http is refused and nothing is kept", async () => {
  const dir = tempDir("f3");
  const dest = path.join(dir, "a.7z");
  const { get, calls } = fakeGet({
    "https://dl.example/a.7z": {
      status: 302,
      headers: { location: "http://evil.example/a.7z" },
    },
    "http://evil.example/a.7z": { status: 200, body: "payload" },
  });
  await assert.rejects(
    getFfmpeg.download("https://dl.example/a.7z", dest, { get }),
    /https/i,
  );
  assert.deepEqual(calls, ["https://dl.example/a.7z"]);
  assert.equal(fs.existsSync(dest), false);
});

test("F3: https redirects, relative or absolute, are followed", async () => {
  const dir = tempDir("f3b");
  const dest = path.join(dir, "a.7z");
  const { get, calls } = fakeGet({
    "https://dl.example/x/a.7z": {
      status: 301,
      headers: { location: "/y/a.7z" },
    },
    "https://dl.example/y/a.7z": {
      status: 307,
      headers: { location: "https://cdn.example/a.7z" },
    },
    "https://cdn.example/a.7z": {
      status: 200,
      headers: { "content-length": "7" },
      body: "payload",
    },
  });
  await getFfmpeg.download("https://dl.example/x/a.7z", dest, { get });
  assert.equal(fs.readFileSync(dest, "utf8"), "payload");
  assert.equal(calls.length, 3);
});

test("F4: missing Location, redirect loops and bad status fail", async () => {
  const dir = tempDir("f4");
  const noLocation = fakeGet({ "https://dl.example/a": { status: 302 } });
  await assert.rejects(
    getFfmpeg.download("https://dl.example/a", path.join(dir, "a"), {
      get: noLocation.get,
    }),
    /Location/,
  );
  const loop = fakeGet({
    "https://dl.example/a": {
      status: 302,
      headers: { location: "https://dl.example/a" },
    },
  });
  await assert.rejects(
    getFfmpeg.download("https://dl.example/a", path.join(dir, "b"), {
      get: loop.get,
    }),
    /redirect/i,
  );
  const missing = fakeGet({});
  await assert.rejects(
    getFfmpeg.download("https://dl.example/a", path.join(dir, "c"), {
      get: missing.get,
    }),
    /HTTP 404/,
  );
  for (const name of ["a", "b", "c"]) {
    assert.equal(fs.existsSync(path.join(dir, name)), false, name);
  }
});

test("F5/F6: a truncated body fails and leaves no file", async () => {
  const dir = tempDir("f5");
  const dest = path.join(dir, "a.7z");
  const { get } = fakeGet({
    "https://dl.example/a.7z": {
      status: 200,
      headers: { "content-length": "100" },
      body: "short",
    },
  });
  await assert.rejects(
    getFfmpeg.download("https://dl.example/a.7z", dest, { get }),
    /incomplete|truncated|Content-Length/i,
  );
  assert.equal(fs.existsSync(dest), false);
});

function makeInstall({ existing = {}, staged = {}, label }) {
  const stage = tempDir(`${label}-stage`);
  const dest = tempDir(`${label}-dest`);
  for (const [name, text] of Object.entries(staged)) {
    fs.writeFileSync(path.join(stage, name), text);
  }
  for (const [name, text] of Object.entries(existing)) {
    fs.writeFileSync(path.join(dest, name), text);
  }
  return { stage, dest };
}

function manifestFor(platform, arch, hashes, extra = {}) {
  const ext = platform === "win" ? ".exe" : "";
  const binaries = {};
  for (const [name, digest] of Object.entries(hashes)) {
    binaries[name] = {
      path: `resources/ffmpeg/${platform}/${arch}/${name}${ext}`,
      sha256: digest,
    };
  }
  return { [`${platform}:${arch}`]: { ...extra, binaries } };
}

function listing(dir) {
  return fs.readdirSync(dir).sort();
}

test("F7: matching hashes install both binaries", () => {
  const { stage, dest } = makeInstall({
    label: "ok",
    staged: {
      "ffmpeg.exe": "new-ffmpeg",
      "ffprobe.exe": "new-ffprobe",
      "unlisted.dll": "not installed",
    },
    existing: { "PLACE_BINARIES_HERE.txt": "keep" },
  });
  const manifest = manifestFor("win", "x64", {
    ffmpeg: sha("new-ffmpeg"),
    ffprobe: sha("new-ffprobe"),
  });
  const result = getFfmpeg.verifyAndInstall({
    stageDir: stage,
    destDir: dest,
    platform: "win",
    arch: "x64",
    manifest,
  });
  assert.deepEqual(result.verified.sort(), ["ffmpeg", "ffprobe"]);
  assert.deepEqual(result.unverified, []);
  assert.equal(
    fs.readFileSync(path.join(dest, "ffmpeg.exe"), "utf8"),
    "new-ffmpeg",
  );
  assert.deepEqual(listing(dest), [
    "PLACE_BINARIES_HERE.txt",
    "ffmpeg.exe",
    "ffprobe.exe",
  ]);
});

test("F7/F11: a mismatch fails and the previous install is unchanged", () => {
  const { stage, dest } = makeInstall({
    label: "bad",
    staged: { "ffmpeg.exe": "evil", "ffprobe.exe": "new-ffprobe" },
    existing: { "ffmpeg.exe": "old-ffmpeg", "ffprobe.exe": "old-ffprobe" },
  });
  const manifest = manifestFor("win", "x64", {
    ffmpeg: sha("expected-ffmpeg"),
    ffprobe: sha("new-ffprobe"),
  });
  assert.throws(
    () =>
      getFfmpeg.verifyAndInstall({
        stageDir: stage,
        destDir: dest,
        platform: "win",
        arch: "x64",
        manifest,
      }),
    /SHA-256 mismatch.*ffmpeg/s,
  );
  assert.equal(
    fs.readFileSync(path.join(dest, "ffmpeg.exe"), "utf8"),
    "old-ffmpeg",
  );
  assert.equal(
    fs.readFileSync(path.join(dest, "ffprobe.exe"), "utf8"),
    "old-ffprobe",
  );
  assert.deepEqual(listing(dest), ["ffmpeg.exe", "ffprobe.exe"]);
});

test("F8: one good and one bad binary installs neither", () => {
  const { stage, dest } = makeInstall({
    label: "mixed",
    staged: { ffmpeg: "good", ffprobe: "tampered" },
  });
  const manifest = manifestFor("linux", "x64", {
    ffmpeg: sha("good"),
    ffprobe: sha("original"),
  });
  assert.throws(
    () =>
      getFfmpeg.verifyAndInstall({
        stageDir: stage,
        destDir: dest,
        platform: "linux",
        arch: "x64",
        manifest,
      }),
    /mismatch/i,
  );
  assert.deepEqual(listing(dest), []);
});

test("F9: a binary the manifest lists but the archive lacks fails", () => {
  const { stage, dest } = makeInstall({
    label: "absent",
    staged: { ffmpeg: "good" },
  });
  const manifest = manifestFor("mac", "arm64", {
    ffmpeg: sha("good"),
    ffprobe: sha("other"),
  });
  assert.throws(
    () =>
      getFfmpeg.verifyAndInstall({
        stageDir: stage,
        destDir: dest,
        platform: "mac",
        arch: "arm64",
        manifest,
      }),
    /ffprobe/,
  );
  assert.deepEqual(listing(dest), []);
});

test("F10: an unreadable manifest or malformed entry fails closed", () => {
  const dir = tempDir("f10");
  const file = path.join(dir, "checksums.json");
  assert.equal(getFfmpeg.loadManifest(file), null);
  fs.writeFileSync(file, "{ not json");
  assert.throws(() => getFfmpeg.loadManifest(file), /checksums\.json/);
  fs.writeFileSync(file, JSON.stringify({ "win:x64": { binaries: {} } }));
  assert.deepEqual(getFfmpeg.loadManifest(file), {
    "win:x64": { binaries: {} },
  });

  const { stage, dest } = makeInstall({
    label: "malformed",
    staged: { ffmpeg: "x" },
  });
  const bad = {
    "linux:x64": {
      binaries: {
        ffmpeg: { path: "resources/ffmpeg/linux/x64/ffmpeg", sha256: "zz" },
      },
    },
  };
  assert.throws(
    () =>
      getFfmpeg.verifyAndInstall({
        stageDir: stage,
        destDir: dest,
        platform: "linux",
        arch: "x64",
        manifest: bad,
      }),
    /malformed|sha256/i,
  );
  const wrongPath = manifestFor("linux", "x64", { ffmpeg: sha("x") });
  wrongPath["linux:x64"].binaries.ffmpeg.path =
    "resources/ffmpeg/mac/x64/ffmpeg";
  assert.throws(
    () =>
      getFfmpeg.verifyAndInstall({
        stageDir: stage,
        destDir: dest,
        platform: "linux",
        arch: "x64",
        manifest: wrongPath,
      }),
    /path/i,
  );
  assert.deepEqual(listing(dest), []);
});

test("F12: a file without a manifest entry is refused unless the update flow allows it", () => {
  const { stage, dest } = makeInstall({
    label: "none",
    staged: { ffmpeg: "a", ffprobe: "b" },
  });
  assert.throws(
    () =>
      getFfmpeg.verifyAndInstall({
        stageDir: stage,
        destDir: dest,
        platform: "linux",
        arch: "arm64",
        manifest: null,
      }),
    /no checksum entry/,
  );
  assert.deepEqual(listing(dest), []);

  const second = makeInstall({
    label: "partial",
    staged: { ffmpeg: "a", ffprobe: "b" },
  });
  assert.throws(
    () =>
      getFfmpeg.verifyAndInstall({
        stageDir: second.stage,
        destDir: second.dest,
        platform: "linux",
        arch: "arm64",
        manifest: manifestFor("linux", "arm64", { ffmpeg: sha("a") }),
      }),
    /ffprobe: no checksum entry/,
  );
  assert.deepEqual(listing(second.dest), []);

  const allowed = makeInstall({
    label: "allowed",
    staged: { ffmpeg: "a", ffprobe: "b" },
  });
  const partial = getFfmpeg.verifyAndInstall({
    stageDir: allowed.stage,
    destDir: allowed.dest,
    platform: "linux",
    arch: "arm64",
    manifest: manifestFor("linux", "arm64", { ffmpeg: sha("a") }),
    allowUnlisted: true,
  });
  assert.deepEqual(partial.verified, ["ffmpeg"]);
  assert.deepEqual(partial.unverified, ["ffprobe"]);
  assert.deepEqual(listing(allowed.dest), ["ffmpeg", "ffprobe"]);
});

test("F13: the legacy single-binary entry still verifies ffmpeg", () => {
  const { stage, dest } = makeInstall({
    label: "legacy",
    staged: { ffmpeg: "a" },
  });
  const legacy = {
    "linux:x64": {
      path: "resources/ffmpeg/linux/x64/ffmpeg",
      sha256: sha("other"),
    },
  };
  assert.throws(
    () =>
      getFfmpeg.verifyAndInstall({
        stageDir: stage,
        destDir: dest,
        platform: "linux",
        arch: "x64",
        manifest: legacy,
      }),
    /mismatch/i,
  );
  legacy["linux:x64"].sha256 = sha("a");
  const result = getFfmpeg.verifyAndInstall({
    stageDir: stage,
    destDir: dest,
    platform: "linux",
    arch: "x64",
    manifest: legacy,
    allowUnlisted: true,
  });
  assert.deepEqual(result.verified, ["ffmpeg"]);
});

test("F14: a symlink in the extracted archive is refused", (t) => {
  const { stage, dest } = makeInstall({
    label: "link",
    staged: { ffmpeg: "a" },
  });
  try {
    fs.symlinkSync(path.join(stage, "ffmpeg"), path.join(stage, "ffprobe"));
  } catch {
    t.skip("symlinks cannot be created here");
    return;
  }
  assert.throws(
    () =>
      getFfmpeg.verifyAndInstall({
        stageDir: stage,
        destDir: dest,
        platform: "linux",
        arch: "x64",
        manifest: null,
      }),
    /symlink|link/i,
  );
  assert.deepEqual(listing(dest), []);
});

test("F15: update-ffmpeg refuses a bad server before any backup", () => {
  assert.equal(
    updateFfmpeg.preflight({ FFMPEG_DL_SERVER: "https://dl.example/x" }),
    "https://dl.example/x",
  );
  assert.throws(
    () => updateFfmpeg.preflight({ FFMPEG_DL_SERVER: "http://dl.example/x" }),
    /https/i,
  );
  assert.throws(() => updateFfmpeg.preflight({}), /FFMPEG_DL_SERVER/);
});

test("F16: the version parser reads ffmpeg banners only", () => {
  const parse = checkFfmpeg.ffmpegVersionFromOutput;
  assert.equal(
    parse(
      "ffmpeg version 7.1.1-essentials_build-www.gyan.dev Copyright (c) 2000",
    ),
    "7.1.1-essentials_build-www.gyan.dev",
  );
  assert.equal(parse("ffmpeg version n7.0.2-1 Copyright"), "n7.0.2-1");
  assert.equal(parse("ffprobe version 7.1.1 Copyright"), null);
  assert.equal(parse("garbage"), null);
  assert.equal(parse(""), null);
  assert.equal(parse(undefined), null);
});

test("F17: a known version survives regeneration without a probe", () => {
  const binaries = { ffmpeg: { path: "p", sha256: "a" } };
  const build = checkFfmpeg.buildChecksumEntry;
  assert.deepEqual(build({ binaries, version: "7.1", previous: {} }), {
    version: "7.1",
    binaries,
  });
  assert.deepEqual(
    build({ binaries, version: null, previous: { version: "6.0" } }),
    { version: "6.0", binaries },
  );
  assert.deepEqual(build({ binaries, version: null, previous: undefined }), {
    binaries,
  });
  assert.deepEqual(
    build({ binaries, version: "7.1", previous: { version: "6.0" } }).version,
    "7.1",
  );
});

// F18: a target with no checksum entry (or one per binary) is a failure, not a
// warning, so a manifest cannot silently drop a platform.
test("F18: missing checksum entries are reported for every binary", () => {
  const manifest = {
    "win:x64": { binaries: { ffmpeg: { path: "p", sha256: "a" } } },
  };
  const targets = [
    { platform: "win", arch: "x64" },
    { platform: "mac", arch: "arm64" },
  ];
  assert.deepEqual(checkFfmpeg.missingEntryProblems(manifest, targets), [
    "win:x64 -> no checksum entry for ffprobe",
    "mac:arm64 -> no checksum entry in manifest",
  ]);
  assert.deepEqual(
    checkFfmpeg.missingEntryProblems(
      {
        "win:x64": {
          binaries: {
            ffmpeg: { path: "p", sha256: "a" },
            ffprobe: { path: "q", sha256: "b" },
          },
        },
      },
      [{ platform: "win", arch: "x64" }],
    ),
    [],
  );
});

// F19: the manifest records the FFmpeg version once, and a regeneration that
// cannot probe any binary keeps the version already recorded.
test("F19: the manifest keeps one FFmpeg version and never treats it as a target", () => {
  const entries = { "win:x64": { binaries: {} } };
  assert.deepEqual(
    Object.keys(
      checkFfmpeg.assembleManifest({
        previous: { version: "9.0.1", "win:x64": {} },
        detectedVersion: "9.0.2",
        entries,
      }),
    ),
    ["version", "win:x64"],
  );
  assert.equal(
    checkFfmpeg.assembleManifest({
      previous: { version: "9.0.1" },
      detectedVersion: null,
      entries,
    }).version,
    "9.0.1",
  );
  assert.equal(
    "version" in
      checkFfmpeg.assembleManifest({
        previous: null,
        detectedVersion: null,
        entries,
      }),
    false,
  );
});

// F20: the bundled manifest records the FFmpeg version and covers every target.
test("F20: the bundled checksums.json records 9.0.2 and covers all six targets", () => {
  const manifest = JSON.parse(
    fs.readFileSync(
      path.join(
        import.meta.dirname,
        "..",
        "resources",
        "ffmpeg",
        "checksums.json",
      ),
      "utf8",
    ),
  );
  assert.equal(manifest.version, "9.0.2");
  assert.deepEqual(
    checkFfmpeg.missingEntryProblems(manifest, [
      { platform: "win", arch: "x64" },
      { platform: "win", arch: "arm64" },
      { platform: "mac", arch: "x64" },
      { platform: "mac", arch: "arm64" },
      { platform: "linux", arch: "x64" },
      { platform: "linux", arch: "arm64" },
    ]),
    [],
  );
  const bundled = (name) =>
    fs.readFileSync(
      path.join(import.meta.dirname, "..", "resources", "ffmpeg", name),
      "utf8",
    );
  assert.deepEqual(
    checkFfmpeg.noticeVersionProblems(manifest.version, {
      "resources/ffmpeg/NOTICE.txt": bundled("NOTICE.txt"),
      "resources/ffmpeg/SOURCE_OFFER.txt": bundled("SOURCE_OFFER.txt"),
    }),
    [],
  );
});

// F21: the NOTICE and SOURCE_OFFER texts must name the checksums.json version.
// A different version, a longer number that only contains it, or a missing
// file each fail; the bundled texts pass.
test("F21: FFmpeg notices must name the checksums.json version", () => {
  const notices = (text) => ({
    "resources/ffmpeg/NOTICE.txt": text,
    "resources/ffmpeg/SOURCE_OFFER.txt": text,
  });
  assert.deepEqual(
    checkFfmpeg.noticeVersionProblems(
      "9.0.2",
      notices("  - FFmpeg 9.0.2: Windows.\nhttps://x/ffmpeg-v9.0.2\n"),
    ),
    [],
  );
  assert.deepEqual(
    checkFfmpeg.noticeVersionProblems("9.0.2", notices("FFmpeg 9.0.1 only")),
    [
      "resources/ffmpeg/NOTICE.txt does not mention FFmpeg 9.0.2 (resources/ffmpeg/checksums.json)",
      "resources/ffmpeg/SOURCE_OFFER.txt does not mention FFmpeg 9.0.2 (resources/ffmpeg/checksums.json)",
    ],
  );
  assert.deepEqual(
    checkFfmpeg.noticeVersionProblems(
      "9.0.2",
      notices("FFmpeg 19.0.2 and 9.0.20 and 9.0.2x"),
    ),
    [
      "resources/ffmpeg/NOTICE.txt does not mention FFmpeg 9.0.2 (resources/ffmpeg/checksums.json)",
      "resources/ffmpeg/SOURCE_OFFER.txt does not mention FFmpeg 9.0.2 (resources/ffmpeg/checksums.json)",
    ],
  );
  assert.deepEqual(
    checkFfmpeg.noticeVersionProblems("9.0.2", {
      "resources/ffmpeg/NOTICE.txt": "FFmpeg 9.0.2.",
      "resources/ffmpeg/SOURCE_OFFER.txt": null,
    }),
    ["resources/ffmpeg/SOURCE_OFFER.txt is missing"],
  );
  assert.deepEqual(
    checkFfmpeg.noticeVersionProblems(undefined, notices("no version here")),
    [],
  );
});

test("D3: an FFmpeg update requires an explicit release version and authenticated provenance for every binary", () => {
  assert.throws(() => updateFfmpeg.parseUpdateArguments([]), /--version/);
  assert.equal(
    updateFfmpeg.parseUpdateArguments(["--version", "9.0.2"]).version,
    "9.0.2",
  );
  assert.throws(
    () => updateFfmpeg.parseUpdateArguments(["--version", "latest"]),
    /version/i,
  );
  const calls = [];
  assert.doesNotThrow(() =>
    updateFfmpeg.verifyBuilderAttestation("/staged/ffmpeg", {
      version: "9.0.2",
      run: (command, args) => {
        calls.push({ command, args });
        return { status: 0, stdout: "verified", stderr: "" };
      },
    }),
  );
  assert.deepEqual(calls[0].args, [
    "attestation",
    "verify",
    "/staged/ffmpeg",
    "--repo",
    "BurntToasters/ffmpeg-static-builds",
    "--signer-repo",
    "BurntToasters/ffmpeg-static-builds",
    "--source-ref",
    "refs/tags/ffmpeg-v9.0.2",
    "--predicate-type",
    "https://slsa.dev/provenance/v1",
    "--format",
    "json",
  ]);
  assert.throws(
    () =>
      updateFfmpeg.verifyBuilderAttestation("/staged/ffprobe", {
        version: "9.0.2",
        run: () => ({ status: 1, stdout: "", stderr: "no attestation" }),
      }),
    /attestation.*ffprobe|ffprobe.*attestation/i,
  );
});

test("D3: staged FFmpeg tree must contain exactly twelve regular binaries and version-check both host tools", () => {
  const directory = tempDir("stage-complete");
  try {
    const stageRoot = path.join(directory, "stage");
    for (const platform of ["win", "mac", "linux"]) {
      const ext = platform === "win" ? ".exe" : "";
      for (const arch of ["x64", "arm64"]) {
        const targetDir = path.join(
          stageRoot,
          "resources",
          "ffmpeg",
          platform,
          arch,
        );
        fs.mkdirSync(targetDir, { recursive: true });
        fs.writeFileSync(
          path.join(targetDir, `ffmpeg${ext}`),
          `${platform}-${arch}-ffmpeg`,
        );
        fs.writeFileSync(
          path.join(targetDir, `ffprobe${ext}`),
          `${platform}-${arch}-ffprobe`,
        );
      }
    }
    assert.equal(
      updateFfmpeg.assertCompleteStagedTargets(stageRoot).length,
      12,
    );
    const macArm = path.join(stageRoot, "resources", "ffmpeg", "mac", "arm64");
    fs.rmSync(path.join(macArm, "ffprobe"));
    assert.throws(
      () => updateFfmpeg.assertCompleteStagedTargets(stageRoot),
      /mac:arm64.*ffprobe/,
    );
    fs.writeFileSync(path.join(macArm, "ffprobe"), "mac-arm64-ffprobe");
    assert.throws(
      () =>
        updateFfmpeg.verifyVersionPair({
          stageRoot,
          platform: "mac",
          arch: "arm64",
          version: "9.0.2",
          probe: (file) =>
            file.endsWith("ffmpeg")
              ? "ffmpeg version 9.0.2-static"
              : "ffprobe version 9.0.1-static",
        }),
      /ffprobe.*9\.0\.1|9\.0\.1.*ffprobe/i,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("D3: staging promotion rolls back the previous FFmpeg tree when the second rename fails", () => {
  const directory = tempDir("stage-rollback");
  try {
    const installDir = path.join(directory, "resources", "ffmpeg");
    const stagedDir = path.join(directory, "staging", "ffmpeg");
    fs.mkdirSync(installDir, { recursive: true });
    fs.mkdirSync(stagedDir, { recursive: true });
    fs.writeFileSync(path.join(installDir, "old-marker"), "previous");
    fs.writeFileSync(path.join(stagedDir, "new-marker"), "replacement");
    let renames = 0;
    const rename = (from, to) => {
      renames += 1;
      if (renames === 2) throw new Error("injected promotion failure");
      fs.renameSync(from, to);
    };
    assert.throws(
      () => updateFfmpeg.promoteStagedTree({ stagedDir, installDir, rename }),
      /injected promotion failure/,
    );
    assert.equal(
      fs.readFileSync(path.join(installDir, "old-marker"), "utf8"),
      "previous",
    );
    assert.equal(fs.existsSync(path.join(installDir, "new-marker")), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// Failure modes: a locked initial directory, a new occupant during rollback,
// or a stale local probe must never replace the old files or their pins.
test("failed backup and concurrent directory creation preserve both old and unrelated files", (t) => {
  const dir = tempDir("first-rename");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const step of [1, 2]) {
    const installDir = path.join(dir, "live-" + step);
    const stagedDir = path.join(dir, "stage-" + step);
    fs.mkdirSync(installDir);
    fs.mkdirSync(stagedDir);
    for (const file of ["ffmpeg", "NOTICE.txt"])
      fs.writeFileSync(path.join(installDir, file), "previous-" + file);
    let moves = 0,
      backup;
    const rename = (from, to) => {
      if (++moves === step) {
        if (step === 2) {
          fs.mkdirSync(installDir);
          fs.writeFileSync(path.join(installDir, "new"), "unrelated");
        }
        throw new Error("locked");
      }
      backup = to;
      fs.renameSync(from, to);
    };
    assert.throws(
      () => updateFfmpeg.promoteStagedTree({ installDir, stagedDir, rename }),
      /locked/,
    );
    if (step === 2)
      assert.equal(
        fs.readFileSync(path.join(installDir, "new"), "utf8"),
        "unrelated",
      );
    for (const file of ["ffmpeg", "NOTICE.txt"])
      assert.equal(
        fs.readFileSync(path.join(backup ?? installDir, file), "utf8"),
        "previous-" + file,
      );
  }
});

test("local FFmpeg verification cannot promote a mixed pair to authoritative checksums", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const dir = tempDir("reject-mixed");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ff = path.join(dir, "resources", "ffmpeg");
  fs.mkdirSync(path.join(ff, "linux", "x64"), { recursive: true });
  fs.mkdirSync(path.join(dir, "scripts"));
  const cli = path.join(dir, "scripts", "check-ffmpeg.cjs");
  fs.copyFileSync(require.resolve("./check-ffmpeg.cjs"), cli);
  const pin = path.join(ff, "checksums.json");
  for (const file of ["NOTICE.txt", "SOURCE_OFFER.txt"])
    fs.writeFileSync(path.join(ff, file), "FFmpeg 9.0.2");
  const binaries = {};
  for (const tool of ["ffmpeg", "ffprobe"]) {
    const file = "resources/ffmpeg/linux/x64/" + tool;
    const contents = tool + " version 9.0.2";
    binaries[tool] = { path: file, sha256: sha(contents) };
    fs.writeFileSync(path.join(dir, file), contents);
  }
  const pins = JSON.stringify({ version: "9.0.2", "linux:x64": { binaries } });
  fs.writeFileSync(pin, pins);
  const check = (...args) =>
    spawnSync(process.execPath, [cli, "--target", "linux:x64", ...args], {
      encoding: "utf8",
    });
  assert.match(check().stdout, /checksums verified/);
  fs.writeFileSync(
    path.join(dir, binaries.ffprobe.path),
    "ffprobe version 8.0",
  );
  for (const flag of [null, "--require-checksums", "--generate-checksums"]) {
    const result = flag ? check(flag) : check();
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout, /checksums verified/);
    assert.match(
      result.stderr,
      flag === "--generate-checksums"
        ? /get:ffmpeg:update/
        : /ffprobe[\s\S]*get:ffmpeg:all/,
    );
    assert.equal(fs.readFileSync(pin, "utf8"), pins);
  }
});
