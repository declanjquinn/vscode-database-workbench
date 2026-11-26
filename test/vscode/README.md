# Real workbench UI gate

`production-ui.test.mjs` launches a disposable Linux VS Code profile under
`xvfb-run`, installs the freshly packaged VSIX into that isolated profile, and
seeds two passwordless fixture users in the isolated databases. The integration
launcher also provisions a per-run marker credential; the test refuses to write
unless that credential authenticates on both database endpoints.
The test drives the visible workbench over Electron CDP and checks production confirmations
against the rows in each database. It renames a saved production query with a
pending update, checks that the first Run reports transaction loss, and verifies
that the next Run sees the original value on a new session. After restarting
VS Code with staging active, it checks the session-loss warning, the new database
session ID, and the restored production target. An independent copy must acknowledge
the old session and choose a target before running.
The test records the confirmation text and restored target in a temporary
`observed-prompts.json` artifact.

Use Node.js 22.18.0 or newer and set `VSCODE_BIN` to a Linux VS Code executable. The command packages the extension, creates fresh database fixtures, and removes them after the test. An old `DBCLIENT_TEST_ENV_FILE` is intentionally rejected unless it contains the current run's marker credential.

```sh
VSCODE_BIN=/path/to/VSCode-linux-x64/code npm run test:vscode
```

The test uses only `127.0.0.1`, a scratch workspace, and per-run `/tmp`
profile/artifact directories. It never reads or writes the user's editor
profile.
