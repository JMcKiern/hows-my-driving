// Driver scoring algorithm, shared by the live app (index.html) and the
// offline replay tool (tools/replay.js). Keep this file free of DOM access so
// a recorded drive replays through exactly the code that scored it live.
//
// Input is one raw motion sample at a time:
//   { t,             // ms since trip start (performance.now based)
//     ax, ay, az,    // DeviceMotionEvent.acceleration (m/s², may be null)
//     gx, gy, gz }   // DeviceMotionEvent.accelerationIncludingGravity (m/s²)
//
// Changing anything here changes scores. Bump VERSION when you do, and run
// tools/replay.js over the recorded drives to check the change helps overall.
(function (root) {
    'use strict';

    const VERSION = 'iso2631-v2';
    const G = 9.81;

    const MADGWICK_BETA = 0.1;

    // ISO 2631-1:1997 Annex C comfort thresholds (VDV, m/s^1.75)
    const VDV_NOT_UNCOMFORTABLE = 0.5;
    const VDV_LITTLE_UNCOMFORTABLE = 1.0;
    const VDV_FAIRLY_UNCOMFORTABLE = 1.6;
    const VDV_UNCOMFORTABLE = 2.5;
    const VDV_VERY_UNCOMFORTABLE = 3.2;
    const VDV_EXTREMELY_UNCOMFORTABLE = 5.0;
    const SCORE_VDV_SCALE = VDV_EXTREMELY_UNCOMFORTABLE;

    const CALIBRATION_DURATION = 5000;      // ms
    const CALIBRATION_SAMPLES_NEEDED = 50;
    const CALIBRATION_TIMEOUT = CALIBRATION_DURATION + 1000;

    // Approximate ISO 2631 weighting curves as biquads
    const WK_COEFFS = { b: [0.0675, 0, -0.0675], a: [1, -1.8227, 0.8650] };  // vertical
    const WD_COEFFS = { b: [0.0201, 0, -0.0201], a: [1, -1.9597, 0.9602] };  // horizontal
    const HP_ALPHA = 0.95;

    function calculateComfortScore(vdv) {
        const normalizedVDV = Math.min(1, vdv / SCORE_VDV_SCALE);
        return Math.round(100 * Math.exp(-3 * normalizedVDV));
    }

    function getComfortCategory(vdv) {
        if (vdv < VDV_NOT_UNCOMFORTABLE) return 'Not uncomfortable';
        if (vdv < VDV_LITTLE_UNCOMFORTABLE) return 'A little uncomfortable';
        if (vdv < VDV_FAIRLY_UNCOMFORTABLE) return 'Fairly uncomfortable';
        if (vdv < VDV_UNCOMFORTABLE) return 'Uncomfortable';
        if (vdv < VDV_VERY_UNCOMFORTABLE) return 'Very uncomfortable';
        return 'Extremely uncomfortable';
    }

    function normalizeQuaternion(q) {
        const norm = Math.sqrt(q.w * q.w + q.x * q.x + q.y * q.y + q.z * q.z);
        if (norm === 0) return { w: 1, x: 0, y: 0, z: 0 };
        return { w: q.w / norm, x: q.x / norm, y: q.y / norm, z: q.z / norm };
    }

    // Accelerometer-only Madgwick step (no gyro): estimates gravity direction.
    // `step` is beta * dt (radians). v1 passed beta alone, so every sample
    // moved the estimate 0.1 rad and "down" jittered by ~6°, leaking about
    // 1 m/s² of gravity into the horizontal axes.
    function madgwickUpdateAccelOnly(q, ax, ay, az, step) {
        let norm = Math.sqrt(ax * ax + ay * ay + az * az);
        if (norm === 0) return q;
        ax /= norm; ay /= norm; az /= norm;

        const _2qw = 2 * q.w, _2qx = 2 * q.x, _2qy = 2 * q.y, _2qz = 2 * q.z;
        const _4qx = 4 * q.x, _4qy = 4 * q.y;

        const f1 = _2qx * q.z - _2qw * q.y - ax;
        const f2 = _2qw * q.x + _2qy * q.z - ay;
        const f3 = 1 - _2qx * q.x - _2qy * q.y - az;

        const J11 = -_2qy, J12 = _2qz, J13 = -_2qw, J14 = _2qx;
        const J21 = _2qx, J22 = _2qw, J23 = _2qz, J24 = _2qy;
        const J31 = 0, J32 = -_4qx, J33 = -_4qy, J34 = 0;

        let gw = J11 * f1 + J21 * f2 + J31 * f3;
        let gx = J12 * f1 + J22 * f2 + J32 * f3;
        let gy = J13 * f1 + J23 * f2 + J33 * f3;
        let gz = J14 * f1 + J24 * f2 + J34 * f3;

        norm = Math.sqrt(gw * gw + gx * gx + gy * gy + gz * gz);
        if (norm > 0) { gw /= norm; gx /= norm; gy /= norm; gz /= norm; }

        return normalizeQuaternion({
            w: q.w - step * gw,
            x: q.x - step * gx,
            y: q.y - step * gy,
            z: q.z - step * gz
        });
    }

    function rotateVectorByQuaternion(v, q) {
        const qw = q.w, qx = q.x, qy = q.y, qz = q.z;
        const r00 = 1 - 2 * (qy * qy + qz * qz);
        const r01 = 2 * (qx * qy - qw * qz);
        const r02 = 2 * (qx * qz + qw * qy);
        const r10 = 2 * (qx * qy + qw * qz);
        const r11 = 1 - 2 * (qx * qx + qz * qz);
        const r12 = 2 * (qy * qz - qw * qx);
        const r20 = 2 * (qx * qz - qw * qy);
        const r21 = 2 * (qy * qz + qw * qx);
        const r22 = 1 - 2 * (qx * qx + qy * qy);
        return {
            x: r00 * v.x + r01 * v.y + r02 * v.z,
            y: r10 * v.x + r11 * v.y + r12 * v.z,
            z: r20 * v.x + r21 * v.y + r22 * v.z
        };
    }

    function createBiquadState() {
        return { x1: 0, x2: 0, y1: 0, y2: 0 };
    }

    function biquadFilter(input, coeffs, state) {
        const output = coeffs.b[0] * input + coeffs.b[1] * state.x1 + coeffs.b[2] * state.x2
                     - coeffs.a[1] * state.y1 - coeffs.a[2] * state.y2;
        state.x2 = state.x1;
        state.x1 = input;
        state.y2 = state.y1;
        state.y1 = output;
        return output;
    }

    function createScorer() {
        let prevT = null;
        let calibrating = true;
        let calibrated = false;
        let calibrationSamples = [];
        let rotation = null;              // { cos, sin } phone→car rotation in the horizontal plane
        let orientation = { w: 1, x: 0, y: 0, z: 0 };
        const wk = createBiquadState(), wdX = createBiquadState(), wdY = createBiquadState();
        const hp = { x: 0, y: 0, z: 0, prevIn: { x: 0, y: 0, z: 0 } };
        let vdvAccumX = 0, vdvAccumY = 0, vdvAccumZ = 0, vdvTotal = 0;
        let peakLong = 0, peakLat = 0, peakVert = 0;
        let sampleCount = 0;
        let score = 100;

        function highPass(input, axis) {
            const output = HP_ALPHA * (hp[axis] + input - hp.prevIn[axis]);
            hp.prevIn[axis] = input;
            hp[axis] = output;
            return output;
        }

        function finishCalibration() {
            calibrating = false;
            calibrated = true;
            let avgX = 0, avgY = 0;
            for (const s of calibrationSamples) { avgX += s.x; avgY += s.y; }
            avgX /= calibrationSamples.length;
            avgY /= calibrationSamples.length;

            let sumXX = 0, sumYY = 0, sumXY = 0;
            for (const s of calibrationSamples) {
                const dx = s.x - avgX, dy = s.y - avgY;
                sumXX += dx * dx; sumYY += dy * dy; sumXY += dx * dy;
            }
            if (sumXX + sumYY < 0.1) {
                rotation = { cos: 1, sin: 0 };
                return { calibrated: true, angleDeg: 0, message: 'Calibration: low variance, assuming aligned' };
            }
            const angle = 0.5 * Math.atan2(2 * sumXY, sumXX - sumYY);
            rotation = { cos: Math.cos(-angle), sin: Math.sin(-angle) };
            const angleDeg = angle * 180 / Math.PI;
            return { calibrated: true, angleDeg, message: 'Calibration: rotation ' + angleDeg.toFixed(1) + '°' };
        }

        function skipCalibration() {
            if (!calibrating) return null;
            calibrating = false;
            calibrated = false;
            rotation = { cos: 1, sin: 0 };
            return { calibrated: false, angleDeg: null, message: 'Calibration skipped - using phone orientation' };
        }

        function toCar(phoneX, phoneY) {
            if (!rotation) return { longG: phoneY / G, latG: phoneX / G };
            const carX = rotation.cos * phoneX - rotation.sin * phoneY;
            const carY = rotation.sin * phoneX + rotation.cos * phoneY;
            return { longG: carY / G, latG: carX / G };
        }

        // `withGravity`: the input includes gravity, so the orientation filter
        // can find "down" and gravity is subtracted after rotating to the
        // world frame. Without gravity there is nothing to orient by, so the
        // (already gravity-free) input is used as-is.
        // v1 fed gravity-free acceleration into the orientation filter and then
        // subtracted gravity again, which produced a 1 g step on the first
        // sample: a phone lying still scored ~31.
        function processISO2631(ax, ay, az, dt, withGravity) {
            let lin;
            if (withGravity) {
                if (sampleCount === 0) {
                    // Start the filter already aligned with gravity instead of
                    // converging from "flat" over the first seconds of the drive
                    for (const step of [0.1, 0.01, 0.001, 0.0001]) {
                        for (let i = 0; i < 100; i++) orientation = madgwickUpdateAccelOnly(orientation, ax, ay, az, step);
                    }
                }
                orientation = madgwickUpdateAccelOnly(orientation, ax, ay, az, MADGWICK_BETA * dt);
                const world = rotateVectorByQuaternion({ x: ax, y: ay, z: az }, orientation);
                lin = { x: world.x, y: world.y, z: world.z - G };
            } else {
                lin = { x: ax, y: ay, z: az };
            }
            if (sampleCount === 0) {
                // Avoid a start-up step through the high-pass filter
                hp.prevIn.x = lin.x; hp.prevIn.y = lin.y; hp.prevIn.z = lin.z;
            }
            const hpX = highPass(lin.x, 'x');
            const hpY = highPass(lin.y, 'y');
            const hpZ = highPass(lin.z, 'z');

            const wLong = biquadFilter(hpY, WD_COEFFS, wdY);
            const wLat = biquadFilter(hpX, WD_COEFFS, wdX);
            const wVert = biquadFilter(hpZ, WK_COEFFS, wk);

            vdvAccumX += Math.pow(Math.abs(wLong), 4) * dt;
            vdvAccumY += Math.pow(Math.abs(wLat), 4) * dt;
            vdvAccumZ += Math.pow(Math.abs(wVert), 4) * dt;
            sampleCount++;

            const vdvX = Math.pow(vdvAccumX, 0.25);
            const vdvY = Math.pow(vdvAccumY, 0.25);
            const vdvZ = Math.pow(vdvAccumZ, 0.25);
            const kx = 1.4, ky = 1.4, kz = 1.0;
            vdvTotal = Math.sqrt(Math.pow(kx * vdvX, 2) + Math.pow(ky * vdvY, 2) + Math.pow(kz * vdvZ, 2));

            return {
                vdvTotal, vdvX, vdvY, vdvZ,
                weightedLong: wLong / G,
                weightedLat: wLat / G,
                weightedVert: wVert / G
            };
        }

        // Feed one raw sample. Returns null if the sample has no usable data,
        // otherwise { calibrating, calibration?, ... } where `calibration` is
        // set on the one sample at which calibration finished or was skipped.
        function process(s) {
            const dt = prevT === null ? 0.016 : (s.t - prevT) / 1000;
            prevT = s.t;

            // Prefer acceleration including gravity: the orientation filter needs it
            let ax, ay, az, withGravity;
            if (s.gx !== null && s.gx !== undefined) {
                ax = s.gx || 0; ay = s.gy || 0; az = s.gz || 0; withGravity = true;
            } else if (s.ax !== null && s.ax !== undefined) {
                ax = s.ax || 0; ay = s.ay || 0; az = s.az || 0; withGravity = false;
            } else {
                return null;
            }

            let calibration;
            if (calibrating && s.t > CALIBRATION_TIMEOUT) {
                calibration = skipCalibration();   // then score this sample below
            }
            if (calibrating) {
                calibrationSamples.push({ x: ax, y: ay, z: az });
                const out = { calibrating: true, progress: Math.min(1, calibrationSamples.length / CALIBRATION_SAMPLES_NEEDED) };
                if (calibrationSamples.length >= CALIBRATION_SAMPLES_NEEDED) {
                    out.calibrating = false;
                    out.calibration = finishCalibration();
                }
                return out;
            }

            const car = toCar(ax, ay);
            const iso = processISO2631(car.latG * G, car.longG * G, az, dt, withGravity);

            peakLong = Math.max(peakLong, Math.abs(iso.weightedLong));
            peakLat = Math.max(peakLat, Math.abs(iso.weightedLat));
            peakVert = Math.max(peakVert, Math.abs(iso.weightedVert));
            score = calculateComfortScore(iso.vdvTotal);

            return {
                calibrating: false,
                calibration,
                longG: car.longG,
                latG: car.latG,
                vertG: az / G,
                rawX: ax / G, rawY: ay / G, rawZ: az / G,
                iso,
                score
            };
        }

        function summary() {
            return {
                version: VERSION,
                score: Math.round(score),
                vdvTotal,
                vdvX: Math.pow(vdvAccumX, 0.25),
                vdvY: Math.pow(vdvAccumY, 0.25),
                vdvZ: Math.pow(vdvAccumZ, 0.25),
                comfortCategory: getComfortCategory(vdvTotal),
                peakLong, peakLat, peakVert,
                calibrated,
                samples: sampleCount
            };
        }

        return {
            process,
            skipCalibration,
            summary,
            get calibrating() { return calibrating; },
            get calibrated() { return calibrated; },
            get vdvTotal() { return vdvTotal; },
            get score() { return score; },
            get sampleCount() { return sampleCount; }
        };
    }

    // Score a whole recorded drive (columnar motion arrays as stored by the app).
    function scoreDrive(motion) {
        const scorer = createScorer();
        const n = motion.t.length;
        const col = (name, i) => (motion[name] ? motion[name][i] : null);
        for (let i = 0; i < n; i++) {
            scorer.process({
                t: motion.t[i],
                ax: col('ax', i), ay: col('ay', i), az: col('az', i),
                gx: col('gx', i), gy: col('gy', i), gz: col('gz', i)
            });
        }
        return scorer.summary();
    }

    const api = { VERSION, G, createScorer, scoreDrive, calculateComfortScore, getComfortCategory };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.HMDScoring = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
