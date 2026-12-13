#!/usr/bin/env node
// Replay recorded drives through every scoring version in scoring/ and
// measure how well each agrees with the human ratings.
//
//   node tools/replay.js [files or folders...]   (default: drives/)
//
// Options:
//   --algo <name>      the version to report in detail and save/compare
//                      (default: horizontal). Every version is scored.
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

const SCORING_DIR = path.join(__dirname, '..', 'scoring');
const algorithms = fs.readdirSync(SCORING_DIR).filter(f => f.endsWith('.js')).sort()
    .map(f => require(path.join(SCORING_DIR, f)));

const FORMAT = 'hows-my-driving/drive';

// ---------- args ----------
function parseArgs(argv) {
    const opts = { inputs: [], algo: 'horizontal', save: null, compare: null, holdout: 0.2, verbose: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--algo') opts.algo = argv[++i];
        else if (a === '--save') opts.save = argv[++i];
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
function fmtFeatures(features) {
    return Object.entries(features || {})
        .map(([k, v]) => k + '=' + (typeof v === 'number' ? fmt(v, Math.abs(v) >= 10 ? 0 : 2) : v))
        .join(' ');
}

function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 21).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
        return;
    }
    const main = algorithms.find(a => a.NAME === opts.algo);
    if (!main) {
        console.log(`Unknown --algo ${opts.algo}. Available: ${algorithms.map(a => a.NAME).join(', ')}`);
        process.exitCode = 1;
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
        const scores = {};
        for (const a of algorithms) scores[a.NAME] = a.scoreDrive(drive);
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
            appVersion: drive.appVersion || 'unknown',
            scores,
            score: scores[main.NAME].score,
            holdout: isHoldout(drive.id, opts.holdout)
        });
    }

    results.sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));

    // Per-drive table: one score column per algorithm, features of the main one
    if (opts.verbose || results.length <= 40) {
        console.log(`\n${results.length} drive(s). Scores from: ${algorithms.map(a => a.VERSION).join(', ')}\n`);
        console.log(pad('drive', 18) + pad('set', 8) + lpad('dur', 6) + lpad('rating', 7) +
            algorithms.map(a => lpad(a.NAME.slice(0, 10), 11)).join('') + '  ' + pad('phone', 13) + pad('rated by', 9) + 'comment');
        for (const r of results) {
            console.log(
                pad((r.startedAt || '').replace('T', ' ').slice(0, 16) + (r.complete ? '' : '*'), 18) +
                pad(r.holdout ? 'holdout' : 'tuning', 8) +
                lpad(fmtDuration(r.durationMs || 0), 6) +
                lpad(r.rating === null ? '–' : r.rating, 7) +
                algorithms.map(a => lpad(r.scores[a.NAME].score, 11)).join('') + '  ' +
                pad(r.phone || '–', 13) + pad(r.ratedBy || '–', 9) +
                (r.comment || '').replace(/\s+/g, ' ').slice(0, 50)
            );
        }
        if (results.some(r => !r.complete)) console.log('  * recording did not finish cleanly');
        console.log(`\n${main.VERSION} details:`);
        for (const r of results) {
            console.log('  ' + pad((r.startedAt || '').replace('T', ' ').slice(0, 16), 18) + fmtFeatures(r.scores[main.NAME].features));
        }
    }

    console.log('\nAgreement with human ratings');
    for (const a of algorithms) {
        const withScore = results.map(r => Object.assign({}, r, { score: r.scores[a.NAME].score }));
        console.log(`  ${a.VERSION}${a.REFERENCE ? ' (reference)' : ''}`);
        console.log('    tuning:   ' + fmtMetrics(metrics(withScore.filter(r => !r.holdout))));
        console.log('    holdout:  ' + fmtMetrics(metrics(withScore.filter(r => r.holdout))));
        console.log('    all:      ' + fmtMetrics(metrics(withScore)));
    }

    const all = metrics(results);
    const tuning = metrics(results.filter(r => !r.holdout));
    const holdout = metrics(results.filter(r => r.holdout));

    const groups = {};
    for (const r of results) if (r.rating !== null) (groups[r.phone || 'unknown'] = groups[r.phone || 'unknown'] || []).push(r);
    if (Object.keys(groups).length > 1) {
        console.log(`\nBy phone placement (${main.VERSION}):`);
        for (const [k, rs] of Object.entries(groups)) console.log('  ' + pad(k, 14) + fmtMetrics(metrics(rs)));
    }
    const byRater = {};
    for (const r of results) if (r.rating !== null) (byRater[r.ratedBy || 'unnamed'] = byRater[r.ratedBy || 'unnamed'] || []).push(r);
    if (Object.keys(byRater).length > 1) {
        console.log(`\nBy rater (${main.VERSION}; people use the scale differently, mean rating shows their bias):`);
        for (const [k, rs] of Object.entries(byRater)) {
            console.log('  ' + pad(k, 14) + 'mean rating ' + fmt(mean(rs.map(r => r.rating)), 1) + '  ' + fmtMetrics(metrics(rs)));
        }
    }

    const run = {
        algorithm: main.NAME,
        version: main.VERSION,
        createdAt: new Date().toISOString(),
        metrics: { tuning, holdout, all },
        drives: results.map(r => ({ id: r.id, file: r.file, rating: r.rating, score: r.score, holdout: r.holdout }))
    };

    if (opts.compare) {
        const prev = JSON.parse(fs.readFileSync(opts.compare, 'utf8'));
        console.log(`\nCompared with ${path.basename(opts.compare)} (${prev.version}, ${prev.createdAt}):`);
        if (prev.algorithm && prev.algorithm !== main.NAME) {
            console.log(`  Note: that run was for ${prev.algorithm}, this one is ${main.NAME}.`);
        }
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
