// The command names the renderer stopped using are refused by the running app.
// Failure inventory: removed-commands.failure-modes.md (N1-N3).
import assert from "node:assert/strict";
import fs from "node:fs";
import { browser } from "@wdio/globals";
import {
  DOWNLOADS,
  activity,
  baseline,
  clearAll,
  command,
  invoke,
  link,
  openClient,
  ready,
  rows,
  settingsPath,
  startClips,
  writeEvidence,
} from "./support.js";

describe("V5 removed commands", () => {
  const checks = [];
  let client;
  let clips;

  before(async () => {
    await ready();
    clips = await startClips();
    client = await openClient();
    await clearAll();
    await baseline(client);
  });

  after(async () => {
    writeEvidence("submit", "removed-commands-report.json", checks);
    await clearAll();
    await baseline(client);
    await clips?.close();
  });

  /** Everything an answered command could have changed or started. */
  const state = async () => ({
    settings: fs.readFileSync(settingsPath, "utf8"),
    queue: await rows(),
    activity: await activity(),
    files: fs.readdirSync(DOWNLOADS, { recursive: true }).sort(),
    requests: clips.requests.length,
    events: await browser.execute(() => window.__submitEvents.length),
    notifications: await command("e2e_notifications"),
  });

  async function refusesAll(name, probes) {
    // The invoke path itself works, so a rejection is about the name.
    assert.ok((await command("get_app_info")).version);
    assert.ok((await command("e2e_get_settings")).theme);

    const before = await state();
    const replies = [];
    for (const [removed, args] of probes) {
      const reply = await invoke(removed, args);
      replies.push({ command: removed, ...reply });
    }
    // Time for anything an answered command started to show.
    await browser.pause(2_000);
    const after = await state();
    const answered = replies.filter((reply) => reply.ok);
    const unchanged = JSON.stringify(after) === JSON.stringify(before);
    checks.push({
      name,
      replies,
      unchanged,
      passed: answered.length === 0 && unchanged,
    });
    assert.deepEqual(answered, [], "a removed command answered");
    assert.deepEqual(after, before);
  }

  const clip = () => `${clips.baseUrl}/clip.mp4?removed=1`;

  it("refuses the commands that are gone", async () => {
    await refusesAll("gone", [
      ["get_formats", { url: clip() }],
      ["get_video_info", { url: clip(), playlistMode: null }],
      ["show_notification", { options: { title: "ROSI", body: "removed" } }],
      ["is_packaged", {}],
      ["is_flatpak", {}],
      ["get_app_platform", {}],
    ]);
  });

  it("refuses the old names of the E2E adapters", async () => {
    const { theme } = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    await refusesAll("renamed", [
      ["get_settings", {}],
      [
        "save_settings",
        { settings: { theme: theme === "dark" ? "light" : "dark" } },
      ],
      ["download_video", { options: { url: clip(), outputPath: DOWNLOADS } }],
      ["add_to_queue", { urls: [link("removed-add")], options: null }],
      ["resolve_download_options", { options: { url: clip() } }],
      ["detect_gpu", {}],
    ]);
  });
});
