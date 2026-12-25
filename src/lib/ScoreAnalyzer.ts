
/** 直したい音。同じ高さで同じ外し方をした箇所を 1 つにまとめたもの */
export interface FixSpot {
    guidePitch: number; // お手本の高さ（Hz）
    kind: 'high' | 'low' | 'unsteady' | 'missing';
    cents: number;      // 平均のズレ（missing では 0）
    count: number;      // 何か所あったか
    start: number;      // いちばん大きく外した箇所
    end: number;
}

/** 採点方式の版。自己ベストは同じ版どうしでだけ比べる（1 = 〜v1.5.2、2 = 満点が取れる方式） */
export const SCORE_VERSION = 2;

export interface ScoreFrame {
    time: number;       // 曲の時刻（秒）。マイク遅延・解析窓を補正済み
    wall: number;       // 実時間（秒）。ビブラートの速さなど、テンポに左右されない計算に使う
    userPitch: number;  // 0 = お手本が鳴る時間に吹いていない
    guidePitch: number; // 0 = お手本が鳴っていない（音の入りの測定だけに使い、点数には入れない）
    diffCents: number;
    hasVibrato: boolean;
    probe?: BleedProbe | null; // お手本の拾い込みかどうかを、あとで判定し直すための材料
    centerCents?: number; // ビブラート中だけ: 揺れの中心のズレ
}

/** 判定に使うズレ。ビブラートは揺れの中心で見る（きれいにかけても音程が外れた扱いにしない） */
const judged = (f: ScoreFrame) => f.centerCents ?? f.diffCents;

// ノート単位の演奏品質（ヒートマップ用）
export interface NoteHeat {
    time: number;     // ガイドノートの開始時刻
    midi: number;     // ガイドノートの MIDI（オフセット適用前）
    avgCents: number; // 平均ズレ（絶対値, cent）
    stdCents: number; // ブレ幅（標準偏差, cent）
    count: number;    // 対象フレーム数
}

export interface ScoreResult {
    totalScore: number;
    radar: {
        pitch: number;      // 音程正確率
        stability: number;  // 安定性（高い・低いに関係なく、音の揺れの少なさ）
        coverage: number;   // 吹けた長さ（お手本の音のうち、実際に吹けた割合）
    };
    tendency: number; // 平均ズレ (cent)。正なら#傾向、負ならb傾向
    bonus: number; // ビブラート・しゃくりによる加点（0〜5）
    vibratoCount: number;
    scoopCount: number;
    vibratoSec: number;
    notesHit: number;
    notesTotal: number;
    comment: string;
    advice: import('./PerformanceAdvisor').ExpertAdvice[];
    phraseScores: import('./types').PhraseResult[];
    weakNotes: { noteIndex: number; diff: number; count: number }[];
    // 反復練習のための苦手区間（複数）
    // 直すと点がいちばん伸びる音（多くて 3 つ）
    fixSpots?: (FixSpot & { practiceStart: number; practiceEnd: number })[];
    // 音の入りの早い・遅い。測れる音が少ないときは null（点数には入れない）
    timing?: TimingResult | null;
    // ループ練習で、最後の 1 周だけを採点した結果か
    looped?: boolean;
    // スピーカーのお手本をマイクが拾っていたか（点数には入れていない）
    bleed?: boolean;
    difficultSections?: {
        start: number;          // 苦手区間の生の開始時刻（秒）
        end: number;            // 苦手区間の生の終了時刻（秒）
        extendedStart: number;  // 前後 2 小節を含めたループ練習開始時刻
        extendedEnd: number;    // 前後 2 小節を含めたループ練習終了時刻
        badRatio: number;       // この区間の悪さの度合い（0-1）
        avgCents: number;       // 区間内のセント誤差平均（絶対値）
    }[];
}

import type { BleedProbe } from './bleed';
import { measureTiming } from './timing';
import type { TimingResult } from './timing';
import { PerformanceAdvisor } from './PerformanceAdvisor';

// Helper for note names

const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / (a.length || 1);

/** 直線的な傾き（ゆっくりした音程の移動）を取り除いた残り */
function detrend(t: number[], v: number[]): number[] {
    const mt = mean(t), mv = mean(v);
    let num = 0, den = 0;
    for (let i = 0; i < t.length; i++) { num += (t[i] - mt) * (v[i] - mv); den += (t[i] - mt) ** 2; }
    const k = den > 0 ? num / den : 0;
    return v.map((x, i) => x - mv - k * (t[i] - mt));
}

const rmsOf = (a: number[]) => Math.sqrt(mean(a.map(x => x * x)));

export class ScoreAnalyzer {
    private frames: ScoreFrame[] = [];
    // ループの区間ごとに、最後に吹き終えた 1 周
    private passes: { start: number; end: number; frames: ScoreFrame[] }[] = [];
    private advisor = new PerformanceAdvisor();

    // 音の変わり目は口の動きと解析窓の都合で必ず曖昧になるため、前後これだけは採点しない（秒）
    private static readonly EDGE_SEC = 0.07;
    // 息継ぎや音の切れ目があっても、これだけ吹けていれば「吹けた長さ」は満点
    private static readonly FULL_COVERAGE = 0.85;
    // 音程: このズレ（セント）までは満点、ZERO_CENTS で 0 点。間はなだらかに下がる
    private static readonly FULL_CENTS = 25;
    private static readonly ZERO_CENTS = 75;

    reset() {
        this.frames = [];
        this.passes = [];
    }

    /**
     * 演奏を止めたあとの見直し: お手本の拾い込みだった音を「吹いていない」に直す。
     * 漏れ方は演奏しながら学習するので、最初のうちに見逃した分をここで取り除く。直した音の時刻を返す
     */
    silence(isBleed: (p: BleedProbe) => boolean): Set<number> {
        const times = new Set<number>();
        for (const f of [...this.frames, ...this.passes.flatMap(p => p.frames)]) {
            if (!(f.userPitch > 0) || !f.probe || !isBleed(f.probe)) continue;
            f.userPitch = 0;
            f.diffCents = 0;
            times.add(f.time);
        }
        return times;
    }

    /** t（秒）以降の記録を消す（戻って吹き直すとき） */
    dropFrom(t: number) {
        this.frames = this.frames.filter(f => f.time < t);
    }

    /** ループの終端に来た: この周の記録をしまう。同じ区間の前の周は捨てる */
    closePass(start: number, end: number) {
        this.passes = this.passes.filter(p => p.start !== start || p.end !== end);
        this.passes.push({ start, end, frames: this.frames.filter(f => f.time >= start && f.time <= end) });
        this.frames = [];
    }

    /**
     * 演奏を止めた: 採点に使う周を決める。途中まで（8 割未満）の周は使わず、その前の周を使う。
     * pos は止めた位置。ループしていたら true
     */
    settlePasses(pos: number): boolean {
        const looped = this.passes.length > 0;
        for (const p of this.passes) {
            const inside = (f: ScoreFrame) => f.time >= p.start && f.time <= p.end;
            const graded = (f: ScoreFrame) => f.guidePitch > 0 && inside(f);
            const partial = pos >= p.start && pos < p.start + (p.end - p.start) * 0.8;
            if (!partial && this.frames.some(graded)) continue;
            this.frames = [...p.frames, ...this.frames.filter(f => !inside(f))];
        }
        this.passes = [];
        return looped;
    }

    /**
     * 1 回の解析結果を記録する。
     * userPitch = 0 は「お手本が鳴っているのに吹いていない」として記録する（吹けた長さに使う）。
     */
    feed(time: number, userPitch: number, guidePitch: number, wall: number = time, probe: BleedProbe | null = null) {
        if (!(guidePitch > 0)) guidePitch = 0;
        const voiced = userPitch > 0;
        this.frames.push({
            time,
            wall,
            userPitch: voiced ? userPitch : 0,
            guidePitch,
            diffCents: voiced && guidePitch > 0 ? 1200 * Math.log2(userPitch / guidePitch) : 0,
            hasVibrato: false,
            probe,
        });
    }

    /** お手本の同じ音が続く区間ごとに分ける */
    private segments(frames: ScoreFrame[] = this.frames): ScoreFrame[][] {
        const out: ScoreFrame[][] = [];
        let cur: ScoreFrame[] = [];
        for (const f of frames) {
            if (!(f.guidePitch > 0)) continue;
            const p = cur[cur.length - 1];
            if (p && (f.time < p.time || f.wall - p.wall > 0.15 ||
                Math.abs(1200 * Math.log2(f.guidePitch / p.guidePitch)) > 80)) {
                out.push(cur);
                cur = [];
            }
            cur.push(f);
        }
        if (cur.length) out.push(cur);
        return out;
    }

    /** 区間の前後（音の変わり目）を除いた部分 */
    private core(seg: ScoreFrame[]): ScoreFrame[] {
        const s = seg[0].wall, e = seg[seg.length - 1].wall;
        const trim = Math.min(ScoreAnalyzer.EDGE_SEC, (e - s) * 0.25);
        return seg.filter(f => f.wall >= s + trim && f.wall <= e - trim);
    }

    summarize(phrases: import('./types').Phrase[] = []): ScoreResult {
        const segs = this.segments();
        const cores = segs.map(s => this.core(s));
        const graded = cores.flat();
        const valid = graded.filter(f => f.userPitch > 0);

        if (valid.length === 0) {
            return {
                totalScore: 0,
                radar: { pitch: 0, stability: 0, coverage: 0 },
                tendency: 0,
                bonus: 0,
                vibratoCount: 0,
                scoopCount: 0,
                vibratoSec: 0,
                notesHit: 0,
                notesTotal: 0,
                comment: "音声が検出されませんでした。",
                advice: [],
                phraseScores: [],
                weakNotes: []
            };
        }

        const vib = this.detectVibrato(segs);
        const pitchScore = this.calculatePitchScore(valid);
        const stabilityScore = this.calculateStabilityScore(cores);
        const coverageScore = this.calculateCoverage(graded);

        let scoopCount = 0;
        const phraseScores: import('./types').PhraseResult[] = [];
        for (const phrase of phrases) {
            const r = this.gradePhrase(phrase, this.frames);
            if (!r) continue;
            if (r.scoop) scoopCount++;
            phraseScores.push(r.result);
        }

        const avgDiff = mean(valid.map(f => f.diffCents));

        // 真っすぐ正確に吹けば満点。ビブラート・しゃくりは減点を少し補うボーナス（最大 5 点）
        const bonus = Math.min(5, vib.count + scoopCount);
        // 吹けた長さは掛け算。半分しか吹いていなければ、どれだけ正確でも約半分の点になる
        const totalScore = Math.min(100, Math.round(
            (pitchScore * 0.65 + stabilityScore * 0.35 + bonus) * coverageScore / 100
        ));

        return {
            totalScore,
            radar: {
                pitch: Math.round(pitchScore),
                stability: Math.round(stabilityScore),
                coverage: Math.round(coverageScore),
            },
            tendency: avgDiff,
            bonus,
            vibratoCount: vib.count,
            scoopCount,
            vibratoSec: vib.seconds,
            notesHit: 0,
            notesTotal: 0,
            comment: this.getComment(totalScore, { pitch: pitchScore, stability: stabilityScore, coverage: coverageScore }, avgDiff),
            advice: this.advisor.analyze(valid, vib.count, stabilityScore),
            phraseScores,
            weakNotes: this.analyzeWeakNotes(valid)
        };
    }

    /** 演奏中のフレーズ評価。ループで繰り返したときは直近の 1 回だけを見る */
    scorePhrase(phrase: import('./types').Phrase): import('./types').PhraseResult | null {
        let i = this.frames.length;
        while (i > 0 && (i === this.frames.length || this.frames[i - 1].time <= this.frames[i].time)
            && this.frames[i - 1].time >= phrase.startTime) i--;
        return this.gradePhrase(phrase, this.frames.slice(i))?.result ?? null;
    }

    // ガイドノートごとの平均ズレ・ブレ幅を集計してヒートマップ用データを返す。
    // time はお手本を引いた時刻と同じ基準なので、時間窓で分けるだけでよい。
    computeHeatmap(notes: { time: number; duration: number; midi: number; role?: string }[]): NoteHeat[] {
        const frames = this.segments().flatMap(s => this.core(s))
            .filter(f => f.userPitch > 0)
            .sort((a, b) => a.time - b.time);
        const out: NoteHeat[] = [];
        for (const n of notes) {
            let lo = 0, hi = frames.length;
            while (lo < hi) { const m = (lo + hi) >> 1; if (frames[m].time < n.time) lo = m + 1; else hi = m; }
            const d: number[] = [];
            for (let i = lo; i < frames.length && frames[i].time <= n.time + n.duration; i++) d.push(judged(frames[i]));
            if (d.length < 2) continue;
            const m = mean(d);
            out.push({
                time: n.time,
                midi: n.midi,
                avgCents: mean(d.map(Math.abs)),
                stdCents: Math.sqrt(mean(d.map(x => (x - m) ** 2))),
                count: d.length,
            });
        }
        return out;
    }

    /** 音の入りの早い・遅い */
    measureTiming(notes: { time: number; duration: number; midi: number }[]): TimingResult | null {
        return measureTiming(this.frames, notes);
    }

    /** 曲のうち、お手本に沿って演奏した音の割合（0〜1）。途中で止めた演奏を自己ベストにしないために使う */
    playedRatio(notes: { time: number; duration: number }[]): number {
        if (notes.length === 0) return 0;
        const times = this.frames.filter(f => f.guidePitch > 0).map(f => f.time).sort((a, b) => a - b);
        let n = 0;
        for (const note of notes) {
            let lo = 0, hi = times.length;
            while (lo < hi) { const m = (lo + hi) >> 1; if (times[m] < note.time) lo = m + 1; else hi = m; }
            if (lo < times.length && times[lo] <= note.time + note.duration) n++;
        }
        return n / notes.length;
    }

    /** 音を外している箇所（音ごと、長い音は約 0.5 秒ごと）。変わり目の一瞬のズレは含めない */
    findBadSpans(toleranceCents: number): { start: number; end: number; frames: number; avgCents: number }[] {
        const out: { start: number; end: number; frames: number; avgCents: number }[] = [];
        for (const seg of this.segments()) {
            for (const c of this.chunks(this.core(seg).filter(f => f.userPitch > 0))) {
                const bad = c.filter(f => Math.abs(judged(f)) > toleranceCents);
                if (bad.length < 2 || bad.length < c.length * 0.4) continue;
                out.push({
                    start: c[0].time,
                    end: c[c.length - 1].time,
                    frames: bad.length,
                    avgCents: mean(bad.map(f => Math.abs(judged(f)))),
                });
            }
        }
        return out.sort((a, b) => a.start - b.start);
    }

    /** 直すと点がいちばん伸びる音を選ぶ（失った点の大きい順） */
    findFixSpots(limit = 3): FixSpot[] {
        const { FULL_CENTS, ZERO_CENTS } = ScoreAnalyzer;
        const groups = new Map<string, FixSpot & { loss: number; worst: number; frames: number }>();
        for (const seg of this.segments()) {
            const core = this.core(seg);
            if (core.length < 3) continue;
            const voiced = core.filter(f => f.userPitch > 0);
            let kind: FixSpot['kind'], loss: number, cents = 0;
            if (voiced.length < core.length * 0.5) {
                kind = 'missing';
                loss = core.length - voiced.length;
            } else {
                const lost = mean(voiced.map(f =>
                    Math.max(0, Math.min(1, (Math.abs(judged(f)) - FULL_CENTS) / (ZERO_CENTS - FULL_CENTS)))));
                if (lost < 0.3) continue;
                cents = mean(voiced.map(judged));
                kind = cents > 20 ? 'high' : cents < -20 ? 'low' : 'unsteady';
                loss = lost * voiced.length;
            }
            const pitches = core.map(f => f.guidePitch).sort((a, b) => a - b);
            const guidePitch = pitches[pitches.length >> 1];
            const key = `${Math.round(12 * Math.log2(guidePitch / 440))}${kind}`;
            const g = groups.get(key);
            const place = { start: seg[0].time, end: seg[seg.length - 1].time };
            if (!g) {
                groups.set(key, { guidePitch, kind, cents, count: 1, ...place, loss, worst: loss, frames: core.length });
                continue;
            }
            g.cents = (g.cents * g.frames + cents * core.length) / (g.frames + core.length);
            g.frames += core.length;
            g.count++;
            g.loss += loss;
            if (loss > g.worst) Object.assign(g, place, { worst: loss });
        }
        return [...groups.values()].sort((a, b) => b.loss - a.loss).slice(0, limit)
            .map(({ guidePitch, kind, cents, count, start, end }) => ({ guidePitch, kind, cents, count, start, end }));
    }

    private analyzeWeakNotes(frames: ScoreFrame[]): { noteIndex: number; diff: number; count: number }[] {
        const stats: { [key: number]: { sum: number; count: number } } = {};

        frames.forEach(f => {
            // Convert Hz to Note Name
            const midi = Math.round(69 + 12 * Math.log2(f.guidePitch / 440));
            const noteIndex = (midi % 12 + 12) % 12; // 0-11, ensure positive

            if (!stats[noteIndex]) stats[noteIndex] = { sum: 0, count: 0 };
            stats[noteIndex].sum += f.diffCents;
            stats[noteIndex].count++;
        });

        // Convert to array and filter significant deviations
        return Object.entries(stats)
            .map(([idxStr, data]) => ({
                noteIndex: parseInt(idxStr),
                diff: data.sum / data.count,
                count: data.count
            }))
            .filter(item => Math.abs(item.diff) > 15) // Only care if avg deviation is > 15 cents
            .sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff)) // Sort by magnitude of error
            .slice(0, 3); // Top 3
    }

    private gradePhrase(phrase: import('./types').Phrase, source: ScoreFrame[]): { result: import('./types').PhraseResult; scoop: boolean } | null {
        const frames = source.filter(f => f.guidePitch > 0 && f.time >= phrase.startTime && f.time <= phrase.endTime);
        if (frames.length === 0) return null;

        // しゃくり: 出だし 0.3 秒で、50 セント以上低い所から目標の音へ上がっている
        const attack = frames.filter(f => f.userPitch > 0 && f.time - phrase.startTime < 0.3);
        let scoop = false;
        if (attack.length > 3) {
            const from = attack[0].diffCents;
            const to = attack[attack.length - 1].diffCents;
            scoop = from < -50 && to > from + 30 && Math.abs(to) < 50;
        }

        const segs = this.segments(frames);
        this.detectVibrato(segs);
        const graded = segs.flatMap(s => this.core(s));
        const skip = scoop ? new Set(attack) : null;
        const valid = graded.filter(f => f.userPitch > 0 && !skip?.has(f));
        // 吹けなかった分も下がるように、音程の正確さ × 吹けた長さ
        const score = Math.round(this.calculatePitchScore(valid) * this.calculateCoverage(graded) / 100);
        return {
            scoop,
            result: {
                phraseId: phrase.id,
                startTime: phrase.startTime,
                score,
                evaluation: score >= 90 ? 'Perfect' : score >= 70 ? 'Good' : 'Bad',
            },
        };
    }

    private calculatePitchScore(valid: ScoreFrame[]): number {
        if (valid.length === 0) return 0;
        const { FULL_CENTS, ZERO_CENTS } = ScoreAnalyzer;
        return mean(valid.map(f => Math.max(0, Math.min(1, (ZERO_CENTS - Math.abs(judged(f))) / (ZERO_CENTS - FULL_CENTS))))) * 100;
    }

    private calculateCoverage(graded: ScoreFrame[]): number {
        if (graded.length === 0) return 0;
        const voiced = graded.filter(f => f.userPitch > 0).length / graded.length;
        return Math.min(1, voiced / ScoreAnalyzer.FULL_COVERAGE) * 100;
    }

    /** 約 0.5 秒ごとに区切る */
    private chunks(frames: ScoreFrame[]): ScoreFrame[][] {
        const out: ScoreFrame[][] = [];
        for (const f of frames) {
            const c = out[out.length - 1];
            if (c && f.wall - c[0].wall < 0.5) c.push(f); else out.push([f]);
        }
        return out;
    }

    /**
     * 安定性: お手本より高い・低いは問わず、一つの音の中での細かい揺れだけを測る。
     * 揺れ（標準偏差）10 セント以下で満点、50 セントで 0 点。ビブラートは揺れとして数えない。
     */
    private calculateStabilityScore(cores: ScoreFrame[][]): number {
        let sum = 0, weight = 0;
        for (const core of cores) {
            for (const c of this.chunks(core.filter(f => f.userPitch > 0 && !f.hasVibrato))) {
                if (c.length < 4) continue;
                const wobble = rmsOf(detrend(c.map(f => f.wall), c.map(f => f.diffCents)));
                sum += Math.max(0, Math.min(1, (50 - wobble) / 40)) * c.length;
                weight += c.length;
            }
        }
        return weight > 0 ? (sum / weight) * 100 : 100;
    }

    /**
     * ビブラート検出: 約 3.5〜8.5Hz で「規則的に」繰り返す揺れだけを数える。
     * 自然な不規則な揺れと区別するため、1 周期ずらした波形どうしが似ているか（自己相関）を見る。
     * 該当フレームに hasVibrato を付け、かけた回数（音ごとのまとまり）と合計秒数を返す。
     */
    private detectVibrato(segs: ScoreFrame[][]): { count: number; seconds: number } {
        const DT = 1 / 60;
        let count = 0, seconds = 0;
        for (const seg of segs) {
            for (const f of seg) { f.hasVibrato = false; f.centerCents = undefined; }
            const runs: ScoreFrame[][] = [];
            for (const f of this.core(seg)) {
                if (!(f.userPitch > 0)) continue;
                const r = runs[runs.length - 1];
                if (r && f.wall - r[r.length - 1].wall < 0.1) r.push(f); else runs.push([f]);
            }
            for (const run of runs) {
                const t0 = run[0].wall;
                const n = Math.floor((run[run.length - 1].wall - t0) / DT);
                if (n < 24) continue; // 0.4 秒未満では判断できない
                // 一定間隔に並べ直す
                const v: number[] = [];
                for (let i = 0, k = 0; i < n; i++) {
                    const t = t0 + i * DT;
                    while (k < run.length - 2 && run[k + 1].wall < t) k++;
                    const a = run[k], b = run[k + 1];
                    const w = b.wall > a.wall ? Math.max(0, Math.min(1, (t - a.wall) / (b.wall - a.wall))) : 0;
                    v.push(a.diffCents * (1 - w) + b.diffCents * w);
                }
                const win = Math.min(36, n);
                const hit = new Uint8Array(n);
                for (let s = 0; s + win <= n; s += 3) {
                    const idx = Array.from({ length: win }, (_, i) => i);
                    const x = detrend(idx, v.slice(s, s + win));
                    const amp = rmsOf(x);
                    if (amp < 8 || amp > 110) continue; // 山から谷まで約 23〜310 セント
                    let peak = -1, valley = 1;
                    for (let lag = 3; lag <= 17; lag++) {
                        let xy = 0, xx = 0, yy = 0;
                        for (let i = 0; i + lag < win; i++) {
                            xy += x[i] * x[i + lag]; xx += x[i] ** 2; yy += x[i + lag] ** 2;
                        }
                        const r = xy / (Math.sqrt(xx * yy) || 1);
                        if (lag >= 7) { if (valley < -0.6) peak = Math.max(peak, r); }
                        valley = Math.min(valley, r);
                    }
                    if (peak > 0.75) hit.fill(1, s, s + win);
                }
                for (let i = 0; i < n; i++) if (hit[i]) { seconds += DT; if (!hit[i - 1]) count++; }
                let span: ScoreFrame[] = [];
                const close = () => {
                    const center = mean(span.map(f => f.diffCents));
                    for (const f of span) f.centerCents = center;
                    span = [];
                };
                for (const f of run) {
                    f.hasVibrato = !!hit[Math.min(n - 1, Math.round((f.wall - t0) / DT))];
                    if (f.hasVibrato) span.push(f); else close();
                }
                close();
            }
        }
        return { count, seconds };
    }

    private getComment(score: number, radar: { pitch: number; stability: number; coverage: number }, tendency: number): string {
        const pick = (arr: string[]) => arr[Math.floor(Math.random() * arr.length)];

        // 弱点に応じた具体的なコメント（スコアが低い場合）
        if (score < 80) {
            const weakestArea = radar.pitch <= radar.stability && radar.pitch <= radar.coverage ? 'pitch'
                : radar.stability <= radar.pitch && radar.stability <= radar.coverage ? 'stability'
                : 'coverage';

            if (weakestArea === 'pitch' && radar.pitch < 65) return pick([
                "音程が外れやすい状態です。ガイドの音をよく耳で追いながら、焦らずゆっくり吹いてみましょう。",
                "ピッチのズレが目立ちます。まずはガイドと全く同じ音を出す「コピー練習」から始めましょう。",
                "音程を正確にとるには「内的聴音」が大切です。吹く前に頭の中でメロディを歌ってみてください。",
                "音階練習でドレミの位置を体に覚えさせましょう。正確なピッチ感は繰り返しで身につきます。",
                "難しいフレーズは1音ずつ確認する「分割練習」が効果的です。一気に吹こうとしなくて大丈夫です。",
                "口の形（アンブシュア）が安定していないとピッチが定まりません。基本の形を確認してみましょう。",
                "まずはゆっくりなテンポで、音程を正確に取ることだけに集中して練習してみましょう。",
                "音がズレているフレーズをループ練習機能で繰り返し練習するのが効果的です。",
            ]);

            if (weakestArea === 'stability' && radar.stability < 65) return pick([
                "音が震えてしまっています。ロングトーン練習でお腹から均一に息を出す感覚を養いましょう。",
                "フレーズの途中でピッチが揺れています。最後の音まで息をしっかり支える意識を持ちましょう。",
                "まっすぐ1音を長く吹く練習を毎日やってみましょう。安定感の土台になります。",
                "一定の強さで吹き続ける練習が効果的です。まずは楽に出る高さの音で試しましょう。",
                "音の揺れは息のコントロールが鍵です。腹式呼吸を意識しながら、じっくり基礎を固めましょう。",
                "緊張や力みが音の揺れにつながります。深く息を吸って、肩の力を抜いてから吹いてみましょう。",
            ]);

            if (weakestArea === 'coverage' && radar.coverage < 65) return pick([
                "吹けていない音が多くありました。テンポを落として、まずは全部の音を鳴らすことを目標にしましょう。",
                "音が途中で切れている箇所があります。お手本の音の終わりまで息を保ってみましょう。",
                "息継ぎの場所を先に決めておくと、音の抜けが減ります。フレーズの切れ目で素早く吸いましょう。",
                "音が拾えていない箇所があります。スマホを少し近づけるか、もう少しはっきり吹いてみましょう。",
            ]);

            if (Math.abs(tendency) > 25) {
                if (tendency > 0) return pick([
                    "全体的に音が上ずっています（シャープ傾向）。息の圧力を少し弱め、リラックスして吹きましょう。",
                    "ピッチが全体的に高めです。深呼吸して落ち着かせ、少し低めを狙う感覚で吹くと改善します。",
                    "張り切りすぎて音が高くなっているかもしれません。力まずゆったりとした息の流れを意識してください。",
                    "全体的にシャープ傾向があります。唇の形を少し緩めるか、息のスピードを落として調整しましょう。",
                ]);
                else return pick([
                    "全体的に音が下がり気味（フラット傾向）です。息のスピードを少し上げると改善します。",
                    "ピッチが全体的に低めです。口の形（アンブシュア）をしっかり作り、息を集中させましょう。",
                    "音が届いていない箇所があります。明るい音色をイメージして、前向きに息を出してみましょう。",
                    "全体的にフラット傾向があります。唇の隙間を少し絞り、息を一点に集める意識を持ちましょう。",
                ]);
            }
        }

        // スコア帯別コメント
        if (score >= 95) return pick([
            "完璧に近い演奏です！音程・安定性・吹けた長さのすべてが高水準でした。このレベルを維持し続けてください。",
            "驚異的な精度です。ガイドメロディへの追従が完璧で、聴いていて心地よい演奏でした。",
            "素晴らしいコントロール！口笛の魅力を最大限に引き出せています。",
            "まさに達人の域！ピッチの揺れがほとんどなく、美しい演奏でした。",
            "圧巻のパフォーマンス！息のコントロールが完璧に仕上がっています。",
            "ほぼパーフェクト！細部まで丁寧に吹けています。録音して聴き返す価値があります。",
            "このレベルまで来たら、あとは表現の幅を広げることに集中しましょう。素晴らしい基礎力です！",
            "完璧に近い出来栄えです。次のステップは曲全体のダイナミクス（強弱）を意識することです。",
        ]);

        if (score >= 85) return pick([
            "かなりハイレベルです！細かい音程のコントロールが身についています。",
            "とても安定した演奏でした。さらに表現力を加えれば完璧に近づきます。",
            "高い精度で吹けています。音程の取り方がしっかりできています。",
            "基礎力が高く、安定した演奏です。次は強弱をつけた表現に挑戦してみましょう。",
            "素晴らしい！あとは細部を詰めるだけで95点超えも見えてきます。",
            "全体的によく仕上がっています。苦手なフレーズだけ集中的に練習すれば更に伸びます。",
            "高得点です！ピッチコントロールが安定しており、練習の成果がしっかり出ています。",
            "非常に良い演奏でした。この水準をキープしながら、表現の幅を広げていきましょう。",
        ]);

        if (score >= 75) return pick([
            "良い調子です！全体的によく吹けています。あと一歩で上位圏に届きます。",
            "安定感が出てきました。細かいピッチの揺れを抑えればさらに伸びます。",
            "ガイドメロディによく追従できています。苦手フレーズを特定して重点練習しましょう。",
            "基礎はしっかりできています。さらに抑揚をつけるとより良くなるでしょう。",
            "上手に吹けています！難しいフレーズを重点的に練習すれば90点台も狙えます。",
            "全体的に良い演奏でしたが、一部ピッチが外れる箇所があります。その部分を集中練習してみましょう。",
            "良い演奏です！ここから一段上がるためには、弱点フレーズへの集中練習が効果的です。",
            "まずまずの仕上がりです。後もう少しの磨きをかけることで大きく上達します。",
        ]);

        if (score >= 60) return pick([
            "もう少しです！音程のズレを意識して、丁寧に吹くことを心がけましょう。",
            "惜しいところまで来ています。ガイドメロディをよく聴いて、音程を合わせる練習を続けましょう。",
            "所々良い部分があります。安定して吹ける音域を広げていきましょう。",
            "課題はありますが、改善の余地は十分あります。特に音程が外れやすいフレーズに注目してください。",
            "落ち着いて一音一音丁寧に吹いてみましょう。焦りが音程のズレにつながることがあります。",
            "ガイドメロディを先にしっかり聴いて、音を「耳で覚えて」から吹くと改善します。",
            "難しいと感じたら、テンポを落として練習するのがとても効果的です。",
            "短いフレーズに分けて、完璧に吹けるようになってから次に進むと着実に上達します。",
        ]);

        if (score >= 45) return pick([
            "まずはリラックスして。ガイドの音をよく聴くことから始めましょう。",
            "焦らず練習しましょう。まずは短いフレーズから完璧にするのがコツです。",
            "難しかったですか？テンポを落としてゆっくり練習するのがおすすめです。",
            "音程を合わせるのに時間がかかっていますね。耳でガイドを何度も聴いてから吹く練習から始めましょう。",
            "基礎となるロングトーン練習（1音をまっすぐ長く吹く）から始めてみましょう。",
            "このフレーズはまず最初の音だけを正確に吹けるよう練習し、少しずつ伸ばしていきましょう。",
        ]);

        return pick([
            "あきらめないで！繰り返し練習すれば必ず上手くなります。",
            "最初は誰でも難しいものです。楽しんで吹くことが一番の上達法です！",
            "一歩一歩着実に。まずは一番簡単なフレーズを完璧にすることから始めましょう。",
            "難しいと感じることは成長している証拠です。毎日少しずつ練習を続けましょう。",
            "口笛の上達には時間がかかりますが、コツコツ続けることが大切です。今日より明日、確実に上手くなっています！",
            "スコアは気にせず、まずは音を楽しむことから始めましょう。楽しい練習が一番の近道です。",
        ]);
    }
}
