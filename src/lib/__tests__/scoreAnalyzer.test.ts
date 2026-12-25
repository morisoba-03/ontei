import { describe, it, expect } from 'vitest';
import { ScoreAnalyzer } from '../ScoreAnalyzer';

const RATE = 60;
const hz = (midi: number) => 440 * Math.pow(2, (midi - 69) / 12);
const NOTES = [72, 74, 76, 77, 79, 77, 76, 74].map((midi, i) => ({ midi, time: i, duration: 0.98 }));

/** 1 秒ずつの 8 音を吹く。cents(t, 何番目か) が null なら吹いていない */
function play(cents: (t: number, i: number) => number | null, notes = NOTES, tempo = 1) {
    const a = new ScoreAnalyzer();
    const end = notes[notes.length - 1].time + 1;
    for (let k = 0; k / RATE * tempo < end; k++) {
        const wall = k / RATE;
        const t = wall * tempo;
        const i = notes.findIndex(n => t >= n.time && t <= n.time + n.duration);
        if (i < 0) continue;
        const c = cents(t, i);
        const g = hz(notes[i].midi);
        a.feed(t, c === null ? 0 : g * Math.pow(2, c / 1200), g, wall);
    }
    return a;
}

/** 自然な不規則な揺れ */
function wander(size: number, seed = 7) {
    let s = seed, x = 0;
    return () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        x = x * 0.8 + (s / 4294967296 - 0.5) * size;
        return x;
    };
}

describe('採点', () => {
    it('真っすぐ正確に吹けば満点', () => {
        const r = play(() => 0).summarize([]);
        expect(r.totalScore).toBe(100);
        expect(r.vibratoCount).toBe(0);
    });

    it('音の変わり目が少しずれても満点', () => {
        const a = new ScoreAnalyzer();
        for (let k = 0; k < 8 * RATE; k++) {
            const t = k / RATE;
            const sung = Math.min(7, Math.floor(t + 0.05)); // 0.05 秒早く次の音へ移る
            a.feed(t, hz(NOTES[sung].midi), hz(NOTES[Math.floor(t)].midi));
        }
        expect(a.summarize([]).totalScore).toBe(100);
    });

    it('半分しか吹かなければ「吹けた長さ」と総合点が下がる', () => {
        const r = play((_, i) => (i % 2 ? null : 0)).summarize([]);
        expect(r.radar.coverage).toBeGreaterThan(50);
        expect(r.radar.coverage).toBeLessThan(65);
        expect(r.totalScore).toBeLessThan(65);
    });

    it('まったく吹かなければ 0 点', () => {
        expect(play(() => null).summarize([]).totalScore).toBe(0);
    });

    it('高めでも真っすぐなら安定性は満点、揺れていれば下がる', () => {
        expect(play(() => 45).summarize([]).radar.stability).toBe(100);
        const shaky = wander(120);
        expect(play(() => shaky()).summarize([]).radar.stability).toBeLessThan(60);
    });

    it('ズレが大きいほど点が下がり、線がオレンジになるズレ（45 セント）は満点にならない', () => {
        const total = [0, 20, 45, 60, 100].map(c => play(() => c).summarize([]).totalScore);
        expect(total[0]).toBe(100);
        expect(total[1]).toBe(100);
        expect(total[2]).toBeLessThan(80);
        expect(total[3]).toBeLessThan(total[2]);
        expect(total[4]).toBeLessThanOrEqual(35);
    });

    it('大きめのビブラートでも、中心が合っていれば満点', () => {
        const a = play(t => 55 * Math.sin(2 * Math.PI * 6 * t));
        expect(a.summarize([]).totalScore).toBeGreaterThanOrEqual(98);
        expect(a.findBadSpans(40)).toEqual([]);
    });

    it('ビブラートを音ごとに数え、秒数も測る', () => {
        for (const f of [4.5, 6, 7.5]) {
            const r = play(t => 35 * Math.sin(2 * Math.PI * f * t)).summarize([]);
            expect(r.vibratoCount).toBe(8);
            expect(r.vibratoSec).toBeGreaterThan(5);
            expect(r.radar.stability).toBeGreaterThan(90);
        }
    });

    it('テンポを半分にしてもビブラートを検出する', () => {
        const r = play(t => 35 * Math.sin(2 * Math.PI * 6 * t * 2), NOTES, 0.5).summarize([]);
        expect(r.vibratoCount).toBe(8);
    });

    it('自然な揺れをビブラートと数えない', () => {
        for (const size of [4, 8, 16, 30]) {
            for (const seed of [1, 2, 3]) {
                const w = wander(size, seed);
                expect(play(() => w()).summarize([]).vibratoCount).toBeLessThanOrEqual(1);
            }
        }
    });

    it('外した音だけがヒートマップで悪くなる', () => {
        const a = play((_, i) => (i === 3 ? 90 : 0));
        const heat = a.computeHeatmap(NOTES);
        expect(heat.map(h => Math.round(h.avgCents))).toEqual([0, 0, 0, 90, 0, 0, 0, 0]);
        const bad = a.findBadSpans(40);
        expect(bad.length).toBeGreaterThan(0);
        expect(bad[0].start).toBeGreaterThanOrEqual(3);
        expect(bad[bad.length - 1].end).toBeLessThan(4);
    });

    it('途中で止めた演奏を見分ける', () => {
        const a = play(() => 0, NOTES.slice(0, 2));
        expect(a.playedRatio(NOTES)).toBeCloseTo(0.25);
        expect(play(() => 0).playedRatio(NOTES)).toBe(1);
    });

    it('ループでは直近の 1 回でフレーズを評価する', () => {
        const a = new ScoreAnalyzer();
        const phrase = { id: 'p', startTime: 0, endTime: 0.98, notes: [] };
        for (const c of [200, 0]) for (let k = 0; k < 58; k++) {
            a.feed(k / RATE, 880 * Math.pow(2, c / 1200), 880, (c ? 0 : 1) + k / RATE);
        }
        expect(a.scorePhrase(phrase)?.evaluation).toBe('Perfect');
    });

    /** 0〜4 秒を 1 周として c セントずらして吹く */
    const lap = (a: ScoreAnalyzer, c: number, wall0: number, until = 4) => {
        for (let k = 0; k / RATE < until; k++) a.feed(k / RATE, 880 * Math.pow(2, c / 1200), 880, wall0 + k / RATE);
    };

    it('ループでは、最後に吹き終えた 1 周だけを採点する', () => {
        const a = new ScoreAnalyzer();
        lap(a, 150, 0); a.closePass(0, 4);
        lap(a, 0, 4); a.closePass(0, 4);
        lap(a, 150, 8, 1); // 3 周目は途中で止めた
        expect(a.settlePasses(1)).toBe(true);
        expect(a.summarize([]).totalScore).toBe(100);
    });

    it('最後の周をほぼ吹き終えていれば、その周を採点する', () => {
        const a = new ScoreAnalyzer();
        lap(a, 150, 0); a.closePass(0, 4);
        lap(a, 0, 4, 3.8);
        a.settlePasses(3.8);
        expect(a.summarize([]).totalScore).toBe(100);
    });

    it('戻って吹き直したら、前の記録は残らない', () => {
        const a = new ScoreAnalyzer();
        lap(a, 150, 0);
        a.dropFrom(0);
        lap(a, 0, 5);
        expect(a.summarize([]).totalScore).toBe(100);
    });

    it('直したい音を、点を失った順に、外し方ごとにまとめて選ぶ', () => {
        // ファ（3・5 番目）は 70 セント低い、レ（1 番目）は吹いていない、ソ（4 番目）は少し高いだけ
        const spots = play((_, i) => (i === 3 || i === 5 ? -70 : i === 1 ? null : i === 4 ? 20 : 0)).findFixSpots();
        expect(spots.map(s => [s.kind, s.count])).toEqual([['low', 2], ['missing', 1]]);
        expect(Math.round(spots[0].cents)).toBe(-70);
        expect(spots[1].start).toBeCloseTo(1);
        expect(play(() => 0).findFixSpots()).toEqual([]);
    });
});
