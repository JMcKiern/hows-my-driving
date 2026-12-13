#!/usr/bin/env node
// Sanity checks for every scoring version in scoring/: properties any sensible
// driving score should have, whatever the formula. These are deliberately NOT
// target scores for particular drives; how good a score is comes from
// tools/replay.js against human ratings.
//
//   node tools/check-scoring.js
//
// Versions marked REFERENCE (kept only for comparison) are checked and
// printed, but their failures don't fail the run.
'use strict';

const fs = require('fs');
const path = require('path');

const SCORING_DIR = path.join(__dirname, '..', 'scoring');
const algorithms = fs.readdirSync(SCORING_DIR).filter(f => f.endsWith('.js')).sort()
    .map(f => require(path.join(SCORING_DIR, f)));

const G = 9.81;
const RATE = 60;

// Synthetic drive: phone pitched by `tiltRad`, small sensor noise, braking
// pulses of `brake` m/s² along the direction of travel, and optional vertical
// road bumps of `bumps` m/s². GPS says the car is moving at 15 m/s throughout.
function synthDrive({ seconds = 60, tiltRad = 0, noise = 0.05, brake = 0, bumps = 0, gravity = true, seed = 1 }) {
    let s = seed;
    const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647 - 0.5; };
    const m = { t: [], ax: [], ay: [], az: [], gx: [], gy: [], gz: [] };
    const gv = [0, G * Math.sin(tiltRad), G * Math.cos(tiltRad)];
    for (let i = 0; i < seconds * RATE; i++) {
        const t = i / RATE;
        const b = brake && ((t > 20 && t < 23) || (t > 40 && t < 42)) ? brake : 0;
        // A bump: a short up-down jolt every 5 s, in the car's vertical direction
        const phase = t % 5;
        const v = bumps && phase < 0.3 ? bumps * Math.sin(phase / 0.3 * 2 * Math.PI) : 0;
        const a = [
            rnd() * noise,
            rnd() * noise + b * Math.cos(tiltRad) + v * Math.sin(tiltRad),
            rnd() * noise - b * Math.sin(tiltRad) + v * Math.cos(tiltRad)
        ];
        m.t.push(i * 1000 / RATE);
        m.ax.push(a[0]); m.ay.push(a[1]); m.az.push(a[2]);
        m.gx.push(gravity ? a[0] + gv[0] : null);
        m.gy.push(gravity ? a[1] + gv[1] : null);
        m.gz.push(gravity ? a[2] + gv[2] : null);
    }
    const gps = [];
    for (let t = 0; t <= seconds; t++) gps.push({ t: t * 1000, speed: 15, acc: 5 });
    return { motion: m, gps };
}

let hardFailures = 0;
for (const algo of algorithms) {
    const score = opts => algo.scoreDrive(synthDrive(opts)).score;
    let failures = 0;
    const check = (name, ok, detail) => {
        console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`);
        if (!ok) failures++;
    };

    console.log(`\n${algo.VERSION}${algo.REFERENCE ? ' (reference only: failures are reported, not fatal)' : ''}`);

    for (const gravity of [true, false]) {
        const label = gravity ? 'with gravity' : 'gravity-free only';
        const still = score({ noise: 0.001, gravity });
        check(`still phone scores near 100 (${label})`, still >= 95, 'score ' + still);
    }

    const flat = score({ brake: 4 }), tilted = score({ brake: 4, tiltRad: 1.1 });
    check('tilting the phone 63° changes a braking drive by at most 10 points', Math.abs(flat - tilted) <= 10, `${flat} flat vs ${tilted} tilted`);

    const byBrake = [0, 2, 4, 6].map(brake => score({ brake }));
    check('harder braking never scores better', byBrake.every((v, i) => i === 0 || v <= byBrake[i - 1]), 'brake 0/2/4/6 m/s² → ' + byBrake.join('/'));
    check('hard braking (6 m/s²) scores well below a smooth drive', byBrake[0] - byBrake[3] >= 30, `${byBrake[0]} vs ${byBrake[3]}`);

    const smooth = score({}), bumpy = score({ bumps: 4 });
    check('vertical road bumps barely change the score', Math.abs(smooth - bumpy) <= 10, `${smooth} smooth road vs ${bumpy} bumpy road`);

    const empty = algo.scoreDrive({ motion: { t: [0, 16, 33], ax: [null, null, null], gx: [null, null, null] }, gps: [] });
    check('samples with no data are ignored', empty.samples === 0 && empty.score === 100, 'score ' + empty.score);

    if (!algo.REFERENCE) hardFailures += failures;
}

console.log(hardFailures ? `\n${hardFailures} check(s) failed.` : '\nAll checks passed.');
process.exit(hardFailures ? 1 : 0);
