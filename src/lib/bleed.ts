/**
 * お手本の「拾い込み」検出（純粋な計算だけ。テストしやすいよう Web Audio から切り離してある）
 *
 * アプリは自分が鳴らした音を正確に知っている。スピーカーからマイクへ漏れた音は、
 * 鳴らした音に対して「大きさの比」と「波の位置（位相）のずれ」がいつも同じになる。
 * 人の口笛はお手本と同じ高さでも位相が揺れ続けるので、何度も平均すると消える。
 * これを使って音の高さごとに漏れ方（H）を学習し、マイクの音から漏れの分を引いて、
 * ほとんど何も残らなければ「吹いていない」と判断する。
 * 漏れ方に確信が持てない間は何も判断しない（本物の口笛を消さないことを優先する）。
 */

interface Cx { re: number; im: number }

/** ある瞬間の、マイクの音と鳴らした音の成分。refs は BLEED_LAGS のずれごと */
export interface BleedProbe { key: number; mic: Cx; refs: Cx[] }

/**
 * 設定のマイク遅延と実際のずれの候補（秒）。遅延を測っていない端末でも働くよう全部を同時に試し、
 * 鳴らした音ともっともよく連動するものを使う
 */
export const BLEED_LAGS = [0, -0.05, 0.05, -0.1, 0.1];

const abs = (c: Cx) => Math.hypot(c.re, c.im);
const keyOf = (freq: number) => Math.round(69 + 12 * Math.log2(freq / 440));

/**
 * x に含まれる周波数 freq の成分（ハン窓つき）。
 * steady = 窓の前半と後半で同じ音が鳴っているか（音の変わり目をまたいでいないか）
 */
export function componentAt(x: ArrayLike<number>, freq: number, sampleRate: number): Cx & { steady: boolean } {
    const n = x.length;
    const w = 2 * Math.PI * freq / sampleRate, v = 2 * Math.PI / n;
    const cw = Math.cos(w), sw = Math.sin(w), cv = Math.cos(v), sv = Math.sin(v);
    const half = n >> 1;
    let c = 1, s = 0, hc = 1, hs = 0, re = 0, im = 0, re1 = 0, im1 = 0;
    for (let i = 0; i < n; i++) {
        if (i === half) { re1 = re; im1 = im; }
        const a = x[i] * (1 - hc);
        re += a * c;
        im -= a * s;
        const c2 = c * cw - s * sw; s = s * cw + c * sw; c = c2;
        const h2 = hc * cv - hs * sv; hs = hs * cv + hc * sv; hc = h2;
    }
    const steady = Math.hypot(re - 2 * re1, im - 2 * im1) < 0.3 * Math.hypot(re, im);
    return { re: re / n, im: im / n, steady };
}

interface Block { re: number; im: number; p: number; m: number; n: number }

/** ずれの候補 1 つぶんの学習結果 */
class LagModel {
    match = 0; // 鳴らした音との連動の強さ（0〜1 の移動平均）
    learned = new Map<number, Cx>();
    private open = new Map<number, Block>();
    private blocks = new Map<number, Cx[]>();

    add(key: number, m: Cx, r: Cx) {
        const b = this.open.get(key) ?? { re: 0, im: 0, p: 0, m: 0, n: 0 };
        b.re += m.re * r.re + m.im * r.im;
        b.im += m.im * r.re - m.re * r.im;
        b.p += r.re * r.re + r.im * r.im;
        b.m += m.re * m.re + m.im * m.im;
        if (++b.n < BLOCK) { this.open.set(key, b); return; }
        this.open.delete(key);

        const purity = (b.re * b.re + b.im * b.im) / (b.p * b.m || 1);
        this.match += (purity - this.match) * 0.2;
        // 漏れなら、強さの変化も位相も鳴らした音とぴったり連動する（一致度がほぼ 1）。
        // 口笛が混じると崩れるので、その回は学習に使わない
        if (purity < PURE) return;
        const list = this.blocks.get(key) ?? [];
        list.push({ re: b.re / b.p, im: b.im / b.p });
        if (list.length > KEEP) list.shift();
        this.blocks.set(key, list);
        if (list.length < KEEP) return;

        // 直近の数回がほぼ同じ値にそろったときだけ「漏れ」と認める
        const h = { re: 0, im: 0 };
        for (const x of list) { h.re += x.re / KEEP; h.im += x.im / KEEP; }
        const spread = Math.sqrt(list.reduce((sum, x) => sum + (x.re - h.re) ** 2 + (x.im - h.im) ** 2, 0) / KEEP);
        if (spread < abs(h) * 0.12) this.learned.set(key, h);
    }
}

const BLOCK = 14;  // 何コマで 1 回の観測とみなすか（約 0.3 秒ぶん）
const KEEP = 4;
const PURE = 0.95;
const REF_FLOOR = 5e-4; // これより小さい音は、鳴らしていないものとして扱う

export class BleedDetector {
    private models = BLEED_LAGS.map(() => new LagModel());

    reset() {
        this.models = BLEED_LAGS.map(() => new LagModel());
    }

    /** お手本の高さでマイクの音と鳴らした音を比べ、漏れ方を学習する */
    learn(mic: ArrayLike<number>, refs: ArrayLike<number>[], guideFreq: number, sampleRate: number) {
        if (!(guideFreq > 0)) return;
        const key = keyOf(guideFreq);
        const m = componentAt(mic, guideFreq, sampleRate);
        refs.forEach((x, i) => {
            const r = componentAt(x, guideFreq, sampleRate);
            if (r.steady && abs(r) >= REF_FLOOR) this.models[i].add(key, m, r);
        });
    }

    /** 検出された音の高さで、マイクの音と鳴らした音の成分を取り出す */
    probe(mic: ArrayLike<number>, refs: ArrayLike<number>[], freq: number, guideFreq: number, sampleRate: number): BleedProbe | null {
        if (!(freq > 0)) return null;
        const rs = refs.map(x => componentAt(x, freq, sampleRate));
        if (rs.every(r => abs(r) < REF_FLOOR)) return null;
        const nearGuide = guideFreq > 0 && Math.abs(12 * Math.log2(freq / guideFreq)) < 0.6;
        return { key: keyOf(nearGuide ? guideFreq : freq), mic: componentAt(mic, freq, sampleRate), refs: rs };
    }

    /** 漏れてきたお手本だけの音か。漏れ方をまだ知らない高さでは false */
    isBleed(p: BleedProbe | null | undefined): boolean {
        if (!p) return false;
        // もっともよく連動するずれの候補から順に、この高さの漏れ方を知っているものを使う
        const top = Math.max(...this.models.map(m => m.match));
        const order = this.models.map((_, i) => i)
            .filter(i => this.models[i].match >= top - 0.1 && this.models[i].learned.has(p.key) && abs(p.refs[i]) >= REF_FLOOR)
            .sort((a, b) => this.models[b].match - this.models[a].match);
        if (order.length === 0) return false;
        const h = this.models[order[0]].learned.get(p.key)!;
        const r = p.refs[order[0]];
        const leak = { re: h.re * r.re - h.im * r.im, im: h.re * r.im + h.im * r.re };
        return Math.hypot(p.mic.re - leak.re, p.mic.im - leak.im) < abs(leak) * 0.7;
    }
}
