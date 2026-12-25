# Removed commands: failure inventory

The commands the renderer stopped using leave the shipped app. Six of them stay
for specs as `e2e_<old name>` adapters in `src-tauri/src/e2e_adapters.rs`, built
only with the `e2e` feature. Written before the code. Each row is a way it could
fail and how to check it.

## Release builds

| ID  | Failure                                                                                                                                    | Check                                                                 |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| R1  | A removed command (`get_formats`, `get_video_info`, `show_notification`, `is_packaged`, `is_flatpak`, `get_app_platform`) still answers    | Invoke each old name: Tauri rejects it                                |
| R2  | An adapted command still answers under its old name (`get_settings`, `save_settings`, `download_video`, `add_to_queue`, and the other two) | Invoke each old name: Tauri rejects it                                |
| R3  | An adapter is registered or allowed                                                                                                        | `COMMANDS` and `capabilities/default.json` hold no `e2e_` name        |
| R4  | An adapter name is in the frontend bundle                                                                                                  | Search `dist` after a production `vite build`                         |
| R5  | The activity reply or event still carries complete records                                                                                 | The generated snapshot type has no `entries`; the field is `e2e` only |
| R6  | The renderer still calls a removed `api` method or lacks a permission it needs                                                             | Typecheck; the command map and capability lists match                 |

## The running app

`removed-commands.spec.js` invokes each old name in the E2E build, which
registers none of them either. Its artifact is
`e2e/artifacts/v5-fixes-submit/<stamp>/removed-commands-report.json`.

| ID  | Failure                                                                                             | Check                                                                                                |
| --- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| N1  | A refused name still acts first: saves a setting, adds a row, records activity or starts a download | Settings bytes, queue, activity, saved files, media requests and notifications are unchanged         |
| N2  | Every invoke fails, so each name looks refused                                                      | The same invoke path gets an answer from `get_app_info` and `e2e_get_settings`                       |
| N3  | A probe payload is one the command would refuse anyway, so an answering command changes nothing     | Each payload that could write is one the adapter accepts: a changed theme, a served clip, a new link |

## E2E builds

| ID  | Failure                                                                                             | Check                                                        |
| --- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| A1  | An adapter answers a window other than the main one                                                 | Review: every adapter checks the label first                 |
| A2  | A download adapter starts beside a queue run or a manual download, or words the refusal differently | Specs that call `downloadVideo` while each one runs          |
| A3  | The add adapter skips the size limit, the writability check or the settings read, or counts another | `typed-requests.spec.js`, queue limit and damaged file specs |
| A4  | The save adapter writes outside the save fence, or changes a reply code or message                  | `typed-requests.spec.js`, persistence specs                  |
| A5  | A resolving adapter lets `profileEnabled` reach validation in a well typed payload                  | `typed-requests.spec.js`, `keeps the legacy profile flag`    |
| A6  | A stubbed `api` method no longer reaches the renderer because the hook exposes a copy               | Stubbing specs; the hook adds to the same object             |
| A7  | Activity snapshots lose `entries`, so specs cannot read complete records                            | Specs that read `entries`                                    |

## Live paths that lose a parameter

| ID  | Failure                                                                         | Check                                                     |
| --- | ------------------------------------------------------------------------------- | --------------------------------------------------------- |
| L1  | A lookup stops using the saved cookie choice, playlist mode or proxy            | `lookup-context.spec.js`, `preview-cookies.spec.js`       |
| L2  | A lookup stops being cancellable, or reads settings again after its barrier     | Download process cancellation specs, `lookup-context`     |
| L3  | A download from the screen or a queue add changes its refusals, counts or order | `submit.spec.js`, `rows.spec.js`, `cancel.spec.js`        |
| L4  | The updater reads Flatpak or packaged state differently                         | Updater engine and Flatpak notice specs                   |
| L5  | Existing queue, activity or settings files stop loading                         | Persistence acceptance and long-term persistence runs     |
| L6  | The splash window or the app version display loses the version                  | `rows.spec.js` app info check; splash keeps its own grant |
