// A collection link that nothing marks as a playlist: preview, refusal and the
// recovery offered by the page, a queue row and Activity.
// Failure inventory: failure-modes.md, "Collections".
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import {
  api,
  clickById,
  reloadRenderer,
  setControl,
} from "../../helpers/ui.js";
import {
  deterministicBytes,
  startMediaServer,
} from "../../helpers/media-server.js";
import {
  DATA_DIR,
  activity,
  baseline,
  clearAll,
  fields,
  folder,
  openClient,
  ready,
  rows,
  submit,
  waitForRow,
  writeEvidence,
} from "./support.js";

const REFUSED = /^This link opens a playlist\./;
const wait = (predicate, timeoutMsg, timeout = 60_000) =>
  browser.waitUntil(predicate, { timeout, interval: 100, timeoutMsg });
const scopeShown = () =>
  browser.execute(
    () =>
      document.getElementById("playlistScope").getBoundingClientRect().height >
      0,
  );
const choose = (value) =>
  browser.execute((mode) => {
    document
      .querySelector(`input[name="playlist-scope"][value="${mode}"]`)
      .click();
  }, value);
const buttons = (selector) =>
  browser.execute(
    (wanted) =>
      [...(document.querySelector(wanted)?.querySelectorAll("button") ?? [])]
        .filter((button) => button.getClientRects().length > 0)
        .map((button) => button.getAttribute("aria-label")),
    selector,
  );
const press = (selector) =>
  browser.execute((wanted) => document.querySelector(wanted).click(), selector);

describe("V5 collections without a playlist address", () => {
  const checks = [];
  const one = deterministicBytes(64 * 1024, "scope:one");
  const two = deterministicBytes(64 * 1024, "scope:two");
  const routes = { "/one.mp4": { body: one }, "/two.mp4": { body: two } };
  let server;
  let client;

  const published = (entry) =>
    (entry.outputPaths ?? []).map((file) => fs.readFileSync(file));
  const holds = (entry, ...bodies) => {
    const files = published(entry);
    assert.equal(files.length, bodies.length, JSON.stringify(entry));
    for (const body of bodies)
      assert.ok(files.some((bytes) => bytes.equals(body)));
  };
  const finished = async (url, outcome) => {
    let entry;
    await wait(async () => {
      entry = (await activity()).find((item) => item.url === url);
      return Boolean(entry);
    }, `no result for ${url}`);
    assert.equal(entry.outcome, outcome, JSON.stringify(entry));
    return entry;
  };
  const fetched = () =>
    server.requests.filter((request) => /^\/(one|two)\.mp4$/.test(request.path))
      .length;
  /** Types a link as a user does. The page owns the settings client. */
  const type = async (url) => {
    await reloadRenderer();
    await setControl("url", url, { input: true });
  };

  before(async () => {
    await ready();
    server = await startMediaServer(routes);
    const feed = (...names) => ({
      body: Buffer.from(
        `<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title>${names
          .map(
            (name) =>
              `<item><title>${name}</title><link>${server.baseUrl}/${name}</link></item>`,
          )
          .join("")}</channel></rss>`,
      ),
      contentType: "application/rss+xml",
    });
    routes["/dead-entry.xml"] = feed("one.mp4", "gone.mp4", "two.mp4");
    routes["/healthy.xml"] = feed("one.mp4", "two.mp4");
    routes["/second.xml"] = feed("two.mp4", "one.mp4");
    client = await openClient();
  });

  beforeEach(async () => {
    await clearAll();
    client = await openClient();
    await baseline(client);
    server.requests.length = 0;
  });

  afterEach(function () {
    checks.push({
      name: this.currentTest.title,
      passed: this.currentTest.state === "passed",
    });
  });

  after(async () => {
    writeEvidence("submit", "playlist-scope-report.json", checks);
    await setControl("url", "", { input: true });
    await clearAll();
    client = await openClient();
    await baseline(client);
    await server?.close();
  });

  it("previews a feed with a dead entry and downloads the entries that work", async () => {
    const url = `${server.baseUrl}/dead-entry.xml`;
    await type(url);
    await wait(scopeShown, "the playlist choice never appeared");
    assert.equal(fetched(), 0, JSON.stringify(server.requests));
    await choose("all");
    await clickById("downloadBtn");
    const entry = await finished(url, "failed");
    assert.equal(entry.request.playlist.mode, "all");
    assert.equal(entry.partialPlaylist, true, JSON.stringify(entry));
    holds(entry, one, two);
  });

  it("previews a single video without a playlist choice", async () => {
    await type(`${server.baseUrl}/one.mp4`);
    await wait(
      () =>
        browser.execute(() =>
          document.getElementById("previewBtn").textContent.includes("Refresh"),
        ),
      "the preview did not finish",
    );
    assert.equal(await scopeShown(), false);
  });

  it("offers the playlist choice when only the download reached the feed", async () => {
    const url = `${server.baseUrl}/late.xml`;
    for (const recovered of [false, true]) {
      delete routes["/late.xml"];
      await clearAll();
      await type(url);
      await wait(
        () =>
          browser.execute(() =>
            document.body.innerText.includes("Retry Preview"),
          ),
        "the preview did not fail",
      );
      assert.equal(await scopeShown(), false);
      routes["/late.xml"] = routes["/healthy.xml"];
      if (recovered)
        fs.writeFileSync(path.join(DATA_DIR, "e2e-lose-completion"), "");
      await clickById("downloadBtn");
      assert.match((await finished(url, "failed")).error, REFUSED);
      await wait(scopeShown, `no choice after the refusal (${recovered})`);
      await choose("range");
      await setControl("playlistRangeStart", "2", { input: true });
      await setControl("playlistRangeEnd", "2", { input: true });
      await api("clearDownloadActivity");
      await clickById("downloadBtn");
      holds(await finished(url, "success"), two);
    }
  });

  it("does not add the choice to another link", async () => {
    routes["/late.xml"] = undefined;
    const url = `${server.baseUrl}/late.xml`;
    await type(url);
    await wait(
      () =>
        browser.execute(() =>
          document.body.innerText.includes("Retry Preview"),
        ),
      "the preview did not fail",
    );
    routes["/late.xml"] = routes["/healthy.xml"];
    await clickById("downloadBtn");
    await setControl("url", `${server.baseUrl}/one.mp4`, { input: true });
    await finished(url, "failed");
    await browser.pause(500);
    assert.equal(await scopeShown(), false);
  });

  it("downloads a refused queue row as an entire playlist", async () => {
    const destination = folder("collections");
    await client.save({ downloadFolder: destination });
    const urls = ["healthy.xml", "second.xml"].map(
      (name) => `${server.baseUrl}/${name}`,
    );
    const missing = `${server.baseUrl}/gone.mp4`;
    const reply = await submit(client, fields([...urls, missing].join("\n")), {
      action: "queue",
    });
    assert.equal(reply.added, 3, JSON.stringify(reply));
    await api("startQueue", client.ticket());
    for (const url of [...urls, missing]) await waitForRow(url, "failed");
    // yt-dlp may ask what the first entry is before it refuses, but saves nothing.
    assert.deepEqual(fs.readdirSync(destination), []);
    const stored = await rows();
    const row = (url) => stored.find((item) => item.url === url);
    for (const url of urls) {
      assert.match(row(url).error, REFUSED);
      assert.equal(row(url).request.playlist.mode, "current");
    }
    // The offer comes from the saved row, so it is there after a reload.
    await reloadRenderer();
    client = await openClient();
    const labels = async (url) => buttons(`[data-queue-id="${row(url).id}"]`);
    for (const url of urls) {
      const offered = (await labels(url)).join("|");
      assert.match(offered, /Download the entire playlist/);
      assert.doesNotMatch(offered, /Retry/);
    }
    const other = (await labels(missing)).join("|");
    assert.match(other, /Retry/);
    assert.doesNotMatch(other, /entire playlist/);

    const refused = await api(
      "retryQueueItem",
      row(missing).id,
      undefined,
      true,
    );
    assert.equal(refused.ok, false, JSON.stringify(refused));

    // A later settings change must not reach the stored request.
    await client.save({ downloadFolder: folder("elsewhere") });
    await press(`[data-queue-id="${row(urls[0]).id}"] .queue-item-playlist`);
    await waitForRow(urls[0], "pending");
    await api("clearDownloadActivity");
    await api("startQueue", client.ticket());
    await waitForRow(urls[0], "completed");
    const entry = await finished(urls[0], "success");
    holds(entry, one, two);
    assert.deepEqual(entry.request, {
      ...row(urls[0]).request,
      playlist: { mode: "all" },
    });
    for (const file of entry.outputPaths)
      assert.equal(
        fs.realpathSync(path.dirname(file)),
        fs.realpathSync(destination),
      );
  });

  it("downloads a refused Activity record as an entire playlist", async () => {
    const url = `${server.baseUrl}/healthy.xml`;
    await submit(client, fields(url));
    const refused = await finished(url, "failed");
    assert.match(refused.error, REFUSED);
    await reloadRenderer();
    await browser.execute(() =>
      document.querySelector('[data-dock-tab="activity"]')?.click(),
    );
    const record = `[data-activity-id="${refused.id}"]`;
    const offered = await browser.execute(
      (selector) =>
        [...document.querySelectorAll(`${selector} button`)].map((button) =>
          button.getAttribute("aria-label"),
        ),
      record,
    );
    assert.match(offered.join("|"), /Download the entire playlist/);
    assert.doesNotMatch(offered.join("|"), / again/);
    await press(`${record} [data-activity-action="playlist"]`);
    let entry;
    await wait(async () => {
      entry = (await activity()).find((item) => item.id !== refused.id);
      return Boolean(entry);
    }, "the replay did not finish");
    assert.equal(entry.outcome, "success", JSON.stringify(entry));
    holds(entry, one, two);
  });
});
