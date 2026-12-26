import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { browser } from "@wdio/globals";
import {
  api,
  clickById,
  clickModalButton,
  releaseHeldStubs,
  reloadRenderer,
  restoreBridge,
  stubBridge,
  stubCalls,
  waitForAppReady,
} from "../../helpers/ui.js";
import {
  deterministicBytes,
  startMediaServer,
} from "../../helpers/media-server.js";

// Acceptance for the Deno installer fix: a missing package manager fails
// before any native dialog, and every failure path offers the official
// instructions. The runner (run.mjs) sets both E2E hooks to empty directories;
// this spec drives the real backend and only stubs openExternal, so nothing
// is installed and no browser opens.
function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `${name} must be set by e2e/v5-fixes/deno-installer/run.mjs; run the runner, not this spec alone`,
    );
  }
  return value;
}
const directory = requiredEnv("ROSI_V5_FIX_ARTIFACTS");
const INSTALLER_DIR = requiredEnv("ROSI_E2E_DENO_INSTALLER_DIR");
const PROBE_DIR = requiredEnv("ROSI_E2E_DENO_PROBE_DIR");
const DOWNLOADS = requiredEnv("ROSI_E2E_DOWNLOADS");

const DOCS_URL = "https://docs.deno.com/runtime/getting_started/installation/";
const OFFICIAL_SENTENCE = "Install Deno with the official instructions";
const PLATFORM_ERRORS = {
  darwin: /Homebrew was not found, so Deno cannot be installed automatically/,
  win32: /winget was not found, so Deno cannot be installed automatically/,
  linux: /unavailable on this platform/,
};
const IS_LINUX = process.platform === "linux";
const report = {
  finding: "deno-installer",
  platform: process.platform,
  checks: [],
};
const record = (name, details) => {
  report.checks.push({ name, ...details });
  fs.writeFileSync(
    path.join(directory, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
};

// Runs one scenario, records its outcome, and rethrows a failure so mocha
// also reports it.
async function scenario(name, body) {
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

// Records every external URL the app asks to open, instead of opening it.
function stubOpenExternal() {
  return browser.execute(() => {
    window.__rosiDenoInstaller = { external: [] };
    window.__ROSI_E2E__.api.openExternal = async (url) => {
      window.__rosiDenoInstaller.external.push(url);
    };
  });
}

function externalCalls() {
  return browser.execute(() => window.__rosiDenoInstaller?.external ?? []);
}

function modalView() {
  return browser.execute(() => {
    const modal = document.getElementById("app-modal");
    return {
      active: modal.classList.contains("active"),
      title: document.getElementById("modal-title").textContent.trim(),
      message: document.getElementById("modal-message").textContent,
      buttons: [...document.querySelectorAll("#modal-buttons button")].map(
        (button) => ({
          label: button.textContent.trim(),
          primary: button.classList.contains("modal-btn-primary"),
        }),
      ),
    };
  });
}

function wizardState() {
  return browser.execute(() => {
    const overlay = document.getElementById("setup-wizard");
    const steps = [...overlay.querySelectorAll(".wizard-step")];
    return {
      open: overlay.classList.contains("active"),
      step: steps.findIndex((step) => step.classList.contains("active")),
    };
  });
}

function denoView() {
  return browser.execute(() => {
    const status = document.getElementById("wizard-deno-status");
    const action = document.getElementById("wizard-deno-action");
    return {
      state: status.dataset.state ?? null,
      text: status.textContent.trim(),
      action: action.hidden ? null : action.textContent.trim(),
    };
  });
}

async function waitForDenoState(state) {
  let view = null;
  await browser.waitUntil(
    async () => {
      view = await denoView();
      return view.state === state;
    },
    {
      timeout: 15_000,
      timeoutMsg: `Deno step never reached state ${state}`,
    },
  );
  return view;
}

describe("V5 fix: Deno installer fails before any dialog and offers instructions", () => {
  before(async () => {
    await waitForAppReady();
  });

  it("reminder failure shows the backend error and the official instructions", async () => {
    await scenario("reminder-failure-offers-instructions", async () => {
      if (IS_LINUX) {
        // Skipped proves nothing; the gate needs an allowance for this check.
        return {
          skipped: true,
          invariantPassed: null,
          reason: "Linux shows only instructions; no automatic install exists",
        };
      }
      // The startup reminder opens after the Deno check; the runner enables it
      // in this profile and the probe directory is empty, so Deno is missing.
      await browser.waitUntil(
        async () => {
          const view = await modalView();
          return (
            view.active &&
            view.title === "Deno Required for Full YouTube Functionality"
          );
        },
        {
          timeout: 30_000,
          timeoutMsg: "startup Deno reminder never appeared",
        },
      );
      await stubOpenExternal();
      const offer = await modalView();
      const installButton = offer.buttons.find((b) => b.label === "Install");
      assert.ok(
        installButton,
        `reminder has no Install button: ${JSON.stringify(offer.buttons)}`,
      );

      await clickModalButton("Install");
      await browser.waitUntil(
        async () => {
          const view = await modalView();
          return view.active && view.title === "Installation Failed";
        },
        {
          timeout: 30_000,
          timeoutMsg: "Installation Failed modal never appeared",
        },
      );
      const failed = await modalView();
      const occurrences = failed.message.split(OFFICIAL_SENTENCE).length - 1;
      assert.equal(
        occurrences,
        1,
        `instruction sentence appears ${occurrences} times: ${failed.message}`,
      );
      assert.match(failed.message, PLATFORM_ERRORS[process.platform]);
      // Beta.4: the startup failure shares the retry prompt used after Finish.
      assert.deepEqual(
        failed.buttons.map((button) => button.label),
        ["Install Deno", "Open Install Instructions", "OK"],
      );
      assert.equal(failed.buttons[0].primary, true);

      await clickModalButton("Open Install Instructions");
      await browser.waitUntil(async () => (await externalCalls()).length > 0, {
        timeout: 10_000,
        timeoutMsg: "Open Install Instructions did not open a URL",
      });
      const external = await externalCalls();
      assert.deepEqual(external, [DOCS_URL]);
      return {
        title: failed.title,
        message: failed.message,
        primaryLabel: failed.buttons[0].label,
        externalUrls: external,
      };
    });
  });

  it("backend returns the missing-package-manager error without a dialog", async () => {
    await scenario("backend-missing-package-manager", async () => {
      const started = Date.now();
      const outcome = await api("installDeno");
      const elapsedMs = Date.now() - started;
      assert.equal(outcome.success, false, JSON.stringify(outcome));
      assert.equal(outcome.cancelled, undefined, "a dialog was answered");
      assert.match(outcome.error ?? "", PLATFORM_ERRORS[process.platform]);
      assert.ok(elapsedMs < 5_000, `installDeno took ${elapsedMs} ms`);
      return { elapsedMs, error: outcome.error };
    });
  });

  it("wizard failure shows the backend error and the official instructions", async () => {
    await scenario("wizard-failure-offers-instructions", async () => {
      if (IS_LINUX) {
        // Skipped proves nothing; the gate needs an allowance for this check.
        return {
          skipped: true,
          invariantPassed: null,
          reason: "Linux shows only instructions; no automatic install exists",
        };
      }
      // Skipping the reminder keeps the wizard the only Deno prompt. The
      // dismissal is saved as a settings patch, not by clicking the modal.
      const saved = await api("saveSettings", {
        denoReminderDismissed: true,
        firstLaunch: true,
      });
      assert.equal(saved.ok, true, saved.error?.message);
      await reloadRenderer();
      await browser.waitUntil(
        async () =>
          browser.execute(() =>
            document
              .getElementById("setup-wizard")
              ?.classList.contains("active"),
          ),
        { timeout: 10_000, timeoutMsg: "setup wizard did not open" },
      );
      await stubOpenExternal();
      for (let i = 0; i < 4; i += 1) await clickById("wizard-next");
      assert.equal(
        (await wizardState()).step,
        4,
        "wizard did not reach the Deno step",
      );

      const missing = await waitForDenoState("missing");
      assert.equal(missing.action, "Install Deno");
      await clickById("wizard-deno-action");
      const failed = await waitForDenoState("error");
      assert.match(failed.text, /^Automatic install failed: /);
      assert.match(failed.text, PLATFORM_ERRORS[process.platform]);
      assert.equal(failed.action, "Open Install Instructions");

      await clickById("wizard-deno-action");
      await browser.waitUntil(async () => (await externalCalls()).length > 0, {
        timeout: 10_000,
        timeoutMsg: "wizard instructions button did not open a URL",
      });
      const external = await externalCalls();
      assert.deepEqual(external, [DOCS_URL]);

      await clickById("wizard-skip");
      await browser.waitUntil(async () => !(await wizardState()).open, {
        timeout: 10_000,
        timeoutMsg: "setup wizard did not close",
      });
      return {
        state: failed.state,
        statusText: failed.text,
        actionLabel: failed.action,
        externalUrls: external,
      };
    });
  });
});

// Version fixtures. On POSIX the probe file is a shell script that prints its
// text as `deno --version` output. Windows needs a PE deno.exe, which a script
// cannot stand in for, so version checks are recorded as skipped there.
const DENO_REMINDER_TITLE = "Deno Required for Full YouTube Functionality";
const IS_WINDOWS = process.platform === "win32";
const probeFile = path.join(PROBE_DIR, "deno");
const INSTALLED = { success: true, output: "fixture install" };
const FAILED = { success: false, error: "winget exited with code 1 (fixture)" };
const CANCELLED = { cancelled: true };
const WINDOWS_SKIP =
  "Windows needs a PE deno.exe probe; a script fixture cannot stand in for it";
const VERSION_CASES = [
  ["deno 2.2.9 (stable, release)", false],
  ["deno 2.3.0 (stable, release)", true],
  ["deno 2.10.0 (stable, release)", true],
  ["deno 2.3.0-rc.1 (canary)", false],
  ["deno 2.4.0-rc.1 (canary)", true],
  ["deno 2.3.0+build.7 (stable)", true],
  ["deno 2.3.0 (stable)\nv8 13.0\ntypescript 5.9", true],
  ["v8 13.0\ndeno 2.3.0 (stable)", false],
  ["", false],
  ["deno", false],
  ["deno 2.3", false],
  ["deno 2.3.x", false],
  ["deno 2.3.-1", false],
  ["deno 2.3.0-", false],
  ["deno 99999999999999999999.0.0", false],
  ["2.3.0 (stable)", false],
  ["unrelated 9.9.9", false],
];

function writeProbe(text) {
  fs.writeFileSync(
    probeFile,
    `#!/bin/sh\ncat <<'ROSI_EOF'\n${text}\nROSI_EOF\n`,
  );
  fs.chmodSync(probeFile, 0o755);
}

function removeProbe() {
  fs.rmSync(probeFile, { force: true });
}

function modalTitleIs(title) {
  return browser.execute((wanted) => {
    const modal = document.getElementById("app-modal");
    return (
      modal.classList.contains("active") &&
      document.getElementById("modal-title").textContent.trim() === wanted
    );
  }, title);
}

async function waitForModal(title) {
  await browser.waitUntil(() => modalTitleIs(title), {
    timeout: 30_000,
    timeoutMsg: `modal "${title}" never appeared`,
  });
  return modalView();
}

function toastTexts() {
  return browser.execute(() =>
    [...document.querySelectorAll(".toast .toast-message")].map((node) =>
      node.textContent.trim(),
    ),
  );
}

async function waitForToast(fragment) {
  let texts = [];
  await browser.waitUntil(
    async () => {
      texts = await toastTexts();
      return texts.some((text) => text.includes(fragment));
    },
    {
      timeout: 15_000,
      timeoutMsg: `no toast contains "${fragment}"`,
    },
  );
  return texts;
}

describe("V5 fix: a Deno older than 2.3.0 is not installed (N1)", () => {
  after(() => removeProbe());

  if (process.platform === "darwin") {
    it("verifies Deno after a successful package-manager exit", async () => {
      await scenario("install-verifies-runtime", async () => {
        const brew = path.join(INSTALLER_DIR, "brew");
        const observed = [];
        fs.writeFileSync(brew, '#!/bin/sh\n[ "$*" = "install deno" ]\n', {
          mode: 0o700,
        });
        try {
          for (const kind of ["missing", "old", "timeout", "supported"]) {
            removeProbe();
            if (kind === "old") writeProbe("deno 2.2.9");
            if (kind === "timeout") {
              fs.writeFileSync(
                probeFile,
                "#!/bin/sh\nsleep 4\necho deno 2.5.1\n",
                { mode: 0o700 },
              );
            }
            if (kind === "supported") writeProbe("deno 2.5.1");
            const result = await api("installDeno");
            assert.equal(
              result.success,
              kind === "supported",
              JSON.stringify(result),
            );
            if (!result.success)
              assert.match(result.error, /verify Deno 2\.3\.0/);
            writeProbe("deno 2.5.1");
            assert.equal(await api("checkDenoInstalled"), true);
            observed.push({ kind, result });
          }
          return { observed };
        } finally {
          fs.rmSync(brew, { force: true });
          removeProbe();
        }
      });
    });
  }

  it("accepts only 2.3.0 or newer and names that executable for yt-dlp", async () => {
    await scenario("version-floor-fixtures", async () => {
      if (IS_WINDOWS) {
        return { skipped: true, invariantPassed: null, reason: WINDOWS_SKIP };
      }
      const outcomes = [];
      for (const [text, expected] of VERSION_CASES) {
        writeProbe(text);
        const installed = await api("checkDenoInstalled");
        outcomes.push({ text, expected, installed });
        assert.equal(
          installed,
          expected,
          `probe ${JSON.stringify(text)} gave ${installed}`,
        );
      }

      // M2: the supported executable detection just accepted must be the one
      // yt-dlp is told to run, not whichever bare `deno` PATH resolves first.
      writeProbe("deno 2.5.1 (stable, release)");
      assert.equal(await api("checkDenoInstalled"), true);
      const server = await startMediaServer({
        "/runtime.mp4": {
          body: deterministicBytes(64 * 1024, "deno-runtime"),
        },
      });
      let runtimeArgCount = 0;
      try {
        const url = `${server.baseUrl}/runtime.mp4`;
        const started = await api("downloadVideo", {
          url,
          outputPath: DOWNLOADS,
          convertEnabled: false,
          hookBrowser: false,
          gpuAcceleration: false,
        });
        assert.equal(started.ok, true, started.error?.message);
        assert.equal(started.data.started, true, JSON.stringify(started.data));
        let consoleText = "";
        await browser.waitUntil(
          async () => {
            consoleText = await browser.execute(
              () => document.getElementById("output")?.textContent ?? "",
            );
            return consoleText.includes(`--js-runtimes deno:${probeFile}`);
          },
          {
            timeout: 30_000,
            timeoutMsg: "yt-dlp did not receive the probed Deno executable",
          },
        );
        runtimeArgCount = consoleText.split("--js-runtimes").length - 1;
        assert.equal(
          runtimeArgCount,
          1,
          `--js-runtimes appears ${runtimeArgCount} times`,
        );
        assert.ok(
          !consoleText.includes("--no-js-runtimes"),
          "the default JavaScript runtimes were disabled",
        );
        // Let the session finish before the next scenario reuses the app.
        await browser.waitUntil(
          async () => {
            const activity = await api("getDownloadActivity");
            return (activity?.data?.entries ?? []).some(
              (entry) => entry.url === url && entry.completedAt,
            );
          },
          {
            timeout: 60_000,
            timeoutMsg: "the Deno runtime probe download never finished",
          },
        );
      } finally {
        await server.close();
      }
      return {
        outcomes,
        runtimeArg: `deno:${probeFile}`,
        runtimeArgCount,
      };
    });
  });

  it("startup reminder says Deno is missing or older than 2.3.0", async () => {
    await scenario("old-deno-reminder-wording", async () => {
      // Windows has no script fixture, so there the probe stays empty and the
      // same wording is checked for a missing Deno.
      if (!IS_WINDOWS) writeProbe("deno 2.2.9 (stable, release)");
      const saved = await api("saveSettings", {
        denoReminderDismissed: false,
        firstLaunch: false,
      });
      assert.equal(saved.ok, true, saved.error?.message);
      await reloadRenderer();
      const view = await waitForModal(DENO_REMINDER_TITLE);
      assert.match(view.message, /missing or older than 2\.3\.0/);
      await clickModalButton("Later");
      return { title: view.title, message: view.message };
    });
  });
});

describe("V5 fix: a Deno install outliving the setup wizard reports back (R5)", () => {
  after(async () => {
    await restoreBridge();
    removeProbe();
  });

  async function openWizardFresh() {
    removeProbe();
    const saved = await api("saveSettings", {
      denoReminderDismissed: false,
      firstLaunch: true,
    });
    assert.equal(saved.ok, true, saved.error?.message);
    await reloadRenderer();
    await browser.waitUntil(async () => (await wizardState()).open, {
      timeout: 15_000,
      timeoutMsg: "setup wizard did not open",
    });
  }

  // The Deno step is data-step 4 of 7; Finish is only on the last step (6).
  async function goToDenoStep() {
    for (let i = 0; i < 4; i += 1) await clickById("wizard-next");
    assert.equal(
      (await wizardState()).step,
      4,
      "wizard did not reach the Deno step",
    );
    return waitForDenoState("missing");
  }

  function readNextLabel() {
    return browser.execute(() =>
      document.getElementById("wizard-next").textContent.trim(),
    );
  }

  // Advances with Next, one step at a time, until the button reads Finish. The
  // Deno install stays pending: Next is only locked while settings are saving.
  async function finishWizard() {
    for (let i = 0; i < 4; i += 1) {
      if ((await readNextLabel()) === "Finish") break;
      const before = (await wizardState()).step;
      await clickById("wizard-next");
      await browser.waitUntil(
        async () => (await wizardState()).step !== before,
        {
          timeout: 10_000,
          timeoutMsg: `wizard did not leave step ${before}`,
        },
      );
    }
    const label = await readNextLabel();
    assert.equal(label, "Finish", `wizard next button reads ${label}`);
    await clickById("wizard-next");
    await browser.waitUntil(async () => !(await wizardState()).open, {
      timeout: 10_000,
      timeoutMsg: "setup wizard did not close",
    });
  }

  // Starts the wizard's install, holds the backend answer, and presses Finish
  // while it is pending. The held answer is released by the caller.
  async function finishWhileInstalling(answer) {
    await openWizardFresh();
    await stubBridge("installDeno", answer, { hold: true });
    await goToDenoStep();
    await clickById("wizard-deno-action");
    await waitForDenoState("installing");
    await finishWizard();
    // Negative wait: a startup Deno prompt would open right after Finish.
    await browser.pause(1_000);
    assert.equal(
      (await modalView()).active,
      false,
      "a Deno prompt opened while the wizard's install was pending",
    );
    assert.equal(await releaseHeldStubs(), 1, "no install was held");
  }

  it("a late failure offers a retry, and the retry reports success", async () => {
    await scenario("late-failure-retry", async () => {
      if (IS_LINUX) {
        return {
          skipped: true,
          invariantPassed: null,
          reason: "Linux has no automatic install to finish late",
        };
      }
      try {
        await finishWhileInstalling(FAILED);
        const failed = await waitForModal("Installation Failed");
        assert.match(failed.message, /winget exited with code 1 \(fixture\)/);
        assert.deepEqual(
          failed.buttons.map((button) => button.label),
          ["Install Deno", "Open Install Instructions", "OK"],
        );
        await stubBridge("installDeno", INSTALLED);
        await clickModalButton("Install Deno");
        const toasts = await waitForToast("Deno is installed");
        const calls = await stubCalls("installDeno");
        assert.equal(calls.length, 2, `installDeno ran ${calls.length} times`);
        return { buttons: failed.buttons, installCalls: calls.length, toasts };
      } finally {
        await restoreBridge();
      }
    });
  });

  it("a late success shows a toast and no Deno prompt", async () => {
    await scenario("late-success-toast", async () => {
      if (IS_LINUX) {
        return {
          skipped: true,
          invariantPassed: null,
          reason: "Linux has no automatic install to finish late",
        };
      }
      try {
        await finishWhileInstalling(INSTALLED);
        const toasts = await waitForToast("Deno is installed");
        assert.equal(
          (await modalView()).active,
          false,
          "a modal opened after the late success",
        );
        return { toasts };
      } finally {
        await restoreBridge();
      }
    });
  });

  it("a late cancellation is shown in the main window", async () => {
    await scenario("late-cancel-modal", async () => {
      if (IS_LINUX) {
        return {
          skipped: true,
          invariantPassed: null,
          reason: "Linux has no automatic install to finish late",
        };
      }
      try {
        await finishWhileInstalling(CANCELLED);
        const view = await waitForModal("Installation Cancelled");
        await clickModalButton("OK");
        return { message: view.message };
      } finally {
        await restoreBridge();
      }
    });
  });

  it("seeing the missing result on the Deno step suppresses the startup prompt", async () => {
    await scenario("visit-result-suppresses-startup-prompt", async () => {
      try {
        await openWizardFresh();
        // One controlled answer: the wizard sees it, and a startup recheck would too.
        await stubBridge("checkDenoInstalled", false);
        await goToDenoStep();
        await finishWizard();
        // An immediate second prompt would open right after Finish.
        await browser.pause(500);
        const calls = await stubCalls("checkDenoInstalled");
        assert.equal(
          calls.length,
          1,
          `startup checked Deno again after the step showed its result (${calls.length} calls)`,
        );
        assert.equal(
          (await modalView()).active,
          false,
          "the startup Deno prompt reopened after the step showed the missing result",
        );
        // A later launch still checks and prompts.
        await restoreBridge();
        await reloadRenderer();
        const view = await waitForModal(DENO_REMINDER_TITLE);
        await clickModalButton("Later");
        return { suppressedAfterFinish: true, laterLaunchTitle: view.title };
      } finally {
        await restoreBridge();
      }
    });
  });

  // Holds the wizard's check open, then answers the startup check as missing.
  async function holdFirstDenoCheck() {
    await browser.execute(() => {
      const bridge = window.__ROSI_E2E__.api;
      window.__denoCheckOriginal = bridge.checkDenoInstalled;
      const state = { calls: 0, release: null };
      window.__denoCheckHold = state;
      bridge.checkDenoInstalled = () => {
        state.calls += 1;
        if (state.calls === 1) {
          return new Promise((resolve) => {
            state.release = resolve;
          });
        }
        return Promise.resolve(false);
      };
    });
  }

  async function releaseDenoCheckHold() {
    await browser.execute(() => {
      const state = window.__denoCheckHold;
      if (state?.release) {
        state.release(false);
        state.release = null;
      }
      if (window.__denoCheckOriginal) {
        window.__ROSI_E2E__.api.checkDenoInstalled = window.__denoCheckOriginal;
      }
      window.__denoCheckHold = undefined;
      window.__denoCheckOriginal = undefined;
    });
  }

  it("finishing while the Deno check is still checking keeps the startup prompt", async () => {
    await scenario("checking-finish-keeps-startup-prompt", async () => {
      try {
        await openWizardFresh();
        await holdFirstDenoCheck();
        for (let i = 0; i < 4; i += 1) await clickById("wizard-next");
        assert.equal(
          (await wizardState()).step,
          4,
          "wizard did not reach the Deno step",
        );
        const checking = await waitForDenoState("checking");
        await finishWizard();
        const view = await waitForModal(DENO_REMINDER_TITLE);
        await clickModalButton("Later");
        return { stepState: checking.state, title: view.title };
      } finally {
        await releaseDenoCheckHold();
        await restoreBridge();
      }
    });
  });

  it("skipping the wizard keeps the startup prompt", async () => {
    await scenario("skip-keeps-startup-prompt", async () => {
      await openWizardFresh();
      await clickById("wizard-skip");
      await browser.waitUntil(async () => !(await wizardState()).open, {
        timeout: 15_000,
        timeoutMsg: "the skipped setup wizard did not close",
      });
      const view = await waitForModal(DENO_REMINDER_TITLE);
      await clickModalButton("Later");
      return { title: view.title };
    });
  });
});

// Beta.4: the startup install path uses the same cancel and failure handling as
// the late install path, including the retry button and instruction de-dupe.
describe("V5 fix: the startup Deno install uses the shared flow", () => {
  after(async () => {
    await restoreBridge();
    removeProbe();
  });

  async function openStartupReminder() {
    removeProbe();
    const saved = await api("saveSettings", {
      denoReminderDismissed: false,
      firstLaunch: false,
    });
    assert.equal(saved.ok, true, saved.error?.message);
    await reloadRenderer();
    return waitForModal(DENO_REMINDER_TITLE);
  }

  it("cancellation keeps the busy prompt and uses the shared text", async () => {
    await scenario("startup-cancel-shared-text", async () => {
      if (IS_LINUX) {
        return {
          skipped: true,
          invariantPassed: null,
          reason:
            "Linux offers only install instructions; no automatic install exists",
        };
      }
      try {
        await openStartupReminder();
        await stubBridge("installDeno", CANCELLED, { hold: true });
        await clickModalButton("Install");
        const busy = await waitForModal("Installing Deno...");
        const busyFlag = await browser.execute(() =>
          document.getElementById("app-modal").getAttribute("aria-busy"),
        );
        assert.equal(busyFlag, "true", "the busy prompt is not aria-busy");
        assert.deepEqual(
          busy.buttons.map((button) => button.label),
          ["Installing..."],
        );
        assert.equal(await releaseHeldStubs(), 1, "no install was held");
        const cancelled = await waitForModal("Installation Cancelled");
        assert.equal(
          cancelled.message,
          "Deno installation was cancelled. You can install it later with the official instructions.",
        );
        assert.deepEqual(
          cancelled.buttons.map((button) => button.label),
          ["OK"],
        );
        await clickModalButton("OK");
        await browser.waitUntil(async () => !(await modalView()).active, {
          timeout: 10_000,
          timeoutMsg: "the Installation Cancelled modal did not close",
        });
        return { busyTitle: busy.title, busyFlag, message: cancelled.message };
      } finally {
        await restoreBridge();
      }
    });
  });

  it("failure offers the shared retry and de-duplicates instructions", async () => {
    await scenario("startup-failure-offers-retry", async () => {
      if (IS_LINUX) {
        return {
          skipped: true,
          invariantPassed: null,
          reason:
            "Linux offers only install instructions; no automatic install exists",
        };
      }
      try {
        await openStartupReminder();
        await stubBridge("installDeno", {
          success: false,
          error:
            "winget exited with code 1 (fixture). Install Deno with the official instructions.",
        });
        await clickModalButton("Install");
        const failed = await waitForModal("Installation Failed");
        const occurrences = failed.message.split(OFFICIAL_SENTENCE).length - 1;
        assert.equal(
          occurrences,
          1,
          `instruction sentence appears ${occurrences} times: ${failed.message}`,
        );
        assert.match(failed.message, /winget exited with code 1 \(fixture\)/);
        assert.deepEqual(
          failed.buttons.map((button) => button.label),
          ["Install Deno", "Open Install Instructions", "OK"],
        );
        assert.equal(failed.buttons[0].primary, true);
        await stubBridge("installDeno", INSTALLED);
        await clickModalButton("Install Deno");
        const toasts = await waitForToast("Deno is installed");
        const calls = await stubCalls("installDeno");
        assert.equal(calls.length, 2, `installDeno ran ${calls.length} times`);
        return {
          buttons: failed.buttons,
          occurrences,
          installCalls: calls.length,
          toasts,
        };
      } finally {
        await restoreBridge();
      }
    });
  });
});

// The main E2E process, not its --rosi-process-watchdog child.
function e2eAppPid() {
  const binary = process.env.ROSI_E2E_BINARY;
  assert.ok(binary, "ROSI_E2E_BINARY is not set");
  const lines = execFileSync("pgrep", ["-fl", binary], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
  const main = lines.find((line) => !line.includes("--rosi-process-watchdog"));
  const pid = Number.parseInt(main ?? "", 10);
  assert.ok(
    Number.isInteger(pid),
    `no E2E app process in: ${lines.join(" | ")}`,
  );
  return pid;
}

describe("V5 fix: a macOS Dock reopen clears the shutdown marker (N2)", () => {
  it("a window reopened from the Dock after close gives a usable renderer", async () => {
    await scenario("dock-reopen-after-close", async () => {
      if (process.platform !== "darwin") {
        return {
          skipped: true,
          invariantPassed: null,
          reason:
            "Only macOS keeps the process after a window close; elsewhere the app exits",
        };
      }
      // The app's bundle id is shared with an installed ROSI, so AppleScript by
      // id can reach that instance instead. Send the reopen event to this pid.
      const appPid = e2eAppPid();
      await browser.execute(() => {
        void window.__TAURI__.window.getCurrentWindow().close();
      });
      await browser.waitUntil(
        async () => (await browser.getWindowHandles()).length === 0,
        { timeout: 20_000, timeoutMsg: "main window did not close" },
      );
      assert.doesNotThrow(
        () => process.kill(appPid, 0),
        `the E2E app exited with its window (pid ${appPid})`,
      );
      // The Apple Event the Dock sends when the app is clicked:
      // 0x61657674/0x72617070 are kCoreEventClass/kAEReopenApplication.
      execFileSync(
        "osascript",
        [
          "-l",
          "JavaScript",
          "-e",
          `ObjC.import("Foundation");
const target = $.NSAppleEventDescriptor.descriptorWithProcessIdentifier(${appPid});
const event = $.NSAppleEventDescriptor.appleEventWithEventClassEventIDTargetDescriptorReturnIDTransactionID(0x61657674, 0x72617070, target, -1, 0);
event.sendEventWithOptionsTimeoutError(0, 10, null);`,
        ],
        { timeout: 15_000 },
      );
      await browser.waitUntil(
        async () => (await browser.getWindowHandles()).length > 0,
        { timeout: 20_000, timeoutMsg: "Dock reopen did not show the window" },
      );
      const [handle] = await browser.getWindowHandles();
      await browser.switchToWindow(handle);
      await waitForAppReady();
      const installed = await api("checkDenoInstalled");
      assert.equal(typeof installed, "boolean", "renderer did not answer");
      return { reopened: true, denoInstalled: installed };
    });
  });
});
