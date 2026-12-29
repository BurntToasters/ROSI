import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  lstatSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import {
  REVIEWED_SOURCE_OMISSIONS,
  SOURCE_REVISION_OVERRIDES,
  checkoutSourceRevision,
  cleanupSourceCheckouts,
  findSourceLicenseInCheckout,
  normalizedRepositoryUrl,
  readLicenseTextsFromDirectory,
  reviewedSourceOmissionForPackage,
  sourceRevisionForPackage,
} from "./generate-cargo-licenses.js";

test("strict Cargo license recovery walks from a crate to its workspace root", () => {
  const root = mkdtempSync(join(tmpdir(), "rosi-license-test-"));
  try {
    mkdirSync(join(root, "crates", "example"), { recursive: true });
    writeFileSync(
      join(root, "LICENSE"),
      "Permission is hereby granted to use this test license.\n",
    );
    const result = findSourceLicenseInCheckout(
      { license_file: null },
      { revision: "a".repeat(40), pathInRepository: "crates/example" },
      root,
      "https://example.com/repository.git",
    );
    assert.equal(result?.directory, ".");
    assert.match(result?.text || "", /Permission is hereby granted/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("strict Cargo license recovery distinguishes a verified omission from a missing source path", () => {
  const root = mkdtempSync(join(tmpdir(), "rosi-license-omission-test-"));
  try {
    mkdirSync(join(root, "crates", "example"), { recursive: true });
    const result = findSourceLicenseInCheckout(
      { license_file: null },
      { revision: "a".repeat(40), pathInRepository: "crates/example" },
      root,
      "https://example.com/repository.git",
    );
    assert.equal(result?.noLicenseText, true);
    assert.equal(
      findSourceLicenseInCheckout(
        { license_file: null },
        { revision: "a".repeat(40), pathInRepository: "missing" },
        root,
        "https://example.com/repository.git",
      ),
      null,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("strict Cargo license recovery rejects an intermediate link outside the checkout", () => {
  const root = mkdtempSync(join(tmpdir(), "rosi-license-link-test-"));
  const checkout = join(root, "checkout");
  const outside = join(root, "outside");
  try {
    mkdirSync(checkout);
    mkdirSync(join(outside, "pkg"), { recursive: true });
    writeFileSync(join(outside, "LICENSE"), "outside checkout license\n");
    symlinkSync(
      outside,
      join(checkout, "linked"),
      process.platform === "win32" ? "junction" : "dir",
    );
    assert.equal(
      findSourceLicenseInCheckout(
        { license_file: null },
        { revision: "a".repeat(40), pathInRepository: "linked/pkg" },
        checkout,
        "https://example.com/repository.git",
      ),
      null,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("declared license files cannot escape through an intermediate link", () => {
  const root = mkdtempSync(join(tmpdir(), "rosi-license-file-link-test-"));
  const packageDir = join(root, "package");
  const outside = join(root, "outside");
  try {
    mkdirSync(packageDir);
    mkdirSync(outside);
    writeFileSync(join(outside, "LICENSE"), "outside package license\n");
    symlinkSync(
      outside,
      join(packageDir, "linked"),
      process.platform === "win32" ? "junction" : "dir",
    );
    assert.equal(
      readLicenseTextsFromDirectory(packageDir, "linked/LICENSE"),
      null,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("source recovery accepts only credential-free HTTPS repositories", () => {
  assert.equal(
    normalizedRepositoryUrl("git+https://github.com/example/repo.git#main"),
    "https://github.com/example/repo.git",
  );
  assert.equal(normalizedRepositoryUrl("http://example.com/repo.git"), null);
  assert.equal(
    normalizedRepositoryUrl("https://user@example.com/repo.git"),
    null,
  );
});

test("license recovery recognizes British LICENCE filenames", () => {
  const root = mkdtempSync(join(tmpdir(), "rosi-licence-test-"));
  try {
    writeFileSync(
      join(root, "LICENCE"),
      "Permission is hereby granted to use this test license.\n",
    );
    assert.match(
      readLicenseTextsFromDirectory(root) || "",
      /--- LICENCE ---[\s\S]*Permission is hereby granted/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("license recovery uses only pinned source revisions for omitted VCS metadata", () => {
  const revision = sourceRevisionForPackage({
    name: "rustls-platform-verifier-android",
    version: "0.1.1",
    repository: "https://github.com/rustls/rustls-platform-verifier",
  });
  assert.deepEqual(
    revision,
    SOURCE_REVISION_OVERRIDES.get("rustls-platform-verifier-android@0.1.1"),
  );
  assert.equal(
    sourceRevisionForPackage({ name: "unknown", version: "1.0.0" }),
    null,
  );
});

test("source-only license omissions are explicit and package-version scoped", () => {
  const reason = reviewedSourceOmissionForPackage({
    name: "selectors",
    version: "0.36.1",
  });
  assert.equal(reason, REVIEWED_SOURCE_OMISSIONS.get("selectors@0.36.1"));
  assert.equal(
    reviewedSourceOmissionForPackage({ name: "selectors", version: "0.36.2" }),
    null,
  );
  assert.equal(
    reviewedSourceOmissionForPackage({ name: "sigchld", version: "0.2.5" }),
    REVIEWED_SOURCE_OMISSIONS.get("sigchld@0.2.5"),
  );
  assert.equal(
    reviewedSourceOmissionForPackage({ name: "sigchld", version: "0.2.6" }),
    null,
  );
});

// Failure modes: e2e/security-release-checks-failure-modes.md, Cargo notices 6.
test("a checkout without symbolic links recovers the same license as one with them", () => {
  const root = mkdtempSync(join(tmpdir(), "rosi-license-symlink-test-"));
  const identity = {
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const git = (args, input) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, ...identity },
      input,
    }).trim();
  const add = (mode, path, text) => {
    const blob = git(["hash-object", "-w", "--stdin"], text);
    git(["update-index", "--add", "--cacheinfo", `${mode},${blob},${path}`]);
  };
  const saved = Object.fromEntries(
    ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"].map(
      (name) => [name, process.env[name]],
    ),
  );
  const recover = (symlinks, pathInRepository, licenseFile = null) => {
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "core.symlinks";
    process.env.GIT_CONFIG_VALUE_0 = String(symlinks);
    try {
      const checkout = checkoutSourceRevision(root, revision);
      const linked = lstatSync(join(checkout, "linked", "LICENSE-MIT"));
      const result = findSourceLicenseInCheckout(
        { license_file: licenseFile },
        { revision, pathInRepository },
        checkout,
        "https://example.com/repository.git",
      );
      return { result, isLink: linked.isSymbolicLink() };
    } finally {
      cleanupSourceCheckouts();
    }
  };
  let revision;
  try {
    git(["init", "--quiet"]);
    git(["config", "uploadpack.allowAnySHA1InWant", "true"]);
    add("100644", "LICENSE-MIT", "Permission is hereby granted to all.\n");
    add("120000", "linked/LICENSE-MIT", "../LICENSE-MIT");
    add("100644", "linked/src/lib.rs", "\n");
    add("120000", "declared/my terms.txt", "../LICENSE-MIT");
    add("100644", "declared/lib.rs", "\n");
    add("100644", "short/LICENSE", "../LICENSE-MIT");
    revision = git([
      "commit-tree",
      git(["write-tree"]),
      "-m",
      "license fixture",
    ]);
    git(["update-ref", "refs/heads/fixture", revision]);

    const cases = [
      ["linked", null, "."],
      ["declared", "my terms.txt", "."],
      ["short", null, "short"],
    ];
    for (const [path, licenseFile, directory] of cases) {
      const without = recover(false, path, licenseFile);
      assert.equal(without.isLink, false, "the fixture must be a plain file");
      assert.equal(without.result?.directory, directory, path);
      // Windows accounts may not create links, so only POSIX compares both.
      if (process.platform !== "win32") {
        const withLinks = recover(true, path, licenseFile);
        assert.equal(withLinks.isLink, true);
        assert.deepEqual(without.result, withLinks.result, path);
      }
    }
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
