import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { api, waitForAppReady } from "../../helpers/app-bridge.js";

// Wave 2 platform.rs: on macOS, open_file_location refuses any folder with a
// bundle component (.app, .bundle, .framework, .plugin, .pkg, .workflow,
// .scptd), because opening such a folder launches it. The check runs on the
// canonical containing folder. The failure-modes inventory is
// e2e/v5-fixes/platform/failure-modes.md ("open_file_location refuses application
// bundles"). The check is compiled for macOS only, so other platforms record a
// gate skip (allowed in e2e/suites.json) instead of running it.
const DOWNLOADS = process.env.ROSI_E2E_DOWNLOADS;
const RESULTS = process.env.ROSI_E2E_RESULTS;
const BUNDLE_MESSAGE = "Path is inside an application bundle.";

// The gate reads skip records from the results file, so the skip must be
// written there (launcher-reuse.spec.js uses the same record).
function recordGateSkip(name, reason) {
  if (!RESULTS) return;
  let records = [];
  if (fs.existsSync(RESULTS)) {
    const parsed = JSON.parse(fs.readFileSync(RESULTS, "utf8"));
    if (Array.isArray(parsed)) records = parsed;
  }
  records.push({ name, skipped: true, reason });
  fs.writeFileSync(RESULTS, `${JSON.stringify(records, null, 2)}\n`);
}

async function expectBundleRefusal(target) {
  const response = await api("openFileLocation", target);
  assert.equal(
    response.ok,
    false,
    `${target} was not refused: ${JSON.stringify(response)}`,
  );
  assert.equal(response.error?.code, "INVALID_PATH", JSON.stringify(response));
  assert.equal(
    response.error?.message,
    BUNDLE_MESSAGE,
    JSON.stringify(response),
  );
}

describe("V5 Wave 2: open_file_location refuses application bundles", () => {
  if (process.platform !== "darwin") {
    it("records the bundle refusal as macOS only", () => {
      recordGateSkip(
        "app-bundle-refusal",
        `platform: ${process.platform}; the bundle check is cfg!(target_os = "macos") only (src-tauri/src/platform.rs)`,
      );
    });
    return;
  }

  const root = path.join(DOWNLOADS, "bundle-refusal");

  before(async () => {
    assert.ok(DOWNLOADS, "ROSI_E2E_DOWNLOADS is not set");
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(path.join(root, "Fake.app", "Contents"), { recursive: true });
    fs.mkdirSync(path.join(root, "Fake.APP", "Contents"), { recursive: true });
    fs.mkdirSync(path.join(root, "Outer.app", "inner", "deeper"), {
      recursive: true,
    });
    for (const extension of [
      ".bundle",
      ".framework",
      ".plugin",
      ".pkg",
      ".workflow",
      ".scptd",
    ]) {
      fs.mkdirSync(path.join(root, `Thing${extension}`, "inner"), {
        recursive: true,
      });
    }
    // A link in the download folder that names the bundle's Contents folder.
    fs.symlinkSync(
      path.join(root, "Fake.app", "Contents"),
      path.join(root, "link-to-bundle"),
    );
    await waitForAppReady();
  });

  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("refuses a missing child of an .app, by case, and through a symlink", async () => {
    await expectBundleRefusal(
      path.join(root, "Fake.app", "Contents", "missing.txt"),
    );
    await expectBundleRefusal(
      path.join(root, "Fake.APP", "Contents", "missing.txt"),
    );
    await expectBundleRefusal(path.join(root, "link-to-bundle", "missing.txt"));
  });

  it("refuses every other bundle extension, including a bundle in a middle component", async () => {
    for (const extension of [
      ".bundle",
      ".framework",
      ".plugin",
      ".pkg",
      ".workflow",
      ".scptd",
    ]) {
      await expectBundleRefusal(
        path.join(root, `Thing${extension}`, "inner", "missing.txt"),
      );
    }
    await expectBundleRefusal(
      path.join(root, "Outer.app", "inner", "deeper", "missing.txt"),
    );
  });
});
