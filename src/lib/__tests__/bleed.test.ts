import { describe, it, expect } from 'vitest';
import { BleedDetector, BLEED_LAGS, type BleedProbe } from '../bleed';

const SR = 48000, N = 2048, T = 12, LEN = 0.5;
const MIDIS = [72, 74, 76, 77];

/** 漏れ（leak 倍、mis 秒ずれ）と口笛（漏れの ratio 倍、自然な揺れつき）を混ぜ、拾い込みと判定した割合を返す */
function bleedRate({ leak = 0.3, ratio = 0, mis = 0.03, seed = 1 }) {
    let s = seed * 991;
    const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 - 0.5; };
    const f = (t: number) => 440 * 2 ** ((MIDIS[Math.floor(t / LEN) % 4] - 69) / 12);
    const ref = new Float32Array(T * SR), mic = new Float32Array(T * SR);
    const lag = Math.round(mis * SR);
    let a = 0, b = 0, w = 0;
    for (let i = 0; i < ref.length; i++) {
        const t = i / SR, u = t % LEN;
        a += 2 * Math.PI * f(t) / SR;
        ref[i] = u > LEN * 0.96 ? 0 : 0.2 * Math.min(1, u / 0.02) * Math.exp(-1.5 * u) * Math.sin(a);
        if (i % 480 === 0) w = w * 0.97 + rnd() * 4;
        b += 2 * Math.PI * f(t) * 2 ** ((3 + w) / 1200) / SR;
        mic[i] = (i >= lag ? leak * ref[i - lag] : 0) + 0.2 * leak * ratio * Math.sin(b) + rnd() * 0.002;
    }
    const d = new BleedDetector();
    const probes: (BleedProbe | null)[] = [];
    for (let end = 8 * N; end < ref.length; end += 1000) {
        const t = (end - N / 2) / SR, u = t % LEN;
        if (u < 0.08 || u > LEN * 0.9) continue;
        const m = mic.subarray(end - N, end);
        const refs = BLEED_LAGS.map(l => {
            const e = Math.min(ref.length, end - Math.round(l * SR));
            return ref.subarray(e - N, e);
        });
        d.learn(m, refs, f(t), SR);
        probes.push(d.probe(m, refs, f(t), f(t), SR));
    }
    return probes.filter(p => d.isBleed(p)).length / probes.length;
}

describe('お手本の拾い込み', () => {
    it('漏れてきたお手本だけなら見抜く', () => {
        expect(bleedRate({})).toBeGreaterThan(0.8);
        expect(bleedRate({ leak: 0.03 })).toBeGreaterThan(0.8);
    });
    it('遅延の設定が 80ms ずれていても見抜く', () => {
        expect(bleedRate({ mis: 0.08 })).toBeGreaterThan(0.6);
    });
    it('お手本どおりの高さで吹いた口笛は消さない', () => {
        for (const seed of [1, 2, 3]) {
            expect(bleedRate({ ratio: 2, seed })).toBeLessThan(0.02);
            expect(bleedRate({ leak: 0.0003, ratio: 300, seed })).toBe(0); // イヤホン
        }
    });
});
