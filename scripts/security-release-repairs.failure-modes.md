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

## D6: macOS sidecar entitlements

11. The host or FFmpeg/ffprobe sidecar receives the yt-dlp-only exceptions.
    Bundle verification must reject the signature.
12. The yt-dlp sidecar lacks either required exception, or a sidecar signature
    belongs to a different TeamIdentifier. Bundle verification must reject it.
15. Finalization signs the host before special-entitlement sidecars or omits the
    outer app seal. The fixture plan must keep sidecars first and app last.
16. DMG replacement fails while staging a writable image. The original image
    must remain untouched and the temporary mount must be detached.

## D8: vulnerable development tar dependency

13. A package-lock node for `tar` remains below 8.0.2. The audited development
    graph must resolve GHSA-25mm-r35j-6hgm and GHSA-7c32-79xj-j3jp without an
    exception.
14. package.json override and package-lock disagree, or the override is not
    represented in the lock. The repository regression must fail.
