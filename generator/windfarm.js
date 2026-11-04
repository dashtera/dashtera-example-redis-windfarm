// Simulated 80-turbine offshore wind farm for the Redis wind farm example, in a deterministic 6-minute loop
// The vibration series keeps one minute, the streams are capped with MAXLEN, so Redis memory stays flat
const VIBRATION_RETENTION_MS = 60_000
const TICK_MS = 50

function mulberry32(seed) {
    return () => {
        seed |= 0
        seed = (seed + 0x6d2b79f5) | 0
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

function gaussian(rand) {
    const u = Math.max(rand(), 1e-12)
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand())
}

// A series is sampled at a fixed period; sample(t) is called once per sample timestamp, in time order.
function series(key, periodMs, sample) {
    return { key, periodMs, sample, lastT: 0 }
}

function wind(client) {
    const LOOP = 360
    const ROWS = 8
    const COLS = 10
    const NT = ROWS * COLS
    const T37 = 36
    const T12 = 11
    const ALARM_P = 293
    const CAP = 400
    const rand = mulberry32(33)
    const phaseOf = (t) => ((t / 1000) % LOOP + LOOP) % LOOP
    const meanWind = (t) => {
        const s = t / 1000
        return 12 + 2.4 * Math.sin((2 * Math.PI * s) / LOOP) + 0.7 * Math.sin((2 * Math.PI * s) / 47) + 0.4 * Math.sin((2 * Math.PI * s) / 13.3)
    }
    const gust = (c, p) => {
        const d = (p - 70 - c * 3) / 9
        return 5 * Math.exp(-d * d)
    }
    const powerCurve = (v) => (v < 3 || v > 25 ? 0 : v >= 12.5 ? 8 : 8 * Math.pow((v - 3) / 9.5, 3))
    const faultOf = (p) => Math.pow(p / LOOP, 1.6)
    const tripped = (p) => p >= 150 && p < 200
    const turbineWind = (i, t) => {
        const r = Math.floor(i / COLS)
        const c = i % COLS
        return (meanWind(t) + gust(c, phaseOf(t))) * (1 - 0.03 * c) * (1 + 0.03 * Math.sin((t / 1000) * 0.6 + r * 1.7 + c * 2.3))
    }

    // The whole farm is a pure function of time, so every key agrees with every other at the same timestamp.
    const farm = (t) => {
        const p = phaseOf(t)
        const v = new Float64Array(NT)
        const pw = new Float64Array(NT)
        let total = 0
        for (let i = 0; i < NT; i++) {
            v[i] = turbineWind(i, t)
            let P = powerCurve(v[i])
            if (i === T12 && tripped(p)) P = 0
            if (i === T37 && p >= ALARM_P) P *= 0.45
            pw[i] = P
            total += P
        }
        const curtailed = p >= 250 && p < 310 && total > CAP
        if (curtailed) {
            for (let i = 0; i < NT; i++) pw[i] *= CAP / total
            total = CAP
        }
        const f = faultOf(p)
        const load = pw[T37] / 8
        const s = t / 1000
        return {
            p, v, pw, total, curtailed, f, load,
            rms: 0.9 + 0.6 * load + 5 * f * f + 0.08 * Math.sin(s * 3.1) + 0.05 * Math.sin(s * 7.7),
            temp: 56 + 14 * load + 16 * f * f + 0.4 * Math.sin(s * 0.9),
            wind: meanWind(t) + gust(0, p),
            online: NT - (tripped(p) ? 1 : 0),
        }
    }

    const ph = { fs: 0, fm: 0, bp: 0 }
    let slowT = -1
    let slow = { rf: 1, f: 0, load: 1 }
    const vibration = (t) => {
        const ts = t - (t % 100)
        if (ts !== slowT) {
            slowT = ts
            const st = farm(ts)
            slow = { rf: Math.min(1.08, Math.max(0.7, 0.55 + 0.035 * st.v[T37])), f: st.f, load: st.load }
        }
        const { rf, f, load } = slow
        const fs = 25 * rf
        ph.fs += 2 * Math.PI * fs * 0.001
        ph.fm += 2 * Math.PI * 7.2 * fs * 0.001
        ph.bp += 2 * Math.PI * 3.9 * fs * 0.001
        const bf = f * f
        return 0.02 * Math.sin(ph.fs)
            + (0.08 + 0.12 * load) * Math.sin(ph.fm)
            + 0.04 * Math.sin(2 * ph.fm)
            + (0.01 + 0.06 * f) * (Math.sin(ph.fm - ph.fs) + Math.sin(ph.fm + ph.fs))
            + 0.32 * bf * (Math.sin(ph.bp) + 0.5 * Math.sin(2 * ph.bp) + 0.25 * Math.sin(3 * ph.bp))
            + 0.12 * bf * (Math.sin(ph.bp - ph.fs) + Math.sin(ph.bp + ph.fs))
            + (0.025 + 0.03 * f) * gaussian(rand)
    }

    const id = (i) => `T${String(i + 1).padStart(2, '0')}`

    return {
        series: [
            series('wind:vib_g:T37', 1, vibration),
        ],
        snapshot: async (t) => {
            const st = farm(t)
            const writes = []
            // One transaction per snapshot, so a reader never sees a partial fleet
            const fleet = client.multi()
            for (let i = 0; i < NT; i++) {
                fleet.addCommand(['XADD', 'wind:fleet', 'MAXLEN', '~', String(NT * 25), '*', 'turbine', id(i), 'col', String((i % COLS) + 1),
                    'row', String(ROWS - Math.floor(i / COLS)), 'power_mw', st.pw[i].toFixed(3), 'wind_ms', st.v[i].toFixed(2)])
            }
            writes.push(fleet.exec())
            // One entry per farm row, newest snapshot only, so a heatmap reads exactly 8 rows x 10 turbines
            const grid = client.multi()
            for (let r = ROWS - 1; r >= 0; r--) {
                const args = ['XADD', 'wind:grid', 'MAXLEN', String(ROWS), '*']
                for (let c = 0; c < COLS; c++) args.push(`c${String(c + 1).padStart(2, '0')}`, st.pw[r * COLS + c].toFixed(3))
                grid.addCommand(args)
            }
            writes.push(grid.exec())
            writes.push(client.sendCommand(['XADD', 'wind:trend', 'MAXLEN', '~', '420', '*', 'farm_mw', st.total.toFixed(1), 'wind_ms', st.wind.toFixed(2),
                'online', String(st.online), 'gearbox_c', st.temp.toFixed(2), 'vib_rms', st.rms.toFixed(3),
                't37_power_mw', st.pw[T37].toFixed(3), 't37_wind_ms', st.v[T37].toFixed(2)]))
            await Promise.all(writes)
        },
    }
}

async function startWindfarm(client) {
    try {
        await client.sendCommand(['TS.CREATE', 'wind:vib_g:T37', 'RETENTION', String(VIBRATION_RETENTION_MS), 'DUPLICATE_POLICY', 'LAST', 'LABELS', 'source', 'ts-generator'])
    } catch (err) {
        if (!String(err.message).includes('key already exists')) throw err
    }
    const farm = wind(client)
    const now = Date.now()
    for (const s of farm.series) s.lastT = now - (now % s.periodMs)
    let lastSnapshot = 0

    const tick = async () => {
        const t = Date.now()
        const madd = ['TS.MADD']
        for (const s of farm.series) {
            while (s.lastT + s.periodMs <= t) {
                s.lastT += s.periodMs
                madd.push(s.key, String(s.lastT), String(s.sample(s.lastT)))
            }
        }
        if (madd.length > 1) await client.sendCommand(madd)
        if (t - lastSnapshot >= 1000) {
            lastSnapshot = t
            await farm.snapshot(t)
        }
    }
    let busy = false
    setInterval(async () => {
        if (busy) return
        busy = true
        try {
            await tick()
        } catch (err) {
            console.error('wind farm tick failed:', err.message)
        } finally {
            busy = false
        }
    }, TICK_MS)
}

module.exports = { startWindfarm }
