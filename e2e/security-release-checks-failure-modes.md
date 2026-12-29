# Security and release checks failure modes

This inventory is written before the new regression coverage and production
changes. It covers the F06/F07/F08 audit findings and the two development
advisories that beta 2 reported without review.

## F06: full acceptance versus partial build-VM proof

1. A `--skip-e2e` run is labeled as a complete quality gate and can authorize
   a release even though GUI E2E never ran.
2. A proof is accepted after HEAD, source files, dependency locks, platform,
   or produced artifact hashes differ from the values that were checked. A
   reuse flag must not let the full release suite report success with a stale
   native binary.
3. An old proof is reused after its freshness window, or a local proof is
   accepted without identifying whether its E2E scope was full or skipped.
4. Hosted CI success for another commit, a different workflow, or only one
   component job is mistaken for successful aggregate `ci-gate` evidence for
   the exact candidate SHA.
5. A partial VM build proof is discarded even when an exact candidate has a
   successful hosted aggregate; partial build validation must remain usable
   when joined to already accepted candidate proof.
6. Hardening release proof accidentally imposes branch protection on `beta`;
   `main` remains protected and `beta` remains intentionally unprotected.
7. The canonical suite rejects `xdg-download-dir` skips on macOS/Windows even
   though the scenario is intentionally Linux-only, or accepts that skip on
   Linux and thereby omits a required Linux assertion.

## F07: selectors notice recovery

1. Strict notice generation fails because the exact `selectors@0.38.0` source
   lacks packaged license text.
2. A notice is copied from another selectors version, a different revision,
   or SPDX prose instead of the source package's actual notice.
3. Strict mode or missing-license detection is weakened, hiding future missing
   notices.
4. A reviewed omission applies to more than the exact package, version,
   source revision, and immutable source URL.
5. An offline source-fetch failure is mistaken for proof that upstream has no
   notice.

## Cargo notices in development and release builds

1. A development build replaces previously verified workspace notices with
   empty entries. Generate offline from the locked graph and require the same
   text and source attribution as a fresh strict run.
2. The package name and version match but the repository, revision or crate
   path changed. Never reuse that notice. A missing or damaged text must not
   pass its SHA-256 check.
3. Several packages share a notice. Deduplication must preserve the original
   source and exact license directory for each package, including the two
   winapi targets. Preserve upstream-specific notices such as objc2's.
4. The strict fetch fails, or a new crate has no license text. A previous
   snapshot must neither satisfy strict verification nor be overwritten by
   a partial refresh. Reviewed omissions remain separate from recovered text.
5. The generator emits valid notices but the packaged viewer omits or changes
   them. Compare every recovered package card with the checked-in text in the
   native licenses scenario. Require an empty unresolved report.
6. Git for Windows writes a linked license file as a small file that holds the
   link target, because symbolic links are off by default. The strict check
   takes that target as license text, stops every Windows and Store release,
   and a refresh there would pin it for all systems. Decide what is a link from
   the modes in the commit. The same commit must give the same directory and
   text with links on and off, for a package directory, for its declared
   license file and for a name with a space. A regular license file whose text
   is short must still count. A failed mode lookup must fail the check, not
   return an empty list of links.
7. CI images can turn symbolic links on, which hides item 6. The Windows job
   must turn them off for the strict check.

## F09: versioned bundled binary license notices

1. The bundled-license manifest omits the version-matched yt-dlp component
   notice or points to a missing/wrong file; generation must fail closed.
2. The notice count is changed without checking that the new versioned label
   and the source file's actual text render in the licenses iframe. Assert the
   expected manifest entry and compare its rendered text with the packaged
   notice contents.
3. A stale fixed count either rejects a valid newly added notice or a relaxed
   lower bound accepts a missing notice. Compare the rendered count with the
   manifest and separately verify the required component notice.

## F08: destination-level URL enforcement and handoffs

1. A URL uses a private literal, localhost name, integer/hex/octal/shorthand
   IPv4 spelling, IPv4-mapped IPv6, link-local or unique-local IPv6 address.
2. A hostname resolves to a loopback, private, link-local, shared, reserved,
   documentation, multicast, or otherwise non-global address.
3. A hostname has both public and forbidden A/AAAA answers and the client
   silently chooses the public answer or lets the OS resolve again.
4. DNS changes between validation and connect, so a preflight lookup approves
   a public answer but the eventual socket reaches a private answer.
5. An HTTP redirect targets a private address or a hostname that now resolves
   privately; every redirect connection must pass the same pinned policy.
6. yt-dlp discovers CDN, subtitle, playlist, thumbnail, or media URLs that
   differ from the original page host; downloads, formats, and previews must
   keep using the same enforcing proxy.
7. A metadata thumbnail URL is passed to the webview as `<img src>`, letting
   Chromium resolve and connect outside the backend policy. Preview must fetch
   it through the enforced boundary, cap its bytes, validate a safe raster
   MIME type, and return data rather than a remote URL.
8. A proxy cannot bind, DNS fails, an answer set is empty, a destination is
   malformed, or an unsupported protocol is requested; each case must fail
   closed without falling back to a direct sidecar connection.
9. The E2E loopback exception permits only explicit loopback fixtures in the
   E2E build when opted in. It must not permit a DNS alias to loopback, be
   active in production, or remain effective when the E2E setting is off.
10. `open_external` hands a URL to another application after hostname
    validation. ROSI can reject currently private DNS answers before handoff,
    but later connections are performed by the external browser and are
    outside ROSI's pinned-connection guarantee.
11. An operation is cancelled while a proxy connection is waiting on a slow
    peer. Dropping the operation guard must stop both ends of the socket and
    release the bounded proxy workers promptly.
12. Untrusted clients send more proxy requests than the proxy can serve and
    cause one detached thread per request. The connection pool and pending
    queue need fixed limits, with excess work rejected without deadlocking the
    listener.
13. HTTP forwarding sends an absolute-form request target to the origin,
    duplicates `Connection` headers, or reuses a tunnel for pipelined requests
    without rechecking the next request's destination. Origin requests must
    use origin-form targets and connection-specific headers must be normalized
    while preserving ordinary bodies and range requests.
14. A standard library call unavailable on the supported Rust toolchain leaves
    the new network boundary uncompilable; relaying must use a supported
    bounded mechanism.
15. Queue and activity entries disappear during startup because a public URL's
    DNS lookup is unavailable or transiently fails. Persistence normalization
    must remain syntactic; DNS policy belongs at operation and connect time.
16. IPv6 host strings that include URL brackets fail IP parsing, causing valid
    global IPv6 literals to be rejected or bypassing classification. Test a
    public IPv6 literal without establishing an external connection and reject
    unique-local IPv6 literals.
17. Proxy decision logs from an earlier run make a later DNS-rebinding test
    pass despite the current proxy never rejecting the destination. Clear the
    trace before every full run and bind evidence to current attempts.
18. Non-E2E placeholder DNS helpers remain compiled in production and trigger
    warning-denied builds as unused items.
19. Extractor metadata parsing performs DNS lookups just to recover URL text,
    dropping valid metadata when offline. Parse URL syntax independently, then
    enforce DNS at the actual thumbnail fetch or external handoff.
20. A user yt-dlp config or plugin changes proxy/downloader behavior, an
    external downloader fetches non-HTTP protocols directly, or a network
    reference embedded in a media playlist reaches FFmpeg without the pinned
    proxy. Disable untrusted config/plugin injection and constrain every
    network-capable tool to the guarded HTTP(S)/native playlist paths; local
    conversion and probe subprocesses must not fetch network inputs.
21. HTTP-only success tests hide a broken or bypassed HTTPS CONNECT tunnel. A
    local test CA must prove successful verified TLS through the proxy without
    changing machine trust or depending on an uncontrolled public host.
22. An HTTP client pipelines an unreviewed second absolute URL after its first
    request and a one-shot proxy blindly tunnels those bytes to the first
    destination. The smoke must observe that only the first origin-form request
    reaches the fixture.
23. A URL with embedded username/password passes syntax-only validation and is
    retained in the queue or handed to an external application. Reject URL
    credentials independently of DNS so persistence remains offline-safe.
24. A system DNS lookup blocks inside an operation-owned proxy worker and
    survives guard cancellation, consuming threads until the platform resolver
    eventually returns. Resolution callers need bounded waits and cancellation
    checks even though an already-running OS lookup itself may not be interruptible.
25. Repeated cancelled DNS operations create one detached thread per lookup or
    leave unbounded pending work. Use a shared fixed worker pool, bounded queue,
    remove cancelled queued work, and fail closed when capacity is exhausted.
26. DNS is checked but the socket later resolves the hostname again, or only
    one answer from a mixed public/private response is checked. Classify the
    complete bounded answer set and connect only to those exact addresses.
27. Metadata, formats, or manual-download IPC performs blocking DNS validation
    before its cancellable operation is reserved. Cancellation can return while
    preflight is stalled and the delayed command can start later; keep initial
    acceptance syntactic and prove that cancellation during delayed connection
    resolution closes the reserved operation within a bounded interval, stays
    closed beyond the synthetic DNS delay, and permits a successful replacement
    metadata request without a later proxy decision or destination request.
28. Metadata parsing finishes yt-dlp and then blocks in a thumbnail body read.
    Cancelling the IPC must stop the active proxy sockets while the transform is
    running, settle promptly, close the fixture connection, reject the stale
    result, and allow a fresh metadata request to succeed.
29. The pinned yt-dlp sidecar rejects an unsupported custom-CA option and then
    every discovery/download operation fails before it can prove HTTPS proxy
    behavior. Use only a CLI option supported by the pinned sidecar and pass
    the fixture CA through a narrowly scoped E2E child-process trust setting.
30. Repairing custom-CA trust disables certificate validation or leaks the
    fixture trust override into production children. The E2E HTTPS fixture
    must succeed with the intended CA, a certificate signed by an unrelated CA
    must fail, and production builds must not accept or propagate the override.
31. The HTTP proxy sends a TCP write-half-close immediately after forwarding
    the request body. An origin with default half-close handling can close its
    response side before a delayed or streamed body is complete. A guarded
    multi-chunk download must finish with the expected bounded body hash, and
    cancelling another in-flight stream must still close the active sockets
    promptly without publishing a stale success.
32. Queue submission containing only rejected URLs must return a structured
    skipped count so callers can distinguish safe rejection from an IPC shape
    failure. It must never retain credential-bearing URLs.
33. The thumbnail helper's HTTP client must not create a nested or unconfigured
    runtime from the metadata worker. The prior blocking client panicked its
    internal event loop; the repaired path uses an async client from a plain
    worker, installs the selected Rustls provider, and keeps cancellation and
    body limits intact.
34. Concurrent proxy workers append JSONL decisions without serialization.
    Interleaved bytes make cancellation evidence unreadable and can hide a
    late DNS connection. E2E traces must contain one complete JSON object per
    line under concurrent activity.
35. After a deliberately cancelled metadata promise settles, a synchronous
    WebDriver result read can surface the expected IPC rejection as a driver
    command error and prevent the test from checking replacement metadata.
    Read the already-recorded result through the asynchronous bridge and keep
    the cancellation assertion separate from the replacement request.
36. The origin's socket-close callback can run before its active-request
    counter decrement is observed by the test, creating a false leak report.
    Wait for both the close event and the zero-active invariant before
    asserting cancellation cleanup.
37. Two preview requests are started concurrently even though the tracked
    metadata slot intentionally replaces the older reservation. Scheduler
    order can cancel the fixture request whose success is being asserted.
    Sequence the rebinding preview and extractor-thumbnail checks so the
    replacement policy is deterministic.
38. The security and main WebKit suites share one persistent profile, so
    security downloads and renderer state contaminate main-suite assumptions
    about fresh statistics and beta-profile migration. Run those suites in
    separate profiles while retaining one aggregate evidence report.
39. A direct media URL can expose only one combined format even when it has an
    audio stream. An audio-only selector that requires `bestaudio` then fails
    before FFmpeg extraction; retain the guarded audio preference with a
    guarded combined-format fallback.
40. A manual download owns an active network guard, but its guard is started
    without the session cancellation token. The captured full E2E run at
    `e2e/artifacts/beta3-dispatch-fixes/full-e2e.log` reports a cancelled manual
    activity after about 3.35 seconds while its decision trace contains
    `dns-resolving` followed by a later `connection` event to `127.0.0.1`.
    The same run reports that a cancelled streamed response's origin remained
    active after its socket closed; retain this as an independent observable
    failure until the rerun confirms it. Create a unique cancellation flag for
    each reserved download session and pass it to the network guard. If cancel
    arrives before guard construction, construction must see the already-set
    flag and fail closed before any proxy request can reach a destination; a
    cancellation-driven startup error must retain the cancelled outcome. If
    cancel races guard startup or arrives during DNS or a streamed response,
    the guard must stop its listener and active sockets before cancellation
    settles, with no later connection decision from that session. Both
    cancellation entry points must set the flag before waiting on helper
    termination. Ordinary completion must release its guard and token, and a
    replacement session must receive a distinct clear flag. Preserve the
    existing session boolean, completion outcome, and callback ordering.

## F07 advisory review: two unreviewed development findings

1. The current package graph includes `GHSA-C475-QRG2-PJ4R` and
   `GHSA-VFJ7-8CJW-P6XM` without an exact package, affected range, dependency
   path, and dev-only/production classification.
2. The basic-ftp finding stays affected despite a narrowly scoped override to
   its fixed release, or that major override breaks get-uri's used Client API.
3. The braces finding has no patched compatible release and is merely left
   unreviewed; the record must identify the exact GHSA, package, exploit
   preconditions, consumer surface, dev-only status, and re-review date.
4. A broad tooling migration creates unrelated lock churn or changes runtime
   dependencies while attempting to clear dev-only findings.
5. A warning/allowlist update masks an advisory without a documented review,
   or labels a package dev-only without verifying every affected lock node.
6. `package.json` and `package-lock.json` disagree after a targeted update.

## B4 typed IPC for the remaining `Value` commands

Commands converted: `get_formats`, `get_video_info`, `open_external`,
`open_file_location`, `show_notification`, `save_settings`, `log_error`,
`remove_from_queue`, `retry_queue_item`, `reorder_queue_item`. Each takes
`FalliblePayload<T>` (or `FalliblePayload<JsonObject<T>>` for objects). A
`FalliblePayload::Invalid` value carries the malformed JSON, and the command maps
it to the same envelope and message the `Value` path returned. The rules:

1. Wrong JSON type for a URL, path or ID field (number, array, object, `null`
   where a string is required): same code and message as before, for example
   `INVALID_URL "Invalid URL provided."`, `INVALID_PATH "File path must be a
non-empty string."`, `VALIDATION_ERROR "Queue item ID must be a string."`.
2. Missing field: `get_formats`, `open_external`, `open_file_location`,
   `remove_from_queue` and `retry_queue_item` treat it as wrong type and return
   the same message. A missing `options` or `request` argument is still a Tauri
   argument error, as before.
3. Extra unknown field: ignored. No `deny_unknown_fields` is added, so
   `show_notification` and `reorder_queue_item` keep today's behavior.
4. `log_error` with a non-string message is still dropped silently, and long
   messages are still truncated at `MAX_RENDERER_MESSAGE_CHARS`.
5. `get_video_info` checks the URL before `playlistMode`, and `reserve()` still
   runs first. A `playlistMode` that is not `current`, `all` or `null` (including
   a wrong type) gets `VALIDATION_ERROR "Playlist preview mode must be current or all."`.
6. `show_notification` with a non-object payload returns `"Notification payload
must be an object."`. With an object whose title, body or filePath has the
   wrong type, it returns `"Notification title, body, and filePath must be
strings when provided."`. `JsonObject` keeps arrays out of the struct path.
7. Validator skipped by a typed path: the typed value still goes through the
   policy checks. URLs go through `is_safe_http_url` or `validate_external_url`,
   paths through `validate_file_location`, queue IDs through
   `validate_queue_item_id` (length and safe identifier), reorder direction
   through the up/down check, and notifications through the length caps and the
   `filePath` allow-list. Those checks are kept in `validation.rs`. Only the
   shape checks that the types enforce were removed.
8. Message drift: each message string is copied verbatim from the old code.
   `validate_external_url` and `validate_file_location` keep their existing
   policy text. `validate_file_location` still accepts `&Value` for stored
   activity and queue data.

## Assertions for the credential and DNS alias rows

These rows must fail on the exact rejection, not only on `ok === false`.

- Credential-bearing URL (F08 item 23): `getFormats` must return code
  `INVALID_URL` with message `Invalid URL provided.`, and `openExternal` must
  return `INVALID_URL` with `Invalid external URL payload.`. A success, or a
  rejection with another code or message, fails the row. The queue still adds
  nothing and skips one link.
- DNS alias to loopback (F08 items 2, 4, and 9): `openExternal` must return
  `INVALID_URL` with `Invalid external URL payload.`, because the handoff check
  resolves the host. `getVideoInfo` and `getFormats` pass the literal-host check
  and then fail inside the fetch, so they must return `INTERNAL_ERROR` with a
  non-empty message. The proxy trace must record a denied `connection` decision
  for `private.test` whose addresses include `127.0.0.1`, written after this
  row started. A trace with no such entry fails the row, since the request then
  never reached the enforcing proxy. No private listener hit is allowed.
