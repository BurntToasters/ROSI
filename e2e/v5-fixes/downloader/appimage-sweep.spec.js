import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import assert from "node:assert/strict";
import { waitForAppReady } from "../../helpers/ui.js";

// Driven by run.mjs (case "appimage-backup-sweep", Linux only). The runner
// plants AppImage update directories under roots it owns before the app starts,
// with APPIMAGE and XDG_CACHE_HOME pointing into its profile. The sweep runs on
// a startup thread, so this spec waits (bounded) for each expected removal and
// records one check per planted case. It never runs on macOS or Windows: the
// sweep is compiled for Linux only (src-tauri/src/main.rs).
function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `${name} must be set by e2e/v5-fixes/downloader/run.mjs; run the runner, not this spec alone`,
    );
  }
  return value;
}
const directory = requiredEnv("ROSI_V5_FIX_ARTIFACTS");
const manifest = JSON.parse(
  fs.readFileSync(requiredEnv("ROSI_APPIMAGE_MANIFEST"), "utf8"),
);
const report = { suite: "appimage-backup-sweep", checks: [] };
const writeReport = () =>
  fs.writeFileSync(
    path.join(directory, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
const record = (name, details) => {
  report.checks.push({ name, ...details });
  writeReport();
};

async function check(name, body) {
  try {
    const details = await body();
    record(name, { invariantPassed: true, ...details });
  } catch (error) {
    record(name, {
      invariantPassed: false,
      reason: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

// The sweep is asynchronous, so a removal may land after the first look.
async function waitForAbsent(target, label) {
  const deadline = Date.now() + 30_000;
  while (fs.existsSync(target)) {
    if (Date.now() > deadline) {
      throw new Error(`${label} was still present after 30 s: ${target}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

describe("V5 C6: AppImage update backup sweep (Linux)", () => {
  before(async () => {
    await waitForAppReady();
  });

  it("removes the older recovery copy and keeps the newest one", async () => {
    await check("older recovery copy is removed", async () => {
      await waitForAbsent(manifest.stale, "older recovery copy");
      return { removed: manifest.stale };
    });
    await check("newest recovery copy is kept", async () => {
      assert.ok(
        fs.existsSync(path.join(manifest.newest, "current_app.AppImage")),
        "the newest recovery copy was removed",
      );
      const sha256 = createHash("sha256")
        .update(
          fs.readFileSync(path.join(manifest.newest, "current_app.AppImage")),
        )
        .digest("hex");
      assert.equal(sha256, manifest.newestSha256);
      for (const dir of manifest.ambiguous) {
        assert.ok(fs.existsSync(path.join(dir, "current_app.AppImage")), dir);
      }
      return { kept: manifest.newest, sha256, ambiguous: manifest.ambiguous };
    });
  });

  it("keeps directories with unexpected content, symlinks and non-numeric names", async () => {
    await check("directory with unexpected content is retained", async () => {
      assert.ok(
        fs.existsSync(path.join(manifest.unexpected, "user-notes.txt")),
        "the user file in the update-named directory was removed",
      );
      return { kept: manifest.unexpected };
    });
    await check(
      "symlink named like an update directory is retained",
      async () => {
        assert.ok(
          fs.lstatSync(manifest.symlink).isSymbolicLink(),
          "the symlink was removed or replaced",
        );
        assert.ok(
          fs.existsSync(manifest.symlinkTarget),
          "the symlink target was removed through the link",
        );
        return { kept: manifest.symlink };
      },
    );
    await check("non-numeric update directory name is retained", async () => {
      assert.ok(
        fs.existsSync(manifest.nonNumeric),
        "a directory with a non-numeric pid was removed",
      );
      return { kept: manifest.nonNumeric };
    });
  });

  it("removes a stale stage file beside the AppImage and keeps everything else", async () => {
    await check("stale stage file removed", async () => {
      await waitForAbsent(manifest.stageStale, "stale stage file");
      return { removed: manifest.stageStale };
    });
    await check("stage symlink retained", async () => {
      assert.ok(
        fs.lstatSync(manifest.stageSymlink).isSymbolicLink(),
        "the stage-named symlink was removed or replaced",
      );
      assert.equal(
        fs.readFileSync(manifest.stageSymlinkTarget, "utf8"),
        "LINKED-STAGE",
        "the stage symlink target was removed or changed through the link",
      );
      return { kept: manifest.stageSymlink };
    });
    await check("stage directory retained", async () => {
      assert.ok(
        fs.existsSync(path.join(manifest.stageDirectory, "inside.bin")),
        "the stage-named directory or its content was removed",
      );
      return { kept: manifest.stageDirectory };
    });
    await check("malformed stage names retained", async () => {
      for (const file of manifest.stageMalformed) {
        assert.ok(
          fs.existsSync(file),
          `a malformed stage name was removed: ${file}`,
        );
      }
      return { kept: manifest.stageMalformed };
    });
    await check(
      "stage files outside the AppImage folder retained",
      async () => {
        for (const file of manifest.stageOutside) {
          assert.ok(
            fs.existsSync(file),
            `a stage file outside the AppImage folder was removed: ${file}`,
          );
        }
        return { kept: manifest.stageOutside };
      },
    );
  });
});
