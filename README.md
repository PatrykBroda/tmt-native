# TMTCams

Desktop streaming app for TMT models (formerly "TMT Native"). One window: log in, press
**GO LIVE**, and the show goes out to every connected site at once, with chat, tips, a
tip goal, tip menu and toy control in the same place.

- `electron/` — the app (Electron 33). Bundles OBS Studio 31 + obs-multi-rtmp and drives
  it over obs-websocket; the model never sees OBS.
- `backend/routes/desktopApi.js` — the `/api/desktop/*` routes served by
  admin.agencytmt.com (reference copy; deployed separately).

## Names and identity

| Thing | Value | Notes |
|---|---|---|
| Product name (on screen, shortcuts, exe) | `TMTCams` | one word |
| Installer | `TMTCams-Setup-<version>.exe` / `.dmg` | |
| appId | `com.agencytmt.native` | **do not change** — existing installs upgrade in place |
| package `name` | `tmt-native` | **do not change** — it names the settings folder |
| Settings / login folder | `%APPDATA%\tmt-native` | pinned in `main.js`, unchanged by the rename |

## Develop

```bash
cd electron
npm install
# if npm blocks install scripts:
#   npm approve-scripts electron && npm rebuild electron && git checkout package*.json
npm start
```

`electron/obs/` (the portable OBS bundle) and `electron/secrets.js` are not in git.
The release workflow (`.github/workflows/release.yml`) shows how the OBS bundle is assembled; see
`electron/secrets.example.js` for the optional admin-overview credentials.

Useful environment variables (development / tests only):

| Variable | Purpose |
|---|---|
| `API_BASE` | Use another backend instead of `https://admin.agencytmt.com` |
| `OBS_WS_PORT` | Port for the bundled OBS websocket |
| `TMT_TEST_HOOKS=1` | Enables test-only IPC hooks |
| `TMT_ALLOW_MULTI=1` | Allow a second copy of the app (tests) |

## Test

```bash
cd electron
npm test                              # unit tests (no app window)

# App-level tests (launch the real app with a throwaway profile):
node scripts/test-app.mjs             # smoke test
node scripts/test-ux-e2e.mjs          # checklist, GO LIVE button, confirms
node scripts/test-toys-e2e.mjs        # toys against a fake toy server
node scripts/test-live-e2e.mjs        # full flow, see below
node scripts/shot-small.mjs           # screenshots + clipping scan at small window sizes
```

`test-live-e2e.mjs` never touches a real site: it starts a local mock of the backend and a
local RTMP sink (ffmpeg, set `FFMPEG=<path to ffmpeg>`), then drives the real app and the
bundled OBS through login → GO LIVE → connection drop and recovery → END SHOW → send
logs → closing the window while live. Set `TMT_APP_EXE=<path to TMTCams.exe>` to run the
same flow against an installed build.

## Build

```bash
cd electron
node scripts/build-release.js         # -> dist/TMTCams-Setup-<version>.exe
```

The build never publishes anything. `--desktop` additionally copies the installer to the
Desktop (dev box convenience).

## Release

Publishing is a deliberate, separate step:

- `node scripts/upload-release.js` uploads `dist/TMTCams-Setup-<version>.exe` to the
  dashboard (needs `DASHBOARD_USER` / `DASHBOARD_PASS`), which is what the in-app
  "Check for updates" compares against and where the download link points.
- Pushing a `v*` tag runs `.github/workflows/release.yml`, which builds Windows + macOS
  and uploads both. **Only tag when the release is approved.**

## Support logs

The app keeps a local log in `%APPDATA%\tmt-native\logs\app.log` (rotated at 2 MB).
**Settings → Send logs to support** (also on the login screen) uploads the recent log
with stream keys, passwords and tokens removed; if the server cannot be reached it saves
`TMTCams-support-report.txt` and shows the file so it can be sent by hand.
