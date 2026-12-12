# How's my driving

A web page that records drives from a phone's motion sensors and GPS, plus a
1–10 rating of the driving from the people in the car. The recordings are
used to design a driving score that matches what people actually feel. The
app doesn't show a score yet.

## Files

| File | What it is |
| --- | --- |
| `index.html` | The app: record a drive, rate it, send the data |
| `recorder.js` | Raw recording to IndexedDB, GPS, screen wake lock, export |
| `scoring.js` | Baseline scoring (ISO 2631 vibration dose). Not shown in the app; the reference new scoring has to beat |
| `tools/replay.js` | Scores recorded drives and measures agreement with the ratings |
| `tools/check-scoring.js` | Sanity checks every scoring version should pass |
| `.github/workflows/pages.yml` | Publishes the app to GitHub Pages with the version stamped in |
| `drives/` | Put received drive files here (git-ignored: they contain GPS traces). See `drives/README.md` for the file format |

## Collecting drives

`.github/workflows/pages.yml` publishes the app to GitHub Pages on every push
to main, stamping the commit hash in. It needs Settings › Pages › Build and
deployment › Source set to "GitHub Actions". The hash is shown at the bottom
of the app's Settings and saved in every drive file (`appVersion`); run
locally, it reads "dev".

Open the page on a phone.
Motion sensors need HTTPS, and on iPhone a tap to grant permission. Keep the
page on screen during the drive: browsers stop sensor events when the screen
locks or the page is in the background.

## Working on the scoring

```sh
node tools/check-scoring.js                  # sanity checks
node tools/replay.js --save runs/base.json   # baseline against the ratings
# edit scoring.js, bump VERSION
node tools/replay.js --compare runs/base.json
```

Judge a change by whether agreement with the ratings improves across all the
drives, not by whether it fixes one drive. `drives/README.md` has the details.
