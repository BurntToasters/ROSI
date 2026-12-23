"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  REVIEW_EXPIRES,
  evaluateAudit,
  resolveAuditRoot,
} = require("./npm-dev-audit.cjs");

function lockFor(...nodes) {
  return {
    packages: Object.fromEntries(nodes.map((node) => [node, { dev: true }])),
  };
}

test("reviewed WDIO advisory chains pass only when every node is dev-only", () => {
  const report = {
    vulnerabilities: {
      "extract-zip": {
        nodes: ["node_modules/extract-zip"],
        via: [
          {
            name: "extract-zip",
            url: "https://github.com/advisories/GHSA-jmr9-qjv8-65gv",
          },
        ],
      },
      "@puppeteer/browsers": {
        nodes: ["node_modules/@puppeteer/browsers"],
        via: ["extract-zip"],
      },
    },
  };
  const result = evaluateAudit(
    report,
    lockFor("node_modules/extract-zip", "node_modules/@puppeteer/browsers"),
    new Date("2026-09-05T00:00:00Z"),
  );
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.reviewed, [["GHSA-JMR9-QJV8-65GV", "extract-zip"]]);
  assert.deepEqual(result.unreviewed, []);
});

test("an unreviewed advisory fails if npm can reach a production node", () => {
  const report = {
    vulnerabilities: {
      mystery: {
        nodes: ["node_modules/mystery"],
        via: [
          {
            name: "mystery",
            url: "https://github.com/advisories/GHSA-2345-6789-cfgh",
          },
        ],
      },
    },
  };
  const lock = { packages: { "node_modules/mystery": { dev: false } } };
  const result = evaluateAudit(report, lock, new Date("2026-09-05T00:00:00Z"));
  assert.match(result.errors.join("\n"), /not proven dev-only/);
  assert.doesNotMatch(result.errors.join("\n"), /unreviewed advisory/);
});

test("a reviewed advisory fails if npm can reach a production node", () => {
  const report = {
    vulnerabilities: {
      "extract-zip": {
        nodes: ["node_modules/extract-zip"],
        via: [
          {
            name: "extract-zip",
            url: "https://github.com/advisories/GHSA-jmr9-qjv8-65gv",
          },
        ],
      },
    },
  };
  const lock = { packages: { "node_modules/extract-zip": { dev: false } } };
  const result = evaluateAudit(report, lock, new Date("2026-09-05T00:00:00Z"));
  assert.match(result.errors.join("\n"), /not proven dev-only/);
});

test("new proven-dev-only advisories fail until they are reviewed", () => {
  const report = {
    vulnerabilities: {
      mystery: {
        nodes: ["node_modules/mystery"],
        via: [
          {
            name: "mystery",
            url: "https://github.com/advisories/GHSA-2345-6789-cfgh",
          },
        ],
      },
    },
  };
  const result = evaluateAudit(
    report,
    lockFor("node_modules/mystery"),
    new Date("2026-09-05T00:00:00Z"),
  );
  assert.match(
    result.errors.join("\n"),
    /unreviewed advisory GHSA-2345-6789-CFGH \(mystery\)/,
  );
  assert.deepEqual(result.unreviewed, [["GHSA-2345-6789-CFGH", "mystery"]]);
});

test("reviewed exceptions expire without blocking proven-dev-only findings", () => {
  const report = {
    vulnerabilities: {
      "serialize-javascript": {
        nodes: ["node_modules/serialize-javascript"],
        via: [
          {
            name: "serialize-javascript",
            url: "https://github.com/advisories/GHSA-qj8w-gfj5-8c6v",
          },
        ],
      },
    },
  };
  const result = evaluateAudit(
    report,
    lockFor("node_modules/serialize-javascript"),
    new Date(`${REVIEW_EXPIRES}T00:00:00Z`),
  );
  assert.deepEqual(result.errors, []);
  assert.equal(result.reviewExpired, true);
  assert.deepEqual(result.reviewed, [
    ["GHSA-QJ8W-GFJ5-8C6V", "serialize-javascript"],
  ]);
});

test("an explicit audit root selects the candidate workspace", () => {
  assert.equal(
    resolveAuditRoot(["--root", "candidate"], "default"),
    require("node:path").resolve("candidate"),
  );
  assert.equal(resolveAuditRoot([], "default"), "default");
  assert.throws(
    () => resolveAuditRoot(["candidate"], "default"),
    /Usage: npm-dev-audit/,
  );
});
