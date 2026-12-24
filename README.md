# Image Seek

Windows desktop app (Electron) for identifying images and finding higher-resolution versions.

- **Lookups** — add a folder as *Identify* or *Higher res*; each file runs through IQDB, SauceNAO, ascii2d and trace.moe. Booru posts are read for series / character / artist tags and full-size dimensions.
- **Browser** — tabs linked to a file; downloads and right-click → Save image go into that file's folder. History, built-in ad blocking or uBlock Origin Lite, Dark Reader dark mode, Chrome Web Store extensions ("I still don't care about cookies" preinstalled), Firefox cookie and password import, autofill.
- **Downloads** — every download and what it's linked to; unlink, relink, recycle or sort.
- **Compare** — original vs downloads side by side / stacked / grid with synced zoom, stats with the best highlighted; keep some, the rest go to the Recycle Bin, then sort the kept ones.
- **Sort log** — every move with undo (Ctrl+Z undoes the last one).

## Install and update

Each release is `ImageSeek-vX.Y.Z-windows.zip`, holding `ImageSeek\App\`. Put that `App` folder somewhere (e.g. `E:\Pictures\Image Seek\App`). Data lives next to it in `Data`, and downloads / sorted files default to `Downloads` and `Sorted` (both changeable in Settings), so nothing in them needs copying between versions.

**To update, press Update** (Settings → About, the status-bar chip, or the message at start-up). It downloads the new version, checks it, swaps it in and opens Image Seek again. Tether on your phone can do the same from the app's tile. By hand: close Image Seek and replace the `App` folder.

`ImageSeek.exe --quit` closes a running copy properly (it opens nothing if none is running).

## Build

GitHub Actions builds the portable exe on every push to `main`, packs it as the release zip (with `app-info.json` and `apply-update.ps1`), runs the update test in `tools/updates/test-update.ps1`, and publishes it as a GitHub Release (`v<version from package.json>`, notes from `RELEASE_NOTES.md`). `npm test` runs the parser / import / sorting tests.

`tools/updates/` and `src/main/app-updater.js` are the shared updates kit, copied unchanged; `src/main/updates.js` is this app's part.
