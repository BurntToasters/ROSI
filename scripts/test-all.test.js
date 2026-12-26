import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInitialResults, main, runCommand } from "./test-all.js";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

function readPackageJsonScripts() {
  return JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"))
    .scripts;
}

test("createInitialResults includes cargoSafeUpdate and cargoUpdatePolicy in initial state", () => {
  const results = createInitialResults();
  assert.equal(results.cargoSafeUpdate.status, "pending");
  assert.equal(results.cargoUpdatePolicy.status, "pending");
  assert.equal(results.vendorUpdater.status, "pending");
  assert.equal(results.ytdlp.status, "pending");
  assert.equal(results.e2e.status, "pending");
});

test("package.json scripts define the script test glob and its alias", () => {
  const scripts = readPackageJsonScripts();
  assert.equal(scripts["test:scripts"], 'node --test "scripts/*.test.*"');
  assert.equal(scripts["test:cargo-safe-update"], "npm run test:scripts");
  assert.equal(
    scripts["check:cargo-update-policy"],
    "node scripts/check-cargo-update-policy.mjs",
  );
  assert.equal(scripts["audit:dev-reviewed"], "node scripts/npm-dev-audit.cjs");
  assert.equal(
    scripts["check:rustsec-ignore-policy"],
    "node scripts/check-rustsec-ignore-policy.mjs",
  );
  assert.equal(
    scripts["repo:protect-release-branches"],
    "node scripts/release-branch-protection.cjs --apply",
  );
  assert.equal(scripts["ytdlp:check"], "node scripts/check-ytdlp.cjs");
  assert.equal(scripts["test:e2e"], "node scripts/test-e2e.js");
});

test("main prevents quality-gate proof recording when cargoSafeUpdate fails", () => {
  const calls = [];
  const exitCode = main({
    root: repoRoot,
    captureInputs: () => ({ commit: "fixture" }),
    clearProof: () => calls.push("clearProof"),
    recordProof: () => {
      calls.push("recordProof");
      return { recorded: true };
    },
    runner: (name, _cmd, _args, _parser, results) => {
      calls.push(`run:${name}`);
      if (name === "cargoSafeUpdate") {
        results[name].status = "failed";
        return false;
      }
      results[name].status = "passed";
      if (name === "test") results.coverage.status = "passed";
      return true;
    },
  });

  assert.ok(calls.includes("run:cargoSafeUpdate"));
  assert.ok(
    !calls.includes("recordProof"),
    "failing cargoSafeUpdate must not record quality gate proof",
  );
  assert.equal(exitCode, 1);
});

test("main prevents quality-gate proof recording when cargoUpdatePolicy fails", () => {
  const calls = [];
  const exitCode = main({
    root: repoRoot,
    captureInputs: () => ({ commit: "fixture" }),
    clearProof: () => calls.push("clearProof"),
    recordProof: () => {
      calls.push("recordProof");
      return { recorded: true };
    },
    runner: (name, _cmd, _args, _parser, results) => {
      calls.push(`run:${name}`);
      if (name === "cargoUpdatePolicy") {
        results[name].status = "failed";
        return false;
      }
      results[name].status = "passed";
      if (name === "test") results.coverage.status = "passed";
      return true;
    },
  });

  assert.ok(calls.includes("run:cargoUpdatePolicy"));
  assert.ok(
    !calls.includes("recordProof"),
    "failing cargoUpdatePolicy must not record quality gate proof",
  );
  assert.equal(exitCode, 1);
});

test("main records quality-gate proof when all checks pass", () => {
  const calls = [];
  const exitCode = main({
    root: repoRoot,
    captureInputs: () => ({ commit: "fixture" }),
    clearProof: () => calls.push("clearProof"),
    recordProof: () => {
      calls.push("recordProof");
      return { recorded: true };
    },
    parseCoverage: (results) => {
      results.coverage.status = "passed";
    },
    runner: (name, _cmd, _args, _parser, results) => {
      calls.push(`run:${name}`);
      results[name].status = "passed";
      if (name === "test") results.coverage.status = "passed";
      return true;
    },
  });

  assert.ok(calls.includes("run:ytdlp"));
  assert.ok(calls.includes("run:e2e"));
  assert.ok(calls.includes("recordProof"));
  assert.equal(exitCode, 0);
});

test("main skips e2e and still records quality-gate proof for --skip-e2e", () => {
  const calls = [];
  const resultsSeen = [];
  const exitCode = main({
    root: repoRoot,
    captureInputs: () => ({ commit: "fixture" }),
    skipE2e: true,
    clearProof: () => calls.push("clearProof"),
    recordProof: () => {
      calls.push("recordProof");
      return { recorded: true };
    },
    parseCoverage: (results) => {
      results.coverage.status = "passed";
    },
    runner: (name, _cmd, _args, _parser, results) => {
      calls.push(`run:${name}`);
      results[name].status = "passed";
      if (name === "test") results.coverage.status = "passed";
      resultsSeen.push(results);
      return true;
    },
  });

  assert.ok(!calls.includes("run:e2e"));
  assert.equal(resultsSeen.at(-1)?.e2e.status, "skipped");
  assert.ok(calls.includes("recordProof"));
  assert.equal(exitCode, 0);
});

test("main keeps generic test:all green when proof cannot be recorded", () => {
  const exitCode = main({
    root: repoRoot,
    captureInputs: () => ({ commit: "fixture" }),
    clearProof: () => {},
    recordProof: () => ({ recorded: false, dirtyFiles: " M source.ts" }),
    parseCoverage: (results) => {
      results.coverage.status = "passed";
    },
    runner: (_name, _cmd, _args, _parser, results) => {
      results[_name].status = "passed";
      if (_name === "test") results.coverage.status = "passed";
      return true;
    },
  });

  assert.equal(exitCode, 0);
});

test("main fails release proof mode when proof cannot be recorded", () => {
  const exitCode = main({
    root: repoRoot,
    captureInputs: () => ({ commit: "fixture" }),
    clearProof: () => {},
    recordProof: () => ({ recorded: false, dirtyFiles: " M source.ts" }),
    requireCleanProof: true,
    parseCoverage: (results) => {
      results.coverage.status = "passed";
    },
    runner: (_name, _cmd, _args, _parser, results) => {
      results[_name].status = "passed";
      if (_name === "test") results.coverage.status = "passed";
      return true;
    },
  });

  assert.equal(exitCode, 1);
});

test("runCommand passes a step that writes more than 1 MiB of output", () => {
  const results = { chatty: { status: "pending" } };
  let seen = 0;
  const log = console.log;
  console.log = () => {};
  let ok;
  try {
    ok = runCommand(
      "chatty",
      process.execPath,
      ["-e", "process.stdout.write('x'.repeat(4 * 1024 * 1024))"],
      (output) => {
        seen = output.length;
      },
      results,
    );
  } finally {
    console.log = log;
  }

  assert.equal(ok, true);
  assert.equal(results.chatty.status, "passed");
  assert.equal(seen, 4 * 1024 * 1024);
});

test("main refuses partial E2E selectors left in the environment", () => {
  for (const name of [
    "ROSI_E2E_ONLY",
    "ROSI_E2E_GROUPS",
    "ROSI_E2E_REUSE",
    "ROSI_E2E_MOCHA_TITLES",
    "ROSI_E2E_REPEAT",
  ]) {
    const previous = process.env[name];
    process.env[name] =
      name === "ROSI_E2E_REUSE" || name === "ROSI_E2E_REPEAT"
        ? "1"
        : "./specs/main.spec.js";
    const calls = [];
    try {
      const exitCode = main({
        root: repoRoot,
        captureInputs: () => ({ commit: "fixture" }),
        clearProof: () => calls.push("clearProof"),
        recordProof: () => {
          calls.push("recordProof");
          return { recorded: true };
        },
        runner: (name) => {
          calls.push(`run:${name}`);
          return true;
        },
      });
      assert.equal(exitCode, 1, name);
      assert.deepEqual(
        calls.filter((call) => call !== "clearProof"),
        [],
        `${name} must stop before any check or proof`,
      );
    } finally {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  }
});

test("blank partial E2E selectors count as unset", () => {
  const previous = process.env.ROSI_E2E_GROUPS;
  process.env.ROSI_E2E_GROUPS = "   ";
  const calls = [];
  try {
    main({
      root: repoRoot,
      captureInputs: () => ({ commit: "fixture" }),
      clearProof: () => {},
      recordProof: () => ({ recorded: false }),
      parseCoverage: (results) => {
        results.coverage.status = "passed";
      },
      runner: (name, _cmd, _args, _parser, results) => {
        calls.push(name);
        results[name].status = "passed";
        return true;
      },
    });
    assert.ok(calls.includes("typecheck"));
  } finally {
    if (previous === undefined) delete process.env.ROSI_E2E_GROUPS;
    else process.env.ROSI_E2E_GROUPS = previous;
  }
});

test("--skip-e2e keeps working when a partial E2E selector is set", () => {
  const previous = process.env.ROSI_E2E_ONLY;
  process.env.ROSI_E2E_ONLY = "./specs/main.spec.js";
  const calls = [];
  try {
    const exitCode = main({
      root: repoRoot,
      captureInputs: () => ({ commit: "fixture" }),
      skipE2e: true,
      clearProof: () => {},
      recordProof: () => {
        calls.push("recordProof");
        return { recorded: true };
      },
      parseCoverage: (results) => {
        results.coverage.status = "passed";
      },
      runner: (name, _cmd, _args, _parser, results) => {
        calls.push(`run:${name}`);
        results[name].status = "passed";
        return true;
      },
    });
    assert.equal(exitCode, 0);
    assert.ok(calls.includes("recordProof"));
    assert.ok(!calls.includes("run:e2e"));
  } finally {
    if (previous === undefined) delete process.env.ROSI_E2E_ONLY;
    else process.env.ROSI_E2E_ONLY = previous;
  }
});

test("quality checks cannot be credited to a different clean checkout at the same version", () => {
  for (const skipE2e of [true, false]) {
    let changed = false;
    let proof = false;
    const exitCode = main({
      root: repoRoot,
      skipE2e,
      requireCleanProof: true,
      clearProof() {},
      captureInputs: () => ({
        commit: changed ? "new" : "old",
        version: "1.0.0",
      }),
      recordProof() {
        proof = true;
        return { recorded: true };
      },
      parseCoverage(results) {
        results.coverage.status = "passed";
      },
      runner(name, cmd, args, parser, results) {
        results[name].status = "passed";
        if (name === "typecheck") changed = true;
        return true;
      },
    });
    assert.equal(exitCode, 1);
    assert.equal(proof, false);
  }
});

test("a checkout which starts dirty stays diagnostic even when cleaned before proof", () => {
  for (const requireCleanProof of [true, false]) {
    let proof = false;
    const exitCode = main({
      root: repoRoot,
      requireCleanProof,
      clearProof() {},
      captureInputs: () => ({ commit: "unchanged", worktreeDirty: true }),
      recordProof() {
        proof = true;
        return { recorded: true };
      },
      parseCoverage(results) {
        results.coverage.status = "passed";
      },
      runner(name, cmd, args, parser, results) {
        results[name].status = "passed";
        return true;
      },
    });
    assert.equal(exitCode, requireCleanProof ? 1 : 0);
    assert.equal(proof, false);
  }
});
