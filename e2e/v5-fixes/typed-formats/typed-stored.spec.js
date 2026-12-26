import assert from "node:assert/strict";
import { api, waitForAppReady } from "../../helpers/app-bridge.js";
import { storedCases, storedUrl } from "./stored-rows.js";
import {
  baseline,
  completion,
  newRequestId,
  openClient,
  recordEvents,
  submit,
} from "../submit/support.js";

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

  it("revalidates the saved FFmpeg path on replay after restart", async () => {
    await recordEvents();
    const client = await openClient();
    await baseline(client, { ffmpegPath: "" });
    const requestId = newRequestId();
    const result = await submit(
      client,
      { kind: "activity", id: "legacy" },
      { requestId },
    );
    assert.equal(result.status, "started", JSON.stringify(result));
    const done = await completion(requestId);
    assert.equal(done.outcome, "success", done.error);
    assert.equal(done.request.url, storedUrl("legacy"));
    assert.equal(done.request.ffmpegPath, "");
    assert.equal(done.request.outputPath, DOWNLOADS);
    assert.equal(done.request.profile, "compatible");
  });
});
