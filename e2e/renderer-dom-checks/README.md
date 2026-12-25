# Renderer DOM checks

These repeatable DOM diagnostics load the shipping `src/index.html`, transpile the shipping renderer modules, and exercise the updater module with a controlled adapter. They cover audit findings 6, 7, 8, 9, and 12 without adding unit tests.

Run from the repository root:

```sh
node e2e/renderer-dom-checks/run.cjs
```

The runner prints a JSON verification record and writes the same record to `e2e/artifacts/round3-renderer/renderer-dom-checks.json`. The artifact directory is ignored by Git.

The 15 checks cover sidebar/license/modal focus ownership and inert state, modal stacking and stale-hide retirement, candidate-bound updater actions and prompt retirement, URL-bound formats across stale replies and asynchronous submissions, explicit preset survival against a pending lookup, previous-channel forwarding, and latest-preview supersession. Further guards, outside that count, cover what a Store build, a Flatpak build and a failed app info read show. The controlled DOM harness does not replace manual assistive-technology review or a packaged Tauri E2E run.

`scripts/test-e2e.js` runs this diagnostic as the `round3-renderer-repairs`
scenario. The gate requires all 15 checks to pass.
