#!/usr/bin/env node
// Runs the vendored updater's macOS Dock identity tests and keeps their report
// as e2e/artifacts/macos-update-dock-report.json. Failure modes:
// e2e/macos-update-dock.failure-modes.md. Requires macOS.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const reportPath = `${root}/e2e/artifacts/macos-update-dock-report.json`;
const relaunchScriptRelative = "src-tauri/src/macos-update-relaunch.sh";
const relaunchScriptPath = `${root}/${relaunchScriptRelative}`;

if (process.platform !== "darwin") {
  console.error("e2e-macos-update-dock: FAILED: needs macOS");
  process.exit(1);
}

function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function waitUntil(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(25);
  }
  return predicate();
}

function readLaunches(directory) {
  return fs.readdirSync(directory).flatMap((name) => {
    const file = path.join(directory, name, "args");
    if (!fs.existsSync(file)) return [];
    const raw = fs.readFileSync(file);
    return [raw.toString().split("\0").slice(0, -1)];
  });
}

function createFixture(tempRoot, launchDirectory) {
  const name = 'ROSI Dock\'s "Beta" $HOME; & (tile)*.app';
  const bundlePath = path.join(tempRoot, name);
  const executablePath = path.join(bundlePath, "Contents", "MacOS", "Recorder");
  fs.mkdirSync(path.dirname(executablePath), { recursive: true });
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>run.rosie.dock-fixture.${crypto.randomUUID()}</string><key>CFBundleExecutable</key><string>Recorder</string><key>CFBundleName</key><string>ROSI Dock Fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/></dict></plist>`;
  fs.writeFileSync(path.join(bundlePath, "Contents", "Info.plist"), plist);
  const template = shellQuote(path.join(launchDirectory, "launch.XXXXXX"));
  const recorder = `#!/bin/sh
out=$(/usr/bin/mktemp -d ${template}) || exit 1
/usr/bin/printf '%s\\000' "$@" > "$out/args.tmp"
/bin/mv "$out/args.tmp" "$out/args"`;
  fs.writeFileSync(executablePath, recorder, { mode: 0o755 });
  return bundlePath;
}

fs.mkdirSync(path.dirname(reportPath), { recursive: true });
fs.rmSync(reportPath, { force: true });
const result = spawnSync(
  "cargo",
  [
    "test",
    "--locked",
    "--manifest-path",
    "src-tauri/vendor/tauri-plugin-updater/Cargo.toml",
    "--lib",
    "macos_",
  ],
  {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, ROSI_MACOS_DOCK_REPORT: reportPath },
  },
);
if (result.status !== 0) {
  console.error("e2e-macos-update-dock: FAILED: cargo test failed");
  process.exit(1);
}
const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
const swap = report.contentsSwap;
if (
  report.ok !== true ||
  swap.outerInodeBefore !== swap.outerInodeAfter ||
  swap.fileIdResolvesToInstalledApp !== true ||
  swap.leftoversNextToApp.length !== 0
) {
  console.error("e2e-macos-update-dock: FAILED: report does not prove the fix");
  process.exit(1);
}

const appArgs = ["-f=two words", "quote'\"$&;()*", "$HOME;$(echo nope)", ""];
const relaunch = { ok: false, visiblePinnedTileProven: false };
let tempRoot, predecessor, scriptChild, scriptRun;
let trace = "";
const openCalls = () => trace.match(/^.*\/usr\/bin\/open.*$/gm) ?? [];
// Runs the relaunch script against a PID that is already gone.
function relaunchAfterExit(script, bundlePath, cwd) {
  trace = "";
  const gone = spawnSync("/usr/bin/true").pid;
  const shellArgs = ["-x", "-c", script, "rosi-update-relaunch-e2e"];
  shellArgs.push(String(gone), bundlePath, ...appArgs);
  return new Promise((resolve) => {
    scriptChild = execFile(
      "/bin/sh",
      shellArgs,
      { cwd, env: { ...process.env, PS4: "+ " }, timeout: 20000 },
      (error) => resolve(error),
    );
    scriptChild.stderr.on("data", (chunk) => (trace += chunk));
  });
}
try {
  const script = fs.readFileSync(relaunchScriptPath, "utf8");
  assert.ok(script.trim(), "relaunch script is empty");
  const scriptSha256 = crypto.createHash("sha256").update(script).digest("hex");
  relaunch.scriptSha256 = scriptSha256;
  const tempBase = fs.realpathSync(os.tmpdir());
  tempRoot = fs.mkdtempSync(path.join(tempBase, "rosi-dock-relaunch-"));
  const launchDirectory = path.join(tempRoot, "launches");
  fs.mkdirSync(launchDirectory);
  const bundlePath = createFixture(tempRoot, launchDirectory);

  predecessor = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
  await once(predecessor, "spawn", { signal: AbortSignal.timeout(3000) });
  const pid = predecessor.pid;
  assert.ok(Number.isInteger(pid), "predecessor pid unavailable");

  let scriptDone = false;
  const shellArgs = ["-x", "-c", script, "rosi-update-relaunch-e2e"];
  shellArgs.push(String(pid), bundlePath, ...appArgs);
  scriptRun = new Promise((resolve) => {
    scriptChild = execFile(
      "/bin/sh",
      shellArgs,
      { cwd: tempRoot, env: { ...process.env, PS4: "+ " }, timeout: 10000 },
      (error) => {
        scriptDone = true;
        resolve(error);
      },
    );
    scriptChild.stderr.on("data", (chunk) => (trace += chunk));
  });

  const waitTrace = /^\+\s+\/bin\/sleep\b/m;
  await waitUntil(() => waitTrace.test(trace) || scriptDone, 3000);
  assert.match(trace, waitTrace, "no wait trace");
  await delay(300);
  assert.equal(scriptDone, false, "exited while old app lived");
  assert.doesNotMatch(trace, /\/usr\/bin\/open/);
  assert.equal(readLaunches(launchDirectory).length, 0, "launched early");

  assert.ok(predecessor.kill("SIGTERM"), "failed to release predecessor");
  await once(predecessor, "exit", { signal: AbortSignal.timeout(3000) });
  assert.equal(await scriptRun, null, "relaunch script failed");
  await waitUntil(() => readLaunches(launchDirectory).length > 0, 5000);
  await delay(300);

  const openLines = openCalls();
  assert.equal(openLines.length, 1, "expected one open invocation");
  const expectedOpen = `+ /usr/bin/open -g ${shellQuote(bundlePath)} --args `;
  assert.ok(openLines[0].startsWith(expectedOpen), "bad open invocation");
  const launches = readLaunches(launchDirectory);
  assert.equal(launches.length, 1, "expected one fixture launch");
  assert.deepEqual(launches[0], appArgs, "forwarded args changed");

  // Row 17: the first open fails, and the bundle becomes launchable after it.
  const retryLaunches = path.join(tempRoot, "retry-launches");
  const retryRoot = path.join(tempRoot, "retry");
  fs.mkdirSync(retryLaunches);
  fs.mkdirSync(retryRoot);
  const retryBundle = createFixture(retryRoot, retryLaunches);
  const parkedBundle = `${retryBundle}.parked`;
  fs.renameSync(retryBundle, parkedBundle);
  const retryRun = relaunchAfterExit(script, retryBundle, tempRoot);
  const failedOpen = /does not exist/;
  await waitUntil(() => failedOpen.test(trace), 5000);
  assert.match(trace, failedOpen, "the first open did not fail");
  assert.equal(readLaunches(retryLaunches).length, 0, "launched while missing");
  fs.renameSync(parkedBundle, retryBundle);
  assert.equal(await retryRun, null, "relaunch did not recover from a failure");
  await waitUntil(() => readLaunches(retryLaunches).length > 0, 5000);
  await delay(300);
  const retryOpens = openCalls();
  assert.ok(retryOpens.length >= 2, "a failed open was not retried");
  const retryOpen = `+ /usr/bin/open -g ${shellQuote(retryBundle)} --args `;
  assert.ok(
    retryOpens.every((line) => line.startsWith(retryOpen)),
    "bad open invocation in a retry",
  );
  const retried = readLaunches(retryLaunches);
  assert.equal(retried.length, 1, "expected one launch after a retry");
  assert.deepEqual(retried[0], appArgs, "retry changed the forwarded args");
  relaunch.retriedAfterFailedOpen = true;

  // Row 18: no bundle ever appears.
  const missingBundle = path.join(tempRoot, "Missing.app");
  const missingRun = await relaunchAfterExit(script, missingBundle, tempRoot);
  assert.equal(missingRun?.code, 1, "endless failure did not exit with 1");
  assert.equal(openCalls().length, 10, "expected ten bounded open attempts");
  relaunch.boundedOpenAttempts = 10;
  relaunch.ok = true;
  relaunch.noEarlyLaunch = true;
  relaunch.noNewInstanceFlag = true;
  relaunch.launchCount = launches.length;
  relaunch.argvMatch = true;
} catch (error) {
  relaunch.error = error instanceof Error ? error.message : String(error);
  if (trace) relaunch.traceExcerpt = trace.slice(-2000);
} finally {
  for (const child of [scriptChild, predecessor]) {
    if (child?.exitCode === null && child?.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit", {
        signal: AbortSignal.timeout(1000),
      }).catch(() => {});
    }
  }
  if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
}

report.relaunch = relaunch;
if (!relaunch.ok) report.ok = false;
fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
if (!relaunch.ok) {
  console.error("e2e-macos-update-dock: FAILED: relaunch check failed");
  process.exit(1);
}
console.log(
  `macOS update keeps the Dock identity: ${path.relative(root, reportPath)}`,
);
