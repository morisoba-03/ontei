/** 音の入り（吹き始め・移り変わり）が、お手本より早いか遅いかを測る（純粋関数。点数には使わない） */

/** 1 回の解析結果のうち、音の入りの測定に使うもの */
export interface TimingFrame {
    time: number;      // 曲の時刻（秒）
    wall: number;      // 実時間（秒）
    userPitch: number; // 0 = 吹いていない
}

export interface NoteTiming {
    time: number; // お手本の音の開始時刻
    midi: number;
    ms: number;   // 正 = 遅い、負 = 早い（実時間のミリ秒）
}

export interface TimingResult {
    notes: NoteTiming[];
    ok: number;
    early: number;
    late: number;
    averageMs: number; // 全体の傾き（中央値）
}

/** このズレ（ミリ秒）までは「合っている」とする。耳で分かるズレと、測定の誤差を合わせた幅 */
export const TIMING_OK_MS = 60;
const REACH = 0.35;    // お手本の前後、これだけの範囲で入りを探す（秒）
const LOOKBACK = 0.08; // 入りの前にこれだけの記録がなければ測らない（再生の開始直後など）
const ATTACK_MS = 18;  // 無音からの吹き始めは、解析の窓に音が入りかけた時点で見つかり、これだけ早く出る（実測）
const MIN_NOTES = 4;   // これより少ないと傾向は言えない

const median = (a: number[]) => {
    const s = [...a].sort((x, y) => x - y);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** 2 つの高さの差（セント）。オクターブ違いは同じ音とみなす */
const gap = (a: number, b: number) => {
    const c = 1200 * Math.log2(a / b);
    return Math.abs(c - 1200 * Math.round(c / 1200));
};

export function measureTiming(
    source: TimingFrame[],
    notes: { time: number; duration: number; midi: number }[],
): TimingResult | null {
    const frames = [...source].sort((a, b) => a.time - b.time);
    if (frames.length < 2) return null;
    const list = [...notes].sort((a, b) => a.time - b.time);
    const at = (t: number) => {
        let lo = 0, hi = frames.length;
        while (lo < hi) { const m = (lo + hi) >> 1; if (frames[m].time < t) lo = m + 1; else hi = m; }
        return lo;
    };
    /** 実際に吹いた高さ（音の中ほどの中央値）。半分も吹けていなければ 0 */
    const sungLevel = (n: { time: number; duration: number }) => {
        const mid = frames.slice(at(n.time + n.duration * 0.35), at(n.time + n.duration * 0.9));
        const v = mid.filter(f => f.userPitch > 0).map(f => f.userPitch);
        return v.length >= 2 && v.length >= mid.length * 0.5 ? median(v) : 0;
    };

    const out: NoteTiming[] = [];
    for (let i = 0; i < list.length; i++) {
        const n = list[i];
        const prev = list[i - 1];
        const level = sungLevel(n);
        if (!level) continue;

        // 曲の時刻 → 実時間（テンポを変えていても、ミリ秒は実際の長さで出す）
        const k0 = Math.max(0, at(n.time - 0.2)), k1 = Math.min(frames.length - 1, at(n.time + n.duration));
        const dWall = frames[k1].wall - frames[k0].wall;
        const rate = dWall > 0 ? (frames[k1].time - frames[k0].time) / dWall : 1;
        if (!(rate > 0.05) || n.duration / rate < 0.12) continue;

        const before = prev ? Math.min(REACH * rate, (n.time - prev.time) * 0.7) : REACH * rate;
        const after = Math.min(REACH * rate, n.duration * 0.6);
        const win = frames.slice(at(n.time - before), at(n.time + n.duration));

        // 前の音から移ってきたときは、2 つの高さの中間より手前を「前の音」とみなす
        const prevLevel = prev ? sungLevel(prev) : 0;
        const step = prevLevel ? gap(level, prevLevel) : 0;
        const onNote = (f: TimingFrame) => f.userPitch > 0 && gap(f.userPitch, level) < 300
            && (step < 60 || gap(f.userPitch, level) < gap(f.userPitch, prevLevel));

        // お手本の頭以降まで続く、最初のひと続きを探す。その始まりが「入り」
        let start = -1, last = -1, found = -1;
        for (let k = 0; k < win.length; k++) {
            if (!onNote(win[k])) continue;
            // 同じ高さの連打では、短い切れ目も音の区切りとして扱う
            // （解析の間隔が空いただけのときは切れ目にしない。間に「吹いていない」記録があることを確かめる）
            const limit = prevLevel && step < 60 ? 0.035 : 0.06;
            if (last < 0 || (k - last > 1 && win[k].wall - win[last].wall > limit)) start = k;
            last = k;
            if (win[k].time >= n.time && win[k].wall - win[start].wall >= 0.05) { found = start; break; }
        }
        if (found <= 0) continue; // 見つからない、または始まりが範囲の外
        const first = win[found], pre = win[found - 1];
        if (first.wall - win[0].wall < LOOKBACK || first.wall - pre.wall > 0.1) continue;
        if (first.time > n.time + after) continue;
        const ms = ((first.time + pre.time) / 2 - n.time) / rate * 1000 + (pre.userPitch > 0 ? 0 : ATTACK_MS);
        out.push({ time: n.time, midi: n.midi, ms: Math.round(ms) });
    }
    if (out.length < MIN_NOTES) return null;
    return {
        notes: out,
        ok: out.filter(n => Math.abs(n.ms) <= TIMING_OK_MS).length,
        early: out.filter(n => n.ms < -TIMING_OK_MS).length,
        late: out.filter(n => n.ms > TIMING_OK_MS).length,
        averageMs: Math.round(median(out.map(n => n.ms))),
    };
}
