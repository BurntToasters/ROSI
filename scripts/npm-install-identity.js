import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const sha256 = (value) =>
  crypto.createHash("sha256").update(value).digest("hex");

function readJson(file, label) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(
      `${label} is missing or unreadable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function readNpmInstallIdentity(root) {
  const packageJson = readJson(path.join(root, "package.json"), "package.json");
  const lockPath = path.join(root, "package-lock.json");
  const lockBytes = fs.readFileSync(lockPath);
  const lock = readJson(lockPath, "package-lock.json");
  if (!lock.packages || typeof lock.packages !== "object") {
    throw new Error("package-lock.json has no packages map.");
  }

  const direct = {
    ...(packageJson.dependencies ?? {}),
    ...(packageJson.devDependencies ?? {}),
  };
  const packages = {};
  for (const name of Object.keys(direct).sort()) {
    const locked = lock.packages[`node_modules/${name}`]?.version;
    if (typeof locked !== "string" || !locked) {
      throw new Error(`package-lock.json has no locked version for ${name}.`);
    }
    const packagePath = path.join(
      root,
      "node_modules",
      ...name.split("/"),
      "package.json",
    );
    const installedPackage = readJson(packagePath, `Installed package ${name}`);
    if (
      installedPackage.name !== name ||
      typeof installedPackage.version !== "string"
    ) {
      throw new Error(
        `Installed package ${name} has invalid package metadata.`,
      );
    }
    packages[name] = { locked, installed: installedPackage.version };
  }
  return {
    packageLockSha256: sha256(lockBytes),
    packages,
  };
}

export function npmInstallIdentityProblems(identity) {
  const problems = [];
  if (!identity || typeof identity !== "object" || Array.isArray(identity)) {
    return ["Installed npm identity is missing."];
  }
  if (!/^[a-f0-9]{64}$/i.test(identity.packageLockSha256 || "")) {
    problems.push("Installed npm identity has no package-lock SHA-256.");
  }
  const packages = identity.packages;
  if (!packages || typeof packages !== "object" || Array.isArray(packages)) {
    return [...problems, "Installed npm identity has no package versions."];
  }
  if (Object.keys(packages).length === 0) {
    problems.push("Installed npm identity has no direct packages.");
  }
  for (const name of Object.keys(packages).sort()) {
    const record = packages[name];
    if (
      !record ||
      typeof record.locked !== "string" ||
      typeof record.installed !== "string"
    ) {
      problems.push(`Installed npm identity is incomplete for ${name}.`);
    } else if (record.installed !== record.locked) {
      problems.push(
        `${name} is installed at ${record.installed}, but the package lock pins ${record.locked}.`,
      );
    }
  }
  return problems;
}
