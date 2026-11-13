# Overtone for Mac (desktop/)

A native Mac app around the local Overtone engine. It uses Electron, so it runs the same Chromium engine as Chrome: Web MIDI, AudioWorklet and the mic all work unchanged.

## Build and install

```bash
desktop/build-mac.sh            # builds the web app, packages, signs ad hoc, installs /Applications/Overtone.app
desktop/build-mac.sh --no-install --skip-frontend
```

- Electron 44.10.0 and @electron/packager 20.3.0, pinned in `package.json`.
- The Electron download is cached in `.cache/electron`.
- The app is built in `~/Library/Caches/Overtone-build` and moved into `/Applications` (about 290 MB on the internal disk).
- **This Mac only:** it is signed ad hoc, with no Developer ID and no notarization. A public build is a separate job: see `docs/spec.md` §13.
- **First launch of each build:** macOS asks "Overtone would like to access files on a removable volume". Click **Allow**: the engine lives on the SSD. While the prompt is open the splash says so. If you refuse, the app explains how to turn it on (System Settings ▸ Privacy & Security ▸ Files & Folders ▸ Overtone ▸ Removable Volumes). An ad-hoc signature changes with every build, so macOS asks again after each rebuild. A stable signing identity (the public-release work) ends that.

## What the app does

- **Starts the engine.** It checks that the project folder is there (`package.json` → `overtone.root`, which is the SSD). It reuses an engine already answering on `127.0.0.1:8765`, or starts `run.sh --no-open` in its own process group. While it waits, it shows a splash with run.sh's progress.
- **Stops the engine on quit,** but only one it started itself.
- **When things go wrong:**
  - The drive is missing: you get "Connect the Overtone drive" with Try Again.
  - The engine stops while the app is open (for example, the SSD disconnects): you get a dialog with Restart Engine, Show Log and Quit.
- **The window:** a dark window with no system title bar. The workspace's menu bar is the title bar: the window buttons sit at its left end, and you drag the window by it. Size and position are remembered.
- **Permissions:** the microphone (macOS asks once) and MIDI are granted, but only to the engine's own pages. Other links open in your browser.
- **Opening songs:** "Open With → Overtone", dropping files on the Dock icon, and dropping them in the window all import through the normal importer.
- **Native menus:** only the standard Mac items (app, Edit, View, Window, Help ▸ Show Engine Log / Show Project Folder / Open in Browser / Restart Engine). The workspace keeps its own menus and shortcuts (⌘I, ⌘K, ⌘,, ⌘+).

The engine log is at `~/Library/Logs/Overtone/engine.log`.

## Self-test

```bash
/Applications/Overtone.app/Contents/MacOS/Overtone --self-test [audio files…]
```

The self-test:
1. Starts the app hidden and loads the workspace.
2. Checks the desktop bridge, title-bar layout, engine connection and MIDI permission.
3. Imports any audio files given through the Open With path, then deletes them.
4. Prints `overtone-self-test {json}` and quits (exit code 0 means ok).

Set `OVERTONE_SELF_TEST_SHOT=<file.png>` to also save a screenshot.

## Files

| File | Purpose |
|---|---|
| `main.js` | main process: engine lifecycle, window, permissions, menu, file opening, self-test |
| `preload.js` | `window.overtoneDesktop` bridge; marks `<html data-desktop="darwin">` (and `data-fullscreen`) |
| `splash.html` | start-up screen |
| `build/icon.svg` → `build/icon.icns` | app icon (rendered with Chrome, `sips`, `iconutil`) |
| `build/Info.extra.plist` | microphone usage text, audio document types, category |
| `build-mac.sh` | build, sign, install |

Frontend side: `frontend/src/shell/desktop.ts` (file-open bridge), `shell/engineHint.ts` (desktop-aware "start the engine" hints), and the `:root[data-desktop='darwin']` rules in `shell/shell.css`.
