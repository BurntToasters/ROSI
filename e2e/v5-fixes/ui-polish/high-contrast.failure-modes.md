# High contrast, forced colors, reduced transparency: failure modes

The original F4 inventory predates the CSS changes. The beta.3 V6 extension
below is written before its test and implementation changes. Each row names a
way the authored rules or their E2E evidence could fail. The rules live in
`src/css/06-responsive.css`.

What the checks can and cannot show:

- The embedded WebDriver (`@wdio/tauri-plugin`) runs scripts in the webview and
  has no DevTools channel. `Emulation.setEmulatedMedia` is therefore not
  reachable, and the gate does not pass a forced-colors switch. Chromium has no
  documented launch switch for forced colors, so none is wired. A developer can
  still run the spec under a real Windows contrast theme; the live rows then run
  (rows 12 and 13).
- Forced-color source checks parse the authored `src/css` rules directly, so
  engines that omit an unsupported media query or declaration can still prove
  selector scope and system-color usage. Live painted pixels still require a
  Windows contrast theme.
- A row that needs a live media query to match records `not-proven`
  (`invariantPassed: null`), never `passed`. The spec also writes each
  not-proven row to the pass results file as a skipped case with its reason, so
  the gate fails the area unless `e2e/suites.json` allows that case on the
  platform. Rows 12 and 13 need an OS contrast, transparency or forced-colors
  setting that the gate cannot turn on, so their allowances name that reason.
  Live rows still record `not-proven` when the OS preference is inactive. The
  source checks record feature support alongside their results, but do not
  skip authored-rule checks when the engine lacks the CSS feature.

## Forced colors: state stays visible

1. **A toggle is on or off with no visible difference.** Forced colors drops
   background colors, so the track and thumb merge. Check
   `forced-colors-state-rules`: inside `@media (forced-colors: active)`, the
   unchecked and checked `.toggle-slider` (settings and wizard) and
   `.flat-ui-toggle-slider` rules set a system-color background, and the checked
   rule uses `Highlight` for the track and `HighlightText` for the thumb.
2. **A progress fill vanishes.** The fills are `background` gradients or accent
   tokens. Check `forced-colors-state-rules`: `.progress-bar`,
   `.queue-item-progress-bar`, `.wizard-progress-bar` and `.update-banner-bar`
   each get `Highlight`, and their tracks get a `Canvas` background with a
   `ButtonText` outline (no layout change on the thin tracks).
3. **The selected wizard theme card looks like the others.** Check
   `forced-colors-state-rules`: the checked `.wizard-theme-card` rule sets a
   `Highlight` border and background, and the unchecked card keeps a
   `ButtonText` border.
4. **A selected segment or checked checkbox loses its mark.** Check
   `forced-colors-state-rules`: the pressed or selected `.segmented__item` and
   the checked `.check input` rules use `Highlight` and `HighlightText`.
5. **A theme swatch collapses to one color.** The preview swatches show theme
   colors, so they need `forced-color-adjust: none`. Check
   `forced-colors-adjust-scope`: `forced-color-adjust: none` appears on
   `.wizard-theme-preview`, on the selected items of row 24, and on no other
   selector.

## Forced colors: only system colors

6. **A rule inside the forced-colors block uses a token or a literal color.**
   `var(--accent)`, hex and `rgb()` values are either replaced or fail to show
   state. Check `forced-colors-system-colours-only`: every color-valued longhand
   (color, background-color, border-color, outline-color, and so on) in the
   block is a system color keyword, `transparent`, `currentcolor`, or `none`.
   Gradients in `background-image` contain no `var(`, `#` or `rgb`.
7. **The default look changes.** A system color leaks outside the media block.
   Check `forced-colors-confined-to-media`: no style rule outside a media
   rule's body declares `Highlight`, `HighlightText`, `CanvasText`, `ButtonText`
   or `GrayText`.

## Contrast and transparency preferences

8. **The preference rules are missing.** Check `preference-media-rules`: the
   source has one block for `prefers-contrast: more` and
   `prefers-reduced-transparency: reduce`, and the shipped stylesheet carries
   the `prefers-contrast` media rule (it is supported, so the engine keeps it).
9. **The mapping drifts from the flat-UI tokens.** The surface, border, sidebar
   and modal tokens in the block must equal the values in the
   `html[data-flat-ui='true']` blocks of `01-base.css`, per theme. Check
   `preference-tokens-match-flat-ui`: the values are parsed from both files and
   compared for dark, purple and light.
10. **A panel stays translucent.** Settings, dialogs, toasts, the wizard and
    popovers are `color-mix(... 96%, transparent)`. Check
    `preference-panels-opaque`: the block sets `.sidebar`, `.modal-box`,
    `.toast`, `.wizard-card` and `.popover` to the opaque modal or sidebar
    token and turns `backdrop-filter` off.
11. **The default look changes without a preference.** Check
    `default-look-unchanged`: with no contrast or transparency preference and
    flat UI off, a probe on `var(--surface-1)` is still translucent and the
    open dialog surface is not fully opaque.
12. **The live preference does not apply.** Runs only when
    `prefers-contrast: more` or `prefers-reduced-transparency: reduce` matches.
    Check `preference-live-opaque`: `var(--surface-1)` is fully opaque and the
    dialog background alpha is 1. Otherwise it is recorded `not-proven`.
13. **Forced colors is active but the rules do not separate state.** Runs only
    when `forced-colors: active` matches. Check `forced-colors-live-state`: the
    checked toggle track differs from the unchecked track, the progress fill
    differs from its track, and the checked wizard card border differs from an
    unchecked one. Otherwise it is recorded `not-proven`.
14. **The media features disagree with each other.** Check
    `media-queries-consistent`: `forced-colors: active` and `none` are
    complements, as are `prefers-contrast: more`, `less`, `custom` and
    `no-preference` (exactly one holds), and the report records whether
    `prefers-reduced-transparency` is supported.

## Screenshots

15. **No evidence of the surfaces the rules touch.** Check `surface-screenshots`:
    PNGs of settings, a dialog, a toast and the wizard are saved in the gate's
    screenshot folder with hashes. They are evidence only; nothing compares
    them to a baseline. Under a normal run they show the default look, so they
    do not prove forced-colors rendering.

## Beta.3 V6: source checks and keyboard evidence (written before changes)

16. **WebKit omits `forced-color-adjust` from CSSOM, causing the scope check to
    skip.** Check `forced-colors-adjust-scope` by parsing the authored source
    block, recording `CSS.supports` separately, and requiring
    `forced-color-adjust: none` on exactly the selectors of rows 5 and 24.
17. **An engine's forced-color query support hides a source color regression.**
    Check `forced-colors-state-rules`, `forced-colors-system-colours-only`, and
    `forced-colors-confined-to-media` from authored declarations; retain live
    feature evidence and keep only OS-dependent painted-state checks
    `not-proven` when the OS feature is inactive.
18. **The reset prompt trap passes with a synthetic key or focus that never
    moves.** Check `keyboard-reset-tab-trap` using W3C key actions, trusted Tab
    events, and at least two distinct focus stops. If any condition is absent,
    report `not-proven`, never `passed`.

## Beta.3 V6 extension: parser, label colors and Linux evidence

19. **A selected label or icon takes the Highlight fill with a different text
    color.** Check `forced-colors-state-rules`: each pressed or selected
    `.segmented__item`, the checked `.wizard-segment` segment and the checked
    `.wizard-theme-card` set `color: HighlightText` beside `background:
Highlight`. The checked toggle and checkbox inputs do too, and the icons in
    a selected segment use `HighlightText`, so their `currentColor` strokes
    match the label.
20. **A single-quoted selector reads as missing.** The stylesheet writes
    `[aria-pressed='true']` and the table writes `"true"`, so `authoredRules`
    normalizes quotes the way `inspectStylesheets` already does. A rule that is
    truly absent still fails as `missing`.
21. **A `border-color` declaration reads as no top-border color.**
    `.wizard-theme-card` uses `border-color`, which `authoredRules` did not map
    to `border-top-color`. It now maps the first value unless `border-top-color`
    is set. A literal color there is still caught by row 6.
22. **An `outline` shorthand reads as no outline color.** The
    `.progress-bar-wrapper` track rows set `outline: 1px solid ButtonText`.
    `authoredRules` maps the system color in `outline` to `outline-color`, the
    same way it maps `border`. Missing it made row 2 fail for a parser reason.
23. **WebKitGTK drops `forced-color-adjust` from computed style and a scope row
    skips.** `forced-colors-adjust-scope` and `forced-colors-state-rules` read
    only the authored `06-responsive.css` block (`sourceRules`), never
    `getComputedStyle` or CSSOM. Neither has a `notProven` path, and no
    allowance names them, so a later skip on any platform fails the gate.

## 5.1.0 stable audit: selected labels (beta.3 audit A4)

24. **A selected label is a solid box.** In forced colors Chromium paints a
    `Canvas` backplate behind text. On a `Highlight` fill with `HighlightText`
    text, that backplate has the text's own color, so the label of the selected
    profile, dock tab, filter, wizard segment and theme card cannot be read.
    Check `forced-colors-adjust-scope`: each selected rule sets
    `forced-color-adjust: none`, which removes the backplate.
    `forced-colors-state-rules` still requires its system text and fill colors.
25. **Opting out brings theme colors back.** `forced-color-adjust: none` is
    inherited, and the browser no longer replaces author colors. Check
    `forced-colors-state-rules`: the selected rules set a system
    `outline-color` for the focus ring, and the count badge in a selected tab
    sets a system text, fill and border color.

The painted result needs a Chromium engine with forced colors active, which the
gate cannot turn on. It was checked by hand on 2026-12-22 in Chromium with
`Emulation.setEmulatedMedia` (`forced-colors: active`, light and dark): before
the change the selected "Custom" and "Queue" labels were solid boxes; after it
they were readable. A real Windows contrast theme has not been checked.
