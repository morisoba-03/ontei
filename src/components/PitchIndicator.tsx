import { useState, useEffect } from 'react';
import { X } from 'lucide-react';
import { audioEngine } from '../lib/AudioEngine';
import { cn } from '../lib/utils';
import { freqToMidi } from '../lib/pitch';

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const NOTE_NAMES_KATA = ['ド', 'ド#', 'レ', 'レ#', 'ミ', 'ファ', 'ファ#', 'ソ', 'ソ#', 'ラ', 'ラ#', 'シ'];
function freqToNoteName(freq: number, a4: number): string {
    if (freq <= 0) return '';
    const midi = Math.round(freqToMidi(freq, a4));
    const pc = ((midi % 12) + 12) % 12;
    const oct = Math.floor(midi / 12) - 1;
    const names = audioEngine.state.noteNotation === 'katakana' ? NOTE_NAMES_KATA : NOTE_NAMES;
    return names[pc] + oct;
}

export function PitchIndicator() {
    const [pitchData, setPitchData] = useState<{
        currentPitch: number;
        targetPitch: number;
        cents: number;
        isActive: boolean;
        showTuner: boolean;
        showNote: boolean;
        a4: number;
        tol: number;
    }>({ currentPitch: 0, targetPitch: 0, cents: 0, isActive: false, showTuner: true, showNote: true, a4: 440, tol: 40 });

    useEffect(() => {
        const update = () => {
            const state = audioEngine.state;
            const currentPitch = state.currentMicPitch || 0;

            // 線の色と同じ基準: いま届いている音を吹いた時点のお手本と比べる
            const targetPitch = state.isPlaying ? audioEngine.guideAt(audioEngine.soundTimeNow()).freq : 0;

            let cents = 0;
            if (currentPitch > 0 && targetPitch > 0) {
                cents = Math.round(1200 * Math.log2(currentPitch / targetPitch));
            }

            setPitchData({
                currentPitch,
                targetPitch,
                cents,
                isActive: state.isPlaying && (currentPitch > 0 || targetPitch > 0),
                showTuner: state.showTuner,
                showNote: state.tunerShowNote ?? true,
                a4: state.a4Reference ?? 440,
                tol: state.toleranceCents || 40,
            });
        };

        const interval = setInterval(update, 50);
        return () => clearInterval(interval);
    }, []);

    if (!pitchData.showTuner || !pitchData.isActive || pitchData.targetPitch === 0) return null;

    const absCents = Math.abs(pitchData.cents);
    // 緑 = 許容誤差の内側（画面の線の色と同じ）
    const isGood = absCents <= pitchData.tol;
    const isOk = absCents <= pitchData.tol * 2;

    const displayCents = Math.max(-100, Math.min(100, pitchData.cents));
    const barPosition = 50 + (displayCents / 100) * 50;

    const targetNote = freqToNoteName(pitchData.targetPitch, pitchData.a4);
    const currentNote = freqToNoteName(pitchData.currentPitch, pitchData.a4);

    return (
        <div className="absolute top-16 left-1/2 -translate-x-1/2 z-50">
            <div className="relative bg-black/70 backdrop-blur-md rounded-2xl px-6 py-3 border border-white/10 shadow-2xl">
                {/* Close button */}
                <button
                    onClick={() => audioEngine.updateState({ showTuner: false })}
                    className="absolute -top-2 -right-2 w-5 h-5 rounded-full bg-white/20 hover:bg-white/40 flex items-center justify-center transition-colors"
                    title="チューナーを非表示"
                >
                    <X className="w-3 h-3 text-white" />
                </button>

                {/* Note names: 目標 → 現在 */}
                {pitchData.showNote && (
                    <div className="flex items-center justify-center gap-2 mb-1.5 text-sm font-mono">
                        <span className="text-white/50">{targetNote || '—'}</span>
                        <span className="text-white/30">→</span>
                        <span className={cn(
                            "font-bold",
                            pitchData.currentPitch > 0 ? (
                                isGood ? "text-emerald-400" : isOk ? "text-yellow-400" : "text-red-400"
                            ) : "text-white/30"
                        )}>
                            {currentNote || '—'}
                        </span>
                    </div>
                )}

                {/* Pitch meter bar */}
                <div className="w-48 h-3 bg-white/10 rounded-full relative overflow-hidden mb-2">
                    <div className="absolute left-1/2 top-0 bottom-0 w-0.5 bg-white/30 -translate-x-1/2" />
                    <div className="absolute top-0 bottom-0 bg-emerald-500/20" style={{ left: `${50 - Math.min(50, pitchData.tol / 2)}%`, right: `${50 - Math.min(50, pitchData.tol / 2)}%` }} />
                    {pitchData.currentPitch > 0 && (
                        <div
                            className={cn(
                                "absolute top-0 bottom-0 w-2 rounded-full transition-all duration-75 -translate-x-1/2",
                                isGood ? "bg-emerald-400 shadow-lg shadow-emerald-400/50" :
                                    isOk ? "bg-yellow-400 shadow-lg shadow-yellow-400/50" :
                                        "bg-red-400 shadow-lg shadow-red-400/50"
                            )}
                            style={{ left: `${barPosition}%` }}
                        />
                    )}
                </div>

                {/* Labels */}
                <div className="flex justify-between text-xs text-white/50">
                    <span>♭低い</span>
                    <span className={cn(
                        "font-mono font-bold text-sm",
                        isGood ? "text-emerald-400" :
                            isOk ? "text-yellow-400" :
                                "text-red-400"
                    )}>
                        {pitchData.cents > 0 ? '+' : ''}{pitchData.cents}¢
                    </span>
                    <span>高い♯</span>
                </div>

                {/* Feedback text */}
                <div className={cn(
                    "text-center text-xs font-medium mt-1 min-h-[1.5em]",
                    pitchData.currentPitch > 0 ? (
                        isGood ? "text-emerald-400" :
                            isOk ? "text-yellow-400" :
                                "text-red-400"
                    ) : "text-white/30"
                )}>
                    {pitchData.currentPitch > 0 ? (
                        isGood ? (absCents <= pitchData.tol / 2 ? "🎯 ぴったり！" : "合っています") :
                            isOk ? (pitchData.cents > 0 ? "少し高い" : "少し低い") :
                                (pitchData.cents > 0 ? "高すぎ！" : "低すぎ！")
                    ) : "待機中..."}
                </div>
            </div>
        </div>
    );
}
