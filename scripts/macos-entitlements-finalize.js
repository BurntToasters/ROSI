#!/usr/bin/env node

import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { macosSigningPlan } from "./macos-entitlements.js";
import { verifyAppBundle } from "./zip-macos.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const targets = [
  "universal-apple-darwin",
  "aarch64-apple-darwin",
  "x86_64-apple-darwin",
];

function run(command, args, options = {}) {
  execFileSync(command, args, { stdio: "inherit", ...options });
}

function notarizationArgs(env) {
  if (env.APPLE_API_KEY && env.APPLE_API_ISSUER && env.APPLE_API_KEY_PATH) {
    return [
      "--key",
      env.APPLE_API_KEY_PATH,
      "--key-id",
      env.APPLE_API_KEY,
      "--issuer",
      env.APPLE_API_ISSUER,
    ];
  }
  if (env.APPLE_ID && env.APPLE_PASSWORD && env.APPLE_TEAM_ID) {
    return [
      "--apple-id",
      env.APPLE_ID,
      "--password",
      env.APPLE_PASSWORD,
      "--team-id",
      env.APPLE_TEAM_ID,
    ];
  }
  return null;
}

function parseTargets(argv) {
  const selected = [];
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value !== "--target") {
      throw new Error(`unknown argument: ${value}`);
    }
    const target = argv[++index];
    if (!targets.includes(target)) {
      throw new Error(
        `unsupported target ${target || "(missing)"}; expected ${targets.join(", ")}`,
      );
    }
    if (selected.includes(target)) {
      throw new Error(`duplicate macOS target ${target}`);
    }
    selected.push(target);
  }
  return selected.length ? selected : [...targets];
}

function targetPaths(target) {
  const release = path.join(root, "src-tauri", "target", target, "release");
  const bundleRoot = path.join(release, "bundle");
  return {
    appPath: path.join(bundleRoot, "macos", "ROSI.app"),
    dmgDirectory: path.join(bundleRoot, "dmg"),
    updaterArchive: path.join(bundleRoot, "macos", "ROSI.app.tar.gz"),
  };
}

function locateBuildDmg(directory, version) {
  const names = fs.existsSync(directory)
    ? fs
        .readdirSync(directory, { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isFile() && entry.name.toLowerCase().endsWith(".dmg"),
        )
        .map((entry) => entry.name)
    : [];
  const versioned = names.filter((name) => name.startsWith(`ROSI_${version}_`));
  const candidates = versioned.length ? versioned : names;
  if (candidates.length !== 1) {
    throw new Error(
      `Expected one current Tauri DMG in ${directory}, found ${candidates.join(", ") || "none"}.`,
    );
  }
  return path.join(directory, candidates[0]);
}

function signRuntime(appPath, identity) {
  const hostEntitlementsPath = path.join(
    root,
    "src-tauri",
    "entitlements.plist",
  );
  const ytDlpEntitlementsPath = path.join(
    root,
    "src-tauri",
    "entitlements.sidecar.plist",
  );
  const plan = macosSigningPlan({
    appPath,
    identity,
    hostEntitlementsPath,
    ytDlpEntitlementsPath,
  });
  for (const { target, args } of plan) {
    if (!fs.existsSync(target)) {
      throw new Error(`Expected macOS signing target is missing: ${target}`);
    }
    run("codesign", args);
  }
  run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath]);
}

function notarizeApp(appPath, credentials, scratch) {
  const upload = path.join(scratch, "ROSI-notary-upload.zip");
  run("ditto", ["-c", "-k", "--keepParent", appPath, upload]);
  run("xcrun", ["notarytool", "submit", upload, "--wait", ...credentials]);
  run("xcrun", ["stapler", "staple", appPath]);
  run("xcrun", ["stapler", "validate", appPath]);
  run("spctl", ["--assess", "--type", "execute", "--verbose=2", appPath]);
}

function refreshUpdaterArchive({ appPath, archivePath, version }) {
  const archiveDirectory = path.dirname(archivePath);
  const staged = path.join(
    archiveDirectory,
    `.ROSI.app.tar.gz.entitlements-${process.pid}-${Date.now()}`,
  );
  const signature = `${archivePath}.sig`;
  const stagedSignature = `${staged}.sig`;
  try {
    run("tar", ["-czf", staged, "-C", path.dirname(appPath), "ROSI.app"]);
    const tauri = path.join(
      root,
      "node_modules",
      "@tauri-apps",
      "cli",
      "tauri.js",
    );
    run(
      process.execPath,
      [tauri, "signer", "sign", "--app-version", version, staged],
      {
        cwd: root,
      },
    );
    if (
      !fs.existsSync(stagedSignature) ||
      fs.statSync(stagedSignature).size === 0
    ) {
      throw new Error(
        "Tauri signer did not create the staged updater signature.",
      );
    }
    fs.renameSync(staged, archivePath);
    fs.renameSync(stagedSignature, signature);
    return crypto
      .createHash("sha256")
      .update(fs.readFileSync(archivePath))
      .digest("hex");
  } finally {
    fs.rmSync(staged, { force: true });
    fs.rmSync(stagedSignature, { force: true });
  }
}

function updateDmgApp({ dmgPath, appPath, scratch }) {
  const writable = path.join(scratch, "writable.dmg");
  const staged = path.join(
    path.dirname(dmgPath),
    `.${path.basename(dmgPath)}.entitlements-${process.pid}.dmg`,
  );
  const mountPoint = path.join(scratch, "mount");
  fs.mkdirSync(mountPoint, { recursive: true });
  let attached = false;
  try {
    run("hdiutil", [
      "convert",
      dmgPath,
      "-format",
      "UDRW",
      "-o",
      writable,
      "-ov",
    ]);
    run("hdiutil", [
      "attach",
      writable,
      "-readwrite",
      "-nobrowse",
      "-noautoopen",
      "-mountpoint",
      mountPoint,
    ]);
    attached = true;
    const mountedApp = path.join(mountPoint, "ROSI.app");
    if (!fs.existsSync(mountedApp)) {
      throw new Error(`Tauri DMG has no ROSI.app at ${mountedApp}.`);
    }
    fs.rmSync(mountedApp, { recursive: true, force: true });
    run("ditto", [appPath, mountedApp]);
    run("hdiutil", ["detach", mountPoint]);
    attached = false;
    run("hdiutil", [
      "convert",
      writable,
      "-format",
      "ULMO",
      "-o",
      staged,
      "-ov",
    ]);
    run("hdiutil", ["verify", staged]);
    if (!fs.statSync(staged).size)
      throw new Error("Rebuilt macOS DMG is empty.");
    fs.renameSync(staged, dmgPath);
  } finally {
    if (attached) {
      const detach = spawnSync("hdiutil", ["detach", mountPoint], {
        encoding: "utf8",
        stdio: "ignore",
      });
      if (detach.error || detach.status !== 0) {
        console.error(`Could not detach temporary DMG mount ${mountPoint}.`);
      }
    }
    fs.rmSync(staged, { force: true });
  }
}

export function finalizeMacOSApp({
  target,
  env = process.env,
  identity = env.APPLE_SIGNING_IDENTITY,
  credentials = notarizationArgs(env),
} = {}) {
  if (process.platform !== "darwin") {
    throw new Error("macos-entitlements-finalize can only run on macOS.");
  }
  if (!identity || !credentials) {
    throw new Error(
      "APPLE_SIGNING_IDENTITY and Apple notarization credentials are required to finalize a macOS release bundle.",
    );
  }
  if (!targets.includes(target))
    throw new Error(`unsupported macOS target: ${target}`);
  const config = JSON.parse(
    fs.readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"),
  );
  const version = String(config.version || "");
  const { appPath, dmgDirectory, updaterArchive } = targetPaths(target);
  if (!fs.existsSync(appPath))
    throw new Error(`Expected macOS app is missing: ${appPath}`);
  if (!fs.existsSync(updaterArchive)) {
    throw new Error(
      `Expected Tauri updater archive is missing: ${updaterArchive}`,
    );
  }
  const dmgPath = locateBuildDmg(dmgDirectory, version);
  const scratch = fs.mkdtempSync(
    path.join(os.tmpdir(), "rosi-macos-entitlements-"),
  );
  try {
    signRuntime(appPath, identity);
    notarizeApp(appPath, credentials, scratch);
    const archiveSha256 = refreshUpdaterArchive({
      appPath,
      archivePath: updaterArchive,
      version,
    });
    updateDmgApp({ dmgPath, appPath, scratch });
    verifyAppBundle(appPath, target, config, root);
    console.log(
      `[macos-entitlements-finalize] ${target}: signed and stapled app; updater archive SHA-256 ${archiveSha256}; rebuilt DMG ${path.basename(dmgPath)}.`,
    );
    return { target, appPath, updaterArchive, archiveSha256, dmgPath };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

export function finalizeMacOSApps(selectedTargets = targets) {
  if (process.platform !== "darwin") {
    throw new Error("macos-entitlements-finalize can only run on macOS.");
  }
  return selectedTargets.map((target) => finalizeMacOSApp({ target }));
}

function main() {
  if (process.platform !== "darwin") {
    throw new Error("macos-entitlements-finalize can only run on macOS.");
  }
  finalizeMacOSApps(parseTargets(process.argv.slice(2)));
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  try {
    main();
  } catch (error) {
    console.error(
      `macos-entitlements-finalize: FAILED: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
