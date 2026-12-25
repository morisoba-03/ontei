import { useState } from 'react';
import { CheckCircle, AlertCircle, Timer } from 'lucide-react';
import { audioEngine } from '../lib/AudioEngine';
import type { LatencyFailure } from '../lib/latency';

const FAILURE: Record<LatencyFailure, { title: string; tips: string[] }> = {
    'no-mic': {
        title: 'マイクを使えませんでした',
        tips: ['ブラウザの設定で、マイクを「許可」にしてください', 'ほかのアプリがマイクを使っていれば、閉じてください'],
    },
    'not-heard': {
        title: '音がマイクに届きませんでした',
        tips: ['イヤホンを外してください', '端末の音量を上げてください', '消音（マナー）モードを解除してください'],
    },
    'unstable': {
        title: '測るたびに結果が変わりました',
        tips: ['静かな場所で、もう一度測ってください', '測定中は端末を動かさず、声を出さないでください'],
    },
};

type Step = { at: 'intro' } | { at: 'measuring'; beep: number } | { at: 'done'; ms: number } | { at: 'failed'; why: LatencyFailure };

/** マイクの遅れを測る案内。初回の自動表示と、設定の「自動測定」の両方から開く */
export function LatencyGuideModal({ onClose }: { onClose: () => void }) {
    const [step, setStep] = useState<Step>({ at: 'intro' });

    const measure = async () => {
        setStep({ at: 'measuring', beep: 0 });
        try {
            const r = await audioEngine.calibrateLatency(beep => setStep({ at: 'measuring', beep }));
            setStep(typeof r === 'number' ? { at: 'done', ms: Math.round(r * 1000) } : { at: 'failed', why: r });
        } catch (e) {
            console.error(e);
            setStep({ at: 'failed', why: 'no-mic' });
        }
    };

    const secondary = "flex-1 py-3 rounded-xl border border-white/10 text-white/60 hover:bg-white/5 transition-colors text-sm";
    const primary = "flex-1 py-3 rounded-xl bg-pink-600 hover:bg-pink-500 text-white font-bold transition-colors text-sm";

    return (
        <div className="fixed inset-0 z-[150] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="マイクの遅れの測定">
            <div className="bg-zinc-900 border border-white/10 rounded-2xl w-full max-w-sm max-h-full overflow-y-auto shadow-2xl p-6 space-y-4">
                {step.at === 'intro' && (<>
                    <div className="text-center">
                        <Timer className="w-10 h-10 mx-auto text-pink-400" />
                        <h3 className="text-white font-semibold text-lg mt-2">マイクの遅れを測ります</h3>
                        <p className="text-white/70 text-sm mt-2 leading-relaxed">
                            音がマイクに届くまでの遅れは、端末ごとに違います。最初に測っておくと、判定のタイミングが合います。
                        </p>
                    </div>
                    <ol className="text-sm text-white/85 bg-white/5 rounded-xl p-4 space-y-2 list-decimal list-inside">
                        <li>イヤホンを外す</li>
                        <li>端末の音量を上げる</li>
                        <li>静かな場所で「測定する」を押す</li>
                    </ol>
                    <p className="text-xs text-white/50 text-center">「ピッ」という音が 5 回鳴ります。10 秒ほどで終わります。</p>
                    <div className="flex gap-3">
                        <button onClick={onClose} className={secondary}>あとで</button>
                        <button onClick={measure} className={primary}>測定する</button>
                    </div>
                </>)}

                {step.at === 'measuring' && (
                    <div className="text-center py-6 space-y-4" aria-live="polite">
                        <h3 className="text-white font-semibold text-lg">測定中です</h3>
                        <div className="flex justify-center gap-3">
                            {[1, 2, 3, 4, 5].map(n => (
                                <span key={n} className={`w-4 h-4 rounded-full transition-colors ${n <= step.beep ? 'bg-pink-500' : 'bg-white/15'}`} />
                            ))}
                        </div>
                        <p className="text-sm text-white/60">そのまま静かにお待ちください</p>
                    </div>
                )}

                {step.at === 'done' && (<>
                    <div className="text-center">
                        <CheckCircle className="w-10 h-10 mx-auto text-emerald-400" />
                        <h3 className="text-white font-semibold text-lg mt-2">測定できました</h3>
                        <p className="text-white/70 text-sm mt-2 leading-relaxed">
                            この端末の遅れは <span className="text-pink-300 font-bold">{step.ms} ミリ秒</span> です。判定に反映しました。
                        </p>
                        <p className="text-xs text-white/50 mt-3 leading-relaxed">
                            マイクやスピーカーを替えたときは、設定の「マイク遅延補正」で測り直してください。
                        </p>
                    </div>
                    <div className="flex"><button onClick={onClose} className={primary}>閉じる</button></div>
                </>)}

                {step.at === 'failed' && (<>
                    <div className="text-center">
                        <AlertCircle className="w-10 h-10 mx-auto text-amber-400" />
                        <h3 className="text-white font-semibold text-lg mt-2">{FAILURE[step.why].title}</h3>
                    </div>
                    <ul className="text-sm text-white/85 bg-white/5 rounded-xl p-4 space-y-2 list-disc list-inside">
                        {FAILURE[step.why].tips.map(t => <li key={t}>{t}</li>)}
                    </ul>
                    <p className="text-xs text-white/50 text-center">遅れの設定は、測定前のまま変えていません。</p>
                    <div className="flex gap-3">
                        <button onClick={onClose} className={secondary}>あとで</button>
                        <button onClick={measure} className={primary}>もう一度測る</button>
                    </div>
                </>)}
            </div>
        </div>
    );
}
