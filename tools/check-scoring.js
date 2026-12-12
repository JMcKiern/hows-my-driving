#!/usr/bin/env node
// Sanity checks for scoring.js: properties any sensible driving score should
// have, whatever the formula. These are deliberately NOT target scores for
// particular drives; how good the scoring is comes from tools/replay.js
// against human ratings.
//
//   node tools/check-scoring.js
'use strict';

const path = require('path');
const { scoreDrive, VERSION } = require(path.join(__dirname, '..', 'scoring.js'));

const G = 9.81;
const RATE = 60;

// Synthetic drive: phone pitched by `tiltRad`, small sensor noise, and
// braking pulses of `brake` m/s² along the direction of travel.
function synthDrive({ seconds = 60, tiltRad = 0, noise = 0.05, brake = 0, gravity = true, seed = 1 }) {
    let s = seed;
    const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647 - 0.5; };
    const m = { t: [], ax: [], ay: [], az: [], gx: [], gy: [], gz: [] };
    const gv = [0, G * Math.sin(tiltRad), G * Math.cos(tiltRad)];
    for (let i = 0; i < seconds * RATE; i++) {
        const t = i / RATE;
        const b = brake && ((t > 20 && t < 23) || (t > 40 && t < 42)) ? brake : 0;
        const a = [rnd() * noise, rnd() * noise + b * Math.cos(tiltRad), rnd() * noise - b * Math.sin(tiltRad)];
        m.t.push(i * 1000 / RATE);
        m.ax.push(a[0]); m.ay.push(a[1]); m.az.push(a[2]);
        m.gx.push(gravity ? a[0] + gv[0] : null);
        m.gy.push(gravity ? a[1] + gv[1] : null);
        m.gz.push(gravity ? a[2] + gv[2] : null);
    }
    return m;
}

const score = opts => scoreDrive(synthDrive(opts)).score;

let failures = 0;
function check(name, ok, detail) {
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`);
    if (!ok) failures++;
}

console.log(`Checking ${VERSION}\n`);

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

const empty = scoreDrive({ t: [0, 16, 33], ax: [null, null, null], gx: [null, null, null] });
check('samples with no data are ignored', empty.samples === 0 && empty.score === 100, 'score ' + empty.score);

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
