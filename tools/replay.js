#!/usr/bin/env node
// Replay recorded drives through scoring.js and measure how well the scores
// agree with the human ratings.
//
//   node tools/replay.js [files or folders...]   (default: drives/)
//
// Options:
//   --save <file>      write per-drive results + metrics to a JSON file
//   --compare <file>   compare against a previously saved run: shows the
//                      change in agreement and the drives whose score moved most
//   --holdout <frac>   fraction of drives held out from tuning (default 0.2).
//                      Membership is fixed per drive id, so it never changes
//                      between runs. Tune on the "tuning" numbers; only look at
//                      "holdout" to check a change generalises.
//   --verbose          show every drive, not just the summary table
//
// The rule that stops overfitting: a scoring change is only an improvement if
// agreement goes up across the drives, not just on the one you were looking at.
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const scoring = require(path.join(__dirname, '..', 'scoring.js'));

const FORMAT = 'hows-my-driving/drive';

// ---------- args ----------
function parseArgs(argv) {
    const opts = { inputs: [], save: null, compare: null, holdout: 0.2, verbose: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--save') opts.save = argv[++i];
        else if (a === '--compare') opts.compare = argv[++i];
        else if (a === '--holdout') opts.holdout = parseFloat(argv[++i]);
        else if (a === '--verbose' || a === '-v') opts.verbose = true;
        else if (a === '--help' || a === '-h') { opts.help = true; }
        else opts.inputs.push(a);
    }
    if (opts.inputs.length === 0) opts.inputs.push(path.join(__dirname, '..', 'drives'));
    return opts;
}

// ---------- loading ----------
function listFiles(inputs) {
    const files = [];
    for (const input of inputs) {
        if (!fs.existsSync(input)) { console.warn('Not found: ' + input); continue; }
        const st = fs.statSync(input);
        if (st.isDirectory()) {
            for (const name of fs.readdirSync(input).sort()) {
                if (/\.json(\.gz)?$/.test(name)) files.push(path.join(input, name));
            }
        } else {
            files.push(input);
        }
    }
    return files;
}

function loadDrive(file) {
    let buf = fs.readFileSync(file);
    if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
    const drive = JSON.parse(buf.toString('utf8'));
    if (drive.format !== FORMAT) throw new Error('not a drive file (format=' + drive.format + ')');
    if (!drive.motion || !Array.isArray(drive.motion.t)) throw new Error('no motion data');
    return drive;
}

function isHoldout(id, fraction) {
    const h = crypto.createHash('sha1').update(String(id)).digest();
    return h.readUInt32BE(0) / 0xffffffff < fraction;
}

// ---------- stats ----------
function mean(xs) { return xs.reduce((a, b) => a + b, 0) / xs.length; }

function pearson(xs, ys) {
    if (xs.length < 3) return null;
    const mx = mean(xs), my = mean(ys);
    let num = 0, dx = 0, dy = 0;
    for (let i = 0; i < xs.length; i++) {
        num += (xs[i] - mx) * (ys[i] - my);
        dx += (xs[i] - mx) ** 2;
        dy += (ys[i] - my) ** 2;
    }
    if (dx === 0 || dy === 0) return null;
    return num / Math.sqrt(dx * dy);
}

function ranks(xs) {
    const idx = xs.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
    const r = new Array(xs.length);
    for (let i = 0; i < idx.length;) {
        let j = i;
        while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
        const avg = (i + j) / 2 + 1;   // ties share the average rank
        for (let k = i; k <= j; k++) r[idx[k][1]] = avg;
        i = j + 1;
    }
    return r;
}

function spearman(xs, ys) {
    if (xs.length < 3) return null;
    return pearson(ranks(xs), ranks(ys));
}

// Of all pairs of drives the humans rated differently, the fraction the
// algorithm puts in the same order. 0.5 = coin flip, 1.0 = perfect.
function pairAgreement(scores, ratings) {
    let agree = 0, total = 0;
    for (let i = 0; i < scores.length; i++) {
        for (let j = i + 1; j < scores.length; j++) {
            const dr = ratings[i] - ratings[j];
            if (dr === 0) continue;
            total++;
            const ds = scores[i] - scores[j];
            if (ds === 0) agree += 0.5;
            else if (Math.sign(ds) === Math.sign(dr)) agree++;
        }
    }
    return total ? { value: agree / total, pairs: total } : null;
}

function metrics(results) {
    const rated = results.filter(r => r.rating !== null);
    const scores = rated.map(r => r.score), ratings = rated.map(r => r.rating);
    const pa = pairAgreement(scores, ratings);
    return {
        n: rated.length,
        spearman: spearman(scores, ratings),
        pearson: pearson(scores, ratings),
        pairAgreement: pa ? pa.value : null,
        pairs: pa ? pa.pairs : 0
    };
}

// ---------- formatting ----------
const fmt = (v, dp = 2) => (v === null || v === undefined || Number.isNaN(v)) ? '–' : Number(v).toFixed(dp);
const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);
const pct = v => (v === null || v === undefined ? '–' : fmt(v * 100, 0) + '%');

function fmtMetrics(m) {
    if (m.n < 3) return `n=${m.n} (need at least 3 rated drives)`;
    return `n=${m.n}  spearman=${fmt(m.spearman)}  pearson=${fmt(m.pearson)}  pair agreement=${m.pairs ? fmt(m.pairAgreement * 100, 0) + '%' : '–'} of ${m.pairs} pairs`;
}

function fmtDuration(ms) {
    const s = Math.round(ms / 1000);
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

// ---------- main ----------
function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 19).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
        return;
    }

    const files = listFiles(opts.inputs);
    if (files.length === 0) {
        console.log('No drive files found. Put exported .json.gz drives in drives/ (see drives/README.md).');
        return;
    }

    const results = [];
    const seen = new Map();
    for (const file of files) {
        let drive;
        try { drive = loadDrive(file); } catch (e) { console.warn(`Skipping ${path.basename(file)}: ${e.message}`); continue; }
        if (seen.has(drive.id)) {
            // The same drive sent twice (e.g. re-sent after editing the rating): keep the later rating
            const prev = seen.get(drive.id);
            const newer = drive.rating && (!prev.rating || (drive.rating.ratedAt || '') > (prev.rating.ratedAt || ''));
            console.warn(`Duplicate drive ${drive.id}: ${path.basename(file)} and ${prev.file}; using ${newer ? path.basename(file) : prev.file}`);
            if (!newer) continue;
            results.splice(results.findIndex(r => r.id === drive.id), 1);
        }
        seen.set(drive.id, { file: path.basename(file), rating: drive.rating });
        const s = scoring.scoreDrive(drive.motion);
        const rating = drive.rating && typeof drive.rating.overall === 'number' ? drive.rating.overall : null;
        results.push({
            id: drive.id,
            file: path.basename(file),
            startedAt: drive.startedAt,
            durationMs: drive.durationMs,
            complete: drive.complete,
            rating,
            ratedBy: drive.rating ? (drive.rating.ratedBy || null) : null,
            phone: drive.rating ? drive.rating.phone : null,
            comment: drive.rating ? drive.rating.comment : '',
            liveScore: drive.live ? drive.live.score : null,
            liveVersion: drive.live ? drive.live.version : null,
            score: s.score,
            vdvX: s.vdvX, vdvY: s.vdvY, vdvZ: s.vdvZ, vdvTotal: s.vdvTotal,
            calibrated: s.calibrated,
            samples: drive.motion.t.length,
            gpsFixes: (drive.gps || []).length,
            holdout: isHoldout(drive.id, opts.holdout)
        });
    }

    results.sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));

    // Per-drive table
    if (opts.verbose || results.length <= 40) {
        console.log(`\nScoring ${scoring.VERSION}: ${results.length} drive(s)\n`);
        console.log(pad('drive', 22) + pad('set', 8) + lpad('dur', 6) + lpad('rating', 7) + lpad('score', 6) + lpad('live', 6) +
            lpad('vdvX', 6) + lpad('vdvY', 6) + lpad('vdvZ', 6) + '  ' + pad('phone', 13) + pad('rated by', 10) + 'comment');
        for (const r of results) {
            const live = r.liveScore === null ? '–' : (r.liveScore === r.score || r.liveVersion !== scoring.VERSION ? String(r.liveScore) : r.liveScore + '!');
            console.log(
                pad((r.startedAt || '').replace('T', ' ').slice(0, 16) + (r.complete ? '' : '*'), 22) +
                pad(r.holdout ? 'holdout' : 'tuning', 8) +
                lpad(fmtDuration(r.durationMs || 0), 6) +
                lpad(r.rating === null ? '–' : r.rating, 7) +
                lpad(r.score, 6) + lpad(live, 6) +
                lpad(fmt(r.vdvX), 6) + lpad(fmt(r.vdvY), 6) + lpad(fmt(r.vdvZ), 6) + '  ' +
                pad(r.phone || '–', 13) + pad(r.ratedBy || '–', 10) +
                (r.comment || '').replace(/\s+/g, ' ').slice(0, 60)
            );
        }
        if (results.some(r => !r.complete)) console.log('  * recording did not finish cleanly');
        if (results.some(r => r.liveScore !== null && r.liveVersion === scoring.VERSION && r.liveScore !== r.score)) {
            console.log('  ! replayed score differs from the score shown live with the same scoring version');
            console.log('    (small differences come from rounding in the export; large ones mean replay is not faithful)');
        }
    }

    const all = metrics(results);
    const tuning = metrics(results.filter(r => !r.holdout));
    const holdout = metrics(results.filter(r => r.holdout));
    console.log(`\nAgreement with human ratings (${scoring.VERSION})`);
    console.log('  tuning:   ' + fmtMetrics(tuning));
    console.log('  holdout:  ' + fmtMetrics(holdout));
    console.log('  all:      ' + fmtMetrics(all));

    const groups = {};
    for (const r of results) if (r.rating !== null) (groups[r.phone || 'unknown'] = groups[r.phone || 'unknown'] || []).push(r);
    if (Object.keys(groups).length > 1) {
        console.log('\nBy phone placement:');
        for (const [k, rs] of Object.entries(groups)) console.log('  ' + pad(k, 14) + fmtMetrics(metrics(rs)));
    }
    const byRater = {};
    for (const r of results) if (r.rating !== null) (byRater[r.ratedBy || 'unnamed'] = byRater[r.ratedBy || 'unnamed'] || []).push(r);
    if (Object.keys(byRater).length > 1) {
        console.log('\nBy rater (people use the scale differently; mean rating shows their bias):');
        for (const [k, rs] of Object.entries(byRater)) {
            console.log('  ' + pad(k, 14) + 'mean rating ' + fmt(mean(rs.map(r => r.rating)), 1) + '  ' + fmtMetrics(metrics(rs)));
        }
    }

    const run = {
        version: scoring.VERSION,
        createdAt: new Date().toISOString(),
        metrics: { tuning, holdout, all },
        drives: results.map(r => ({ id: r.id, file: r.file, rating: r.rating, score: r.score, holdout: r.holdout }))
    };

    if (opts.compare) {
        const prev = JSON.parse(fs.readFileSync(opts.compare, 'utf8'));
        console.log(`\nCompared with ${path.basename(opts.compare)} (${prev.version}, ${prev.createdAt}):`);
        for (const set of ['tuning', 'holdout', 'all']) {
            const a = prev.metrics[set], b = run.metrics[set];
            const d = (x, y) => (x === null || y === null ? '–' : (y - x >= 0 ? '+' : '') + fmt(y - x));
            console.log(`  ${pad(set + ':', 9)} spearman ${fmt(a.spearman)} → ${fmt(b.spearman)} (${d(a.spearman, b.spearman)})   ` +
                `pair agreement ${pct(a.pairAgreement)} → ${pct(b.pairAgreement)}`);
        }
        const prevById = new Map(prev.drives.map(x => [x.id, x]));
        const moved = results.filter(r => prevById.has(r.id))
            .map(r => ({ r, delta: r.score - prevById.get(r.id).score }))
            .filter(x => x.delta !== 0)
            .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
        if (moved.length) {
            console.log(`\n  Biggest score changes (${moved.length} drive(s) changed):`);
            for (const { r, delta } of moved.slice(0, 10)) {
                console.log(`    ${pad(r.file, 44)} rating ${lpad(r.rating === null ? '–' : r.rating, 2)}  score ${lpad(prevById.get(r.id).score, 3)} → ${lpad(r.score, 3)} (${delta > 0 ? '+' : ''}${delta})`);
            }
        } else {
            console.log('  No drive scores changed.');
        }
        const added = results.filter(r => !prevById.has(r.id)).length;
        if (added) console.log(`  (${added} drive(s) not in the previous run)`);
    }

    if (opts.save) {
        fs.writeFileSync(opts.save, JSON.stringify(run, null, 2));
        console.log(`\nSaved results to ${opts.save}`);
    }
}

main();
