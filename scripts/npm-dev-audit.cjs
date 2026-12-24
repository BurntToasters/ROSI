#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { npmInvocation } = require("./npm-cli.cjs");
const { spawnSync } = require("node:child_process");

const REVIEW_EXPIRES = "2027-03-01";
// Only advisories that npm still reports, on the same package, with every
// affected node dev-only in the lock, are reviewed. GHSA-GGR8-5VV4-36MX
// (deepmerge-ts) and GHSA-VFJ7-8CJW-P6XM (braces) were dropped on 2026-11-30:
// npm no longer reports them.
const REVIEWED_ADVISORIES = new Map([
  ["GHSA-JMR9-QJV8-65GV", "extract-zip"],
  ["GHSA-7PQW-9J4J-H8Q3", "extract-zip"],
  ["GHSA-5C6J-R48X-RMVQ", "serialize-javascript"],
  ["GHSA-QJ8W-GFJ5-8C6V", "serialize-javascript"],
  // Reviewed 2026-12-01. They clear only on wdio 10 (blocked by the
  // @wdio/tauri-service peer range) or a license-checker major downgrade.
  ["GHSA-M5MM-P8H7-M29V", "serialize-javascript"],
  ["GHSA-G3HV-75WG-M249", "minimatch"],
  ["GHSA-C859-JR93-M5J4", "minimatch"],
  ["GHSA-3G3M-2FJR-6PW4", "glob"],
  ["GHSA-QXR8-Q827-836C", "glob"],
  // The basic-ftp advisories (GHSA-C475-QRG2-PJ4R and the two reported on
  // 2026-12-01) are fixed through the get-uri-scoped basic-ftp 6.2.6 override
  // in package.json. cross-spawn (GHSA-GHV9-86VM-4V8M) and ws
  // (GHSA-37G9-W4HG-H9QR) are fixed through the 7.1.0 and 8.23.1 overrides.
  // glob GHSA-C6WH-W8C3-CV3G: dev-only test tooling (WebdriverIO, mocha and
  // npm tooling), not shipped in the app. glob is fixed only in 14.0.6, and
  // the dependents accept only ^8, ^10 or ^13, so no fixed release exists
  // within the accepted major versions.
  ["GHSA-C6WH-W8C3-CV3G", "glob"],
  // Reviewed 2026-12-10. css-what is fixed only in 8.1.0; cheerio-select
  // 2.1.0 (latest, via webdriverio > cheerio) accepts only ^6, and css-select
  // 7 needs the domhandler 6 / domutils 4 majors. See the rationales below.
  ["GHSA-4X64-245J-54H4", "css-what"],
  ["GHSA-2XP8-P559-R942", "css-what"],
  ["GHSA-9J36-46C5-8QFF", "css-what"],
  // Reviewed 2026-12-22. domutils is fixed only in 4.1.0 and parse5 only in
  // 8.1.1; cheerio 1.2.0 (latest, via webdriverio) accepts only domutils ^3 and
  // parse5 ^7. The parse5 used by jsdom is already 8.1.1.
  ["GHSA-67QX-9G9R-35QR", "domutils"],
  ["GHSA-42H4-GPJH-8XHF", "domutils"],
  ["GHSA-QX47-VPJG-465W", "domutils"],
  ["GHSA-F3VC-4W2G-4762", "domutils"],
  ["GHSA-5PWF-QWQ7-CWXJ", "domutils"],
  ["GHSA-PVQX-4GHW-X6GP", "domutils"],
  ["GHSA-WP8C-JM64-5G84", "parse5"],
]);
const REVIEWED_ADVISORY_RATIONALES = new Map([
  [
    "GHSA-M5MM-P8H7-M29V",
    "serialize-javascript <7.1.3 can leave </script unescaped at the end of a serialized function body. The affected node is reachable only through @wdio/mocha-framework > mocha, which serializes test results between worker processes. Nothing in this repository writes that output into an HTML page.",
  ],
  [
    "GHSA-G3HV-75WG-M249",
    "minimatch denial of service through a crafted glob pattern. The affected nodes are dev-only (wdio, eslint config loading, license-checker through @npmcli/arborist). Every pattern they receive is a fixed, reviewed path in this repository; none comes from downloaded content or user input.",
  ],
  [
    "GHSA-C859-JR93-M5J4",
    "minimatch.escape() output can match more or less than its literal input. The affected nodes are dev-only and this repository does not pass untrusted text through minimatch.escape().",
  ],
  [
    "GHSA-3G3M-2FJR-6PW4",
    "glob can keep walking the filesystem after an AbortSignal cancels it. The affected nodes are dev-only (wdio spec discovery, npm tooling) and walk only this workspace, with no abort-based timeout that a security decision depends on.",
  ],
  [
    "GHSA-QXR8-Q827-836C",
    "glob ignore patterns lack the brace expansion limit. The affected nodes are dev-only and every ignore pattern is a fixed value in this repository's configuration.",
  ],
  [
    "GHSA-4X64-245J-54H4",
    "css-what <8.1.0 accepts and re-emits raw CSS delimiters in selectors. The affected node is dev-only (webdriverio > cheerio > cheerio-select), loaded only by getHTML with pierceShadowRoot over WebDriver BiDi, and every selector comes from this repository's own E2E specs and app DOM.",
  ],
  [
    "GHSA-2XP8-P559-R942",
    "css-what parser stack overflow on deeply nested selectors. Same dev-only cheerio path; the worst case is a crashed local test worker, and no selector comes from downloaded content or user input.",
  ],
  [
    "GHSA-9J36-46C5-8QFF",
    "css-what stack exhaustion when serializing deeply nested selector ASTs. Same dev-only cheerio path and selector sources; the worst case is a crashed local test worker.",
  ],
  [
    "GHSA-67QX-9G9R-35QR",
    "domutils getFeed() multiplies media objects for nested feed items. The affected node is dev-only (webdriverio > cheerio). Nothing in this repository parses feeds with it.",
  ],
  [
    "GHSA-42H4-GPJH-8XHF",
    "domutils removeSubsets() is quadratic on many nodes. Dev-only cheerio path, loaded only by webdriverio getHTML with pierceShadowRoot over WebDriver BiDi, and the markup is this app's own DOM. The worst case is a slow local test worker.",
  ],
  [
    "GHSA-QX47-VPJG-465W",
    "domutils find() and findAll() are quadratic on deeply nested documents. Same dev-only cheerio path and markup source; the worst case is a slow local test worker.",
  ],
  [
    "GHSA-F3VC-4W2G-4762",
    "domutils text extraction overflows the stack on deeply nested documents. Same dev-only cheerio path and markup source; the worst case is a crashed local test worker.",
  ],
  [
    "GHSA-5PWF-QWQ7-CWXJ",
    "domutils findOne(), existsOne() and getElementById() overflow the stack on deeply nested documents. Same dev-only cheerio path and markup source; the worst case is a crashed local test worker.",
  ],
  [
    "GHSA-PVQX-4GHW-X6GP",
    "domutils compares positions of deeply nested nodes in quadratic time. Same dev-only cheerio path and markup source; the worst case is a slow local test worker.",
  ],
  [
    "GHSA-WP8C-JM64-5G84",
    "parse5 7.x throws on two consecutive low surrogates. The affected node is dev-only (webdriverio > cheerio) and receives only this app's own DOM; jsdom uses the fixed 8.1.1. The worst case is a crashed local test worker.",
  ],
  [
    "GHSA-VFJ7-8CJW-P6XM",
    "The advisory affects braces <=3.0.3; npm reports no patched release. The affected node is node_modules/braces, reachable only through @wdio/mocha-framework > mocha > chokidar in this development-only toolchain. Exploitation requires a deeply nested brace pattern; this repository's suite uses fixed, reviewed spec paths and never derives globs from downloaded content or user input. Re-review by 2026-12-01 or sooner when a patched compatible release appears.",
  ],
]);

function advisoryId(via) {
  if (!via || typeof via !== "object") return null;
  const text = `${via.url || ""} ${via.title || ""}`;
  return (
    text
      .match(
        /GHSA-[23456789cfghjmpqrvwx]{4}-[23456789cfghjmpqrvwx]{4}-[23456789cfghjmpqrvwx]{4}/i,
      )?.[0]
      ?.toUpperCase() || null
  );
}

function collectAdvisories(name, vulnerabilities, seen = new Set()) {
  if (seen.has(name)) return [];
  seen.add(name);
  const vulnerability = vulnerabilities?.[name];
  if (!vulnerability) return [];
  const result = [];
  for (const via of Array.isArray(vulnerability.via) ? vulnerability.via : []) {
    if (typeof via === "string") {
      result.push(...collectAdvisories(via, vulnerabilities, seen));
      continue;
    }
    result.push({ packageName: name, advisory: via, id: advisoryId(via) });
  }
  return result;
}

function isDevOnlyNode(node, lock) {
  const entry = lock?.packages?.[node];
  return Boolean(entry && entry.dev === true);
}

function nodesAreProvenDevOnly(nodes, lock) {
  return nodes.length > 0 && nodes.every((node) => isDevOnlyNode(node, lock));
}

function evaluateAudit(report, lock, now = new Date()) {
  const vulnerabilities = report?.vulnerabilities || {};
  const errors = [];
  const reviewed = new Map();
  const unreviewed = new Map();
  const reviewExpired =
    now.getTime() >= Date.parse(`${REVIEW_EXPIRES}T00:00:00Z`);

  for (const [name, vulnerability] of Object.entries(vulnerabilities)) {
    const nodes = Array.isArray(vulnerability?.nodes)
      ? vulnerability.nodes
      : [];
    if (nodes.length === 0) {
      errors.push(`${name}: npm audit did not report affected install nodes`);
    }
    for (const node of nodes) {
      if (!isDevOnlyNode(node, lock)) {
        errors.push(`${name}: affected node ${node} is not proven dev-only`);
      }
    }
    const provenDevOnly = nodesAreProvenDevOnly(nodes, lock);

    const advisories = collectAdvisories(name, vulnerabilities);
    if (advisories.length === 0) {
      if (!provenDevOnly) {
        errors.push(`${name}: vulnerability chain has no resolvable advisory`);
      }
      continue;
    }
    for (const item of advisories) {
      if (!item.id) {
        if (!provenDevOnly) {
          errors.push(`${name}: advisory is missing a GHSA identifier`);
        }
        continue;
      }
      const expectedPackage = REVIEWED_ADVISORIES.get(item.id);
      const actualPackage = String(
        item.advisory?.name || item.packageName || "",
      );
      if (!expectedPackage || actualPackage !== expectedPackage) {
        const packageName = actualPackage || name;
        const firstSighting = !unreviewed.has(item.id);
        unreviewed.set(item.id, packageName);
        // A production-reachable node is already an error above.
        if (provenDevOnly && firstSighting) {
          errors.push(
            `${name}: unreviewed advisory ${item.id} (${packageName}) has no entry in REVIEWED_ADVISORIES; review it or fix the dependency chain`,
          );
        }
        continue;
      }
      reviewed.set(item.id, expectedPackage);
    }
  }

  return {
    errors,
    reviewed: [...reviewed.entries()],
    unreviewed: [...unreviewed.entries()],
    reviewExpired,
  };
}

function runAudit(root) {
  const npm = npmInvocation();
  const result = spawnSync(
    npm.command,
    [...npm.prefixArgs, "audit", "--json", "--audit-level=moderate"],
    {
      cwd: root,
      encoding: "utf8",
      shell: false,
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  if (result.error) throw result.error;
  let report;
  try {
    report = JSON.parse(result.stdout || "{}");
  } catch (error) {
    throw new Error(
      `npm audit did not return JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (result.status !== 0 && !report.vulnerabilities) {
    throw new Error(
      `npm audit failed before producing a vulnerability report: ${(result.stderr || result.stdout).trim()}`,
    );
  }
  return report;
}

function resolveAuditRoot(
  args = process.argv.slice(2),
  defaultRoot = path.join(__dirname, ".."),
) {
  if (args.length === 0) return defaultRoot;
  if (args.length === 2 && args[0] === "--root" && args[1]) {
    return path.resolve(args[1]);
  }
  throw new Error("Usage: npm-dev-audit.cjs [--root <workspace>]");
}

function main() {
  const root = resolveAuditRoot();
  const report = runAudit(root);
  const lock = JSON.parse(
    fs.readFileSync(path.join(root, "package-lock.json"), "utf8"),
  );
  const { errors, reviewed, unreviewed, reviewExpired } = evaluateAudit(
    report,
    lock,
  );
  if (errors.length > 0) {
    for (const error of errors)
      console.error(`[npm-dev-audit] FAILED: ${error}`);
    process.exitCode = 1;
    return;
  }
  if (reviewed.length === 0 && unreviewed.length === 0) {
    console.log("[npm-dev-audit] No moderate-or-higher npm advisories found.");
    return;
  }
  const details = [
    reviewed.length > 0
      ? `reviewed ${reviewed
          .map(([id, name]) => {
            const rationale = REVIEWED_ADVISORY_RATIONALES.get(id);
            return rationale ? `${id} (${name}: ${rationale})` : id;
          })
          .join("; ")}`
      : null,
    unreviewed.length > 0
      ? `unreviewed ${unreviewed.map(([id]) => id).join(", ")}`
      : null,
  ]
    .filter(Boolean)
    .join("; ");
  console.warn(
    `[npm-dev-audit] Proven dev-only advisories (${details}); these do not ship to users.`,
  );
  if (reviewExpired && reviewed.length > 0) {
    console.warn(
      `[npm-dev-audit] Review date ${REVIEW_EXPIRES} has passed; re-evaluate the WDIO/Mocha dependency graph when a compatible patched chain is available.`,
    );
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(
      `[npm-dev-audit] FAILED: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

module.exports = {
  REVIEW_EXPIRES,
  REVIEWED_ADVISORIES,
  REVIEWED_ADVISORY_RATIONALES,
  advisoryId,
  collectAdvisories,
  evaluateAudit,
  isDevOnlyNode,
  resolveAuditRoot,
};
