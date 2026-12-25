import { describe, it, expect } from 'vitest';
import { findOnset, settleLatency, migrateLatency, shouldInviteLatency, markLatencyLater, markLatencyMeasured } from '../latency';

describe('マイク遅延', () => {
    it('鳴り始めの位置を見つける', () => {
        expect(findOnset([0, 0.01, -0.3, 0.3], 0.1)).toBe(2);
        expect(findOnset([0, 0.01], 0.1)).toBe(-1);
    });
    it('外れた測定を除き、そろわなければ失敗にする', () => {
        expect(settleLatency([0.1, 0.102, 0.098, 0.4, 0.1])).toBeCloseTo(0.1);
        expect(settleLatency([0.1, 0.1])).toBeNull();
        expect(settleLatency([0.05, 0.2, 0.35, 0.5, 0.1])).toBeNull();
    });
    it('以前の保存値を読み替える', () => {
        expect(migrateLatency(0.12, true)).toBeCloseTo(0.17); // 初期値・手動は同じ判定のまま
        expect(migrateLatency(0.2, false)).toBeCloseTo(0.25);
        expect(migrateLatency(0.2374, true)).toBeCloseTo(0.1094); // スマホの自動測定
        expect(migrateLatency(0.0853, false)).toBeCloseTo(0.0853); // PC の自動測定
    });
});

describe('測定の案内', () => {
    const store = () => {
        const m = new Map<string, string>();
        return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
    };
    it('「あとで」を 2 回選んだら、もう出さない', () => {
        const s = store();
        expect(shouldInviteLatency(s)).toBe(true);
        markLatencyLater(s);
        expect(shouldInviteLatency(s)).toBe(true);
        markLatencyLater(s);
        expect(shouldInviteLatency(s)).toBe(false);
    });
    it('測定済みなら出さない', () => {
        const s = store();
        markLatencyMeasured(s);
        expect(shouldInviteLatency(s)).toBe(false);
    });
});
