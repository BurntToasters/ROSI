import crypto from "node:crypto";
import { Buffer } from "node:buffer";

export const betaAlias = /^latest-[a-z0-9]+-beta-[a-z0-9_-]+\.json$/i;

export function verifyInitialManifest(name, live, initial) {
  if (!initial || !live || !Buffer.from(initial).equals(live)) {
    throw new Error(
      `Draft ${name} does not match its signed initial manifest.`,
    );
  }
}

function parts(version) {
  const match =
    typeof version === "string" &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/.exec(
      version,
    );
  if (!match) throw new Error(`Invalid release version ${version}.`);
  return match.slice(1).map((x) => (x === undefined ? null : BigInt(x)));
}

function compare(left, right) {
  for (let i = 0; i < left.length; i++) {
    if (left[i] === right[i]) continue;
    if (left[i] === null) return 1;
    if (right[i] === null) return -1;
    return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

export function assertBetaAdvance({ version, stable, current, rollbackFrom }) {
  const candidate = parts(version);
  const floor = parts(stable);
  if (
    candidate[3] === null ||
    floor[3] !== null ||
    compare(candidate, floor) <= 0
  ) {
    throw new Error(`Beta ${version} must be newer than stable ${stable}.`);
  }
  if (current === null) return;
  const live = parts(current);
  if (
    compare(candidate, live) < 0 &&
    (live[3] === null || rollbackFrom !== current)
  ) {
    throw new Error(
      `Refusing older beta ${version}. Live target is ${current}.`,
    );
  }
}

// A signed stable list defines the targets that need immutable originals.
// A later beta may introduce an additional target, such as Linux ARM64.
export function stableArchivePlan(assets, read, targets) {
  const names = new Set(assets.map((a) => a.name));
  const records = new Set();
  for (const name of names) {
    const pending = name.match(
      /^(?:default\.)?rosi-(?:pending|previous|rollback)-[a-f0-9]+-(.+)$/i,
    );
    if (
      pending &&
      (/^(?:SHA256SUMS-|initial-)/.test(pending[1]) ||
        (betaAlias.test(pending[1]) && !names.has(pending[1])))
    ) {
      throw new Error(
        `Interrupted release transaction. Inspect and restore ${name} before syncing.`,
      );
    }
    const alias = name
      .replace(/^initial-/, "")
      .replace(/^SHA256SUMS-(.+)\.txt(?:\.asc)?$/, "latest-$1.json");
    if (!betaAlias.test(alias)) continue;
    const stable = alias.replace(/-beta-([^-\.]+).*$/, "-$1.json");
    if (alias !== name || names.has(stable)) records.add(alias);
  }
  const repairs = [];
  for (const name of records) {
    const sum = name
      .replace(/^latest-/, "SHA256SUMS-")
      .replace(/\.json$/, ".txt");
    const snapshot = "initial-" + name;
    if (!names.has(name) || !names.has(sum) || !names.has(sum + ".asc"))
      throw new Error(`Incomplete stable feed or signed checksum for ${name}.`);
    if (targets && !targets.has(name) && names.has(snapshot)) continue;
    const text = read(sum);
    const lines = text
      .split("\n")
      .filter(
        (line) => line.endsWith("  " + name) || line.endsWith("  " + snapshot),
      );
    if (
      lines.length !== 1 ||
      !/^[0-9a-f]{64}  (?:initial-)?latest-/.test(lines[0])
    )
      throw new Error(`Missing unique signed entry for ${name}.`);
    const line = lines[0];
    if (names.has(snapshot)) {
      const digest = crypto
        .createHash("sha256")
        .update(read(snapshot))
        .digest("hex");
      if (!line.startsWith(digest + "  "))
        throw new Error(`Incorrect archived checksum for ${snapshot}.`);
      if (line.endsWith("  " + snapshot)) continue;
    } else if (line.endsWith("  " + snapshot)) {
      throw new Error(`Missing archived snapshot ${snapshot}.`);
    }
    repairs.push({ name, sum, text, line });
  }
  return repairs;
}

// Reconstruct a pre-snapshot alias from the stable manifest's installer records.
// The original signed digest is authoritative, including key order and whitespace.
export function archiveInitialManifest(name, stable, alias, digest) {
  if (!betaAlias.test(name)) throw new Error("Expected a beta feed name.");
  const generic = name.match(/^latest-([^-]+)-beta-([^-\.]+)/);
  const base = generic[1] + "-" + generic[2];
  const platforms = Object.fromEntries(
    Object.keys(alias.platforms).map((k) => [
      k,
      stable.platforms[k.replace("-beta", "")] ?? stable.platforms[base],
    ]),
  );
  const original = Buffer.from(
    JSON.stringify({ ...stable, platforms }, null, 2) + "\n",
  );
  if (crypto.createHash("sha256").update(original).digest("hex") !== digest) {
    throw new Error(
      `Cannot recover original ${name} bytes from the stable feed and signed checksum.`,
    );
  }
  return original;
}
