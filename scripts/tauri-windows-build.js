import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertStableReleaseOverridesAllowed } from "./release-policy.cjs";
import {
  resolveWindowsSigningArtifacts,
  signWindowsArtifact,
  verifyWindowsAuthenticode,
  windowsInstallerPath,
} from "./windows-signing-artifacts.js";
import {
  resolveCargoTargetDirectory,
  assertStoreSource,
  storeBuildSource,
  storeBuildIdentityPath,
  writeStoreBuildIdentity,
} from "./store-build-identity.js";

const rawArgs = process.argv.slice(2);
// `--msstore` bakes the Microsoft Store distribution channel into both the
// frontend (Vite define) and the Rust binary (option_env!), which disables the
// in-app updater. It is not a Tauri CLI flag, so strip it before forwarding.
const msStore = rawArgs.includes("--msstore");
const args = rawArgs.filter((arg) => arg !== "--msstore");
assertStableReleaseOverridesAllowed();
const skipWindowsCodeSigning = process.env.SKIP_WIN_CODESIGN?.trim() === "1";
const required = [
  "AZURE_CLIENT_ID",
  "AZURE_TENANT_ID",
  "AZURE_CLIENT_SECRET",
  "AZURE_ARTIFACT_SIGNING_ENDPOINT",
  "AZURE_ARTIFACT_SIGNING_ACCOUNT",
  "AZURE_ARTIFACT_SIGNING_PROFILE",
  "AZURE_ARTIFACT_SIGNING_PUBLISHER",
  "AZURE_ARTIFACT_SIGNING_PUBLISHER_DN",
];
const missing = skipWindowsCodeSigning
  ? []
  : required.filter((name) => !process.env[name]?.trim());
if (process.platform !== "win32")
  throw new Error("Signed Windows builds must run on Windows.");
if (missing.length)
  throw new Error(
    `Missing Artifact Signing environment variables: ${missing.join(", ")}`,
  );
if (skipWindowsCodeSigning)
  console.warn(
    "[tauri-windows-build] SKIP_WIN_CODESIGN=1; producing unsigned Windows artifacts.",
  );
const valueAfter = (flag) => {
  const index = args.indexOf(flag);
  if (index >= 0) return args[index + 1] ?? "";
  return (
    args.find((arg) => arg.startsWith(`${flag}=`))?.slice(flag.length + 1) ?? ""
  );
};
const target = valueAfter("--target");
if (!/^(?:x86_64|aarch64)-pc-windows-msvc$/u.test(target))
  throw new Error("A Windows --target is required.");
const root = fileURLToPath(new URL("..", import.meta.url));
const config = JSON.parse(
  readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"),
);
if (msStore && !args.includes("--no-bundle"))
  throw new Error("Store builds require --no-bundle.");

const buildEnv = { ...process.env };
if (msStore) {
  buildEnv.ROSI_DISTRIBUTION_CHANNEL = "msstore";
  console.log(
    "[tauri-windows-build] Building the Microsoft Store channel (in-app updater disabled).",
  );
} else {
  delete buildEnv.ROSI_DISTRIBUTION_CHANNEL;
}
const cargoTargetDirectory = resolveCargoTargetDirectory(root, buildEnv);
const targetReleaseDir = path.join(cargoTargetDirectory, target, "release");
const installer =
  !args.includes("--no-bundle") &&
  (!valueAfter("--bundles") ||
    valueAfter("--bundles").split(",").includes("nsis"))
    ? windowsInstallerPath(targetReleaseDir, target, config)
    : null;
let storeCargoOutput = null;
let buildSource;

const tauriCli = fileURLToPath(
  new URL("../node_modules/@tauri-apps/cli/tauri.js", import.meta.url),
);
if (msStore) {
  const identityFile = storeBuildIdentityPath(
    path.join(targetReleaseDir, "rosi.exe"),
  );
  rmSync(identityFile, { force: true });
  buildSource = storeBuildSource(root);
  const cargoOutput = execFileSync(
    process.execPath,
    [
      tauriCli,
      "build",
      ...args,
      "--no-sign",
      "--",
      "--locked",
      "--message-format=json-render-diagnostics",
    ],
    {
      cwd: root,
      encoding: "utf8",
      stdio: ["inherit", "pipe", "inherit"],
      maxBuffer: 32 * 1024 * 1024,
      env: buildEnv,
    },
  );
  process.stdout.write(cargoOutput);
  storeCargoOutput = cargoOutput;
} else {
  // A warm directory must not satisfy today's build with yesterday's installer.
  if (installer) rmSync(installer, { force: true });
  execFileSync(
    process.execPath,
    [tauriCli, "build", ...args, "--", "--locked"],
    { cwd: root, stdio: "inherit", env: buildEnv },
  );
}
if (!skipWindowsCodeSigning) {
  const artifacts = resolveWindowsSigningArtifacts(targetReleaseDir, {
    msStore,
    installer,
  });
  // Tauri signed the installer before creating the updater signature. Re-signing
  // it here would change those bytes. Store helpers retain their upstream pins.
  for (const executable of artifacts) {
    if (executable !== installer) signWindowsArtifact(executable);
  }
  for (const executable of artifacts) {
    verifyWindowsAuthenticode(
      executable,
      path.basename(executable) === "rosi.exe" ? config.version : undefined,
    );
  }
}
if (!msStore && !skipWindowsCodeSigning) {
  // Tauri's signCommand signs external binaries in place in src-tauri/binaries.
  // The signed copies are already bundled; restore the verified originals so
  // the tree matches .sidecar-manifest.json and later Cargo builds (such as the
  // updater signature verifier) accept it.
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL("./prepare-sidecars.js", import.meta.url)),
      "--target",
      target,
    ],
    { cwd: root, stdio: "inherit", env: process.env },
  );
}
if (msStore) {
  assertStoreSource(buildSource, storeBuildSource(root));
  const { identity, file } = writeStoreBuildIdentity({
    ...buildSource,
    stdout: storeCargoOutput,
    rustTarget: target,
    channel: "msstore",
  });
  console.log(
    `[tauri-windows-build] Store build identity recorded: ${identity.sha256} (${identity.executable}, ${file})`,
  );
}
