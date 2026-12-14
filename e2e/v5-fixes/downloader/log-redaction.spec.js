import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import assert from "node:assert/strict";
import { browser } from "@wdio/globals";
import { api, waitForAppReady } from "../../helpers/app-bridge.js";

// Acceptance for downloader N5: a failed exit must not write raw source URLs
// into `<data dir>/logs/rosi.log`, and the renderer must redact every http(s)
// URL at the console display boundary. yt-dlp names the full URL in its ERROR
// line for a page with no media, so the marker would reach both surfaces
// without redaction. The activity row keeps the canonical replay URL (the app
// drops the fragment) so replaying it starts another attempt, not the text.
function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `${name} must be set by e2e/v5-fixes/downloader/run.mjs; run the runner, not this spec alone`,
    );
  }
  return value;
}
const directory = requiredEnv("ROSI_V5_FIX_ARTIFACTS");
const downloads = requiredEnv("ROSI_E2E_DOWNLOADS");
const dataDir = requiredEnv("ROSI_E2E_DATA_DIR");
const logPath = path.join(dataDir, "logs", "rosi.log");
const marker = `rosi_log_marker_${crypto.randomUUID()}`;
const fragmentMarker = `rosi_log_fragment_${crypto.randomUUID()}`;
const apostropheMarker = `rosi_log_apostrophe_${crypto.randomUUID()}`;
const apostropheFragmentMarker = `rosi_log_apostrophe_fragment_${crypto.randomUUID()}`;
const report = { suite: "log-redaction", checks: [] };
const writeReport = () =>
  fs.writeFileSync(
    path.join(directory, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
const record = (name, details) => {
  report.checks.push({ name, ...details });
  writeReport();
};

const readLog = () =>
  fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
const logLines = () => readLog().split("\n");
const apostropheForm = (line) =>
  line.includes("o'brien.html")
    ? "raw-apostrophe"
    : line.includes("o%27brien.html")
      ? "percent-encoded"
      : "other";
const consoleText = () =>
  browser.execute(() => document.getElementById("output")?.textContent ?? "");

async function check(name, body) {
  try {
    const details = await body();
    record(name, { invariantPassed: true, ...details });
  } catch (error) {
    record(name, {
      invariantPassed: false,
      reason: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

async function activityFor(url) {
  const response = await api("getDownloadActivity");
  return (response?.data?.entries ?? []).filter(
    (entry) => entry.url === url && entry.completedAt,
  );
}

async function waitForFailed(url, count, message) {
  let entries = [];
  await browser.waitUntil(
    async () => {
      entries = await activityFor(url);
      return entries.length >= count;
    },
    { timeout: 120_000, interval: 250, timeoutMsg: message },
  );
  return entries;
}

function startFixtureServer() {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const pathname = decodeURIComponent(url.pathname);
    if (pathname === "/empty.html" || pathname === "/o'brien.html") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(
        "<!doctype html><html><head><title>ROSI Empty Page</title></head><body>no media here</body></html>",
      );
      return;
    }
    response.writeHead(404).end("not found");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(done);
          }),
      });
    });
  });
}

describe("V5 fix N5: failed-exit log redaction", () => {
  let server;
  let url;
  let canonicalUrl;
  let apostropheUrl;

  before(async () => {
    server = await startFixtureServer();
    url = `${server.baseUrl}/empty.html?${marker}#${fragmentMarker}`;
    // Activity normalizes the request URL and drops the fragment before it
    // stores the replayable URL; the download itself still receives `url`.
    canonicalUrl = `${server.baseUrl}/empty.html?${marker}`;
    // The reported leak shape: a valid apostrophe sits before the query, so a
    // tokenizer that stops at `'` leaves the token and fragment raw.
    apostropheUrl = `${server.baseUrl}/o'brien.html?${apostropheMarker}#${apostropheFragmentMarker}`;
    await waitForAppReady();
    // Capture the raw backend progress stream to prove redaction happens at
    // the renderer, not before the request is stored or replayed.
    await browser.execute(() => {
      window.__logRedactionProgress = [];
      window.__logRedactionUnsubscribe = window.__ROSI_E2E__.api.onProgress(
        (message) => window.__logRedactionProgress.push(message),
      );
    });
    // Tauri resolves event registration asynchronously.
    await browser.pause(100);
  });

  after(async () => {
    await browser.execute(() => {
      window.__logRedactionUnsubscribe?.();
      delete window.__logRedactionUnsubscribe;
      delete window.__logRedactionProgress;
    });
    await server?.close();
  });

  it("redacts the source URL in the failure log while keeping the request usable", async () => {
    await check("failure log redacts the source URL", async () => {
      const started = await api("downloadVideo", {
        url,
        outputPath: downloads,
        convertEnabled: false,
        hookBrowser: false,
        gpuAcceleration: false,
      });
      assert.equal(started.ok, true, JSON.stringify(started));
      assert.equal(started.data?.started, true);
      const entries = await waitForFailed(
        canonicalUrl,
        1,
        "the failing download was not recorded",
      );
      assert.equal(entries[0].outcome, "failed", JSON.stringify(entries[0]));
      assert.equal(
        entries[0].url,
        canonicalUrl,
        "activity lost the request URL",
      );

      // The failure log is written before the completion is routed, so it is
      // already on disk. Wait until the exit line appears to rule out reading
      // too early, then check the marker never entered the file.
      await browser.waitUntil(
        () => readLog().includes("yt-dlp exited with code"),
        {
          timeout: 30_000,
          interval: 100,
          timeoutMsg: "the failed exit was not logged",
        },
      );
      const log = readLog();
      assert.ok(!log.includes(marker), "the failure log kept the query marker");
      assert.ok(
        !log.includes(fragmentMarker),
        "the failure log kept the fragment marker",
      );
      const exitLine = log
        .split("\n")
        .find((line) => line.includes("yt-dlp exited with code"));
      assert.ok(exitLine, "the exit log line is missing");
      assert.match(
        exitLine,
        /yt-dlp exited with code 1:/,
        "the exit log line lost its code",
      );
      assert.ok(
        exitLine.includes("Unsupported URL"),
        "the exit log line lost its non-URL tail text",
      );
      assert.ok(
        exitLine.includes("empty.html"),
        "the exit log line dropped the URL instead of redacting it",
      );
      assert.ok(
        exitLine.includes("?<redacted>#<redacted>"),
        "the exit log line did not mark both query and fragment",
      );
      return { exitLine, queryMarkerAbsent: true, fragmentMarkerAbsent: true };
    });

    await check(
      "console redacts the source URL at the render boundary",
      async () => {
        let text = "";
        let progressHasMarkers = false;
        await browser.waitUntil(
          async () => {
            const observed = await browser.execute(
              (tokens) => ({
                progressHasMarkers: (window.__logRedactionProgress ?? []).some(
                  (message) =>
                    message.includes("[yt-dlp stderr]") &&
                    tokens.every((token) => message.includes(token)),
                ),
                console: document.getElementById("output")?.textContent ?? "",
              }),
              [marker, fragmentMarker],
            );
            text = observed.console;
            progressHasMarkers = observed.progressHasMarkers;
            return (
              text.includes("[yt-dlp stderr]") &&
              text.includes("empty.html") &&
              progressHasMarkers
            );
          },
          {
            timeout: 30_000,
            interval: 100,
            timeoutMsg: "the console never showed the stderr URL",
          },
        );
        assert.ok(
          progressHasMarkers,
          "the backend progress lost the raw markers before rendering",
        );
        assert.ok(
          !text.includes(marker),
          "the console kept the query marker instead of redacting it",
        );
        assert.ok(
          !text.includes(fragmentMarker),
          "the console kept the fragment marker instead of redacting it",
        );
        assert.ok(
          text.includes("?<redacted>#<redacted>"),
          "the console did not mark both query and fragment",
        );
        assert.ok(
          text.includes("empty.html"),
          "the console lost the URL host and path",
        );
        assert.ok(
          !text.includes("?<redacted>?<redacted>") &&
            !text.includes("#<redacted>#<redacted>") &&
            !text.includes("?<redacted>#<redacted>#<redacted>"),
          "the console duplicated an existing redaction marker",
        );
        return {
          markerInConsole: false,
          markersInProgress: true,
          redactedConsole: true,
        };
      },
    );

    await check(
      "console is idempotent and replaces malformed URLs with a fixed marker",
      async () => {
        const probe = await browser.execute(() => {
          const output = document.createElement("pre");
          document.body.append(output);
          const lines = [
            "malformed http://user:secret@[bad/path?token=blueberry",
            "raw https://example.com/watch?token=blueberry#part",
            "query https://example.com/watch?<redacted>, tail",
            "fragment https://example.com/watch#<redacted>.",
            "both https://example.com/watch?<redacted>#<redacted>",
            "many https://one.example/a?<redacted>, https://two.example/b#<redacted>",
            "path https://example.org/O'Brien?token=blueberry&next=1",
            "credentials https://O'Brien:pa'ss@example.org/watch?token=blueberry",
            "query apostrophe https://example.org/watch?q=O'Brien&token=blueberry",
            "fragment apostrophe https://example.org/watch#O'Brien-blueberry",
            "quoted 'https://example.org/O'Brien?token=blueberry' tail",
            "punctuated https://example.org/O'Brien?<redacted>'.",
            "malformed apostrophe http://O'Brien:secret@[bad/path?token=blueberry",
            "quoted malformed 'http://O'Brien:secret@[bad/path?token=blueberry'",
            "links https://one.example/O'Brien?<redacted>, https://two.example/it's#<redacted>",
            "adjacent https://one.example/O'Brien'https://two.example/it's?token=blueberry",
            "quoted marker 'https://example.org/O'Brien?<redacted>#<redacted>'",
          ];
          window.__ROSI_E2E__.modules.ui.appendConsoleOutput(
            output,
            lines.join("\n"),
          );
          const rendered = (output.textContent ?? "")
            .split("\n")
            .filter(Boolean);
          output.remove();
          return rendered;
        });
        assert.deepEqual(probe, [
          "malformed <redacted-url>",
          "raw https://example.com/watch?<redacted>#<redacted>",
          "query https://example.com/watch?<redacted>, tail",
          "fragment https://example.com/watch#<redacted>.",
          "both https://example.com/watch?<redacted>#<redacted>",
          "many https://one.example/a?<redacted>, https://two.example/b#<redacted>",
          "path https://example.org/O'Brien?<redacted>",
          "credentials https://example.org/watch?<redacted>",
          "query apostrophe https://example.org/watch?<redacted>",
          "fragment apostrophe https://example.org/watch#<redacted>",
          "quoted 'https://example.org/O'Brien?<redacted>' tail",
          "punctuated https://example.org/O'Brien?<redacted>'.",
          "malformed apostrophe <redacted-url>",
          "quoted malformed '<redacted-url>'",
          "links https://one.example/O'Brien?<redacted>, https://two.example/it's#<redacted>",
          "adjacent https://one.example/O'Brien'https://two.example/it's?<redacted>",
          "quoted marker 'https://example.org/O'Brien?<redacted>#<redacted>'",
        ]);
        return { idempotenceProbe: probe };
      },
    );

    await check(
      "replay keeps the stored URL and stays out of the log",
      async () => {
        const entries = await activityFor(canonicalUrl);
        assert.equal(entries.length, 1, "the first attempt is missing");
        assert.equal(
          entries[0].url,
          canonicalUrl,
          "activity lost the source URL",
        );
        assert.equal(
          entries[0].request?.url,
          canonicalUrl,
          "the stored request lost its replay URL",
        );

        const replayed = await api("downloadVideo", {
          url: entries[0].url,
          outputPath: downloads,
          convertEnabled: false,
          hookBrowser: false,
          gpuAcceleration: false,
        });
        assert.equal(replayed.ok, true, JSON.stringify(replayed));
        assert.equal(replayed.data?.started, true);
        const afterReplay = await waitForFailed(
          canonicalUrl,
          2,
          "the replayed download was not recorded",
        );
        assert.deepEqual(
          [...new Set(afterReplay.map((entry) => entry.outcome))],
          ["failed"],
          JSON.stringify(afterReplay),
        );
        assert.ok(
          afterReplay.every((entry) => entry.url === canonicalUrl),
          "the replayed completion lost the source URL",
        );
        const log = readLog();
        assert.ok(
          !log.includes(marker) && !log.includes(fragmentMarker),
          "the replay wrote a raw marker to the log",
        );
        const replayConsole = await consoleText();
        assert.ok(
          !replayConsole.includes(marker) &&
            !replayConsole.includes(fragmentMarker),
          "the replay put a raw marker back in the console",
        );
        assert.ok(
          !replayConsole.includes("?<redacted>?<redacted>") &&
            !replayConsole.includes("#<redacted>#<redacted>"),
          "the replay duplicated a redaction marker",
        );
        return {
          attempts: afterReplay.length,
          markersInLog: log.includes(marker) || log.includes(fragmentMarker),
        };
      },
    );

    await check(
      "apostrophes in URLs stay inside the redacted token",
      async () => {
        const started = await api("downloadVideo", {
          url: apostropheUrl,
          outputPath: downloads,
          convertEnabled: false,
          hookBrowser: false,
          gpuAcceleration: false,
        });
        assert.equal(started.ok, true, JSON.stringify(started));
        assert.equal(started.data?.started, true);

        let entries = [];
        await browser.waitUntil(
          async () => {
            const response = await api("getDownloadActivity");
            entries = (response?.data?.entries ?? []).filter(
              (entry) =>
                entry.url?.includes(apostropheMarker) && entry.completedAt,
            );
            return entries.length >= 1;
          },
          {
            timeout: 120_000,
            interval: 250,
            timeoutMsg: "the apostrophe download was not recorded",
          },
        );
        assert.equal(entries[0].outcome, "failed", JSON.stringify(entries[0]));
        // Queue/Activity keep the full replayable link; only display text is
        // redacted. The fragment is dropped by normalization, as before.
        assert.ok(
          entries[0].url.includes(apostropheMarker),
          "activity lost the stored query",
        );
        assert.ok(
          !entries[0].url.includes(apostropheFragmentMarker),
          "activity kept the fragment",
        );
        assert.ok(
          entries[0].request?.url?.includes(apostropheMarker),
          "the stored request lost its replay URL",
        );

        await browser.waitUntil(
          () =>
            logLines().some(
              (line) =>
                line.includes("yt-dlp exited with code") &&
                line.includes("brien.html"),
            ),
          {
            timeout: 30_000,
            interval: 100,
            timeoutMsg: "the apostrophe failure was not logged",
          },
        );
        const log = readLog();
        assert.ok(
          !log.includes(apostropheMarker),
          "the log kept the apostrophe query marker",
        );
        assert.ok(
          !log.includes(apostropheFragmentMarker),
          "the log kept the apostrophe fragment marker",
        );
        const exitLine = logLines().find(
          (line) =>
            line.includes("yt-dlp exited with code") &&
            line.includes("brien.html"),
        );
        assert.ok(exitLine, "the apostrophe exit log line is missing");
        assert.ok(
          exitLine.includes("?<redacted>#<redacted>"),
          "the exit log line did not mark both query and fragment",
        );
        const pathForm = apostropheForm(exitLine);
        assert.notEqual(
          pathForm,
          "other",
          "the exit log line did not show the apostrophe path",
        );

        let consoleLine = "";
        await browser.waitUntil(
          async () => {
            const observed = await browser.execute(
              (tokens) => ({
                progressHasMarkers: (window.__logRedactionProgress ?? []).some(
                  (message) =>
                    message.includes("[yt-dlp stderr]") &&
                    message.includes("brien.html") &&
                    tokens.every((token) => message.includes(token)),
                ),
                console: document.getElementById("output")?.textContent ?? "",
              }),
              [apostropheMarker, apostropheFragmentMarker],
            );
            consoleLine =
              observed.console
                .split("\n")
                .find(
                  (line) =>
                    line.includes("[yt-dlp stderr]") &&
                    line.includes("brien.html"),
                ) ?? "";
            return observed.progressHasMarkers && consoleLine !== "";
          },
          {
            timeout: 30_000,
            interval: 100,
            timeoutMsg: "the console never showed the apostrophe stderr URL",
          },
        );
        assert.ok(
          !consoleLine.includes(apostropheMarker),
          "the console kept the apostrophe query marker",
        );
        assert.ok(
          !consoleLine.includes(apostropheFragmentMarker),
          "the console kept the apostrophe fragment marker",
        );
        assert.ok(
          consoleLine.includes("?<redacted>#<redacted>"),
          "the console did not mark both query and fragment",
        );
        assert.ok(
          !consoleLine.includes("?<redacted>?<redacted>") &&
            !consoleLine.includes("#<redacted>#<redacted>"),
          "the console duplicated an apostrophe marker",
        );
        const consoleForm = apostropheForm(consoleLine);
        assert.notEqual(
          consoleForm,
          "other",
          "the console did not show the apostrophe path",
        );
        return {
          attempts: entries.length,
          consoleForm,
          pathForm,
          storedFragment: false,
          storedQuery: true,
        };
      },
    );
  });
});
