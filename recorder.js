// Raw drive recording: every DeviceMotion event at full rate, GPS fixes and
// timestamped marks, stored in IndexedDB so drives can be replayed offline
// through scoring.js (see tools/replay.js and drives/README.md).
(function (root) {
    'use strict';

    const FORMAT = 'hows-my-driving/drive';
    const FORMAT_VERSION = 1;
    const DB_NAME = 'hows-my-driving';
    const DB_VERSION = 1;
    const FLUSH_INTERVAL_MS = 10000;
    const MOTION_COLS = ['t', 'ax', 'ay', 'az', 'gx', 'gy', 'gz', 'rx', 'ry', 'rz'];

    // ---------- IndexedDB ----------
    let dbPromise = null;
    function openDb() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains('trips')) db.createObjectStore('trips', { keyPath: 'id' });
                if (!db.objectStoreNames.contains('chunks')) db.createObjectStore('chunks', { keyPath: ['tripId', 'seq'] });
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        return dbPromise;
    }

    function reqToPromise(req) {
        return new Promise((resolve, reject) => {
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }

    async function tx(stores, mode, fn) {
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const t = db.transaction(stores, mode);
            let result;
            Promise.resolve(fn(t)).then(r => { result = r; }, reject);
            t.oncomplete = () => resolve(result);
            t.onerror = () => reject(t.error);
            t.onabort = () => reject(t.error);
        });
    }

    const store = {
        putTrip(meta) {
            return tx(['trips'], 'readwrite', t => { t.objectStore('trips').put(meta); });
        },
        getTrip(id) {
            return tx(['trips'], 'readonly', t => reqToPromise(t.objectStore('trips').get(id)));
        },
        listTrips() {
            return tx(['trips'], 'readonly', t => reqToPromise(t.objectStore('trips').getAll()))
                .then(trips => trips.sort((a, b) => b.id - a.id));
        },
        putChunk(chunk) {
            return tx(['chunks'], 'readwrite', t => { t.objectStore('chunks').put(chunk); });
        },
        getChunks(tripId) {
            const range = IDBKeyRange.bound([tripId, 0], [tripId, Infinity]);
            return tx(['chunks'], 'readonly', t => reqToPromise(t.objectStore('chunks').getAll(range)));
        },
        async saveRating(tripId, rating) {
            const meta = await store.getTrip(tripId);
            if (!meta) throw new Error('No recording for trip ' + tripId);
            meta.rating = Object.assign({ ratedAt: new Date().toISOString() }, rating);
            await store.putTrip(meta);
            return meta;
        },
        async deleteTrip(tripId) {
            const range = IDBKeyRange.bound([tripId, 0], [tripId, Infinity]);
            return tx(['trips', 'chunks'], 'readwrite', t => {
                t.objectStore('trips').delete(tripId);
                t.objectStore('chunks').delete(range);
            });
        },
        clearAll() {
            return tx(['trips', 'chunks'], 'readwrite', t => {
                t.objectStore('trips').clear();
                t.objectStore('chunks').clear();
            });
        }
    };

    // ---------- Recording ----------
    function emptyMotion() {
        const m = {};
        for (const c of MOTION_COLS) m[c] = [];
        return m;
    }

    function num(v) {
        return (v === null || v === undefined || Number.isNaN(v)) ? null : v;
    }

    // Starts a recording. `perfStart` is the performance.now() value the app
    // treats as t=0, so motion timestamps line up with what the scorer saw.
    async function startRecording(tripId, perfStart, extraMeta) {
        const meta = Object.assign({
            id: tripId,
            startedAt: new Date().toISOString(),
            endedAt: null,
            device: {
                userAgent: navigator.userAgent,
                screen: { w: screen.width, h: screen.height },
                motionInterval: null
            },
            gpsStatus: 'not-requested',
            wakeLock: 'not-requested',
            marks: [],
            chunkCount: 0,
            motionSamples: 0,
            gpsFixes: 0,
            live: null,
            rating: null
        }, extraMeta || {});

        let motion = emptyMotion();
        let gps = [];
        let seq = 0;
        let stopped = false;
        let flushing = Promise.resolve();
        let watchId = null;
        let wakeLock = null;

        const now = () => performance.now() - perfStart;

        function mark(type, data) {
            meta.marks.push(Object.assign({ t: Math.round(now() * 100) / 100, type }, data || {}));
        }

        function flush() {
            if (motion.t.length === 0 && gps.length === 0) {
                flushing = flushing.then(() => store.putTrip(meta));
                return flushing;
            }
            const chunk = { tripId: tripId, seq: seq++, motion, gps };
            meta.chunkCount = seq;
            motion = emptyMotion();
            gps = [];
            // Serialise writes so chunks land in order and meta is never stale
            flushing = flushing
                .then(() => store.putChunk(chunk))
                .then(() => store.putTrip(meta))
                .catch(err => { console.error('Recording flush failed', err); mark('error', { message: String(err) }); });
            return flushing;
        }

        async function requestWakeLock() {
            if (!('wakeLock' in navigator)) { meta.wakeLock = 'unsupported'; return; }
            try {
                wakeLock = await navigator.wakeLock.request('screen');
                meta.wakeLock = 'active';
                wakeLock.addEventListener('release', () => {
                    if (!stopped) mark('wakelock-released');
                });
            } catch (e) {
                meta.wakeLock = 'denied';
                mark('wakelock-error', { message: e.message });
            }
        }

        function onVisibility() {
            mark(document.visibilityState === 'visible' ? 'page-visible' : 'page-hidden');
            if (document.visibilityState === 'visible' && !stopped) requestWakeLock();
            if (document.visibilityState === 'hidden') flush();  // page may be killed
        }

        function onPageHide() { flush(); }

        await store.putTrip(meta);
        const flushTimer = setInterval(flush, FLUSH_INTERVAL_MS);
        document.addEventListener('visibilitychange', onVisibility);
        window.addEventListener('pagehide', onPageHide);
        requestWakeLock();

        if ('geolocation' in navigator) {
            meta.gpsStatus = 'requested';
            watchId = navigator.geolocation.watchPosition(pos => {
                const c = pos.coords;
                meta.gpsStatus = 'active';
                meta.gpsFixes++;
                gps.push({
                    t: Math.round(now() * 100) / 100,
                    ts: pos.timestamp,
                    lat: c.latitude, lon: c.longitude,
                    acc: num(c.accuracy),
                    alt: num(c.altitude), altAcc: num(c.altitudeAccuracy),
                    speed: num(c.speed), heading: num(c.heading)
                });
            }, err => {
                meta.gpsStatus = 'error:' + err.code;
                mark('gps-error', { code: err.code, message: err.message });
            }, { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
        } else {
            meta.gpsStatus = 'unsupported';
        }

        return {
            meta,
            mark,
            // Record one DeviceMotionEvent. `t` is ms since perfStart.
            addMotion(event, t) {
                if (stopped) return;
                const a = event.acceleration, g = event.accelerationIncludingGravity, r = event.rotationRate;
                if (meta.device.motionInterval === null && event.interval) meta.device.motionInterval = event.interval;
                motion.t.push(t);
                motion.ax.push(a ? num(a.x) : null);
                motion.ay.push(a ? num(a.y) : null);
                motion.az.push(a ? num(a.z) : null);
                motion.gx.push(g ? num(g.x) : null);
                motion.gy.push(g ? num(g.y) : null);
                motion.gz.push(g ? num(g.z) : null);
                motion.rx.push(r ? num(r.alpha) : null);
                motion.ry.push(r ? num(r.beta) : null);
                motion.rz.push(r ? num(r.gamma) : null);
                meta.motionSamples++;
            },
            async stop(liveSummary) {
                if (stopped) return meta;
                mark('stop');
                stopped = true;
                clearInterval(flushTimer);
                document.removeEventListener('visibilitychange', onVisibility);
                window.removeEventListener('pagehide', onPageHide);
                if (watchId !== null) navigator.geolocation.clearWatch(watchId);
                if (wakeLock) { try { await wakeLock.release(); } catch (e) { /* already released */ } }
                meta.endedAt = new Date().toISOString();
                meta.live = liveSummary || null;
                await flush();
                return meta;
            }
        };
    }

    // ---------- Export ----------
    function round(arr, dp) {
        const f = Math.pow(10, dp);
        return arr.map(v => (v === null ? null : Math.round(v * f) / f));
    }

    async function buildDriveExport(tripId) {
        const meta = await store.getTrip(tripId);
        if (!meta) throw new Error('No recording for trip ' + tripId);
        const chunks = (await store.getChunks(tripId)).sort((a, b) => a.seq - b.seq);
        const motion = emptyMotion();
        const gps = [];
        for (const c of chunks) {
            for (const col of MOTION_COLS) {
                const src = c.motion[col] || [];
                for (let i = 0; i < src.length; i++) motion[col].push(src[i]);
            }
            for (const p of c.gps) gps.push(p);
        }
        motion.t = round(motion.t, 2);
        for (const col of MOTION_COLS.slice(1)) motion[col] = round(motion[col], 4);

        return {
            format: FORMAT,
            version: FORMAT_VERSION,
            id: meta.id,
            startedAt: meta.startedAt,
            endedAt: meta.endedAt,
            complete: !!meta.endedAt,
            durationMs: motion.t.length ? motion.t[motion.t.length - 1] : 0,
            device: meta.device,
            gpsStatus: meta.gpsStatus,
            wakeLock: meta.wakeLock,
            live: meta.live,
            rating: meta.rating,
            marks: meta.marks,
            motion,
            gps
        };
    }

    async function gzipText(text) {
        if (typeof CompressionStream === 'undefined') return null;
        const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
        return await new Response(stream).blob();
    }

    async function driveToFile(drive) {
        const d = new Date(drive.startedAt);
        const pad = n => String(n).padStart(2, '0');
        const stamp = d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes());
        const base = 'drive-' + stamp + '-' + drive.id;
        const text = JSON.stringify(drive);
        const gz = await gzipText(text);
        if (gz) return new File([gz], base + '.json.gz', { type: 'application/gzip' });
        return new File([text], base + '.json', { type: 'application/json' });
    }

    // Offer files through the share sheet (email, messaging, Drive...) where
    // supported, otherwise download them.
    async function shareOrDownload(files) {
        if (navigator.canShare && navigator.canShare({ files })) {
            try {
                await navigator.share({ files, title: 'How\'s my driving – drive data' });
                return 'shared';
            } catch (e) {
                if (e.name === 'AbortError') return 'cancelled';
                // fall through to download
            }
        }
        for (const f of files) {
            const url = URL.createObjectURL(f);
            const a = document.createElement('a');
            a.href = url;
            a.download = f.name;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 10000);
        }
        return 'downloaded';
    }

    root.HMDRecorder = { FORMAT, FORMAT_VERSION, store, startRecording, buildDriveExport, driveToFile, shareOrDownload };
})(typeof globalThis !== 'undefined' ? globalThis : this);
