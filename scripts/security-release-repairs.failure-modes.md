# Release packaging and proof failure inventory

Written before implementation. Fixture coverage stays in the existing
`security-release-repairs.test.mjs` suite and uses disposable directories.

## D1: Windows signing selection

1. The reused Cargo release folder contains `unrelated.exe`. The recording
   signer must receive only `rosi.exe` and the three expected ROSI sidecars.
2. Any expected ROSI runtime executable is missing or is a directory. The
   build must fail with its exact expected path before signing any file.
3. A target path contains an unexpected executable name or path traversal.
   The plan must remain fixed to the known runtime filenames.

## D2: release attachment coverage

4. A required installer, signature, checksum, updater feed, build record, or
   legacy-feed file is missing. Draft verification must fail.
5. A pre-existing attachment has no verification rule. Verification must name
   the unmanaged attachment and block publication.
6. A known optional Linux ARM64 artifact is present without its complete
   installer, sidecar, checksum, manifest, signature, and build-record set.
   Verification must treat the optional set as enabled and fail on omissions.
7. Duplicate attachment names are supplied. Verification must fail rather
   than letting a map or Set hide one of them.

## V3: installed npm identity

8. Installed Vite or Tauri CLI differs from the package lock while the lock
   file itself is unchanged. A full E2E report and release proof must record
   and reject the mismatch.
9. A required installed package is absent or has an unreadable package file.
   Full proof must fail with the package name.
10. Installed package versions match package-lock. The report records the
    lock and installed versions and the full-proof check accepts that identity.
11. Direct dependencies match the lock but a transitive package differs, such
    as `@npmcli/promise-spawn` installed at 9.0.2 while the lock pins 9.0.3.
    The identity must record every lock package path and reject the mismatch.
12. The same package name appears at two nested lock paths with different
    versions. Each path must be recorded separately; a match at one path must
    not hide a stale copy at the other.
13. A lock path is an alias, so its basename differs from the installed package
    name. The identity must reconcile the lock entry's `name` and version with
    the installed package instead of rejecting it or keying it by package name.
14. An optional package, or one whose `os`/`cpu` fields exclude this host, is
    absent. It must be recorded as absent and allowed. A missing non-optional,
    host-compatible package must fail with its lock path.
15. A full E2E report carries the old direct-only identity. It must be rejected
    as stale even when every direct package still matches, so transitive drift
    cannot pass silently.

## B1: workspace bootstrap yt-dlp assets

16. A host fetch leaves a stale non-host yt-dlp binary on disk. The following
    integrity check sees every local binary, so bootstrap must refresh all
    tracked assets before the check runs.
17. Refreshing assets during bootstrap must not change the pinned yt-dlp
    version, manifest, or notices.

## D6: macOS sidecar entitlements

18. The host or FFmpeg/ffprobe sidecar receives the yt-dlp-only exceptions.
    Bundle verification must reject the signature.
19. The yt-dlp sidecar lacks either required exception, or a sidecar signature
    belongs to a different TeamIdentifier. Bundle verification must reject it.
20. Finalization signs the host before special-entitlement sidecars or omits the
    outer app seal. The fixture plan must keep sidecars first and app last.
21. DMG replacement fails while staging a writable image. The original image
    must remain untouched and the temporary mount must be detached.

## D8: vulnerable development tar dependency

22. A package-lock node for `tar` remains below 8.0.2. The audited development
    graph must resolve GHSA-25mm-r35j-6hgm and GHSA-7c32-79xj-j3jp without an
    exception.
23. package.json override and package-lock disagree, or the override is not
    represented in the lock. The repository regression must fail.
