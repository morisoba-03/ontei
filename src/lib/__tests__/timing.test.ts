import { describe, it, expect } from 'vitest';
import { measureTiming } from '../timing';

const hz = (midi: number) => 440 * Math.pow(2, (midi - 69) / 12);
const MELODY = [84, 86, 88, 89, 91, 89, 88, 86];
const song = (len = 0.5, midis = MELODY) => midis.map((midi, i) => ({ midi, time: 1 + i * len, duration: len * 0.98 }));

/** shift(i) 秒ずらして吹く。rest は音の終わりの切れ目（0 = つなげて吹く） */
function sing(notes: ReturnType<typeof song>, shift: (i: number) => number, { rest = 0, tempo = 1, cents = 0, from = 0 } = {}) {
    const out = [];
    const end = notes[notes.length - 1].time + 1;
    for (let k = 0; from + k / 60 * tempo < end; k++) {
        const time = from + k / 60 * tempo;
        let userPitch = 0;
        notes.forEach((n, i) => {
            const s = n.time + shift(i) * tempo;
            const e = (notes[i + 1] ? notes[i + 1].time + shift(i + 1) * tempo : n.time + n.duration) - rest * tempo;
            if (time >= s && time < e) userPitch = hz(n.midi) * 2 ** (cents / 1200);
        });
        out.push({ time, wall: k / 60, userPitch });
    }
    return out;
}

describe('音の入り', () => {
    it.each([0, -0.1, 0.1])('つなげて吹いても、切って吹いても、ズレを測れる（%f 秒）', s => {
        for (const rest of [0, 0.08]) {
            const r = measureTiming(sing(song(), () => s, { rest }), song())!;
            expect(r.notes.length).toBe(8);
            for (const n of r.notes) expect(Math.abs(n.ms - s * 1000)).toBeLessThan(18);
        }
    });

    it('早い音・遅い音だけを数える', () => {
        const r = measureTiming(sing(song(), i => (i === 2 ? -0.12 : i === 5 ? 0.12 : 0)), song())!;
        expect([r.ok, r.early, r.late]).toEqual([6, 1, 1]);
    });

    it('テンポを落としても、実際の長さで出す', () => {
        const r = measureTiming(sing(song(), () => 0.1, { tempo: 0.5 }), song())!;
        expect(Math.abs(r.averageMs - 100)).toBeLessThan(15);
    });

    it('音程がずれていても、オクターブ違いでも測れる', () => {
        for (const cents of [-60, 60, -1200]) {
            expect(Math.abs(measureTiming(sing(song(), () => 0.08, { cents }), song())!.averageMs - 80)).toBeLessThan(18);
        }
    });

    it('同じ高さの連打は、切れ目があるときだけ測る', () => {
        const notes = song(0.5, Array(8).fill(84));
        expect(measureTiming(sing(notes, () => 0), notes)).toBeNull(); // 最初の 1 音しか測れない
        expect(measureTiming(sing(notes, () => 0, { rest: 0.08 }), notes)!.notes.length).toBe(8);
    });

    it('吹いていない、または再生を始めた直後の音は測らない', () => {
        expect(measureTiming(sing(song(), () => 0).map(f => ({ ...f, userPitch: 0 })), song())).toBeNull();
        const r = measureTiming(sing(song(), () => 0, { from: 1 }), song())!;
        expect(r.notes.map(n => n.time)).not.toContain(1);
    });

    it('解析の間隔がふぞろいでも、音の切れ目と取り違えない', () => {
        const uneven = sing(song(), () => 0).filter((_, k) => [0, 2, 5].includes(k % 6)); // 33〜50 ミリ秒おき
        for (const n of measureTiming(uneven, song())!.notes) expect(Math.abs(n.ms)).toBeLessThan(45);
    });
});
