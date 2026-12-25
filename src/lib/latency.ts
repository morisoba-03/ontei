/** マイク遅延の測定と、保存済みの値の読み替え（純粋関数） */

/** 音が鳴り始めた位置（サンプル番号）。無ければ -1 */
export function findOnset(data: ArrayLike<number>, threshold: number): number {
    for (let i = 0; i < data.length; i++) if (Math.abs(data[i]) > threshold) return i;
    return -1;
}

/** 測定に失敗した理由: マイクが使えない / 音が届かない / 回ごとにばらつく */
export type LatencyFailure = 'no-mic' | 'not-heard' | 'unstable';

const MEASURED_KEY = 'ontei_latency_measured';
const LATER_KEY = 'ontei_latency_later';
const MAX_INVITES = 2;

/** 測定の案内を自動で出すか。測定済みなら出さず、「あとで」を 2 回選んだ人にも出さない */
export function shouldInviteLatency(store: Pick<Storage, 'getItem'>): boolean {
    return !store.getItem(MEASURED_KEY) && Number(store.getItem(LATER_KEY) ?? 0) < MAX_INVITES;
}
export function markLatencyMeasured(store: Pick<Storage, 'setItem'>) { store.setItem(MEASURED_KEY, '1'); }
export function markLatencyLater(store: Pick<Storage, 'getItem' | 'setItem'>) {
    store.setItem(LATER_KEY, String(Number(store.getItem(LATER_KEY) ?? 0) + 1));
}

/** 複数回の測定をまとめる。中央値から 30ms 以上離れた回は外し、3 回以上そろわなければ失敗（null） */
export function settleLatency(results: number[]): number | null {
    if (results.length < 3) return null;
    const sorted = [...results].sort((a, b) => a - b);
    const median = sorted[sorted.length >> 1];
    const good = sorted.filter(x => Math.abs(x - median) < 0.03);
    if (good.length < 3) return null;
    return Math.min(0.5, good.reduce((a, b) => a + b, 0) / good.length);
}

/**
 * v1.6.0 以前に保存された遅延の値を、今の基準に直す。以前は
 *  - 判定が設定値よりさらに 50ms 遅い時刻を見ていた → 手で合わせた値（10ms 刻み）は 50ms 足せば同じ判定になる
 *  - スマホの自動測定（端数のある値）は約 128ms 長く測っていた → その分を引く
 */
export function migrateLatency(saved: number, isMobile: boolean): number {
    const ms = saved * 1000;
    const byHand = Math.abs(ms - Math.round(ms / 10) * 10) < 1e-6;
    if (byHand) return Math.min(0.5, Math.round(ms + 50) / 1000);
    return isMobile ? Math.max(0.02, saved - 0.128) : saved;
}
