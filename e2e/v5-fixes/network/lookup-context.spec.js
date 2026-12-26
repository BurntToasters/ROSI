// `look_up_formats` and `look_up_video`, driven through the real commands.
// Failure inventory: lookup-context.failure-modes.md. Run by network/run.mjs.
// A lookup that reaches yt-dlp records its arguments to ROSI_E2E_YTDLP_ARGS_LOG
// and stops there, so it never succeeds. Previews that must succeed, and so can
// be cached, come from e2e-metadata-fixture.json instead.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import { api, waitForAppReady } from "../../helpers/app-bridge.js";

const resultsDirectory = process.env.ROSI_V5_NETWORK_RESULTS_DIR;
const captureLog = process.env.ROSI_E2E_YTDLP_ARGS_LOG;
const dataDir = process.env.ROSI_E2E_DATA_DIR;
const settingsPath = path.join(dataDir, "settings.json");
const saveSeam = path.join(dataDir, "e2e-settings-save.json");
const fixturePath = path.join(dataDir, "e2e-metadata-fixture.json");
const clockPath = path.join(dataDir, "e2e-preview-cache-clock.json");
const logPath = path.join(dataDir, "logs", "rosi.log");
const observations = [];

const PROXY = "http://proxy.example.invalid:8080";
const PRESET = {
  id: "lookup-preset",
  name: "Lookup preset",
  profile: "audio",
};
const PRESET_MESSAGE =
  "Could not resolve the selected preset settings. Please try again.";
const PRIVACY =
  /Your saved cookie or proxy settings changed\. Review them before retrying\./;
const MiB = 1024 * 1024;

// `.invalid` passes the syntactic URL check and never resolves.
const captureUrl = (name) => `https://rosi-e2e.invalid/watch?v=${name}`;
const fixtureUrl = (name) => `${captureUrl(name)}&rosi-e2e-metadata-fixture=1`;
const setFixture = (title) =>
  fs.writeFileSync(fixturePath, JSON.stringify({ title }));
const readStored = () => JSON.parse(fs.readFileSync(settingsPath, "utf8"));
const patch = (values) => ({ type: "patch", patch: values });
const armSave = (answer) => fs.writeFileSync(saveSeam, JSON.stringify(answer));
const advanceClock = (advanceMs) =>
  fs.writeFileSync(clockPath, JSON.stringify({ advanceMs }));

// Records one check and fails the spec when its invariant does not hold.
function check(name, details) {
  const { invariantPassed, ...rest } = details;
  observations.push({
    name,
    ...rest,
    invariantPassed: invariantPassed === true,
  });
  if (resultsDirectory) {
    fs.mkdirSync(resultsDirectory, { recursive: true });
    fs.writeFileSync(
      path.join(resultsDirectory, "lookup-context.observations.json"),
      `${JSON.stringify(observations, null, 2)}\n`,
    );
  }
  assert.equal(invariantPassed, true, `${name}: ${JSON.stringify(rest)}`);
}

const clearCaptures = () => fs.rmSync(captureLog, { force: true });

function readCaptures() {
  if (!fs.existsSync(captureLog)) return [];
  return fs
    .readFileSync(captureLog, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const capturedUrls = () => readCaptures().map((entry) => entry.args.at(-1));
const cookieBrowsers = () =>
  readCaptures().map((entry) => {
    const flag = entry.args.indexOf("--cookies-from-browser");
    return flag === -1 ? null : entry.args[flag + 1];
  });

// The one settings client this spec edits through, numbering its own edits.
let client;

async function openClient() {
  const snapshot = await api("openSettings");
  client = {
    id: snapshot.clientId,
    seq: 0,
    epoch: snapshot.privacyEpoch,
  };
}

const ticket = (seq = client.seq, epoch = client.epoch) => ({
  clientId: client.id,
  seq,
  privacyEpoch: epoch,
});

/** Sends one edit and returns its reply, keeping the client's epoch current. */
async function send(values) {
  const reply = await api(
    "updateSettings",
    client.id,
    ++client.seq,
    patch(values),
  );
  if (reply.ok) client.epoch = reply.data.snapshot.privacyEpoch;
  return reply;
}

async function save(values) {
  const reply = await send(values);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.deepEqual(reply.data.rejected, []);
}

const video = (url, cache = "prefer", extra = {}) =>
  api("lookUpVideo", { url, ticket: ticket(), cache, ...extra });
const formats = (url, extra = {}) =>
  api("lookUpFormats", { url, ticket: ticket(), ...extra });

/** Starts an API call without waiting for it; `settle(key)` collects it. */
async function start(key, method, ...args) {
  await browser.execute(
    (name, call, params) => {
      window.__lookups ??= {};
      window.__lookups[name] = window.__ROSI_E2E__.api[call](...params).then(
        (value) => value ?? null,
        (error) => ({ ok: false, error: { message: String(error) } }),
      );
    },
    key,
    method,
    args,
  );
}

// The reply crosses as text: WebDriver reads a returned object with an `error`
// key as its own failure.
const settle = async (key) =>
  JSON.parse(
    await browser.executeAsync((name, done) => {
      window.__lookups[name].then((value) => done(JSON.stringify(value)));
    }, key),
  );

/** Starts a slow edit and returns once it is pending, its ticket in hand. */
async function startSlowSave(values, delayMs) {
  armSave({ delayMs });
  await start("edit", "updateSettings", client.id, ++client.seq, patch(values));
  await browser.waitUntil(() => !fs.existsSync(saveSeam), {
    timeout: 5_000,
    interval: 50,
    timeoutMsg: "the armed settings save never started",
  });
  return ticket();
}

async function finishSlowSave() {
  const reply = await settle("edit");
  assert.equal(reply?.ok, true, JSON.stringify(reply));
  client.epoch = reply.data.snapshot.privacyEpoch;
}

const reached = (reply) =>
  reply.ok === false && /E2E capture recorded/.test(reply.error?.message ?? "");
const cancelled = (reply, message) =>
  reply.ok === false &&
  reply.error.code === "NOT_AVAILABLE" &&
  reply.error.message === message;
const refused = (reply, reason, message, code) =>
  reply.ok === false &&
  reply.error.details === reason &&
  message.test(reply.error.message) &&
  (code === undefined || reply.error.code === code);

/** A preview reply in one word: miss, hit, stored or the error. */
function outcome(reply) {
  if (!reply.ok) return `error: ${reply.error.message}`;
  if (reply.data === null || reply.data === undefined) return "miss";
  const { cached, info } = reply.data;
  return `${cached ? "hit" : "stored"}: ${info.title}`;
}

const lookUp = async (url, cache) => outcome(await video(url, cache));

// Big previews stay in the page: only what the check needs comes back.
const lookUpSize = (url, cache) =>
  browser.executeAsync(
    (request, done) => {
      window.__ROSI_E2E__.api.lookUpVideo(request).then(
        (reply) => {
          if (!reply.ok) return done(`error: ${reply.error.message}`);
          if (!reply.data) return done("miss");
          const { cached, info } = reply.data;
          done(`${cached ? "hit" : "stored"}: ${info.title.length}`);
        },
        (error) => done(`error: ${String(error)}`),
      );
    },
    { url, ticket: ticket(), cache },
  );

const same = (actual, expected) =>
  JSON.stringify(actual) === JSON.stringify(expected);

describe("V5 lookup context", () => {
  before(async () => {
    assert.ok(captureLog, "ROSI_E2E_YTDLP_ARGS_LOG is not set");
    await waitForAppReady();
    await openClient();
    await save({
      hookBrowser: false,
      browserChoice: "firefox",
      upstreamProxy: "",
      downloadPresets: [PRESET],
    });
  });

  afterEach(() => {
    fs.rmSync(saveSeam, { force: true });
    fs.rmSync(clockPath, { force: true });
  });

  after(async () => {
    await save({
      hookBrowser: false,
      upstreamProxy: "",
      downloadPresets: [],
    });
  });

  it("sends no cookie argument once the ticket's edit turns cookies off", async () => {
    await save({ hookBrowser: true });
    clearCaptures();
    const before = [
      await formats(captureUrl("on")),
      await video(captureUrl("on")),
    ];
    const withCookies = cookieBrowsers();

    const pending = await startSlowSave({ hookBrowser: false }, 2_500);
    clearCaptures();
    const started = Date.now();
    await start("formats", "lookUpFormats", {
      url: captureUrl("off"),
      ticket: pending,
    });
    await start("video", "lookUpVideo", {
      url: captureUrl("off"),
      ticket: pending,
      cache: "prefer",
    });
    const storedAtStart = readStored().hookBrowser;
    const after = [await settle("formats"), await settle("video")];
    const waitedMs = Date.now() - started;
    await finishSlowSave();
    const withoutCookies = cookieBrowsers();

    check("cookies-off-edit-reaches-lookups", {
      withCookies,
      withoutCookies,
      storedAtStart,
      waitedMs,
      invariantPassed:
        before.every(reached) &&
        after.every(reached) &&
        same(withCookies, ["firefox", "firefox"]) &&
        storedAtStart === true &&
        waitedMs >= 1_000 &&
        same(withoutCookies, [null, null]),
    });
  });

  it("picks the playlist mode the URL rule picks", async () => {
    const paths = [
      "/PlayList",
      "/playlist/abc",
      "/watch?v=a&list=PL1",
      "/playlists",
      "/watch?v=a",
      "/watch?LIST=x",
    ];
    const results = [];
    for (const suffix of paths) {
      const url = `https://rosi-e2e.invalid${suffix}`;
      const parsed = new URL(url);
      // A list parameter or a playlist path, as resolve_playlist_mode reads it.
      const playlist =
        parsed.searchParams.has("list") ||
        /\/playlist(?:\/|$)/i.test(parsed.pathname);
      clearCaptures();
      const reply = await video(url);
      const args = readCaptures()[0]?.args ?? [];
      results.push({
        suffix,
        playlist,
        ok:
          reached(reply) &&
          args.includes("--yes-playlist") === playlist &&
          args.includes("--no-playlist") === !playlist,
      });
    }
    setFixture("mode");
    const all = await video(
      "https://rosi-e2e.invalid/PLAYLIST?rosi-e2e-metadata-fixture=1",
    );
    const current = await video(fixtureUrl("mode"));
    check("playlist-mode-follows-url", {
      results,
      returned: [all.data?.playlistMode, current.data?.playlistMode],
      invariantPassed:
        results.every((entry) => entry.ok) &&
        all.data?.playlistMode === "all" &&
        current.data?.playlistMode === "current",
    });
  });

  it("refuses the lookup that follows a refused proxy edit", async () => {
    const epoch = client.epoch;
    const edit = await send({ upstreamProxy: "not a proxy" });
    const click = ticket(client.seq, epoch);
    clearCaptures();
    const replies = [
      await api("lookUpFormats", { url: captureUrl("proxy"), ticket: click }),
      await api("lookUpVideo", {
        url: captureUrl("proxy"),
        ticket: click,
        cache: "prefer",
      }),
      await api("lookUpVideo", {
        url: captureUrl("proxy"),
        ticket: click,
        cache: "only",
      }),
    ];
    const captured = readCaptures().length;
    // Seen and accepted: the next click carries the new epoch.
    const next = await video(captureUrl("proxy"));
    check("refused-proxy-edit-blocks-lookup", {
      replies,
      captured,
      epochs: [epoch, client.epoch],
      invariantPassed:
        edit.ok === true &&
        client.epoch > epoch &&
        replies.every((reply) =>
          refused(reply, "settings", PRIVACY, "VALIDATION_ERROR"),
        ) &&
        captured === 0 &&
        reached(next),
    });
  });

  it("refuses a lookup whose edit did not reach the disk", async () => {
    // A value that differs, or nothing is written and nothing can fail.
    const theme = readStored().theme === "dark" ? "light" : "dark";
    armSave({ fail: true });
    const edit = await send({ theme });
    clearCaptures();
    const failed = [
      await formats(captureUrl("unsaved")),
      await video(captureUrl("unsaved")),
    ];
    const stranger = await api("lookUpVideo", {
      url: captureUrl("unsaved"),
      ticket: { ...ticket(), clientId: client.id + 100 },
      cache: "prefer",
    });
    const captured = readCaptures().length;
    await save({ theme });
    const retried = await video(captureUrl("unsaved"));
    check("unsaved-edit-blocks-lookup", {
      failed,
      stranger,
      captured,
      invariantPassed:
        edit.ok === false &&
        failed.every((reply) =>
          refused(reply, "settings", /could not be saved/),
        ) &&
        refused(stranger, "settings", /earlier window/) &&
        captured === 0 &&
        reached(retried),
    });
  });

  it("refuses a preset that does not exist", async () => {
    setFixture("preset");
    const url = fixtureUrl("preset");
    const plain = await lookUp(url, "prefer");
    const kept = outcome(await video(url, "only", { presetId: PRESET.id }));
    clearCaptures();
    const gone = { presetId: "gone" };
    const replies = [
      await video(url, "only", gone),
      await video(url, "prefer", gone),
      await formats(captureUrl("preset"), gone),
      await formats(captureUrl("preset"), { presetId: 5 }),
    ];
    const captured = readCaptures().length;
    const saved = await formats(captureUrl("preset"), {
      presetId: PRESET.id,
    });
    check("missing-preset-is-refused", {
      plain,
      kept,
      replies,
      captured,
      invariantPassed:
        plain === "stored: preset" &&
        kept === "hit: preset" &&
        replies.every(
          (reply) =>
            refused(reply, "preset", /./, "VALIDATION_ERROR") &&
            reply.error.message === PRESET_MESSAGE,
        ) &&
        captured === 0 &&
        reached(saved),
    });
  });

  it("cancels a lookup that is still waiting for its settings", async () => {
    const pending = await startSlowSave({ theme: "light" }, 3_000);
    clearCaptures();
    await start("formats", "lookUpFormats", {
      url: captureUrl("cancel"),
      ticket: pending,
    });
    await start("video", "lookUpVideo", {
      url: captureUrl("cancel"),
      ticket: pending,
      cache: "prefer",
    });
    await browser.pause(400);
    await api("cancelFormats");
    await api("cancelVideoInfo");
    const replies = [await settle("formats"), await settle("video")];
    await finishSlowSave();
    const captured = readCaptures().length;
    check("cancel-during-barrier-wait", {
      replies,
      captured,
      invariantPassed:
        cancelled(replies[0], "Format fetch cancelled.") &&
        cancelled(replies[1], "Video info request cancelled.") &&
        captured === 0,
    });
  });

  it("lets a newer lookup replace an older one", async () => {
    // Its edits are all on disk, so a lookup with it does not wait.
    const applied = ticket();
    const pending = await startSlowSave({ theme: "dark" }, 3_000);
    clearCaptures();
    const lookup = (name) => ({
      url: captureUrl(name),
      ticket: pending,
      cache: "prefer",
    });
    await start("first", "lookUpVideo", lookup("first"));
    await browser.pause(300);
    const prompt = await api("lookUpVideo", {
      url: captureUrl("prompt"),
      ticket: applied,
      cache: "prefer",
    });
    await start("second", "lookUpVideo", lookup("second"));
    await browser.pause(300);
    await start("third", "lookUpVideo", lookup("third"));
    await start("listing", "lookUpFormats", {
      url: captureUrl("listing-first"),
      ticket: pending,
    });
    await browser.pause(300);
    await start("relisting", "lookUpFormats", {
      url: captureUrl("listing-second"),
      ticket: pending,
    });
    const first = await settle("first");
    const second = await settle("second");
    const third = await settle("third");
    const listing = await settle("listing");
    const relisting = await settle("relisting");
    await finishSlowSave();
    const captured = capturedUrls().sort();
    check("newer-lookup-replaces-older", {
      first,
      second,
      listing,
      captured,
      invariantPassed:
        cancelled(first, "Video info request cancelled.") &&
        cancelled(second, "Video info request cancelled.") &&
        cancelled(listing, "Format fetch cancelled.") &&
        [prompt, third, relisting].every(reached) &&
        same(
          captured,
          ["listing-second", "prompt", "third"].map(captureUrl).sort(),
        ),
    });
  });

  it("targets lookup cancellations even when the commands arrive out of order", async () => {
    const stale = client.id;
    await openClient();
    const pending = await startSlowSave({ theme: "dark" }, 3000);
    clearCaptures();
    // Deliver commands in the order a delayed worker would see them.
    const results = await browser.executeAsync(
      (ticket, oldClient, done) => {
        const invoke = (name, args) => window.__TAURI__.core.invoke(name, args);
        const checkSlot = async (slot) => {
          const video = slot === "video";
          const cancel = (lookupSeq, clientId = ticket.clientId) =>
            invoke(video ? "cancel_video_info" : "cancel_formats", {
              clientId,
              lookupSeq,
            });
          const start = (lookupSeq) =>
            invoke("look_up_" + slot, {
              ticket,
              lookupSeq,
              url: "https://rosi-e2e.invalid/watch?v=" + slot + lookupSeq,
              ...(video ? { cache: "prefer" } : {}),
            });
          await cancel(1);
          const early = await start(1);
          const latest = start(3);
          await new Promise((resolve) => setTimeout(resolve, 200));
          await cancel(2);
          await cancel(3, oldClient);
          const late = await start(2);
          return [early, late, await latest];
        };
        Promise.all(["video", "formats"].map(checkSlot)).then(
          (value) => done(JSON.stringify(value)),
          (error) => done(JSON.stringify(String(error))),
        );
      },
      pending,
      stale,
    );
    await finishSlowSave();
    await openClient();
    const replies = JSON.parse(results);
    const captured = capturedUrls().sort();
    check("cancel-out-of-order", {
      replies,
      captured,
      invariantPassed:
        Array.isArray(replies) &&
        replies.every(([early, late, latest], index) => {
          const message = index
            ? "Format fetch cancelled."
            : "Video info request cancelled.";
          return (
            cancelled(early, message) &&
            cancelled(late, message) &&
            reached(latest)
          );
        }) &&
        same(captured, ["formats3", "video3"].map(captureUrl)),
    });
  });

  it("answers a cache-only read without touching the running lookup", async () => {
    const applied = ticket();
    const pending = await startSlowSave({ theme: "light" }, 2_500);
    clearCaptures();
    await start("running", "lookUpVideo", {
      url: captureUrl("running"),
      ticket: pending,
      cache: "prefer",
    });
    await browser.pause(300);
    const reads = [];
    for (const name of ["running", "elsewhere"]) {
      reads.push(
        outcome(
          await api("lookUpVideo", {
            url: captureUrl(name),
            ticket: applied,
            cache: "only",
          }),
        ),
      );
    }
    const capturedByReads = readCaptures().length;
    const running = await settle("running");
    await finishSlowSave();
    const captured = capturedUrls();
    check("cache-only-is-passive", {
      reads,
      capturedByReads,
      running,
      captured,
      invariantPassed:
        same(reads, ["miss", "miss"]) &&
        capturedByReads === 0 &&
        reached(running) &&
        same(captured, [captureUrl("running")]),
    });
  });

  it("reuses a stored preview until a refresh", async () => {
    const url = fixtureUrl("reuse");
    setFixture("first");
    const seen = [await lookUp(url, "only"), await lookUp(url, "prefer")];
    setFixture("second");
    for (const cache of ["prefer", "only", "refresh", "only"]) {
      seen.push(await lookUp(url, cache));
    }
    check("cache-reuse-and-refresh", {
      seen,
      invariantPassed: same(seen, [
        "miss",
        "stored: first",
        "hit: first",
        "hit: first",
        "stored: second",
        "hit: second",
      ]),
    });
  });

  it("keeps previews apart by cookie choice and proxy", async () => {
    const url = fixtureUrl("keyed");
    setFixture("plain");
    // Windows offers Firefox alone, so there the "other" browser is the same.
    const windows = process.platform === "win32";
    const other = windows ? "firefox" : "chrome";
    const seen = { stored: await lookUp(url, "prefer") };
    await save({ browserChoice: other });
    seen.browserWhileOff = await lookUp(url, "only");
    await save({ hookBrowser: true, browserChoice: "firefox" });
    seen.cookiesOn = await lookUp(url, "only");
    setFixture("private");
    seen.storedWithCookies = await lookUp(url, "prefer");
    await save({ browserChoice: other });
    seen.otherBrowser = await lookUp(url, "only");
    await save({ hookBrowser: false });
    seen.cookiesOffAgain = await lookUp(url, "only");
    setFixture("new anonymous answer");
    seen.refetched = await lookUp(url, "prefer");
    await save({ upstreamProxy: PROXY });
    await save({ upstreamProxy: "" });
    seen.proxyRemoved = await lookUp(url, "only");
    await save({ browserChoice: "firefox" });
    check("cache-keyed-by-cookies-and-proxy", {
      seen,
      invariantPassed: same(seen, {
        stored: "stored: plain",
        browserWhileOff: "hit: plain",
        cookiesOn: "miss",
        storedWithCookies: "stored: private",
        otherBrowser: windows ? "hit: private" : "miss",
        cookiesOffAgain: "miss",
        refetched: "stored: new anonymous answer",
        proxyRemoved: "miss",
      }),
    });
  });

  it("drops stored previews when the privacy epoch rises", async () => {
    const url = fixtureUrl("epoch");
    setFixture("epoch");
    const stored = await lookUp(url, "prefer");
    const click = ticket();
    // Refused, so the cookie and proxy values themselves stay the same.
    const edit = await send({ upstreamProxy: "not a proxy" });
    const afterRise = await lookUp(url, "only");
    const stale = await api("lookUpVideo", {
      url,
      ticket: click,
      cache: "only",
    });
    check("privacy-epoch-clears-cache", {
      stored,
      afterRise,
      stale,
      invariantPassed:
        edit.ok === true &&
        stored === "stored: epoch" &&
        afterRise === "miss" &&
        refused(stale, "settings", PRIVACY),
    });
  });

  it("stores no failed lookup", async () => {
    const url = fixtureUrl("failed");
    fs.writeFileSync(fixturePath, "not json");
    const seen = [await lookUp(url, "prefer"), await lookUp(url, "only")];
    setFixture("repaired");
    seen.push(await lookUp(url, "prefer"));
    const unfinished = await video(captureUrl("failed"));
    const after = await lookUp(captureUrl("failed"), "only");
    check("failed-lookup-is-not-cached", {
      seen,
      after,
      invariantPassed:
        same(seen, [
          "error: Could not parse video information.",
          "miss",
          "stored: repaired",
        ]) &&
        reached(unfinished) &&
        after === "miss",
    });
  });

  it("forgets a preview after ten minutes", async () => {
    const url = fixtureUrl("expiry");
    setFixture("aging");
    const seen = [await lookUp(url, "prefer")];
    advanceClock(590_000);
    seen.push(await lookUp(url, "only"));
    advanceClock(600_000);
    seen.push(await lookUp(url, "only"));
    fs.rmSync(clockPath, { force: true });
    seen.push(await lookUp(url, "only"));
    check("cache-expires-after-ten-minutes", {
      seen,
      invariantPassed: same(seen, [
        "stored: aging",
        "hit: aging",
        "miss",
        "miss",
      ]),
    });
  });

  it("holds twenty previews and evicts the oldest", async () => {
    setFixture("counted");
    for (let index = 1; index <= 21; index += 1) {
      const stored = await lookUp(fixtureUrl(`count-${index}`), "prefer");
      assert.equal(stored, "stored: counted", `entry ${index}`);
    }
    const seen = [];
    for (const index of [1, 2, 21]) {
      seen.push(await lookUp(fixtureUrl(`count-${index}`), "only"));
    }
    check("cache-holds-twenty-entries", {
      seen,
      invariantPassed: same(seen, ["miss", "hit: counted", "hit: counted"]),
    });
  });

  it("holds at most 16 MiB of strings", async () => {
    setFixture("x".repeat(6 * MiB));
    const stored = [];
    for (const index of [1, 2, 3]) {
      stored.push(await lookUpSize(fixtureUrl(`bytes-${index}`), "prefer"));
    }
    const kept = [];
    for (const index of [1, 2, 3]) {
      kept.push(await lookUpSize(fixtureUrl(`bytes-${index}`), "only"));
    }
    setFixture("x".repeat(17 * MiB));
    const oversize = [
      await lookUpSize(fixtureUrl("oversize"), "prefer"),
      await lookUpSize(fixtureUrl("oversize"), "only"),
    ];
    const survivors = [
      await lookUpSize(fixtureUrl("bytes-2"), "only"),
      await lookUpSize(fixtureUrl("bytes-3"), "only"),
    ];
    const six = `hit: ${6 * MiB}`;
    check("cache-bounded-by-bytes", {
      stored,
      kept,
      oversize,
      survivors,
      invariantPassed:
        stored.every((entry) => entry === `stored: ${6 * MiB}`) &&
        same(kept, ["miss", six, six]) &&
        same(oversize, [`stored: ${17 * MiB}`, "miss"]) &&
        same(survivors, [six, six]),
    });
  });

  it("refuses every lookup on a damaged settings file", async () => {
    const url = fixtureUrl("damaged");
    setFixture("intact");
    const stored = await lookUp(url, "prefer");
    const original = fs.readFileSync(settingsPath, "utf8");
    clearCaptures();
    let replies;
    try {
      fs.writeFileSync(settingsPath, '{"settingsVersion":');
      replies = [
        await video(url, "only"),
        await video(url, "prefer"),
        await formats(captureUrl("damaged")),
      ];
    } finally {
      fs.writeFileSync(settingsPath, original);
    }
    const captured = readCaptures().length;
    const repaired = await lookUp(url, "only");
    check("damaged-settings-block-lookup", {
      stored,
      replies,
      captured,
      repaired,
      invariantPassed:
        stored === "stored: intact" &&
        replies.every((reply) => refused(reply, "settings", /damaged/)) &&
        captured === 0 &&
        repaired === "hit: intact",
    });
  });

  it("refuses every lookup on a newer ROSI's settings file", async () => {
    const original = fs.readFileSync(settingsPath, "utf8");
    clearCaptures();
    let replies;
    try {
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({ ...JSON.parse(original), settingsVersion: 999 }),
      );
      replies = [
        await video(fixtureUrl("damaged"), "only"),
        await formats(captureUrl("newer")),
      ];
    } finally {
      fs.writeFileSync(settingsPath, original);
    }
    const captured = readCaptures().length;
    check("newer-settings-block-lookup", {
      replies,
      captured,
      invariantPassed:
        replies.every((reply) =>
          refused(reply, "settings", /newer ROSI version/, "NEWER_VERSION"),
        ) && captured === 0,
    });
  });

  it("never exposes proxy credentials", async () => {
    const secret = "s3cret-lookup-password";
    const proxy = `http://user:${secret}@proxy.example.invalid:8080`;
    const original = fs.readFileSync(settingsPath, "utf8");
    clearCaptures();
    const replies = [];
    try {
      // Refused as an edit, then planted by hand.
      const epoch = client.epoch;
      await send({ upstreamProxy: proxy });
      replies.push(
        await api("lookUpFormats", {
          url: captureUrl("secret"),
          ticket: ticket(client.seq, epoch),
        }),
      );
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({ ...JSON.parse(original), upstreamProxy: proxy }),
      );
      replies.push(
        await formats(captureUrl("secret")),
        await video(captureUrl("secret")),
        await video(fixtureUrl("secret"), "only"),
      );
    } finally {
      fs.writeFileSync(settingsPath, original);
    }
    const leaks = {
      replies: JSON.stringify(replies).includes(secret),
      arguments: JSON.stringify(readCaptures()).includes(secret),
      log: fs.readFileSync(logPath, "utf8").includes(secret),
    };
    check("proxy-credentials-stay-private", {
      leaks,
      invariantPassed:
        replies.length === 4 &&
        same(Object.values(leaks), [false, false, false]),
    });
  });

  it("starts nothing for malformed arguments", async () => {
    clearCaptures();
    const url = captureUrl("malformed");
    const joined = [url, captureUrl("another")].join(" ");
    const replies = [
      await video(url, "sometimes"),
      await video("file:///etc/hosts"),
      await formats("file:///etc/hosts"),
      await formats(joined),
      await video(joined),
      await video(url, "prefer", { ticket: "latest" }),
      await formats(url, { ticket: { clientId: "one" } }),
    ];
    const codes = replies.map((reply) => reply.error?.code);
    const captured = readCaptures().length;
    check("malformed-arguments-start-nothing", {
      codes,
      captured,
      invariantPassed:
        same(codes, [
          "VALIDATION_ERROR",
          "INVALID_URL",
          "INVALID_URL",
          "INVALID_URL",
          "INVALID_URL",
          "VALIDATION_ERROR",
          "VALIDATION_ERROR",
        ]) && captured === 0,
    });
  });
});
