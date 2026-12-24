import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const NPM_INSTALL_IDENTITY_FORMAT = "rosi-npm-install-identity-v2";

const LOCK_PACKAGE_PREFIX = "node_modules/";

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

function readJsonIfPresent(file, label) {
  return fs.existsSync(file) ? readJson(file, label) : null;
}

function normalizeList(value) {
  if (Array.isArray(value)) return value;
  return typeof value === "string" ? [value] : [];
}

function matchesHostList(values, current) {
  const list = normalizeList(values);
  if (list.length === 0) return true;
  const denied = list
    .filter((value) => typeof value === "string" && value.startsWith("!"))
    .map((value) => value.slice(1));
  if (denied.includes(current)) return false;
  const allowed = list.filter(
    (value) => typeof value === "string" && !value.startsWith("!"),
  );
  return allowed.length === 0 || allowed.includes(current);
}

function lockEntrySupportsHost(entry, platform, arch) {
  return (
    matchesHostList(entry.os, platform) && matchesHostList(entry.cpu, arch)
  );
}

/**
 * The reason a lock entry may be absent from node_modules on this host, or
 * null when it is required. Optional packages are normally also marked with
 * os/cpu filters, but a lock entry can be host-excluded without `optional`.
 */
function allowedMissingReason(entry, platform, arch) {
  // `devOptional` is not proof that absence is safe: an installed dev
  // dependency can still require the package, so only a real optional entry
  // may be skipped.
  if (entry.optional === true) return "optional";
  if (!lockEntrySupportsHost(entry, platform, arch)) return "platform";
  return null;
}

/** The package name encoded by a node_modules lock path. */
function lockPathPackageName(lockPath) {
  return lockPath.slice(
    lockPath.lastIndexOf(LOCK_PACKAGE_PREFIX) + LOCK_PACKAGE_PREFIX.length,
  );
}

function installedPackagePath(root, lockPath) {
  return path.join(root, ...lockPath.split("/"), "package.json");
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
  const installedCache = new Map();
  const installedAt = (pathKey) => {
    if (!installedCache.has(pathKey)) {
      installedCache.set(
        pathKey,
        readJsonIfPresent(
          installedPackagePath(root, pathKey),
          `Installed package at ${pathKey}`,
        ),
      );
    }
    return installedCache.get(pathKey);
  };

  const packages = {};
  for (const name of Object.keys(direct).sort()) {
    const pathKey = `${LOCK_PACKAGE_PREFIX}${name}`;
    const entry = lock.packages[pathKey];
    if (!entry || typeof entry.version !== "string" || !entry.version) {
      throw new Error(`package-lock.json has no locked version for ${name}.`);
    }
    const installedPackage = installedAt(pathKey);
    if (!installedPackage) {
      throw new Error(`Installed package ${name} is missing (${pathKey}).`);
    }
    const expectedName =
      typeof entry.name === "string" && entry.name
        ? entry.name
        : lockPathPackageName(pathKey);
    if (
      installedPackage.name !== expectedName ||
      typeof installedPackage.version !== "string"
    ) {
      throw new Error(
        `Installed package ${name} has invalid package metadata.`,
      );
    }
    packages[name] = {
      locked: entry.version,
      installed: installedPackage.version,
    };
  }

  const lockPackages = {};
  for (const pathKey of Object.keys(lock.packages).sort()) {
    if (!pathKey.startsWith(LOCK_PACKAGE_PREFIX)) continue;
    const entry = lock.packages[pathKey];
    if (!entry || typeof entry !== "object" || entry.link === true) continue;
    if (typeof entry.version !== "string" || !entry.version) {
      throw new Error(
        `package-lock.json has no locked version for ${pathKey}.`,
      );
    }
    const installedPackage = installedAt(pathKey);
    if (!installedPackage) {
      const reason = allowedMissingReason(
        entry,
        process.platform,
        process.arch,
      );
      if (!reason) {
        throw new Error(`Installed transitive package ${pathKey} is missing.`);
      }
      lockPackages[pathKey] = {
        locked: entry.version,
        installed: null,
        allowedMissing: reason,
      };
      continue;
    }
    const derivedName = lockPathPackageName(pathKey);
    const expectedName =
      typeof entry.name === "string" && entry.name ? entry.name : derivedName;
    if (
      installedPackage.name !== expectedName ||
      typeof installedPackage.version !== "string"
    ) {
      throw new Error(
        `Installed package at ${pathKey} has invalid package metadata.`,
      );
    }
    const record = {
      locked: entry.version,
      installed: installedPackage.version,
    };
    if (expectedName !== derivedName) record.name = expectedName;
    lockPackages[pathKey] = record;
  }

  return {
    format: NPM_INSTALL_IDENTITY_FORMAT,
    packageLockSha256: sha256(lockBytes),
    packages,
    lockPackages,
  };
}

export function npmInstallIdentityProblems(identity) {
  const problems = [];
  if (!identity || typeof identity !== "object" || Array.isArray(identity)) {
    return ["Installed npm identity is missing."];
  }
  if (identity.format !== NPM_INSTALL_IDENTITY_FORMAT) {
    problems.push(
      "Installed npm identity has no supported transitive package format.",
    );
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

  const lockPackages = identity.lockPackages;
  if (
    !lockPackages ||
    typeof lockPackages !== "object" ||
    Array.isArray(lockPackages)
  ) {
    return [...problems, "Installed npm identity has no transitive packages."];
  }
  const lockPaths = Object.keys(lockPackages).sort();
  if (lockPaths.length === 0) {
    problems.push("Installed npm identity has no transitive package paths.");
  }
  for (const pathKey of lockPaths) {
    const record = lockPackages[pathKey];
    if (
      !valueIsNonEmptyString(pathKey) ||
      !pathKey.startsWith(LOCK_PACKAGE_PREFIX)
    ) {
      problems.push(`Installed npm identity has an invalid lock path.`);
      continue;
    }
    if (!record || typeof record.locked !== "string" || !record.locked) {
      problems.push(
        `Installed npm identity is incomplete for lock path ${pathKey}.`,
      );
      continue;
    }
    if (record.installed === null) {
      if (!["optional", "platform"].includes(record.allowedMissing)) {
        problems.push(
          `${pathKey} is absent, but the package lock does not allow it to be missing.`,
        );
      }
    } else if (typeof record.installed !== "string" || !record.installed) {
      problems.push(
        `Installed npm identity is incomplete for lock path ${pathKey}.`,
      );
    } else if (record.installed !== record.locked) {
      problems.push(
        `${pathKey} is installed at ${record.installed}, but the package lock pins ${record.locked}.`,
      );
    }
    if (Object.hasOwn(record, "name") && !valueIsNonEmptyString(record.name)) {
      problems.push(
        `Installed npm identity has an invalid package name for ${pathKey}.`,
      );
    }
  }

  for (const name of Object.keys(packages).sort()) {
    const pathKey = `${LOCK_PACKAGE_PREFIX}${name}`;
    const direct = packages[name];
    const transitive = lockPackages[pathKey];
    if (!transitive) {
      problems.push(
        `Installed npm identity is missing the lock path for direct package ${name}.`,
      );
    } else if (
      direct &&
      (transitive.locked !== direct.locked ||
        transitive.installed !== direct.installed)
    ) {
      problems.push(
        `Installed npm identity disagrees about the version of ${name}.`,
      );
    }
  }
  return problems;
}

function valueIsNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}
