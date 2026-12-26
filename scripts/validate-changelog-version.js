#!/usr/bin/env node
/**
 * Fail if package.json version is missing from CHANGELOG.md
 * (section heading and/or download URLs). Stable versions also reject the
 * Beta callout, placeholder notes, and prerelease download URLs.
 */
import fs from "fs";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { isStableReleaseVersion } from "./release-policy.cjs";

// The first "## Changes in `<tag>:`" heading in the file, which is the newest
// release. Mirrors the reader in ensure-draft-release.cjs; keep them in step.
const VERSION_HEADING = /^## Changes in `([^`\r\n]+):`/m;

export function topmostChangelogTag(changelog) {
  const match = VERSION_HEADING.exec(changelog);
  return match ? match[1] : null;
}

// The exact callout, plus one optional blank line after it (CRLF tolerant).
export const BETA_CALLOUT_PATTERN =
  /^> \[!NOTE\]\r?\n> 🅱️ This is a Beta build\.\r?\n(?:\r?\n)?/gmu;
// Any mention of the Beta build, exact or mangled. Counted separately so a
// malformed callout cannot slip past the exact match and survive promotion.
export const BETA_MENTION_PATTERN = /This is a Beta build/giu;

export function betaCalloutProblem(baseText, label = "CHANGELOG.md base") {
  const baseExact = [...baseText.matchAll(BETA_CALLOUT_PATTERN)].length;
  const baseMentions = [...baseText.matchAll(BETA_MENTION_PATTERN)].length;
  if (baseExact !== 1 || baseMentions !== 1) {
    return (
      label +
      " must contain exactly one Beta callout, written exactly as " +
      '"> [!NOTE]" followed by "> 🅱️ This is a Beta build." ' +
      `(found ${baseExact} exact callout(s) and ${baseMentions} mention(s) of "This is a Beta build").`
    );
  }
  return null;
}

export function validateChangelogForVersion(changelog, version) {
  const errors = [];
  if (!version || typeof version !== "string") {
    errors.push("changelog-version: package.json has no version");
    return errors;
  }

  const tag = `v${version}`;
  // Same exact heading the draft-notes extractor reads (ensure-draft-release).
  const sectionPresent = changelog.includes(`## Changes in \`${tag}:\``);
  const topmost = topmostChangelogTag(changelog);
  const urlsOk = changelog.includes(`/download/${tag}/`);

  if (!sectionPresent) {
    errors.push(
      `changelog-version: CHANGELOG.md missing section for ${tag} (expected "## Changes in \`${tag}:\`")`,
    );
  } else if (topmost !== tag) {
    errors.push(
      `changelog-version: ${tag} must be the topmost version section in CHANGELOG.md, but the topmost is ${topmost ?? "none"}`,
    );
  }
  if (!urlsOk) {
    errors.push(
      `changelog-version: CHANGELOG.md download links should include /download/${tag}/`,
    );
  }
  if (/\(add release notes\)/.test(changelog)) {
    errors.push(
      "changelog-version: CHANGELOG still has placeholder notes (auto-inserted by sync-version; write real notes before tagging)",
    );
  }
  if (/-beta\.\d+$/.test(version)) {
    const problem = betaCalloutProblem(changelog, "CHANGELOG.md");
    if (problem) errors.push("changelog-version: " + problem);
  }
  if (isStableReleaseVersion(version)) {
    if (/This is a Beta build/i.test(changelog)) {
      errors.push(
        "changelog-version: stable CHANGELOG must not include the Beta callout",
      );
    }
    if (/\/download\/v\d+\.\d+\.\d+-beta\./.test(changelog)) {
      errors.push(
        "changelog-version: stable CHANGELOG still has prerelease download URLs",
      );
    }
  }
  return errors;
}

function isDirectExecution() {
  return Boolean(
    process.argv[1] &&
    pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url,
  );
}

function main() {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const version = JSON.parse(
    fs.readFileSync(path.join(root, "package.json"), "utf8"),
  ).version;
  const changelog = fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
  const errors = validateChangelogForVersion(changelog, version);
  for (const error of errors) {
    console.error(error);
  }
  if (errors.length > 0) {
    process.exitCode = 1;
    return;
  }
  console.log(`changelog-version: ok (v${version})`);
}

if (isDirectExecution()) {
  main();
}
