import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import githubCli from "./github-cli.cjs";
import {
  expectedPublishedBetaManifestNames,
  requiredPublishedBetaManifestNames,
} from "./gpg-sign.js";
import {
  expectedPromotionBranch,
  packageVersionAt,
  validateReleasePromotion,
} from "./check-release-promotion-pr.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), "utf8");
const workflow = read(".github", "workflows", "ci.yml");
const repository = "BurntToasters/ROSI";
const headSha = "a".repeat(40);
const betaVersion = "5.1.0-beta.4";
const stableVersion = "5.1.0";
const candidateBranch = "next-5.1.0";

function jobBlock(name) {
  return workflow.match(
    new RegExp(
      `^  ${name}:\\r?\\n[\\s\\S]*?(?=^  [a-z][a-z-]+:\\r?$|(?![\\s\\S]))`,
      "m",
    ),
  )?.[0];
}

function functionBody(source, start, end) {
  const startIndex = source.indexOf(start);
  const endIndex = source.indexOf(end, startIndex + start.length);
  assert.ok(startIndex >= 0, `missing ${start}`);
  assert.ok(endIndex > startIndex, `missing ${end} after ${start}`);
  return source.slice(startIndex, endIndex);
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

test("main promotion branch is derived exactly from the candidate version", () => {
  assert.equal(expectedPromotionBranch(betaVersion), candidateBranch);
  assert.equal(expectedPromotionBranch(stableVersion), candidateBranch);
  assert.equal(expectedPromotionBranch("10.0.0-beta.12"), "next-10.0.0");
  assert.equal(expectedPromotionBranch("10.0.0"), "next-10.0.0");
  for (const invalid of [
    "",
    "5.1",
    "v5.1.0",
    "5.1.0.0",
    "5.1.0-",
    "5.1.0+build",
    "05.1.0",
    "5.1-beta.4",
    "5.1.0-rc.4",
    "5.1.0-beta.04",
    "05.1.0-beta.4",
  ]) {
    assert.throws(
      () => expectedPromotionBranch(invalid),
      /must be X\.Y\.Z or X\.Y\.Z-beta\.N/,
    );
  }
});

test("exact canonical promotion input passes for beta and stable heads", () => {
  for (const headVersion of [betaVersion, stableVersion]) {
    assert.deepEqual(
      validateReleasePromotion({
        headSha,
        headRef: candidateBranch,
        headRepository: repository,
        baseRepository: repository,
        headVersion,
      }),
      { expectedBranch: candidateBranch },
    );
  }
});

test("promotion rejects a wrong SHA, branch, base, or fork", () => {
  const valid = {
    headSha,
    headRef: candidateBranch,
    headRepository: repository,
    baseRepository: repository,
    headVersion: betaVersion,
  };
  assert.throws(
    () => validateReleasePromotion({ ...valid, headSha: "HEAD" }),
    /40-character/i,
  );
  assert.throws(
    () => validateReleasePromotion({ ...valid, headRef: "next-5.0.9" }),
    /next-5\.1\.0/,
  );
  assert.throws(
    () => validateReleasePromotion({ ...valid, baseRepository: "fork/ROSI" }),
    /BurntToasters\/ROSI/,
  );
  assert.throws(
    () =>
      validateReleasePromotion({
        ...valid,
        headRepository: "fork/ROSI",
      }),
    /fork promotions are not accepted/i,
  );
  assert.throws(
    () => validateReleasePromotion({ ...valid, headVersion: "5.1.1" }),
    /next-5\.1\.1/,
  );
  assert.throws(
    () => validateReleasePromotion({ ...valid, headVersion: "5.1.0-rc.1" }),
    /must be X\.Y\.Z or X\.Y\.Z-beta\.N/,
  );
  assert.throws(
    () =>
      validateReleasePromotion({
        ...valid,
        headVersion: stableVersion,
        headRepository: "fork/ROSI",
      }),
    /fork promotions are not accepted/i,
  );
});

test("head version is read from the exact commit object", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rosi-promotion-"));
  try {
    git(directory, "init", "-q");
    fs.writeFileSync(
      path.join(directory, "package.json"),
      JSON.stringify({ version: betaVersion }),
    );
    git(directory, "add", "package.json");
    git(
      directory,
      "-c",
      "user.name=ROSI Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    const commit = git(directory, "rev-parse", "HEAD");
    assert.equal(packageVersionAt(commit, directory), betaVersion);
    assert.throws(() => packageVersionAt("HEAD", directory), /40-character/i);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("CI supplies the exact promotion head SHA, ref, head repo, and base repo", () => {
  const policyJob = jobBlock("commit-message-policy");
  assert.ok(policyJob);
  assert.match(policyJob, /node scripts\/check-release-promotion-pr\.mjs/);
  for (const input of [
    "PR_HEAD_SHA",
    "PR_HEAD_REF",
    "PR_HEAD_REPO",
    "PR_BASE_REPO",
  ]) {
    assert.match(policyJob, new RegExp(`${input}:`));
  }
  assert.match(policyJob, /github\.event\.pull_request\.head\.sha/);
  assert.match(policyJob, /github\.head_ref/);
  assert.match(policyJob, /github\.event\.pull_request\.head\.repo\.full_name/);
  assert.match(policyJob, /github\.repository/);
  assert.match(policyJob, /check-stable-metadata-pr\.mjs/);
});

test("promotion CI never creates tags or performs release actions", () => {
  assert.doesNotMatch(workflow, /\bgit tag\b/);
  assert.doesNotMatch(workflow, /\bgh release\b/);
  assert.doesNotMatch(workflow, /^\s+tags:/mu);
  assert.doesNotMatch(workflow, /^\s*(?:-\s*)?(?:run:\s*)?npm run release:/m);
});

test("each beta VM syncs its own feeds after upload, including drafts", () => {
  const source = read("scripts", "gpg-sign.js");
  const main = functionBody(
    source,
    "async function main()",
    "async function syncBetaManifestsAfterPublish()",
  );
  const uploaded = main.indexOf("await uploadAllAssets(release, everything)");
  assert.ok(uploaded >= 0);
  assert.match(
    main.slice(uploaded),
    /if \(IS_PRERELEASE\) \{\s*await syncBetaManifestsToLatestStable\(everything, release\.id\);/,
  );
  const scripts = JSON.parse(read("package.json")).scripts;
  for (const platform of ["win", "mac", "linux:x64", "linux:arm64"]) {
    assert.match(
      scripts[`release:${platform}:continue`],
      /npm run release:sign:gpg && npm run release:finalize$/,
    );
  }
});

test("recovery verifies the published release before syncing", () => {
  const syncOnly = functionBody(
    read("scripts", "gpg-sign.js"),
    "async function syncBetaManifestsAfterPublish()",
    "function isDirectExecution()",
  );
  assert.match(syncOnly, /currentRelease\.draft/);
  assert.match(syncOnly, /currentRelease\.published_at/);
  const verify = syncOnly.indexOf("loadAndVerifyPublishedBetaManifests(");
  const sync = syncOnly.indexOf("syncBetaManifestsToLatestStable(");
  assert.ok(verify >= 0 && verify < sync, "verify before syncing");
});

test("available beta recovery skips only wholly absent platforms", () => {
  const full = requiredPublishedBetaManifestNames();
  const available = full.filter((name) => !name.startsWith("latest-darwin-"));
  const recovery = { availableOnly: true };
  assert.deepEqual(expectedPublishedBetaManifestNames(available), full);
  assert.deepEqual(
    expectedPublishedBetaManifestNames(available, recovery),
    available,
  );
  const partial = available.filter(
    (name) => name !== "latest-windows-beta-aarch64-nsis.json",
  );
  assert.deepEqual(
    expectedPublishedBetaManifestNames(partial, recovery),
    available,
  );
  assert.throws(
    () => expectedPublishedBetaManifestNames([], recovery),
    /no beta manifests/i,
  );
});

test("publish verifies the release and tag before syncing beta manifests", () => {
  const source = read("scripts", "publish-release.cjs");
  const main = functionBody(
    source,
    "async function main()",
    "if (require.main === module)",
  );
  const patch = main.indexOf('"PATCH"');
  const tagCheck = main.indexOf("assertReleaseTagMatchesHead", patch);
  const conditional = main.indexOf("if (expectedPrerelease)", tagCheck);
  const sync = main.indexOf("runBetaManifestSync()");
  assert.ok(patch >= 0 && tagCheck > patch);
  assert.ok(conditional > tagCheck && sync > conditional);
});

test("CI audits the vendored updater lockfile beside the app lockfile", () => {
  const securityJob = jobBlock("security-audit");
  assert.ok(securityJob);
  assert.match(
    securityJob,
    /working-directory: src-tauri\r?\n\s+run: cargo audit\r?$/mu,
  );
  assert.match(
    securityJob,
    /working-directory: src-tauri\/vendor\/tauri-plugin-updater\r?\n\s+run: cargo audit\r?$/mu,
  );
  assert.doesNotMatch(securityJob, /cargo clippy/);
});

// R2 / R4. A moving alias must never invalidate a signed reference. Reject a
// mismatched snapshot, unverified migration, stale VM, malformed floor, and
// explicit rollback through stable. A failed second rename must restore all aliases.
test("stable archive migration enforces stable destination policy before authentication", () => {
  const result = spawnSync(
    process.execPath,
    [
      path.join(root, "scripts", "gpg-sign.js"),
      "--archive-stable",
      "--migrate-stable-archive=v5.1.0",
    ],
    {
      encoding: "utf8",
      env: { PATH: "", GH_REPO_OWNER: "fixture-fork" },
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /non-canonical GitHub targets/);
});

test("locked beta sync preserves interrupted archive records and rejects a missing live version", async (t) => {
  const version = JSON.parse(read("package.json")).version;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rosi-archive-sync-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stable = { id: 1, tag_name: "v0.0.0", upload_url: "fixture" };
  const name = "latest-windows-beta-x86_64.json";
  const sum = "SHA256SUMS-windows-beta-x86_64.txt";
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify({ version }));
  const assets = new Map();
  let next = 0;
  const add = (name, text) => {
    const asset = { id: ++next, name, text };
    assets.set(asset.id, asset);
    return asset;
  };
  const id = (url) => Number(url.split("/").at(-1));
  t.mock.method(
    githubCli,
    "githubApiRaw",
    (_, url) => assets.get(id(url)).text,
  );
  t.mock.method(githubCli, "githubApi", (method, url, body) => {
    if (method === "GET")
      return url.endsWith("/latest") ? stable : [...assets.values()];
    if (method === "DELETE") return assets.delete(id(url));
    assert.equal(method, "PATCH");
    assets.get(id(url)).name = body.name;
  });
  t.mock.method(githubCli, "uploadReleaseAsset", (_, f) =>
    add(path.basename(f), fs.readFileSync(f, "utf8")),
  );
  const { syncBetaManifestsToLatestStable } =
    await import("./gpg-sign.js?locked-fixture");
  const sync = () => syncBetaManifestsToLatestStable([file], 2);
  const live = add(name, '{"version":"0.0.0"}');
  const original = add("initial-" + name, live.text);
  const { createHash } = await import("node:crypto");
  const digest = createHash("sha256").update(original.text).digest("hex");
  const list = add(sum, digest + "  " + name + "\n");
  add(sum + ".asc", "fixture");
  const refuse = async () => {
    const before = JSON.stringify([...assets.values()]);
    await assert.rejects(sync());
    assert.equal(JSON.stringify([...assets.values()]), before);
  };
  // Interruption immediately after installing the snapshot, then during the list swap.
  await refuse();
  list.text = digest + "  initial-" + name + "\n";
  const backup = add("rosi-previous-1234567890abcdef-" + sum, "prior list");
  await refuse();
  assets.delete(backup.id);
  const oldText = live.text;
  live.text = '{"version":null}';
  await refuse();
  live.text = oldText;
  live.name = "rosi-previous-1234567890abcdef-" + name;
  await refuse();
  live.name = name;
  assets.delete(live.id);
  await refuse();
  assets.set(live.id, live);
  if (!version.includes("-beta.")) return refuse();
  // Optional beta-only targets have no original stable checksum to archive.
  add("latest-linux-beta-aarch64.json", JSON.stringify({ version }));
  await sync();
  assert.equal(
    JSON.parse([...assets.values()].find((a) => a.name === name).text).version,
    version,
  );
  assert.equal(assets.size, 5);
});

test("signed stable records survive two beta swaps, failed sync and deliberate recovery", async () => {
  const {
    prepareChecksumInputs,
    generateChecksums,
    replaceReleaseAssetsTransactionally,
  } = await import("./gpg-sign.js");
  const { assertBetaAdvance, archiveInitialManifest, verifyInitialManifest } =
    await import("./release-feed.js");
  const { validateSha256Sums } = await import("./verify-release-draft.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rosi-feed-"));
  try {
    const names = [
      "latest-linux-beta-x86_64.json",
      "latest-windows-beta-aarch64.json",
    ];
    const live = new Map();
    const body = (version) => JSON.stringify({ version }) + "\n";
    let next = 0;
    const put = (name, bytes) => {
      const a = { id: ++next, name, bytes };
      live.set(a.id, a);
      return a;
    };
    const files = [...names, ...names.map((n) => n.replace("-beta", ""))].map(
      (name) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, body("5.1.0"));
        return file;
      },
    );
    const prepared = prepareChecksumInputs(files, false);
    assert.equal(prepared.snapshots.length, 2);
    assert.deepEqual(prepareChecksumInputs(files, true), {
      inputs: files,
      snapshots: [],
    });
    const sums = generateChecksums(prepared.inputs, dir);
    for (const f of [...files, ...prepared.snapshots, ...sums])
      put(path.basename(f), fs.readFileSync(f));
    const all = () => new Map([...live.values()].map((a) => [a.name, a.bytes]));
    const check = (version) => {
      const assets = all();
      assert.equal(
        assets.size,
        files.length + prepared.snapshots.length + sums.length,
      );
      for (const f of sums) {
        const checksumName = path.basename(f);
        validateSha256Sums({
          checksumName,
          text: assets.get(checksumName).toString(),
          assets,
        });
      }
      for (const name of names) {
        assert.equal(JSON.parse(assets.get(name)).version, version);
        assert.equal(
          JSON.parse(assets.get(name.replace("-beta", ""))).version,
          "5.1.0",
        );
        assert.equal(
          JSON.parse(assets.get("initial-" + name)).version,
          "5.1.0",
        );
      }
    };
    check("5.1.0");
    verifyInitialManifest(
      names[0],
      all().get(names[0]),
      all().get("initial-" + names[0]),
    );
    assert.throws(
      () =>
        verifyInitialManifest(
          names[0],
          Buffer.from("bad"),
          all().get("initial-" + names[0]),
        ),
      /initial/i,
    );
    let refuse = false;
    const swap = async (version, rollbackFrom) => {
      for (const name of names) {
        assertBetaAdvance({
          version,
          stable: "5.1.0",
          current: JSON.parse(all().get(name)).version,
          rollbackFrom,
        });
        fs.writeFileSync(path.join(dir, name), body(version));
      }
      await replaceReleaseAssetsTransactionally(
        { id: 1 },
        files.slice(0, names.length),
        {
          list: async () => [...live.values()],
          upload: async (_, f) => put(path.basename(f), fs.readFileSync(f)),
          request: async (method, endpoint, payload) => {
            const id = Number(endpoint.split("/").at(-1));
            if (method === "DELETE") return live.delete(id);
            assert.equal(method, "PATCH");
            if (refuse && payload.name === names[1]) {
              refuse = false;
              throw Error("refused");
            }
            assert.ok(!all().has(payload.name));
            live.get(id).name = payload.name;
          },
        },
      );
    };
    await swap("5.2.0-beta.2");
    check("5.2.0-beta.2");
    await swap("5.2.0-beta.10");
    check("5.2.0-beta.10");
    await assert.rejects(swap("5.2.0-beta.2"), /older/);
    await assert.rejects(swap("5.2.0-beta.2", "5.2.0-beta.9"), /older/);
    refuse = true;
    await assert.rejects(swap("5.2.0-beta.11"), /refused/);
    check("5.2.0-beta.10");
    await swap("5.2.0-beta.2", "5.2.0-beta.10");
    check("5.2.0-beta.2");
    for (const stable of ["5.2.0", "5.3.0", "bad"]) {
      assert.throws(() =>
        assertBetaAdvance({
          version: "5.2.0-beta.2",
          stable,
          current: "5.2.0-beta.10",
          rollbackFrom: "5.2.0-beta.10",
        }),
      );
    }
    assert.throws(
      () =>
        archiveInitialManifest(
          names[0],
          { platforms: {} },
          { platforms: {} },
          "0".repeat(64),
        ),
      /original|checksum/i,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
