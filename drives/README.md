# Recorded drives

Drop exported drive files (`drive-*.json.gz` or `.json`) in this folder, then run:

```sh
node tools/replay.js                      # score every drive, compare with the ratings
node tools/replay.js --save runs/base.json
# ...change a file in scoring/ (and bump its VERSION)...
node tools/replay.js --compare runs/base.json
```

Drive files contain GPS traces (home and work locations), so this folder is
git-ignored apart from this README. The repo is public: don't commit drives here.

## Workflow for changing the scoring

1. Save a baseline run (`--save`).
2. Change a file in `scoring/` and bump its `VERSION`, or add a new file
   for a new idea. Run `node tools/check-scoring.js` too.
3. Run with `--compare`. Accept the change only if agreement goes up on the
   **tuning** set. Then check the **holdout** set hasn't got worse. Never
   tune while looking at holdout numbers, or they stop telling you anything.
4. Look at "Biggest score changes": a fix for one drive that moves twenty
   others is a sign of overfitting.

Agreement metrics:
- **spearman**: rank correlation between score and rating (-1 to 1). It only
  cares about order, so the 0–100 vs 1–10 scale difference doesn't matter.
- **pair agreement**: of all pairs of drives that were rated differently, the
  share the algorithm orders the same way. 50% is a coin flip.

## File format (`hows-my-driving/drive`, version 1)

```jsonc
{
  "format": "hows-my-driving/drive", "version": 1,
  "id": 1765530000000,                // trip start, epoch ms
  "startedAt": "...", "endedAt": "...", // ISO; endedAt null if the page died mid-trip
  "complete": true,
  "appVersion": "8c10566",            // commit the app was deployed from; "dev" if run locally, "unknown" in older files
  "durationMs": 1534000,
  "device": { "userAgent": "...", "screen": {...}, "motionInterval": 16.7 },
  "gpsStatus": "active",              // or not-requested / unsupported / error:<code>
  "wakeLock": "active",               // or unsupported / denied
  "rating": {                         // null if not rated
    "overall": 7,                     // 1–10, judging the driving
    "phone": "mount-solid" | "mount-wobbly" | "hand" | "loose" | "pocket",
    "ratedBy": "Sam",                 // name from settings, or null
    "comment": "free text", "ratedAt": "..."
  },
  "marks": [ { "t": 812.4, "type": "page-hidden" } ],  // page-hidden/visible, wakelock-*, gps-error, stop (older files: "rough" passenger taps)
  "distanceM": 12400,
  "routeEndsHiddenM": 300,            // GPS positions this close to the start/end have lat/lon null and "hidden": true
  "motion": {                         // one entry per DeviceMotionEvent, columnar
    "t":  [...],                      // ms since trip start
    "ax": [...], "ay": [...], "az": [...],   // acceleration, gravity removed (m/s², null if unavailable)
    "gx": [...], "gy": [...], "gz": [...],   // accelerationIncludingGravity (m/s²)
    "rx": [...], "ry": [...], "rz": [...]    // rotationRate alpha/beta/gamma (deg/s)
  },
  "gps": [ { "t": ..., "ts": epochMs, "lat": ..., "lon": ..., "acc": m,
             "alt": ..., "altAcc": ..., "speed": m/s, "heading": deg } ]
}
```

Motion axes are the phone's own (x: right edge, y: top edge, z: out of the
screen), whatever the screen orientation. A gap in `motion.t` that lines up
with a `page-hidden` mark means the browser stopped delivering sensor events.
