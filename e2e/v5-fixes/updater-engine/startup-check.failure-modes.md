# Startup update check: failure inventory

The check runs in Rust once per process, 2 seconds after the renderer reported
ready. Written before the code. Spec: `startup-check.spec.js`. An E2E command
reads what each launch decided and re-arms the check, and a local signed feed
counts the requests.

| ID  | Failure                                                              |
| --- | -------------------------------------------------------------------- |
| S1  | The launch never decides, or decides more than once                  |
| S2  | A page reload runs a second check                                    |
| S3  | The check ignores `checkUpdatesOnStartup` off                        |
| S4  | An unpackaged app asks the feed                                      |
| S5  | A first launch is checked while setup is open                        |
| S6  | Finishing or skipping setup does not run the check, or runs it twice |
| S7  | A later settings save runs the check again                           |
| S8  | The check is reported as a manual one                                |
| S9  | The setting is read at launch and not when the check runs            |
| S10 | The renderer still runs its own check, so the feed is asked twice    |

## Not covered by E2E

- The Store build skips the check. The channel is fixed at compile time.
- No check after shutdown began. A real shutdown ends the process or destroys
  the window, so nothing is left to drive or observe it.
