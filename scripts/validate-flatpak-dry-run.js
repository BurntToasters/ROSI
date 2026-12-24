#!/usr/bin/env node
/**
 * Flatpak packaging dry-run: verify required metadata/templates exist so CI
 * can catch drift without needing a full flatpak-builder install.
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { spawnSync } from "child_process";
import { hasExactReleaseVersion } from "./update-metainfo.js";
import { readPinnedRustToolchain } from "./rust-toolchain.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const required = [
  "run.rosie.rosi.metainfo.xml",
  "run.rosie.rosi.yml",
  "run.rosie.rosi.desktop",
  "src-tauri/linux/desktop-template.hbs",
  "scripts/prepare-flatpak-source.js",
  "scripts/prepare-sidecars.js",
];
const expectedRuntime = "runtime-version: '50'";

let failed = false;
function fail(message) {
  console.error(`flatpak-dry-run: ${message}`);
  failed = true;
}

let rustToolchain;
try {
  rustToolchain = readPinnedRustToolchain(root);
} catch (error) {
  fail(error.message);
}

for (const rel of required) {
  if (!fs.existsSync(path.join(root, rel))) fail(`missing ${rel}`);
}

const sourceExporter = path.join(root, "scripts", "prepare-flatpak-source.js");
if (fs.existsSync(sourceExporter)) {
  const source = fs.readFileSync(sourceExporter, "utf8");
  for (const marker of [
    "git",
    "archive",
    "--porcelain=v1",
    ".rosi-source-commit",
    "src-tauri/gen/schemas/",
    'path.join("resources", "ffmpeg", "linux", arch, binary)',
  ]) {
    if (!source.includes(marker)) fail(`source exporter missing ${marker}`);
  }
}

const manifest = path.join(root, "run.rosie.rosi.yml");
if (fs.existsSync(manifest)) {
  const yaml = fs.readFileSync(manifest, "utf8");
  if (!yaml.includes(expectedRuntime)) fail(`expected ${expectedRuntime}`);
  if (!yaml.includes("path: .flatpak-source")) {
    fail("build source must be a clean commit export");
  }
  if (!yaml.includes("npm ci") || !yaml.includes("--share=network")) {
    fail("sideload build must fetch integrity-locked dependencies explicitly");
  }
  // npm must be pinned to the exact version CI installs (NPM_VERSION in ci.yml),
  // so a major-only or unpinned npm@12 fails here.
  const ciNpm = fs
    .readFileSync(path.join(root, ".github", "workflows", "ci.yml"), "utf8")
    .match(/^\s*NPM_VERSION:\s*"?(\d+\.\d+\.\d+)"?\s*$/m)?.[1];
  const pinnedNpm = yaml.match(
    /npm install --global npm@(\d+\.\d+\.\d+) /,
  )?.[1];
  if (!ciNpm || pinnedNpm !== ciNpm) {
    fail(
      `flatpak npm must be pinned to the exact CI version ${ciNpm ?? "(unknown)"}`,
    );
  }
  if (!yaml.includes("--before=") || !yaml.includes("3 days ago")) {
    fail(
      "node24 SDK npm 11 must be upgraded to the exact CI npm version (NPM_VERSION in ci.yml) with a 3-day --before age gate before npm ci",
    );
  }
  if (!yaml.includes("tauri build --no-bundle -- --locked")) {
    fail("Cargo build must enforce Cargo.lock");
  }
  const cargoBin = "/run/build/rosi/cargo/bin";
  const prependPath = yaml.match(/^\s*prepend-path: (.+)$/m)?.[1]?.split(":");
  const manifestLines = yaml.split(/\r?\n/u);
  const extractsPin = manifestLines.some(
    (line) =>
      line.includes("PINNED=") &&
      line.includes("sed") &&
      line.includes("channel") &&
      line.includes("rust-toolchain.toml"),
  );
  const assertsPin = manifestLines.some(
    (line) => line.includes("rustc --version") && line.includes('= "$PINNED"'),
  );
  if (
    !rustToolchain ||
    !extractsPin ||
    !assertsPin ||
    yaml.includes(rustToolchain) ||
    !yaml.includes("RUSTUP_HOME: /run/build/rosi/rustup") ||
    !prependPath?.includes(cargoBin) ||
    yaml.includes("RUSTUP_TOOLCHAIN:")
  ) {
    fail(
      "Flatpak must derive the compiler pin from rust-toolchain.toml with sed, install it via rustup, and fail closed on the exact pin",
    );
  }
  // rustup-init must be fetched from a pinned release URL, verified against a
  // pinned SHA-256 for each supported architecture, and only then executed.
  // The moving sh.rustup.rs script and any pipe into a shell are rejected.
  const rustupDownload =
    /curl --proto '=https' --tlsv1\.2 -sSf -o rustup-init "https:\/\/static\.rust-lang\.org\/rustup\/archive\/\d+\.\d+\.\d+\/\$\{rustup_triple\}\/rustup-init"/u;
  const rustupPins = [
    /rustup_triple=aarch64-unknown-linux-gnu\s*\n\s*rustup_sha256=[0-9a-f]{64}\b/u,
    /rustup_triple=x86_64-unknown-linux-gnu\s*\n\s*rustup_sha256=[0-9a-f]{64}\b/u,
  ];
  const verifiedBeforeRun =
    yaml.indexOf("sha256sum -c -") !== -1 &&
    yaml.indexOf("sha256sum -c -") < yaml.indexOf("./rustup-init -y");
  if (
    /https?:\/\/sh\.rustup\.rs/u.test(yaml) ||
    /\|\s*(sudo\s+)?(ba|da|z)?sh\b/u.test(yaml) ||
    !rustupDownload.test(yaml) ||
    rustupPins.some((pin) => !pin.test(yaml)) ||
    !verifiedBeforeRun
  ) {
    fail(
      "Flatpak must install rustup-init from a pinned static.rust-lang.org URL, verify its pinned SHA-256 before running it, and never pipe a downloaded script into a shell",
    );
  }
  if (!yaml.includes("Unsupported FLATPAK_ARCH")) {
    fail("sidecar install must fail closed on unknown FLATPAK_ARCH");
  }
  for (const sidecar of ["rosi-yt-dlp", "rosi-ffmpeg", "rosi-ffprobe"]) {
    if (!yaml.includes(sidecar)) fail(`manifest does not install ${sidecar}`);
  }
  if (!yaml.includes("node scripts/prepare-sidecars.js --target")) {
    fail("Flatpak must verify sidecars with prepare-sidecars (no stubs)");
  }
  if (yaml.includes("--allow-stub-ffmpeg")) {
    fail("Flatpak must never bundle development FFmpeg stubs");
  }
  if (yaml.includes("--filesystem=home")) {
    fail("Flatpak must keep least-privilege filesystem access");
  }
  // yt-dlp's bundled JavaScript runtime: the manifest install target and the
  // Rust constant that passes it to yt-dlp must name the same path.
  const jsRuntimePath = "/app/lib/rosi/js-runtime/node";
  const commandBuilders = fs.readFileSync(
    path.join(root, "src-tauri", "src", "command_builders.rs"),
    "utf8",
  );
  if (
    !commandBuilders.includes(
      `const FLATPAK_JS_RUNTIME_PATH: &str = "${jsRuntimePath}";`,
    )
  ) {
    fail(`command_builders.rs must use the Flatpak runtime ${jsRuntimePath}`);
  }
  if (
    !yaml.includes(`install -Dm755 "$node_bin" ${jsRuntimePath}`) ||
    !yaml.includes("ROSI_FLATPAK_NODE_LICENSE=") ||
    !yaml.includes("/app/share/rosi/licenses/node/LICENSE")
  ) {
    fail("manifest must install the bundled Node.js runtime and its license");
  }
}

const metainfo = path.join(root, "run.rosie.rosi.metainfo.xml");
if (fs.existsSync(metainfo)) {
  const xml = fs.readFileSync(metainfo, "utf8");
  const pkg = JSON.parse(
    fs.readFileSync(path.join(root, "package.json"), "utf8"),
  );
  if (!hasExactReleaseVersion(xml, pkg.version)) {
    fail(`metainfo needs an exact release version="${pkg.version}" attribute`);
  }
  for (const requiredMarkup of [
    '<component type="desktop-application">',
    "<id>run.rosie.rosi</id>",
    '<developer id="run.rosie">',
    '<launchable type="desktop-id">run.rosie.rosi.desktop</launchable>',
  ]) {
    if (!xml.includes(requiredMarkup))
      fail(`metainfo missing ${requiredMarkup}`);
  }
}

function runValidator(command, args) {
  const probe = spawnSync(command, args, { cwd: root, encoding: "utf8" });
  if (probe.error?.code === "ENOENT") {
    console.log(`flatpak-dry-run: ${command} unavailable; static checks only`);
    return;
  }
  if (probe.error || probe.status !== 0) {
    fail(
      `${command} validation failed:\n${probe.stderr || probe.stdout || probe.error?.message}`,
    );
  }
}

runValidator("appstreamcli", [
  "validate",
  "--no-net",
  "run.rosie.rosi.metainfo.xml",
]);
runValidator("desktop-file-validate", ["run.rosie.rosi.desktop"]);

const tauriConfPath = path.join(root, "src-tauri/tauri.conf.json");
if (fs.existsSync(tauriConfPath)) {
  const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, "utf8"));
  if (tauriConf.identifier !== "run.rosie.rosi") {
    fail("tauri.conf.json identifier must be run.rosie.rosi");
  }
  const linux = tauriConf.bundle?.linux ?? {};
  if (linux.appimage?.bundleMediaFramework !== false) {
    fail("bundle.linux.appimage.bundleMediaFramework must be false");
  }
  if (
    tauriConf.bundle?.targets?.includes("deb") ||
    tauriConf.bundle?.targets?.includes("rpm")
  ) {
    fail("bundle.targets must not include retired DEB/RPM targets");
  }
  const externalBin = tauriConf.bundle?.externalBin ?? [];
  for (const sidecar of ["rosi-yt-dlp", "rosi-ffmpeg", "rosi-ffprobe"]) {
    if (!externalBin.includes(`binaries/${sidecar}`)) {
      fail(`bundle.externalBin must include binaries/${sidecar}`);
    }
  }
}

const cargoToml = path.join(root, "src-tauri/Cargo.toml");
const vendorUpdater = path.join(
  root,
  "src-tauri/vendor/tauri-plugin-updater/src/updater.rs",
);
if (fs.existsSync(cargoToml)) {
  const cargo = fs.readFileSync(cargoToml, "utf8");
  if (
    !cargo.includes(
      'tauri-plugin-updater = { path = "vendor/tauri-plugin-updater" }',
    )
  ) {
    fail(
      "Cargo.toml must path-patch tauri-plugin-updater for macOS install quoting",
    );
  }
}
if (!fs.existsSync(vendorUpdater)) {
  fail("missing vendored tauri-plugin-updater sources");
} else {
  const updaterSrc = fs.readFileSync(vendorUpdater, "utf8");
  for (const marker of ["quoted form of", "execute_function"]) {
    if (!updaterSrc.includes(marker)) {
      fail(`vendored updater missing privileged-install marker ${marker}`);
    }
  }
}

if (failed) process.exit(1);
console.log("flatpak-dry-run: ok");
