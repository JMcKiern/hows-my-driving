// Driving score from horizontal acceleration only: what the driver controls
// (braking, accelerating, cornering), not road bumps or how the phone is held.
//
// Why horizontal only: two phones recording the same drive, one in a hand
// and one mounted, agreed on horizontal acceleration (r = 0.97) but not on
// vertical shaking (2x apart) or rotation. See README "What the data showed".
//
// Method:
//  1. Gravity direction comes from iOS/Android sensor fusion
//     (accelerationIncludingGravity - acceleration), which uses the gyro, so
//     tilting the phone doesn't leak gravity into the result.
//  2. Remove the vertical part of the acceleration; smooth what's left over
//     ~0.5 s (driver inputs are slow, vibration is fast).
//  3. Only count time when the car is moving (GPS speed) and the phone isn't
//     being handled (very fast rotation).
//  4. Penalty: time above a comfortable level, with bigger excesses counting
//     more, per minute of driving.
//
// The score is 0-100. Agreement with ratings is measured by rank, so SCALE
// only spreads the numbers out; COMFORT and the squared excess are what
// actually decide the ordering. Bump VERSION whenever anything here changes.
(function (root) {
    'use strict';

    const NAME = 'horizontal';
    const VERSION = 'horizontal-v1';

    const COMFORT = 1.5;          // m/s² (about 0.15 g): normal driving stays below this
    const SMOOTH_S = 0.5;         // s, smoothing time constant
    const MOVING_SPEED = 2;       // m/s (about 7 km/h): slower counts as stopped
    const HANDLING_DEG_S = 60;    // deg/s: faster rotation is the phone being handled, not the car
    const MAX_GPS_GAP_S = 5;      // s: further than this from a GPS fix, speed is unknown
    // One 2-second brake at 3.5 m/s² per minute of driving scores 50:
    // penalty (3.5 - 1.5)² × 2 = 8 per minute, and 100 × e^(-8 / SCALE) = 50.
    const SCALE = 8 / Math.LN2;

    // Speed (m/s) at time t, interpolated between GPS fixes; null if unknown.
    function createSpeedLookup(gps) {
        const fixes = (gps || [])
            .filter(p => p.speed !== null && p.speed !== undefined && p.speed >= 0 && (p.acc === null || p.acc === undefined || p.acc <= 50))
            .sort((a, b) => a.t - b.t);
        let j = 0;
        return function speedAt(t) {   // t must not decrease between calls
            if (fixes.length === 0) return null;
            while (j + 1 < fixes.length && fixes[j + 1].t <= t) j++;
            const a = fixes[j], b = fixes[j + 1];
            if (t < a.t) return a.t - t <= MAX_GPS_GAP_S * 1000 ? a.speed : null;
            if (!b) return t - a.t <= MAX_GPS_GAP_S * 1000 ? a.speed : null;
            if (b.t - a.t > 2 * MAX_GPS_GAP_S * 1000) {
                if (t - a.t <= MAX_GPS_GAP_S * 1000) return a.speed;
                if (b.t - t <= MAX_GPS_GAP_S * 1000) return b.speed;
                return null;
            }
            return a.speed + (b.speed - a.speed) * (t - a.t) / (b.t - a.t);
        };
    }

    const has = v => v !== null && v !== undefined;

    // Marks samples where the phone is being handled: rotation, smoothed
    // over 0.25 s, faster than HANDLING_DEG_S.
    function findHandling(T, RX, RY, RZ) {
        const n = T.length;
        const handled = new Array(n).fill(false);
        let rot = 0, prevT = null;
        for (let i = 0; i < n; i++) {
            const dt = prevT === null ? 0 : (T[i] - prevT) / 1000;
            prevT = T[i];
            if (has(RX[i])) {
                const r = Math.hypot(RX[i], RY[i] || 0, RZ[i] || 0);
                const k = dt > 0 && dt <= 1 ? 1 - Math.exp(-dt / 0.25) : 1;
                rot += k * (r - rot);
            }
            handled[i] = rot > HANDLING_DEG_S;
        }
        return handled;
    }

    function scoreDrive(drive) {
        const m = drive.motion;
        const n = m.t.length;
        const col = name => m[name] || [];
        const AX = col('ax'), AY = col('ay'), AZ = col('az');
        const GX = col('gx'), GY = col('gy'), GZ = col('gz');
        const RX = col('rx'), RY = col('ry'), RZ = col('rz');
        const speedAt = createSpeedLookup(drive.gps);

        let prevT = null;
        let smooth = null;                 // smoothed horizontal acceleration vector
        let gravLp = null;                 // fallback gravity estimate when only g is available
        const handled = findHandling(m.t, RX, RY, RZ);
        let penalty = 0, drivingS = 0, harshS = 0, maxH = 0, samples = 0;
        let gravitySource = null;

        for (let i = 0; i < n; i++) {
            const t = m.t[i];
            let dt = prevT === null ? 0 : (t - prevT) / 1000;
            prevT = t;
            if (dt > 1) { dt = 0; smooth = null; }   // recording gap: start smoothing afresh

            const hasA = has(AX[i]), hasG = has(GX[i]);
            let a, grav = null;
            if (hasA && hasG) {
                a = [AX[i], AY[i], AZ[i]];
                grav = [GX[i] - AX[i], GY[i] - AY[i], GZ[i] - AZ[i]];
                gravitySource = gravitySource || 'sensor fusion';
            } else if (hasG) {
                // No separate linear acceleration: estimate gravity by slow low-pass
                const g = [GX[i], GY[i], GZ[i]];
                const k = gravLp && dt > 0 ? 1 - Math.exp(-dt / 1.0) : 1;
                gravLp = gravLp ? gravLp.map((v, c) => v + k * (g[c] - v)) : g.slice();
                grav = gravLp;
                a = g.map((v, c) => v - gravLp[c]);
                gravitySource = gravitySource || 'low-pass';
            } else if (hasA) {
                a = [AX[i], AY[i], AZ[i]];   // can't separate vertical: use all of it
                gravitySource = gravitySource || 'none';
            } else {
                continue;
            }

            let h = a;
            if (grav) {
                const gn = Math.hypot(grav[0], grav[1], grav[2]);
                if (gn > 0) {
                    const u = [grav[0] / gn, grav[1] / gn, grav[2] / gn];
                    const d = a[0] * u[0] + a[1] * u[1] + a[2] * u[2];
                    h = [a[0] - d * u[0], a[1] - d * u[1], a[2] - d * u[2]];
                }
            }

            const ks = smooth && dt > 0 ? 1 - Math.exp(-dt / SMOOTH_S) : 1;
            smooth = smooth ? smooth.map((v, c) => v + ks * (h[c] - v)) : h.slice();
            const hm = Math.hypot(smooth[0], smooth[1], smooth[2]);

            samples++;
            if (dt === 0) continue;
            const speed = speedAt(t);
            const moving = speed === null || speed >= MOVING_SPEED;   // no GPS: count everything
            if (!moving || handled[i]) continue;

            drivingS += dt;
            if (hm > maxH) maxH = hm;
            if (hm > COMFORT) {
                harshS += dt;
                penalty += (hm - COMFORT) * (hm - COMFORT) * dt;
            }
        }

        const perMin = drivingS > 0 ? penalty / (drivingS / 60) : 0;
        return {
            version: VERSION,
            score: Math.round(100 * Math.exp(-perMin / SCALE)),
            features: {
                penaltyPerMin: perMin,
                drivingMin: drivingS / 60,
                harshSeconds: harshS,
                maxHorizontal: maxH,
                gravitySource
            },
            samples
        };
    }

    const api = { NAME, VERSION, scoreDrive };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.HMDScoringHorizontal = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
