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
| `scoring/horizontal.js` | Current candidate score: harsh braking, accelerating and cornering from horizontal acceleration only. Not shown in the app |
| `scoring/iso2631.js` | Old score (ISO 2631 vibration dose), kept only as a reference to compare against |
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
node tools/replay.js --save runs/base.json   # every version in scoring/, against the ratings
# edit scoring/horizontal.js, bump VERSION
node tools/replay.js --compare runs/base.json
```

The replay script scores every drive with every file in `scoring/` side by
side. `--algo <name>` picks which one is shown in detail and saved/compared
(default `horizontal`). To try a different idea, add a new file to
`scoring/` rather than editing one in place, so both can be compared.

Judge a change by whether agreement with the ratings improves across all the
drives, not by whether it fixes one drive. `drives/README.md` has the details.

## What the data showed

From the first four real drives (December 2026), including one drive recorded
on two phones at once, one in a hand and one in a solid mount:

- **Horizontal acceleration (braking, accelerating, cornering) is reliable
  however the phone is held.** The two phones agreed closely (r = 0.97, a
  mean difference of 0.07 m/s²), as long as the gravity direction comes from
  the phone's sensor fusion (`accelerationIncludingGravity - acceleration`),
  which uses the gyro and so follows the phone as it tilts.
- **Vertical shaking and rotation depend on the holder.** The phone in a hand
  read 2x the vertical shaking of the mounted one, and two different solid
  mounts differed 3x in rotation. They measure the road and the mount as much
  as the driver. That's why the ISO 2631 score, which is dominated by vertical
  shaking, scored the same drive 5 on one phone and 9 on the other.
- **Road bumps show up mostly on the vertical and roll axes, driver inputs on
  the horizontal ones,** so a score can largely tell them apart.
- **Picking up or putting down the phone** produces huge spikes (up to
  50 m/s², 700 °/s). Those moments have to be skipped, which the horizontal
  score does using the rotation rate.

