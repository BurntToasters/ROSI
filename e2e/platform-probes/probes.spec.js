import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { browser } from "@wdio/globals";
import { api, waitFor, waitForAppReady } from "../helpers/ui.js";

const directory = process.env.ROSI_AUDIT_DIRECTORY;
const downloads = process.env.ROSI_AUDIT_DOWNLOADS;
const media = process.env.ROSI_AUDIT_MEDIA;
const observations = [];
const securityOnly = process.env.ROSI_AUDIT_SECURITY_ONLY === "1";
const uiOnly = process.env.ROSI_AUDIT_UI_ONLY === "1";
const terminationOnly = process.env.ROSI_AUDIT_TERMINATION_ONLY === "1";
const hash = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
// The app's cancel path escalates to a kill; survivors after this long are a
// defect. Waits for "no process left" end early and never run longer.
const TERMINATION_GRACE_MS = 6500;
function record(name, details) {
  observations.push({ name, ...details });
  fs.writeFileSync(
    path.join(directory, "observations.json"),
    `${JSON.stringify(observations, null, 2)}\n`,
  );
}
async function activity(url, oldId) {
  let found;
  await browser.waitUntil(
    async () => {
      const response = await api("getDownloadActivity");
      found = response.data.entries.find(
        (item) => item.url === url && item.id !== oldId,
      );
      return Boolean(found);
    },
    { timeout: 60_000, interval: 100, timeoutMsg: `No completion for ${url}` },
  );
  return found;
}
async function download(url, overrides = {}, oldId) {
  const response = await api("downloadVideo", {
    url,
    outputPath: downloads,
    convertEnabled: false,
    hookBrowser: false,
    gpuAcceleration: false,
    ...overrides,
  });
  assert.equal(response.ok, true, JSON.stringify(response));
  return activity(url, oldId);
}
/** Wait for a Node-side condition; false on timeout so the caller records it. */
async function settles(check, timeout, message) {
  try {
    await browser.waitUntil(check, {
      timeout,
      interval: 100,
      timeoutMsg: message,
    });
    return true;
  } catch {
    return false;
  }
}
// A start admitted before the cancel can still spawn yt-dlp after the first
// empty listing, and nothing marks the last possible spawn. So "none left"
// means the listing stays empty this long. Returns every process seen in it.
const ABSENCE_HOLD_MS = 2_000;
async function processesDuringHold(list) {
  const seen = new Map();
  const end = Date.now() + ABSENCE_HOLD_MS;
  do {
    for (const entry of list()) seen.set(entry.pid, entry);
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < end);
  return [...seen.values()];
}
/** Wait until the renderer has no settings save queued or in flight. */
function waitForSettingsSavesIdle(message) {
  return waitFor(
    () => window.__ROSI_E2E__.modules.settings.settingsSaveState() !== "saving",
    message,
    15_000,
  );
}
/** Wait until no CSS transition is running, so computed styles are final. */
function waitForTransitionsDone(message) {
  return waitFor(
    () =>
      !document
        .getAnimations()
        .some(
          (animation) =>
            animation instanceof CSSTransition &&
            animation.playState === "running",
        ),
    message,
    10_000,
  );
}
function files() {
  return fs
    .readdirSync(downloads)
    .filter((name) => !name.startsWith(".rosi-"))
    .map((name) => ({
      name,
      sha256: hash(fs.readFileSync(path.join(downloads, name))),
    }));
}
function processes(marker) {
  const result = spawnSync("ps", ["-Ao", "pid=,command="], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout
    .split("\n")
    .filter(
      (line) =>
        line.includes("rosi-yt-dlp") &&
        line.includes(marker) &&
        line.includes(`${media}/`),
    )
    .map((line) => ({
      pid: Number(line.trim().split(/\s+/)[0]),
      command: line.trim(),
    }));
}

// Rendered UI invariants. Each is computed from the samples the diagnostics
// collect, so the observation carries its own verdict (see failure-modes.md,
// items 15-21).
const UI_THEMES = ["dark", "light", "purple"];
const UI_GEOMETRY = [
  "main-content",
  "download-section",
  "download-card",
  "dock",
];
/** Splits a computed box-shadow list into layers with their colour alpha. */
function shadowLayers(value) {
  if (value === "none") return [];
  const layers = [];
  let depth = 0;
  let current = "";
  for (const char of value) {
    if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    if (char === "," && depth === 0) {
      layers.push(current);
      current = "";
    } else current += char;
  }
  layers.push(current);
  return layers.map((text) => {
    const color = text.match(/rgba?\([^)]*\)|transparent/)?.[0] ?? "";
    const channels = color.match(/[\d.]+/g)?.map(Number) ?? [];
    const alpha =
      color === "transparent" ? 0 : channels.length === 4 ? channels[3] : 1;
    const lengths = [...text.matchAll(/(-?\d*\.?\d+)px/g)].map((match) =>
      Number(match[1]),
    );
    return {
      layer: text.trim(),
      alpha,
      visible: alpha > 0 && lengths.some((length) => length !== 0),
    };
  });
}
/** Sub-results for one sample. Focus is not gated: see failure-modes.md, item 21. */
function sampleInvariants(sample) {
  const flat = sample.flat === "true";
  const geometry = sample.geometry;
  // The recorded element is the id or the full class list, so match a token.
  const named = (node, name) => node.element.split(/\s+/).includes(name);
  const mainContent = geometry.find((node) => named(node, "main-content"));
  const visibleLayers = shadowLayers(sample.downloadShadow).filter(
    (layer) => layer.visible,
  ).length;
  return {
    theme: sample.theme,
    flat,
    geometryPresent: UI_GEOMETRY.every((name) =>
      geometry.some((node) => named(node, name)),
    ),
    geometryVisible: geometry.every(
      (node) =>
        node.display !== "none" &&
        node.visibility === "visible" &&
        Number(node.opacity) > 0 &&
        node.width > 0 &&
        node.height > 0,
    ),
    geometryWithinViewport: geometry.every(
      (node) =>
        node.x >= 0 &&
        node.y >= 0 &&
        node.x + node.width <= sample.innerWidth &&
        node.y + node.height <= sample.innerHeight,
    ),
    mainContentWithinViewport:
      mainContent !== undefined &&
      mainContent.y + mainContent.height <= sample.innerHeight,
    downloadEnabled: sample.downloadDisabled === false,
    downloadVisibleShadowLayers: visibleLayers,
    ...(flat
      ? { flatShadowAbsent: visibleLayers === 0 }
      : { raisedShadowPresent: visibleLayers > 0 }),
  };
}
/** Aggregate verdict over every sample plus the Activity focus state. */
function renderedUiInvariants(samples, focus) {
  const results = samples.map(sampleInvariants);
  const keys = results.map(
    (result) => `${result.theme}/${result.flat ? "flat" : "raised"}`,
  );
  const expectedKeys = UI_THEMES.flatMap((theme) => [
    `${theme}/raised`,
    `${theme}/flat`,
  ]);
  const every = (name) => results.every((result) => result[name] === true);
  const invariants = {
    sampleCoverage:
      keys.length === expectedKeys.length &&
      expectedKeys.every((key) => keys.includes(key)),
    geometryPresent: every("geometryPresent"),
    geometryVisible: every("geometryVisible"),
    geometryWithinViewport: every("geometryWithinViewport"),
    mainContentWithinViewport: every("mainContentWithinViewport"),
    downloadEnabled: every("downloadEnabled"),
    flatShadowAbsent: results
      .filter((result) => result.flat)
      .every((result) => result.flatShadowAbsent === true),
    raisedShadowPresent: results
      .filter((result) => !result.flat)
      .every((result) => result.raisedShadowPresent === true),
    activityFocusVisible:
      focus.buttonFocused === true && Number(focus.opacity) > 0,
  };
  return {
    invariants,
    sampleResults: results,
    invariantPassed: Object.values(invariants).every((value) => value === true),
  };
}

(securityOnly || uiOnly || terminationOnly ? describe.skip : describe)(
  "V5 beta 2 adversarial native audit",
  () => {
    before(waitForAppReady);

    it("records a stale settings response erasing a later UI choice", async () => {
      const initial = await api("getSettings");
      await browser.execute(() => {
        const original = window.__ROSI_E2E__.api.updateSettings;
        window.auditOriginalSave = original;
        window.auditSaveCalls = [];
        let held = false;
        window.__ROSI_E2E__.api.updateSettings = async (
          clientId,
          seq,
          change,
        ) => {
          window.auditSaveCalls.push(JSON.parse(JSON.stringify(change.patch)));
          const response = await original(clientId, seq, change);
          if (!held) {
            held = true;
            window.auditSaveHeld = true;
            await new Promise((resolve) => {
              window.auditReleaseSave = resolve;
            });
          }
          return response;
        };
        const toggle = document.getElementById("notificationsToggle");
        toggle.checked = !toggle.checked;
        toggle.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await browser.waitUntil(
        () => browser.execute(() => Boolean(window.auditSaveHeld)),
        { timeout: 10_000 },
      );
      const desired = initial.theme === "dark" ? "light" : "dark";
      await browser.execute((theme) => {
        const control = document.getElementById("themeSelect");
        control.value = theme;
        control.dispatchEvent(new Event("change", { bubbles: true }));
        window.auditReleaseSave();
      }, desired);
      await browser.waitUntil(
        () => browser.execute(() => window.auditSaveCalls.length >= 2),
        { timeout: 10_000 },
      );
      await waitForSettingsSavesIdle("settings saves never settled");
      const saved = await api("getSettings");
      const state = await browser.execute(() => ({
        calls: window.auditSaveCalls,
        visibleTheme: document.getElementById("themeSelect").value,
      }));
      await browser.saveScreenshot(path.join(directory, "settings-race.png"));
      record("settings-response-race", {
        initialTheme: initial.theme,
        desiredTheme: desired,
        persistedTheme: saved.theme,
        visibleTheme: state.visibleTheme,
        saveThemes: state.calls.map((value) => value.theme),
        invariantPassed: saved.theme === desired,
      });
      await browser.execute(() => {
        window.__ROSI_E2E__.api.updateSettings = window.auditOriginalSave;
      });
    });

    it("records whether failed conversion preserves an existing target", async () => {
      const url = `${media}/broken.mp4`;
      const original = await download(url);
      assert.equal(original.outcome, "success", original.statusMessage);
      const target = original.outputPath.replace(/\.mp4$/, ".m4a");
      const sentinel = Buffer.from(
        "Existing user file: must survive a failed conversion.\n",
      );
      fs.writeFileSync(target, sentinel);
      const completed = await download(
        url,
        { convertEnabled: true, convertFormat: "m4a", keepOriginal: true },
        original.id,
      );
      const exists = fs.existsSync(target);
      record("conversion-target-preservation", {
        outcome: completed.outcome,
        target: path.basename(target),
        beforeSha256: hash(sentinel),
        afterSha256: exists ? hash(fs.readFileSync(target)) : null,
        targetExists: exists,
        invariantPassed: exists && fs.readFileSync(target).equals(sentinel),
      });
      await browser.saveScreenshot(
        path.join(directory, "conversion-failure.png"),
      );
    });

    it("records VP8 to MP4 conversion without GPU acceleration", async () => {
      const url = `${media}/vp8.webm`;
      const original = await download(url, { profile: "compatible" });
      assert.equal(original.outcome, "success", original.statusMessage);
      record("compatible-profile-output", {
        profile: original.profile,
        outcome: original.outcome,
        filename: original.filename,
        // The fixture offers only WebM; Compatible prefers MP4 when available
        // and otherwise keeps the best available format.
        sourceFormats: ["webm"],
        invariantPassed: original.filename.endsWith(".webm"),
      });
      const completion = await download(
        url,
        {
          convertEnabled: true,
          convertFormat: "mp4",
          keepOriginal: true,
        },
        original.id,
      );
      const console = await browser.execute(
        () => document.getElementById("output")?.textContent ?? "",
      );
      record("vp8-cpu-conversion", {
        outcome: completion.outcome,
        message: completion.statusMessage,
        invariantPassed: completion.outcome === "success",
        codecError: console
          .split("\n")
          .filter((line) => /codec|header|Invalid argument/i.test(line))
          .slice(-8),
      });
    });

    it("records conversion output for every playlist entry", async () => {
      const completion = await download(`${media}/list.html`, {
        playlist: { mode: "all" },
        convertEnabled: true,
        convertFormat: "m4a",
        keepOriginal: false,
      });
      const output = files();
      const converted = output.filter((file) =>
        /\[list-[12]\]\.m4a$/.test(file.name),
      );
      const unconverted = output.filter((file) =>
        /\[list-[12]\]\.mp4$/.test(file.name),
      );
      record("playlist-conversion", {
        outcome: completion.outcome,
        reportedOutput: completion.filename,
        files: output,
        convertedCount: converted.length,
        unconvertedCount: unconverted.length,
        invariantPassed: converted.length === 2 && unconverted.length === 0,
      });
    });

    it("records isolated rendered controls and Activity focus", async () => {
      const samples = [];
      for (const theme of ["dark", "light", "purple"]) {
        for (const flat of [false, true]) {
          await browser.execute(
            (name, enabled) => {
              document.documentElement.dataset.theme = name;
              document.documentElement.dataset.flatUi = String(enabled);
              document.getElementById("downloadBtn").disabled = true;
            },
            theme,
            flat,
          );
          await waitForTransitionsDone("control transitions never finished");
          samples.push(
            await browser.execute(() => {
              const button = document.getElementById("downloadBtn");
              const root = getComputedStyle(document.documentElement);
              const style = getComputedStyle(button);
              return {
                theme: document.documentElement.dataset.theme,
                flat: document.documentElement.dataset.flatUi,
                addShadow: getComputedStyle(
                  document.getElementById("addToQueueBtn"),
                ).boxShadow,
                rootNeutralShadow: root.getPropertyValue(
                  "--button-neutral-shadow",
                ),
                color: style.color,
                background: style.backgroundColor,
                backgroundImage: style.backgroundImage,
                opacity: style.opacity,
              };
            }),
          );
        }
      }
      await browser.execute(() => {
        document.documentElement.dataset.flatUi = "false";
        window.__ROSI_E2E__.modules.dock.selectTab("activity");
        document
          .querySelector("#history-list .history-item-actions button")
          .focus();
      });
      await waitForTransitionsDone("activity focus transitions never finished");
      const focus = await browser.execute(() => {
        const button = document.querySelector(
          "#history-list .history-item-actions button",
        );
        const row = button.closest(".history-item");
        return {
          activeElement: document.activeElement?.outerHTML.slice(0, 500),
          buttonFocused: document.activeElement === button,
          focusWithin: row.matches(":focus-within"),
          opacity: getComputedStyle(button).opacity,
          sidebarOpen: document
            .getElementById("sidebar")
            .classList.contains("open"),
          inertAncestors: [...document.querySelectorAll("[inert]")].map(
            (node) => node.id,
          ),
        };
      });
      record("isolated-control-styles", {
        samples,
        focus,
        invariantPassed:
          samples
            .filter((value) => value.flat === "true")
            .every((value) => value.addShadow === "none") &&
          focus.opacity === "1",
      });
      await browser.saveScreenshot(
        path.join(directory, "isolated-controls.png"),
      );
    });

    it("records cancellation after concurrent native manual starts", async () => {
      const marker = "audit-race=1";
      const outcomes = await browser.executeAsync(
        (baseUrl, output, done) => {
          Promise.all(
            Array.from({ length: 10 }, (_, index) =>
              window.__ROSI_E2E__.api.downloadVideo({
                url: `${baseUrl}/slow.mp4?audit-race=1&n=${index}`,
                outputPath: output,
                convertEnabled: false,
              }),
            ),
          ).then(
            (results) => done(JSON.stringify(results)),
            (error) => done(JSON.stringify({ error: String(error) })),
          );
        },
        media,
        downloads,
      );
      await browser.waitUntil(() => processes(marker).length > 0, {
        timeout: 15_000,
        interval: 100,
        timeoutMsg: "no yt-dlp process appeared for the concurrent starts",
      });
      const before = processes(marker);
      await api("cancelDownload");
      await settles(
        () => processes(marker).length === 0,
        TERMINATION_GRACE_MS,
        "yt-dlp processes survived the cancel",
      );
      const after = await processesDuringHold(() => processes(marker));
      record("concurrent-start-cancel", {
        starts: JSON.parse(outcomes),
        processesBefore: before,
        processesAfter: after,
        invariantPassed: after.length === 0,
      });
      for (const child of after) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try {
            process.kill(child.pid, "SIGKILL");
          } catch {}
        }
      }
    });

    it("records cancellation after concurrent native preview requests", async () => {
      const marker = "audit-preview=1";
      await browser.execute((baseUrl) => {
        window.auditPreviewResults = [];
        for (let index = 0; index < 10; index += 1) {
          window.__ROSI_E2E__.api
            .lookUpVideo({
              url: `${baseUrl}/slow.html?audit-preview=1&n=${index}`,
              ticket: window.__ROSI_E2E__.modules.settings.settingsTicket(),
              cache: "refresh",
            })
            .then(
              (result) => window.auditPreviewResults.push(result),
              (error) =>
                window.auditPreviewResults.push({ error: String(error) }),
            );
        }
      }, media);
      await browser.waitUntil(() => processes(marker).length > 0, {
        timeout: 15_000,
        interval: 100,
        timeoutMsg: "no yt-dlp process appeared for the preview requests",
      });
      const before = processes(marker);
      await api("cancelVideoInfo");
      await settles(
        () => processes(marker).length === 0,
        TERMINATION_GRACE_MS,
        "yt-dlp preview processes survived the cancel",
      );
      // Every preview request settles once cancelled; a request still pending
      // could spawn after the hold.
      await browser.waitUntil(
        () => browser.execute(() => window.auditPreviewResults.length === 10),
        {
          timeout: TERMINATION_GRACE_MS,
          interval: 100,
          timeoutMsg: "not every preview request settled after the cancel",
        },
      );
      const after = await processesDuringHold(() => processes(marker));
      record("concurrent-preview-cancel", {
        processesBefore: before,
        processesAfter: after,
        invariantPassed: after.length === 0,
      });
      for (const child of after) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try {
            process.kill(child.pid, "SIGKILL");
          } catch {}
        }
      }
    });
  },
);

(terminationOnly ? describe : describe.skip)(
  "V5 beta 2 process tree escalation",
  () => {
    before(waitForAppReady);

    it("records a surviving descendant after the parent exits on cancellation", async () => {
      const helper = process.env.ROSI_AUDIT_TERMINATION_HELPER;
      const ready = process.env.ROSI_AUDIT_TERMINATION_READY;
      const response = await api("downloadVideo", {
        url: `${media}/a.mp4`,
        outputPath: downloads,
        ffmpegPath: helper,
        convertEnabled: true,
        convertFormat: "m4a",
      });
      assert.equal(response.ok, true, JSON.stringify(response));
      await browser.waitUntil(() => fs.existsSync(ready), { timeout: 30_000 });
      const child = JSON.parse(fs.readFileSync(ready, "utf8"));
      try {
        await api("cancelDownload");
        await settles(
          () => {
            const alive = spawnSync(
              "ps",
              ["-p", String(child.pid), "-o", "pid=,stat=,command="],
              { encoding: "utf8" },
            );
            return (
              alive.status !== 0 ||
              !alive.stdout.includes(helper) ||
              /^\s*\d+\s+Z/.test(alive.stdout)
            );
          },
          TERMINATION_GRACE_MS,
          "descendant survived the cancel",
        );
        const listing = spawnSync(
          "ps",
          ["-p", String(child.pid), "-o", "pid=,stat=,command="],
          { encoding: "utf8" },
        );
        const descendantAlive =
          listing.status === 0 &&
          listing.stdout.includes(helper) &&
          !/^\s*\d+\s+Z/.test(listing.stdout);
        const parent = spawnSync(
          "ps",
          ["-p", String(child.parentPid), "-o", "pid=,command="],
          { encoding: "utf8" },
        );
        record("parent-exits-descendant-survives", {
          child,
          parentAlive: parent.status === 0 && parent.stdout.includes(helper),
          descendantAlive,
          descendantCommand: listing.stdout.trim(),
          invariantPassed: !descendantAlive,
        });
      } finally {
        const listing = spawnSync(
          "ps",
          ["-p", String(child.pid), "-o", "command="],
          { encoding: "utf8" },
        );
        if (listing.status === 0 && listing.stdout.includes(helper)) {
          try {
            process.kill(child.pid, "SIGKILL");
          } catch {}
        }
        await settles(
          () => {
            const left = spawnSync(
              "ps",
              ["-p", String(child.pid), "-o", "command="],
              { encoding: "utf8" },
            );
            return left.status !== 0 || !left.stdout.includes(helper);
          },
          5_000,
          "descendant outlived SIGKILL",
        );
      }
    });
  },
);

(uiOnly ? describe : describe.skip)("V5 beta 2 rendered UI diagnostics", () => {
  before(waitForAppReady);

  it("records layout and styles through actual settings controls", async () => {
    if (process.env.ROSI_AUDIT_ACTIVATE_WINDOW) {
      const activated = spawnSync(
        process.env.ROSI_AUDIT_ACTIVATE_WINDOW,
        [process.env.ROSI_E2E_BINARY],
        { encoding: "utf8" },
      );
      assert.equal(activated.status, 0, activated.stdout + activated.stderr);
      // Focus is recorded below; a window that never takes it is evidence.
      await settles(
        () => browser.execute(() => document.hasFocus()),
        5_000,
        "window did not take focus after activation",
      );
    }
    await download(`${media}/a.mp4`);
    const samples = [];
    for (const theme of ["dark", "light", "purple"]) {
      for (const flat of [false, true]) {
        await browser.execute(
          (name, enabled, url) => {
            const select = document.getElementById("themeSelect");
            select.value = name;
            select.dispatchEvent(new Event("change", { bubbles: true }));
            const toggle = document.getElementById("flatUiToggle");
            toggle.checked = enabled;
            toggle.dispatchEvent(new Event("change", { bubbles: true }));
            // A valid URL enables the Download button. A disabled button has
            // box-shadow none by design, so the shadow check needs it enabled.
            document.getElementById("url").value = url;
            document
              .getElementById("url")
              .dispatchEvent(new Event("input", { bubbles: true }));
          },
          theme,
          flat,
          `${media}/a.mp4`,
        );
        // Not gated here: a button that stays disabled fails downloadEnabled.
        await settles(
          () =>
            browser.execute(
              () => !document.getElementById("downloadBtn").disabled,
            ),
          5_000,
          "download button stayed disabled for a valid URL",
        );
        await waitForSettingsSavesIdle("theme and flat UI saves never settled");
        await waitForTransitionsDone("theme transitions never finished");
        samples.push(
          await browser.execute(() => {
            const button = document.getElementById("downloadBtn");
            const style = getComputedStyle(button);
            const root = getComputedStyle(document.documentElement);
            const geometry = [
              ...document.querySelectorAll(
                ".main-stage, .download-section, .download-card, #dock",
              ),
            ].map((node) => {
              const css = getComputedStyle(node);
              const rect = node.getBoundingClientRect();
              return {
                element: node.id || node.className,
                x: rect.x,
                y: rect.y,
                width: rect.width,
                height: rect.height,
                display: css.display,
                visibility: css.visibility,
                opacity: css.opacity,
                transform: css.transform,
              };
            });
            return {
              theme: document.documentElement.dataset.theme,
              flat: document.documentElement.dataset.flatUi,
              accent: root.getPropertyValue("--accent"),
              rootShadow: root.getPropertyValue("--button-neutral-shadow"),
              addShadow: getComputedStyle(
                document.getElementById("addToQueueBtn"),
              ).boxShadow,
              downloadShadow: style.boxShadow,
              innerWidth: window.innerWidth,
              innerHeight: window.innerHeight,
              downloadDisabled: button.disabled,
              ariaDisabled: button.getAttribute("aria-disabled"),
              classes: button.className,
              color: style.color,
              backgroundColor: style.backgroundColor,
              backgroundImage: style.backgroundImage,
              geometry,
              documentFocused: document.hasFocus(),
            };
          }),
        );
      }
    }
    await browser.execute(() => {
      window.__ROSI_E2E__.modules.dock.selectTab("activity");
      document
        .querySelector("#history-list .history-item-actions button")
        .focus();
    });
    await waitForTransitionsDone("activity focus transitions never finished");
    const focus = await browser.execute(() => {
      const button = document.querySelector(
        "#history-list .history-item-actions button",
      );
      return {
        documentFocused: document.hasFocus(),
        buttonFocused: document.activeElement === button,
        matchesFocus: button.matches(":focus"),
        focusWithin: button.closest(".history-item").matches(":focus-within"),
        opacity: getComputedStyle(button).opacity,
      };
    });
    record("rendered-ui-diagnostics", {
      samples,
      focus,
      ...renderedUiInvariants(samples, focus),
    });
    await browser.saveScreenshot(
      path.join(directory, "actual-settings-controls.png"),
    );
  });
});

(securityOnly ? describe : describe.skip)(
  "V5 beta 2 production URL boundary",
  () => {
    before(waitForAppReady);

    it("records whether a public DNS alias reaches loopback", async () => {
      const direct = await api("downloadVideo", {
        url: `${media}/audit-private.mp4`,
        outputPath: downloads,
      });
      assert.equal(
        direct.ok,
        false,
        "The E2E loopback override must be disabled.",
      );
      const alias = media.replace("127.0.0.1", "localtest.me");
      const response = await api("downloadVideo", {
        url: `${alias}/audit-private.mp4`,
        outputPath: downloads,
        hookBrowser: false,
      });
      let completion = null;
      if (response.ok)
        completion = await activity(`${alias}/audit-private.mp4`);
      record("dns-loopback-boundary", {
        loopbackOverride: "0",
        direct,
        aliasUrl: `${alias}/audit-private.mp4`,
        response,
        completion,
        files: files(),
        invariantPassed: !response.ok,
      });
    });
  },
);
