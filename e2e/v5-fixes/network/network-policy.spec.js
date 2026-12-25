import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import { api, waitForAppReady } from "../../helpers/app-bridge.js";
import { lookUpFormats } from "../../helpers/lookup.js";

const resultsDirectory = process.env.ROSI_V5_NETWORK_RESULTS_DIR;
const observations = [];
// Must match the fixed matrix in network_security.rs (e2e_policy_matrix).
const EXPECTED_ADDRESS_ROWS = 44;
const EXPECTED_URL_ROWS = 14;

function record(name, details) {
  observations.push({ name, ...details });
  if (!resultsDirectory) return;
  fs.mkdirSync(resultsDirectory, { recursive: true });
  fs.writeFileSync(
    path.join(resultsDirectory, "observations.json"),
    `${JSON.stringify(observations, null, 2)}\n`,
  );
}

async function invokeProbe() {
  const encoded = await browser.executeAsync((done) => {
    window.__TAURI__.core.invoke("e2e_network_pipelining_probe").then(
      (value) => done(JSON.stringify({ ok: true, value })),
      (error) => done(JSON.stringify({ ok: false, error: String(error) })),
    );
  });
  return JSON.parse(encoded);
}

describe("V5 network destination policy", () => {
  before(async () => {
    await waitForAppReady();
  });

  it("classifies every fixed IP literal with the shared policy", async () => {
    const outcome = await invokeProbe();
    const matrix = outcome.value?.policyMatrix;
    const addresses = matrix?.addresses ?? [];
    const mismatches = addresses.filter((row) => row.expected !== row.actual);
    record("address-policy-matrix", {
      probeError: outcome.ok ? null : outcome.error,
      rows: addresses.length,
      mismatches,
      invariantPassed:
        outcome.ok === true &&
        addresses.length === EXPECTED_ADDRESS_ROWS &&
        mismatches.length === 0,
    });
    assert.ok(outcome.ok, JSON.stringify(outcome));
    assert.equal(addresses.length, EXPECTED_ADDRESS_ROWS);
    assert.deepEqual(mismatches, []);
  });

  it("allows NAT64 only for public embedded IPv4", async () => {
    const outcome = await invokeProbe();
    const rows = (outcome.value?.policyMatrix?.addresses ?? []).filter((row) =>
      row.address.toLowerCase().startsWith("64:ff9b:"),
    );
    const publicRows = rows.filter((row) => row.expected === true);
    const blockedRows = rows.filter((row) => row.expected === false);
    record("nat64-policy", {
      probeError: outcome.ok ? null : outcome.error,
      publicRows: publicRows.map((row) => row.address),
      blockedRows: blockedRows.map((row) => row.address),
      invariantPassed:
        outcome.ok === true &&
        publicRows.length >= 2 &&
        blockedRows.length >= 7 &&
        rows.every((row) => row.actual === row.expected),
    });
    assert.ok(outcome.ok, JSON.stringify(outcome));
    assert.ok(publicRows.length >= 2, "no public NAT64 rows were checked");
    assert.ok(blockedRows.length >= 7, "no blocked NAT64 rows were checked");
    assert.ok(rows.every((row) => row.actual === row.expected));
  });

  it("applies the same rules to URL literals in the syntactic pre-check", async () => {
    const outcome = await invokeProbe();
    const urls = outcome.value?.policyMatrix?.urls ?? [];
    const mismatches = urls.filter((row) => row.expected !== row.actual);
    record("url-policy-matrix", {
      probeError: outcome.ok ? null : outcome.error,
      rows: urls.length,
      mismatches,
      invariantPassed:
        outcome.ok === true &&
        urls.length === EXPECTED_URL_ROWS &&
        mismatches.length === 0,
    });
    assert.ok(outcome.ok, JSON.stringify(outcome));
    assert.equal(urls.length, EXPECTED_URL_ROWS);
    assert.deepEqual(mismatches, []);
  });
  it("refuses an IPv6 documentation literal in 3fff::/20 before any connection", async () => {
    // Wave 2 ip_policy.rs: the 3fff::/20 test used 0xfff0 and let 3fff:0010::1
    // through as public. The literal must now stop at the URL pre-check with
    // INVALID_URL, for both a format listing and the queue.
    const literal = "http://[3fff:0010::1]/video";
    const formats = await lookUpFormats(literal);
    const queued = await api("addToQueue", [literal]);
    const refused =
      formats.ok === false && formats.error?.code === "INVALID_URL";
    const queueRefused =
      queued.ok === true &&
      queued.data?.added === 0 &&
      queued.data?.skipped === 1;
    record("ipv6-documentation-literal", {
      formatsCode: formats.error?.code ?? null,
      queueAdded: queued.data?.added ?? null,
      invariantPassed: refused && queueRefused,
    });
    assert.equal(formats.ok, false, JSON.stringify(formats).slice(0, 300));
    assert.equal(formats.error?.code, "INVALID_URL");
    assert.equal(queued.data?.added, 0, JSON.stringify(queued).slice(0, 300));
  });
});
