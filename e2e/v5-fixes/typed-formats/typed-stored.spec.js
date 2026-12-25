import assert from "node:assert/strict";
import { api, waitForAppReady } from "../../helpers/app-bridge.js";
import { storedCases, storedUrl } from "./stored-rows.js";

// The records were written by typed-requests.spec.js after its last check; this
// app read them at startup. Inventory: typed-requests.failure-modes.md.

const DATA_DIR = process.env.ROSI_E2E_DATA_DIR;
const DOWNLOADS = process.env.ROSI_E2E_DOWNLOADS;

describe("typed requests read from stored rows", () => {
  before(async () => {
    await waitForAppReady();
  });

  after(async () => {
    await api("clearDownloadActivity");
  });

  it("reads stored rows leniently", async () => {
    const cases = storedCases(DOWNLOADS, DATA_DIR);
    const activity = await api("getDownloadActivity");
    assert.equal(activity.ok, true, activity.error?.message);
    assert.deepEqual(
      activity.data.entries.map((entry) => [entry.id, entry.request]),
      cases
        .filter((entry) => entry.kept)
        .map(({ name, kept }) => [name, { url: storedUrl(name), ...kept }]),
      "a record without a usable request is dropped",
    );
  });
});
