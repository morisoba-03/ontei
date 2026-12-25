
import { TIMING_OK_MS } from './timing';
import type { AudioEngineState } from './types';

// Helper functions
function noteLabel(midi: number, type: 'alphabet' | 'katakana' = 'alphabet'): string {
    const namesAlpha = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
    const namesKata = ['ド', 'ド#', 'レ', 'レ#', 'ミ', 'ファ', 'ファ#', 'ソ', 'ソ#', 'ラ', 'ラ#', 'シ'];

    const m = Math.round(midi);
    const oct = Math.floor(m / 12) - 1;
    const pc = ((m % 12) + 12) % 12;

    const name = type === 'katakana' ? namesKata[pc] : namesAlpha[pc];
    return name + oct;
}

function getPlayX(width: number): number {
    const w = Math.max(0, width | 0);
    return Math.round(Math.max(60, Math.min(w - 80, w * 0.33)));
}

// ヒートマップ色: 平均ズレとブレ幅を合わせた「悪さ」で緑→黄→赤に色分けする
function heatColor(avgCents: number, stdCents: number): string {
    const sev = avgCents + stdCents * 0.6;
    if (sev <= 20) return '#22c55e'; // green
    if (sev <= 35) return '#84cc16'; // lime
    if (sev <= 60) return '#eab308'; // yellow
    return '#ef4444'; // red
}



export class Visualizer {
    canvas: HTMLCanvasElement;
    ctx: CanvasRenderingContext2D;
    dpr: number = 1;

    get lw(): number { return this.canvas.width / this.dpr; }
    get lh(): number { return this.canvas.height / this.dpr; }

    pxPerPitch: number = 20;

    // Particle System
    private particles: {
        x: number; y: number;
        vx: number; vy: number;
        color: string;
        life: number;
        maxLife: number;
        size: number;
    }[] = [];
    private lastPhraseId: string | null = null;

    constructor(canvas: HTMLCanvasElement) {
        this.canvas = canvas;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error("Could not get 2d context");
        this.ctx = ctx;
    }

    private spawnParticles(x: number, y: number, count: number, colors: string[]) {
        for (let i = 0; i < count; i++) {
            const angle = Math.random() * Math.PI * 2;
            const speed = 2 + Math.random() * 4;
            this.particles.push({
                x, y,
                vx: Math.cos(angle) * speed,
                vy: Math.sin(angle) * speed,
                color: colors[Math.floor(Math.random() * colors.length)],
                life: 1.0,
                maxLife: 1.0,
                size: 2 + Math.random() * 3
            });
        }
    }

    private updateParticles() {
        for (let i = this.particles.length - 1; i >= 0; i--) {
            const p = this.particles[i];
            p.x += p.vx;
            p.y += p.vy;
            p.life -= 0.02; // Fade out
            p.vy += 0.1; // Gravity (optional)

            if (p.life <= 0) {
                this.particles.splice(i, 1);
            }
        }
    }

    // @ts-expect-error: 現在は呼び出していないが、再有効化できるよう残す
    private drawVibratoIndicators(
        ctx: CanvasRenderingContext2D,
        pts: { t: number; midi: number; conf: number; freq: number }[],
        _state: AudioEngineState,
        playX: number,
        pxSemi: number,
        vmin: number,
        h: number,
        w: number,
        eff: number,
        pxPerSec: number,

    ) {
        // Detect vibrato patterns: oscillating pitch with frequency 4-8 Hz and amplitude 0.2-1 semitones
        const minVibratoFreq = 4; // Hz
        const maxVibratoFreq = 8; // Hz
        const minVibratoAmp = 0.15; // semitones
        const maxVibratoAmp = 1.5; // semitones
        const windowSize = 15; // samples to analyze

        if (pts.length < windowSize * 2) return;

        ctx.save();

        // Analyze pitch oscillation in sliding windows
        for (let i = windowSize; i < pts.length - windowSize; i++) {
            const window = pts.slice(i - windowSize, i + windowSize);

            // Calculate mean pitch
            const meanMidi = window.reduce((sum, p) => sum + p.midi, 0) / window.length;

            // Calculate deviations from mean
            const deviations = window.map(p => p.midi - meanMidi);

            // Count zero crossings (oscillation indicator)
            let zeroCrossings = 0;
            for (let j = 1; j < deviations.length; j++) {
                if (deviations[j] * deviations[j - 1] < 0) zeroCrossings++;
            }

            // Calculate amplitude (peak-to-peak / 2)
            const maxDev = Math.max(...deviations);
            const minDev = Math.min(...deviations);
            const amplitude = (maxDev - minDev) / 2;

            // Estimate frequency from zero crossings
            const windowDuration = window[window.length - 1].t - window[0].t;
            const estimatedFreq = windowDuration > 0 ? zeroCrossings / (2 * windowDuration) : 0;

            // Check if this is vibrato
            const isVibrato =
                estimatedFreq >= minVibratoFreq &&
                estimatedFreq <= maxVibratoFreq &&
                amplitude >= minVibratoAmp &&
                amplitude <= maxVibratoAmp;

            if (isVibrato && i % 10 === 0) { // Draw every 10th point to avoid clutter
                const p = pts[i];
                const x = playX + ((p.t - eff) * pxPerSec);
                const y = h - (meanMidi - vmin + 1) * pxSemi;

                if (x >= 0 && x <= w) {
                    // Draw vibrato wave indicator
                    const waveWidth = 20;
                    const waveHeight = amplitude * pxSemi * 0.5;

                    ctx.beginPath();
                    ctx.strokeStyle = '#FF69B4'; // Hot pink
                    ctx.lineWidth = 2;
                    ctx.globalAlpha = 0.7;

                    // Draw small sine wave
                    for (let wx = -waveWidth / 2; wx <= waveWidth / 2; wx += 2) {
                        const wy = Math.sin(wx * 0.5) * waveHeight;
                        if (wx === -waveWidth / 2) {
                            ctx.moveTo(x + wx, y + wy);
                        } else {
                            ctx.lineTo(x + wx, y + wy);
                        }
                    }
                    ctx.stroke();

                    // Draw small circle at center
                    ctx.beginPath();
                    ctx.arc(x, y, 3, 0, Math.PI * 2);
                    ctx.fillStyle = '#FF69B4';
                    ctx.fill();
                }
            }
        }

        ctx.restore();
    }


    draw(state: AudioEngineState) {
        if (!this.ctx) return;
        const w = this.lw;
        const h = this.lh;
        const ctx = this.ctx;

        // Calculate pxPerPitch based on verticalZoom
        const total = state.verticalZoom * 12;
        this.pxPerPitch = h / total;

        // Clear
        ctx.fillStyle = '#222';
        ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);

        ctx.save();
        if (this.dpr !== 1) ctx.scale(this.dpr, this.dpr);

        // 1. Grid
        this.drawGrid(state);
        this.drawBpmMarkers(state);
        this.drawLoopRegion(state);
        this.drawPhraseBoundaries(state);
        this.drawMarkers(state);

        // Check for new phrase result
        if (state.lastPhraseResult && state.lastPhraseResult.phraseId !== this.lastPhraseId) {
            this.lastPhraseId = state.lastPhraseResult.phraseId;

            // Trigger Effect (if enabled)
            if (state.isParticlesEnabled) {
                const res = state.lastPhraseResult;
                const playX = getPlayX(w);
                const playY = h / 2;

                if (res.evaluation === 'Perfect') {
                    this.spawnParticles(playX, playY, 50, ['#FFD700', '#FFA500', '#FFFFFF', '#00FFFF']);
                } else if (res.evaluation === 'Good') {
                    this.spawnParticles(playX, playY, 20, ['#00FF00', '#AAFFAA', '#FFFFFF']);
                }
            }
        }

        this.updateParticles();

        const {
            isCalibrating, isPracticing, isPitchOnlyMode,
            playbackPosition, timelineOffsetSec, verticalOffset,
            pxPerSec, guideLineWidth, showNoteNames,
            currentTracks, melodyTrackIndex, pitchHistory, midiGhostNotes,
            micRenderMode,
            toleranceCents, showTolerancePreview
        } = state;

        // Common Metrics
        const playX = getPlayX(w);
        const eff = playbackPosition + timelineOffsetSec;
        const vmin = 36 + Math.round((132 - 36 - total) * (verticalOffset / 100));
        const pxSemi = this.pxPerPitch;

        const visMarginSec = 2.0;
        const visStart = eff - (playX / pxPerSec) - visMarginSec;
        const visEnd = eff + ((w - playX) / pxPerSec) + visMarginSec;

        // Draw Measure Lines — MIDI から事前計算した正確な小節時刻を使う
        if (state.measureTimes && state.measureTimes.length > 0) {
            ctx.save();
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.15)';
            ctx.lineWidth = 1;
            ctx.beginPath();

            // 可視範囲の開始 index を二分探索（昇順前提）
            const mt = state.measureTimes;
            let lo = 0, hi = mt.length - 1, startIdx = mt.length;
            while (lo <= hi) {
                const mid = (lo + hi) >> 1;
                if (mt[mid] >= visStart) { startIdx = mid; hi = mid - 1; } else lo = mid + 1;
            }
            // 1 つ前から描画（左端の小節番号が見切れないように）
            startIdx = Math.max(0, startIdx - 1);
            for (let i = startIdx; i < mt.length; i++) {
                const t = mt[i];
                if (t > visEnd) break;
                const x = playX + (t - eff) * pxPerSec;
                if (x >= 0 && x <= w) {
                    ctx.moveTo(x, 0); ctx.lineTo(x, h);
                    ctx.fillStyle = 'rgba(255,255,255,0.3)';
                    ctx.fillText(String(i + 1), x + 4, 10);
                }
            }
            ctx.stroke();
            ctx.restore();
        }

        // Helper


        // Draw Melody Notes or Audio Pitch Curve
        if (!isCalibrating && currentTracks[melodyTrackIndex] && !isPitchOnlyMode) {
            const track = currentTracks[melodyTrackIndex];

            // Audio Track: Draw Pitch Curve (Orange)
            if (track.type === 'audio' && track.pitchData && track.pitchData.length > 0) {
                ctx.save();
                ctx.beginPath();
                ctx.strokeStyle = '#FFA500'; // Orange
                ctx.lineWidth = 3;
                ctx.lineCap = 'round';
                ctx.lineJoin = 'round';

                // Optional: Shine
                ctx.shadowBlur = 10;
                ctx.shadowColor = '#FFA500';

                let first = true;
                const data = track.pitchData;

                // Optimization: Binary search start index? Or simple loop with bounds check (data is sorted by time)
                // data is sorted by time.
                // Find first point > visStart
                // Simple skip loop for now (assuming not huge data for short clips, but for songs it might be large)
                // Let's optimize slightly:


                // Binary search or estimation could go here. For now simple scan to find start.
                // Actually, binary search is better if array is large.
                // data[i].time

                // Simple implementation:
                for (let i = 0; i < data.length; i++) {
                    const p = data[i];
                    if (p.time > visEnd) break;
                    if (p.time < visStart - 0.5) continue; // Buffer

                    // 採点と一致するよう、折れ線にもオクターブシフト・移調を反映する
                    const midi = 69 + 12 * Math.log2(Math.max(1e-9, p.freq) / (state.a4Reference ?? 440))
                        + (state.guideOctaveOffset * 12) + state.transposeOffset;
                    const y = h - (midi - vmin + 1) * pxSemi;
                    const x = playX + (p.time - eff) * pxPerSec;

                    // Gap detection (if silence/break in extraction)
                    if (!first && i > 0) {
                        const prev = data[i - 1];
                        if (p.time - prev.time > 0.1) {
                            ctx.stroke();
                            ctx.beginPath();
                            first = true;
                        }
                    }

                    if (first) {
                        ctx.moveTo(x, y);
                        first = false;
                    } else {
                        ctx.lineTo(x, y);
                    }
                }
                ctx.stroke();
                ctx.restore();
            }
            // MIDI Track: Draw Note Rectangles
            else {
                ctx.lineWidth = guideLineWidth;
                ctx.strokeStyle = '#4e8cff';
                const notes = track.notes;

                for (const n of notes) {
                    if (n.time > visEnd) break;
                    if (n.time + n.duration < visStart) continue;
                    const x1 = playX + (n.time - eff) * pxPerSec;
                    let x2 = playX + ((n.time + n.duration) - eff) * pxPerSec;

                    // Visual Separation for adjacent notes (1px gap)
                    if (x2 - x1 > 3) {
                        x2 -= 1;
                    }

                    if (x2 < 0 || x1 > w) continue;

                    // Apply Octave Offset + Key Change
                    const dispMidi = n.midi + (state.guideOctaveOffset * 12) + state.transposeOffset;
                    const y = h - (dispMidi - vmin + 1) * pxSemi;

                    ctx.beginPath(); ctx.moveTo(x1, y); ctx.lineTo(x2, y); ctx.stroke();

                    // Separator Line (Vertical bar at end)
                    if (x2 - x1 > 5) { // Only if note is long enough
                        ctx.save();
                        ctx.lineWidth = 2; // Thicker
                        ctx.strokeStyle = '#ff0000'; // Red
                        ctx.globalAlpha = 1.0;
                        // Draw a vertical line matching note height
                        const hBar = pxSemi;
                        ctx.beginPath();
                        ctx.moveTo(x2, y - hBar / 2);
                        ctx.lineTo(x2, y + hBar / 2);
                        ctx.stroke();
                        ctx.restore();
                    }

                    // Selection Highlight
                    if (state.editTool !== 'view' && state.selectedNote === n) {
                        ctx.save();
                        ctx.strokeStyle = '#ffdd55';
                        ctx.lineWidth = guideLineWidth + 2;
                        ctx.beginPath(); ctx.moveTo(x1, y); ctx.lineTo(x2, y); ctx.stroke();
                        // Resize handles
                        ctx.fillStyle = '#ffdd55';
                        ctx.beginPath(); ctx.arc(x1, y, 6, 0, Math.PI * 2); ctx.fill();
                        ctx.beginPath(); ctx.arc(x2, y, 6, 0, Math.PI * 2); ctx.fill();
                        ctx.restore();
                    }

                    // Tolerance lines
                    const dy = (toleranceCents / 100) * pxSemi;
                    if (dy > 0.2) {
                        ctx.save();
                        ctx.lineWidth = 1; ctx.strokeStyle = '#ffffff';
                        ctx.beginPath(); ctx.moveTo(x1, y - dy); ctx.lineTo(x2, y - dy); ctx.stroke();
                        ctx.beginPath(); ctx.moveTo(x1, y + dy); ctx.lineTo(x2, y + dy); ctx.stroke();
                        ctx.restore();
                    }

                    if (showNoteNames) {
                        ctx.font = '10px sans-serif'; ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
                        const lab = noteLabel(dispMidi, state.noteNotation);
                        ctx.fillText(lab, (x1 + x2) / 2, y - 8);
                    }
                }
            }
        }

        // Draw Ghost Notes
        if (Array.isArray(midiGhostNotes) && midiGhostNotes.length && (!isPitchOnlyMode || isPracticing)) {
            ctx.save();
            ctx.lineWidth = Math.max(2, guideLineWidth);

            // 演奏後ヒートマップ: 停止中かつデータがあればノート色を品質で上書きする
            const heatActive = !state.isPlaying && state.showHeatmap && !!state.noteHeatmap?.length;
            const heatByTime = heatActive
                ? new Map(state.noteHeatmap!.map(h => [Math.round(h.time * 1000), h]))
                : null;

            const timingByTime = heatActive && state.scoreResult?.timing
                ? new Map(state.scoreResult.timing.notes.map(t => [Math.round(t.time * 1000), t]))
                : null;

            for (let i = 0; i < midiGhostNotes.length; i++) {
                const n = midiGhostNotes[i];
                const heat = heatByTime ? heatByTime.get(Math.round(n.time * 1000)) : undefined;
                if (heat && (n.role === 'call' || n.role === 'practice' || !n.role)) {
                    ctx.strokeStyle = heatColor(heat.avgCents, heat.stdCents);
                    ctx.setLineDash([]);
                    ctx.lineWidth = Math.max(n.role === 'practice' ? 3 : 2, guideLineWidth);
                } else if (n.role === 'resp' || n.role === 'calib') {
                    ctx.strokeStyle = '#4e8cff'; ctx.setLineDash([4, 4]);
                } else if (n.role === 'call') {
                    ctx.strokeStyle = '#ff5050'; ctx.setLineDash([]);
                } else if (n.role === 'practice') {
                    ctx.strokeStyle = '#ffb300'; ctx.lineWidth = Math.max(3, guideLineWidth); ctx.setLineDash([]);
                } else {
                    ctx.strokeStyle = 'rgba(255,80,80,0.9)'; ctx.setLineDash([6, 4]);
                }
                if (n.time + n.duration < visStart || n.time > visEnd) continue;
                const x1 = playX + (n.time - eff) * pxPerSec;
                const x2 = playX + ((n.time + n.duration) - eff) * pxPerSec;
                if (x2 < 0 || x1 > w) continue;

                const dispMidi = n.midi + (state.guideOctaveOffset * 12) + state.transposeOffset;
                const y = h - (dispMidi - vmin + 1) * pxSemi;

                ctx.beginPath(); ctx.moveTo(x1, y); ctx.lineTo(x2, y); ctx.stroke();

                // 音の入りが早い・遅い音: 実際に入った位置に縦線を引き、お手本の頭までを結ぶ
                const timing = timingByTime?.get(Math.round(n.time * 1000));
                if (timing && Math.abs(timing.ms) > TIMING_OK_MS) {
                    const late = timing.ms > 0;
                    const xs = x1 + timing.ms / 1000 * (state.tempoFactor || 1) * pxPerSec;
                    ctx.save();
                    ctx.setLineDash([]);
                    ctx.strokeStyle = ctx.fillStyle = late ? '#c4b5fd' : '#67e8f9';
                    ctx.lineWidth = 2;
                    ctx.beginPath();
                    ctx.moveTo(xs, y + 4); ctx.lineTo(xs, y + 16);
                    ctx.moveTo(x1, y + 10); ctx.lineTo(xs, y + 10);
                    ctx.stroke();
                    if (x2 - x1 > 30) {
                        ctx.font = 'bold 11px sans-serif';
                        ctx.textAlign = 'left';
                        ctx.textBaseline = 'top';
                        ctx.fillText(late ? '遅い' : '早い', Math.min(x1, xs), y + 18);
                    }
                    ctx.restore();
                }

                // Tolerance preview: dashed lines at ±toleranceCents while slider is active
                if (showTolerancePreview && n.role === 'call') {
                    const tolPx = (toleranceCents / 100) * pxSemi;
                    ctx.save();
                    ctx.strokeStyle = 'rgba(52, 211, 153, 0.7)'; // emerald
                    ctx.lineWidth = 1;
                    ctx.setLineDash([4, 4]);
                    ctx.fillStyle = 'rgba(52, 211, 153, 0.06)';
                    ctx.fillRect(x1, y - tolPx, x2 - x1, tolPx * 2);
                    ctx.beginPath(); ctx.moveTo(x1, y - tolPx); ctx.lineTo(x2, y - tolPx); ctx.stroke();
                    ctx.beginPath(); ctx.moveTo(x1, y + tolPx); ctx.lineTo(x2, y + tolPx); ctx.stroke();
                    ctx.restore();
                }

                // Separator Line for Ghost Notes (Consecutive Same Pitch Only)
                // Check next note
                if (n.role === 'call') {
                    const nextNote = midiGhostNotes[i + 1];
                    // Condition: Next note exists, same MIDI, and starts relatively close (e.g. within 0.1s or touching)
                    // If visual gap is huge, no need for separator? User said "Looks like long tone", implies they are touching.
                    const isConsecutive = nextNote &&
                        nextNote.midi === n.midi &&
                        (nextNote.time - (n.time + n.duration) < 0.15); // tolerance for slight gaps

                    if (isConsecutive) {
                        ctx.save();
                        ctx.globalAlpha = 1.0;

                        // Height: Match Note Width (guideLineWidth)
                        const noteHeight = Math.max(2, guideLineWidth);
                        // Make it slightly thicker than note to be visible? Or same?
                        // User said "Visible". But "Same vertical width".
                        // Let's use same width but ensure it cuts clearly.
                        // Since note is red, separator should be different? User asked for Red separator before.
                        // "Red separator" on "Red Note" is invisible unless there is a gap or outline.
                        // User previously accepted "Black Outline + Red Line".
                        // Let's keep the high contrast style but restrict to consecutive.

                        const pad = 0; // No extra height
                        const hBar = noteHeight + pad;

                        // 1. Black Outline (Gap effect)
                        ctx.lineWidth = 3;
                        ctx.strokeStyle = '#000000';
                        ctx.beginPath();
                        ctx.moveTo(x2, y - hBar / 2);
                        ctx.lineTo(x2, y + hBar / 2);
                        ctx.stroke();

                        // 2. Red Line
                        ctx.lineWidth = 1.5;
                        ctx.strokeStyle = '#ff0000';
                        ctx.beginPath();
                        ctx.moveTo(x2, y - hBar / 2);
                        ctx.lineTo(x2, y + hBar / 2);
                        ctx.stroke();

                        ctx.restore();
                    }
                }

                if (n.role === 'call' || n.role === 'resp' || n.role === 'practice') {
                    try {
                        const lbl = n.label || noteLabel(Math.round(dispMidi), state.noteNotation);
                        ctx.save();
                        ctx.font = '12px sans-serif';
                        ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
                        const textX = (x1 + x2) / 2, textY = y - 6;
                        const tw = ctx.measureText(lbl).width;
                        ctx.fillStyle = 'rgba(0,0,0,0.6)';
                        ctx.fillRect(textX - tw / 2 - 4, textY - 16, tw + 8, 14);
                        if (n.role === 'practice') ctx.fillStyle = '#ffca28';
                        else ctx.fillStyle = (n.role === 'call') ? '#ffd27d' : '#d6f0ff';
                        ctx.fillText(lbl, textX, textY - 2);
                        ctx.restore();
                    } catch { /* ignore */ }
                }
            }
            ctx.restore();
        }

        // Draw Best-Run Ghost (faint trail of the best recorded attempt)
        if (!isCalibrating && state.showBestGhost && state.bestGhost?.length) {
            const A4 = state.a4Reference ?? 440;
            const gvmin = 36 + Math.round((132 - 36 - total) * (verticalOffset / 100));
            const gvmax = gvmin + total;
            ctx.save();
            ctx.strokeStyle = 'rgba(190, 150, 255, 0.4)'; // faint purple
            ctx.lineWidth = 2;
            ctx.setLineDash([]);
            ctx.beginPath();
            let gFirst = true;
            let gPrevT = 0;
            for (const p of state.bestGhost) {
                if (p.conf < 0.5) continue;
                const t = p.time + ((p.visOff != null) ? (p.visOff - 0.05) : 0);
                if (t < visStart || t > visEnd) { gFirst = true; continue; }
                const midi = 69 + 12 * Math.log2(Math.max(1e-9, p.freq) / A4);
                if (midi < gvmin || midi > gvmax) { gFirst = true; continue; }
                const x = playX + (t - eff) * pxPerSec;
                const y = h - (midi - gvmin + 1) * pxSemi;
                if (gFirst || (t - gPrevT) > 0.12) {
                    ctx.moveTo(x, y);
                    gFirst = false;
                } else {
                    ctx.lineTo(x, y);
                }
                gPrevT = t;
            }
            ctx.stroke();
            ctx.restore();
        }

        // Draw Pitch History
        const allowDrawPitch = !isCalibrating;
        if (allowDrawPitch && pitchHistory && pitchHistory.length) {
            const drawUntil = playbackPosition;
            const A4Frequency = state.a4Reference ?? 440;

            const vmin = 36 + Math.round((132 - 36 - total) * (verticalOffset / 100));
            const vmax = vmin + total;

            const pts = [];
            for (const p of pitchHistory) {
                const t = p.time + ((p.visOff != null) ? (p.visOff - 0.05) : 0);
                if (t < visStart || t > visEnd) continue;
                if (t > drawUntil) continue;
                // if (isCallAt(t)) continue; // Allow drawing over guide notes

                // Threshold 0.35: mobile mics yield 0.35-0.6 clarity on valid detections.
                // PC clarity is normally 0.85+ so this change is invisible on desktop.
                if (p.conf < 0.35) continue;
                const midi = (69 + 12 * Math.log2(Math.max(1e-9, p.freq) / A4Frequency));
                if (midi < vmin || midi > vmax) continue;
                pts.push({ t, midi, conf: p.conf, freq: p.freq, guideFreq: p.guideFreq, held: p.held });
            }

            // Sort points by time to prevent zigzag lines when history is out of order (e.g. loops)
            pts.sort((a, b) => a.t - b.t);


            if (micRenderMode === 'segment') {
                // Segment mode: break line on large pitch jumps (for piano / discrete notes)
                const JUMP_THRESHOLD = 1.5; // semitones — tune this to taste
                if (pts.length > 1) {
                    ctx.save();
                    ctx.lineWidth = 4;
                    ctx.lineCap = 'round';
                    ctx.lineJoin = 'round';
                    ctx.shadowBlur = 15;

                    for (let i = 1; i < pts.length; i++) {
                        const prev = pts[i - 1];
                        const curr = pts[i];
                        const dt = curr.t - prev.t;
                        const dy = Math.abs(curr.midi - prev.midi);

                        // Break on time gap OR pitch jump larger than threshold
                        if (dt > 0.12 || dy > JUMP_THRESHOLD) continue;

                        const prevX = playX + ((prev.t - eff) * pxPerSec);
                        const prevY = h - (prev.midi - vmin + 1) * pxSemi;
                        const currX = playX + ((curr.t - eff) * pxPerSec);
                        const currY = h - (curr.midi - vmin + 1) * pxSemi;

                        let color = '#39FF14';
                        let shadow = '#39FF14';

                        // hold（つなぎ）フレームは実測でないため色判定せず薄く描く
                        if (curr.held) {
                            ctx.globalAlpha = 0.35;
                        } else if (state.showPitchDeviation && curr.guideFreq && curr.guideFreq > 0) {
                            const diffCents = 1200 * Math.log2(Math.max(1e-9, curr.freq) / curr.guideFreq);
                            if (Math.abs(diffCents) > toleranceCents) {
                                color = '#FFA500';
                                shadow = '#FFA500';
                            }
                        }

                        ctx.beginPath();
                        ctx.strokeStyle = color;
                        ctx.shadowColor = shadow;
                        ctx.moveTo(prevX, prevY);
                        ctx.lineTo(currX, currY);
                        ctx.stroke();
                        if (curr.held) ctx.globalAlpha = 1;
                    }
                    ctx.restore();
                }
            } else if (micRenderMode === 'dot') {
                ctx.save();
                for (const p of pts) {
                    const y = h - (p.midi - vmin + 1) * pxSemi;
                    const x = playX + ((p.t - eff) * pxPerSec);
                    if (x < 0 || x > w) continue;

                    let dotColor = '#00FFCC';
                    // hold（つなぎ）フレームは実測でないため色判定せず薄く描く
                    if (p.held) {
                        ctx.globalAlpha = 0.35;
                    } else if (state.showPitchDeviation && p.guideFreq && p.guideFreq > 0) {
                        const diffCents = 1200 * Math.log2(Math.max(1e-9, p.freq) / p.guideFreq);
                        if (Math.abs(diffCents) > toleranceCents) {
                            dotColor = '#FFA500';
                        }
                    }

                    ctx.beginPath();
                    ctx.arc(x, y, 3, 0, Math.PI * 2);
                    ctx.fillStyle = dotColor;
                    ctx.shadowBlur = 10;
                    ctx.shadowColor = dotColor;
                    ctx.strokeStyle = '#fff';
                    ctx.lineWidth = 1.5;
                    ctx.fill(); ctx.stroke();
                    ctx.shadowBlur = 0;
                    if (p.held) ctx.globalAlpha = 1;
                }
                ctx.restore();
            } else {
                // Graph mode
                if (pts.length > 1) {
                    ctx.save();
                    ctx.lineWidth = 4;
                    ctx.lineCap = 'round';
                    ctx.lineJoin = 'round';
                    ctx.shadowBlur = 15;

                    for (let i = 1; i < pts.length; i++) {
                        const prev = pts[i - 1];
                        const curr = pts[i];

                        const prevX = playX + ((prev.t - eff) * pxPerSec);
                        const prevY = h - (prev.midi - vmin + 1) * pxSemi;
                        const currX = playX + ((curr.t - eff) * pxPerSec);
                        const currY = h - (curr.midi - vmin + 1) * pxSemi;

                        // Gap detection
                        const dt = curr.t - prev.t;
                        const dy = Math.abs(curr.midi - prev.midi);
                        if (dt > 0.12 || (dt < 0.1 && dy > 5)) continue;

                        let color = '#39FF14'; // Default Neon Green
                        let shadow = '#39FF14';

                        // hold（つなぎ）フレームは実測でないため色判定せず薄く描く
                        if (curr.held) {
                            ctx.globalAlpha = 0.35;
                        } else if (state.showPitchDeviation && curr.guideFreq && curr.guideFreq > 0) {
                            const diffCents = 1200 * Math.log2(Math.max(1e-9, curr.freq) / curr.guideFreq);
                            if (Math.abs(diffCents) > toleranceCents) {
                                color = '#FFA500';
                                shadow = '#FFA500';
                            }
                        }

                        ctx.beginPath();
                        ctx.strokeStyle = color;
                        ctx.shadowColor = shadow;
                        ctx.moveTo(prevX, prevY);
                        ctx.lineTo(currX, currY);
                        ctx.stroke();
                        if (curr.held) ctx.globalAlpha = 1;
                    }
                    ctx.restore();
                }
            }

            // Vibrato Detection and Visualization
            // (ビブラート波線アイコンは非表示にしています)
            // if (pts.length > 20) {
            //     this.drawVibratoIndicators(ctx, pts, state, playX, pxSemi, vmin, h, w, eff, pxPerSec);
            // }
        }

        // Draw Live Pitch Cursor (Always, if signal present)
        if (state.currentMicPitch && state.currentMicConf && state.currentMicConf > 0.3) {
            const freq = state.currentMicPitch;
            const vmin = 36 + Math.round((132 - 36 - total) * (verticalOffset / 100));
            const A4Frequency = state.a4Reference ?? 440;
            const midi = 69 + 12 * Math.log2(freq / A4Frequency);

            if (midi >= vmin && midi <= vmin + total) {
                const y = h - (midi - vmin + 1) * pxSemi;

                ctx.save();
                ctx.beginPath();
                ctx.arc(playX, y, 5, 0, Math.PI * 2);
                ctx.fillStyle = state.meterColor || '#00FFFF'; // Cyan or Green
                ctx.shadowBlur = 15;
                ctx.shadowColor = state.meterColor || '#00FFFF';
                ctx.strokeStyle = '#fff';

                // Pulsing effect?
                // const pulse = (performance.now() % 1000) / 1000;
                // ctx.lineWidth = 2 + pulse * 2;
                ctx.lineWidth = 2;

                ctx.fill();
                ctx.stroke();
                ctx.restore();
            }
        }

        // Playhead
        ctx.strokeStyle = '#ffffff';
        ctx.beginPath();
        ctx.moveTo(playX + 0.5, 0);
        ctx.lineTo(playX + 0.5, h);
        ctx.stroke();
        ctx.restore(); // Closes default ctx.save()

        // Piano Keys
        this.ctx.save();
        this.ctx.resetTransform();
        // this.drawPianoKeys(state); // Disabled
        this.ctx.restore();
    }

    drawPianoKeys(state: AudioEngineState) {
        if (!this.ctx) return;
        const height = this.lh;
        const { verticalOffset, verticalZoom } = state;
        const keyWidth = 40;

        // Draw Background strip (White base for all keys to simulate "long" white keys)
        this.ctx.fillStyle = '#fff';
        this.ctx.fillRect(0, 0, keyWidth, height);

        // Calc visible range
        const total = verticalZoom * 12;
        const min = 36;
        const maxDisplay = 132;
        const vmin = min + Math.round((maxDisplay - min - total) * (verticalOffset / 100));
        const vmax = vmin + total;

        const pxSemi = this.pxPerPitch;

        // Draw Black Keys on top
        this.ctx.textAlign = 'right';
        this.ctx.textBaseline = 'middle';
        this.ctx.font = '10px sans-serif';

        for (let m = Math.floor(vmin); m <= Math.ceil(vmax); m++) {
            if (m < 0 || m > 127) continue;

            const y = height - (m - vmin + 1) * pxSemi;
            const isBlack = [1, 3, 6, 8, 10].includes(m % 12);

            // Separator lines for white keys (optional, but helps distinctness)
            if (!isBlack) {
                // Bottom edge of white key
                this.ctx.fillStyle = '#ccc';
                this.ctx.fillRect(0, y + pxSemi - 1, keyWidth, 1);
            }

            // Label C
            if (m % 12 === 0) {
                this.ctx.fillStyle = '#333';
                this.ctx.fillText('C' + (m / 12 - 1), keyWidth - 4, y + pxSemi / 2);
            }

            // Draw Black Key
            if (isBlack) {
                this.ctx.fillStyle = 'black';
                // Short black key (e.g. 60% width), aligned left
                this.ctx.fillRect(0, y, keyWidth * 0.6, pxSemi);

                // Border for pop
                this.ctx.strokeStyle = '#555';
                this.ctx.strokeRect(0, y, keyWidth * 0.6, pxSemi);
            }
        }

        // Key separator line (Right edge of keyboard)
        this.ctx.fillStyle = '#555';
        this.ctx.fillRect(keyWidth - 1, 0, 1, height);
    }

    private drawPhraseBoundaries(state: AudioEngineState) {
        if (!state.phrases || state.phrases.length === 0) return;

        const ctx = this.ctx;
        const width = this.lw; const height = this.lh;
        const playX = getPlayX(width);
        const { playbackPosition, timelineOffsetSec, pxPerSec } = state;
        const eff = playbackPosition + timelineOffsetSec;

        ctx.save();
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)';
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 5]);

        state.phrases.forEach(phrase => {
            // Draw End Time
            const t = phrase.endTime;
            const x = playX + (t - eff) * pxPerSec;

            if (x >= 0 && x <= width) {
                ctx.beginPath();
                ctx.moveTo(x, 0);
                ctx.lineTo(x, height);
                ctx.stroke();
            }
        });

        ctx.restore();
    }

    drawGrid(state: AudioEngineState) {
        if (!this.ctx) return;
        const width = this.lw; const height = this.lh;
        const { timelineOffsetSec, verticalOffset, bpm, baseBpm, pxPerSec, verticalZoom, noteNotation } = state;

        // Font for labels
        this.ctx.font = '10px sans-serif';
        this.ctx.fillStyle = '#ffffff';
        this.ctx.textAlign = 'left';
        this.ctx.textBaseline = 'bottom';

        // Horizontal Lines (Pitch)
        const total = verticalZoom * 12;
        const min = 36;
        const maxDisplay = 132;
        const vmin = min + Math.round((maxDisplay - min - total) * (verticalOffset / 100));
        const vmax = vmin + total;
        const pxSemi = this.pxPerPitch;

        // Draw Grid Lines (No background fill)
        for (let m = Math.floor(vmin); m <= Math.ceil(vmax); m++) {
            const y = height - (m - vmin + 1) * pxSemi;

            // Grid line color
            const isBlack = [1, 3, 6, 8, 10].includes(m % 12);
            const isC = (m % 12 === 0);

            this.ctx.beginPath();

            if (isC) {
                this.ctx.strokeStyle = '#ffffff';
                this.ctx.lineWidth = 2; // Thicker line for Octave text
            } else if (!isBlack) {
                this.ctx.strokeStyle = 'rgba(255, 255, 255, 0.5)';
                this.ctx.lineWidth = 1;
            } else {
                this.ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
                this.ctx.lineWidth = 1;
            }

            this.ctx.moveTo(0, y);
            this.ctx.lineTo(width, y);
            this.ctx.stroke();

            // Label C (Octave)
            if (isC) {
                this.ctx.fillStyle = 'rgba(255, 255, 255, 0.6)';
                this.ctx.fillText(noteLabel(m, noteNotation), 2, y - 2);
            }
        }

        // Vertical Lines (Time) — MIDI から事前計算した正確なビート/小節時刻を使う
        const playX = getPlayX(width);
        const eff = state.playbackPosition + timelineOffsetSec;
        const visStartT = eff + (0 - playX) / pxPerSec;
        const visEndT = eff + (width - playX) / pxPerSec;

        const beatTimes = state.beatTimes && state.beatTimes.length > 0 ? state.beatTimes : null;
        const measureTimes = state.measureTimes && state.measureTimes.length > 0 ? state.measureTimes : null;

        if (beatTimes) {
            // 二分探索で可視範囲の開始インデックスを得る
            let lo = 0, hi = beatTimes.length - 1, startIdx = beatTimes.length;
            while (lo <= hi) {
                const mid = (lo + hi) >> 1;
                if (beatTimes[mid] >= visStartT) { startIdx = mid; hi = mid - 1; } else lo = mid + 1;
            }
            startIdx = Math.max(0, startIdx - 1);

            // measureTimes は beatTimes の部分集合かつ昇順なので、並走ポインタで O(1) 判定（Set を毎フレーム作らない）
            const mt = measureTimes || [];
            let mIdx = 0;
            if (mt.length > 0) {
                // 可視範囲開始まで mIdx を進める
                while (mIdx < mt.length && mt[mIdx] < beatTimes[startIdx]) mIdx++;
            }

            // 色ごとに 1 パスにまとめて stroke 回数を削減
            const measureXs: number[] = [];
            const beatXs: number[] = [];
            for (let i = startIdx; i < beatTimes.length; i++) {
                const t = beatTimes[i];
                if (t > visEndT) break;
                const x = playX + (t - eff) * pxPerSec;
                const isMeasureStart = mIdx < mt.length && mt[mIdx] === t;
                if (isMeasureStart) { mIdx++; measureXs.push(x); }
                else beatXs.push(x);
            }
            this.ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)';
            this.ctx.beginPath();
            for (const x of beatXs) { this.ctx.moveTo(x, 0); this.ctx.lineTo(x, height); }
            this.ctx.stroke();
            this.ctx.strokeStyle = 'rgba(255, 255, 255, 0.3)';
            this.ctx.beginPath();
            for (const x of measureXs) { this.ctx.moveTo(x, 0); this.ctx.lineTo(x, height); }
            this.ctx.stroke();
        } else {
            // フォールバック：MIDI 未読込時は単純な等間隔グリッド
            const beatInterval = 60 / (baseBpm || bpm || 120);
            const startBeat = Math.floor(visStartT / beatInterval);
            const endBeat = Math.ceil(visEndT / beatInterval);
            for (let b = startBeat; b <= endBeat; b++) {
                const t = b * beatInterval;
                const x = playX + (t - eff) * pxPerSec;
                this.ctx.strokeStyle = (b % 4 === 0) ? 'rgba(255, 255, 255, 0.3)' : 'rgba(255, 255, 255, 0.1)';
                this.ctx.beginPath();
                this.ctx.moveTo(x, 0);
                this.ctx.lineTo(x, height);
                this.ctx.stroke();
            }
        }
    }

    // Coordinate Conversion for Interaction
    getQuantizedTimeMidi(x: number, y: number, state: AudioEngineState): { time: number, midi: number, exactTime: number, exactMidi: number } | null {
        const w = this.lw;
        const h = this.lh;
        const {
            verticalZoom, verticalOffset,
            playbackPosition, timelineOffsetSec,
            pxPerSec
        } = state;

        // Y -> MIDI
        const total = verticalZoom * 12;
        const min = 36;
        const maxDisplay = 132;
        const vmin = min + Math.round((maxDisplay - min - total) * (verticalOffset / 100));
        // y = h - (midi - vmin + 1) * pxSemi;
        // midi - vmin + 1 = (h - y) / pxSemi
        const pxSemi = h / total;
        const exactMidi = vmin - 1 + (h - y) / pxSemi;
        const roundMidi = Math.round(exactMidi);

        // X -> Time
        const playX = getPlayX(w);
        const eff = playbackPosition + timelineOffsetSec;
        // x = playX + (time - eff) * pxPerSec
        // (x - playX) / pxPerSec = time - eff
        const exactTime = eff + (x - playX) / pxPerSec;

        // Simple quantization (16th note at 120bpm = 0.125s, varies by logic. Using fixed 0.1s snap for now as in legacy)
        const SNAP_SEC = 0.125;
        const roundTime = Math.round(exactTime / SNAP_SEC) * SNAP_SEC;

        return { time: roundTime, midi: roundMidi, exactTime, exactMidi };
    }

    getLoopHandleHit(x: number, y: number, state: AudioEngineState): 'start' | 'end' | null {
        if (!state.loopEnabled || y > 30) return null; // Handles are top 30px

        const width = this.lw;
        const { timelineOffsetSec, playbackPosition, pxPerSec } = state;
        const playX = getPlayX(width);
        const eff = playbackPosition + timelineOffsetSec;

        const xStart = playX + (state.loopStart - eff) * pxPerSec;
        const xEnd = playX + (state.loopEnd - eff) * pxPerSec;

        // Hit tolerance
        const TOL = 10;

        // Priority to END handle if close (to resize loop easily)
        if (Math.abs(x - xEnd) < TOL) return 'end';
        if (Math.abs(x - xStart) < TOL) return 'start';

        return null;
    }

    drawBpmMarkers(state: AudioEngineState) {
        if (!this.ctx) return;
        const hasTempo = state.tempoMap && state.tempoMap.length > 0;
        const hasTs = state.timeSignatureMap && state.timeSignatureMap.length > 0;
        if (!hasTempo && !hasTs) return;

        const width = this.lw; const height = this.lh;
        const { timelineOffsetSec, playbackPosition, pxPerSec } = state;

        const playX = getPlayX(width);
        const eff = playbackPosition + timelineOffsetSec;

        this.ctx.save();
        this.ctx.font = 'bold 12px sans-serif';
        this.ctx.textBaseline = 'top';

        // テンポ変化マーカー（金色）— 2点以上ある時のみ表示（先頭の1点だけなら情報量ゼロ）
        if (hasTempo && state.tempoMap!.length > 1) {
            for (const tm of state.tempoMap!) {
                const x = playX + (tm.time - eff) * pxPerSec;
                if (x < -50 || x > width + 50) continue;

                this.ctx.beginPath();
                this.ctx.strokeStyle = 'rgba(255, 215, 0, 0.7)';
                this.ctx.lineWidth = 1;
                this.ctx.setLineDash([5, 5]);
                this.ctx.moveTo(x, 0);
                this.ctx.lineTo(x, height);
                this.ctx.stroke();

                this.ctx.fillStyle = 'rgba(255, 215, 0, 1)';
                this.ctx.fillText(`BPM ${Math.round(tm.bpm)}`, x + 4, 25);
            }
        }

        // 拍子変化マーカー（シアン）— 2点以上ある時のみ表示
        if (hasTs && state.timeSignatureMap!.length > 1) {
            for (const ts of state.timeSignatureMap!) {
                const x = playX + (ts.time - eff) * pxPerSec;
                if (x < -50 || x > width + 50) continue;

                this.ctx.beginPath();
                this.ctx.strokeStyle = 'rgba(0, 220, 220, 0.7)';
                this.ctx.lineWidth = 1;
                this.ctx.setLineDash([3, 3]);
                this.ctx.moveTo(x, 0);
                this.ctx.lineTo(x, height);
                this.ctx.stroke();

                this.ctx.fillStyle = 'rgba(0, 220, 220, 1)';
                this.ctx.fillText(`${ts.numerator}/${ts.denominator}`, x + 4, 42);
            }
        }

        this.ctx.setLineDash([]);
        this.ctx.restore();
    }

    drawMarkers(state: AudioEngineState) {
        if (!state.markers || state.markers.length === 0) return;
        if (!this.ctx) return;

        const width = this.lw; const height = this.lh;
        const { timelineOffsetSec, playbackPosition, pxPerSec } = state;
        const playX = getPlayX(width);
        const eff = playbackPosition + timelineOffsetSec;

        this.ctx.save();
        for (const marker of state.markers) {
            const x = playX + (marker.time - eff) * pxPerSec;
            if (x < -20 || x > width + 20) continue;

            // Vertical line
            this.ctx.strokeStyle = 'rgba(251, 191, 36, 0.75)';
            this.ctx.lineWidth = 1.5;
            this.ctx.setLineDash([4, 3]);
            this.ctx.beginPath();
            this.ctx.moveTo(x, 0);
            this.ctx.lineTo(x, height);
            this.ctx.stroke();
            this.ctx.setLineDash([]);

            // Label badge at top
            this.ctx.font = 'bold 10px sans-serif';
            const textW = this.ctx.measureText(marker.id).width;
            const badgeW = textW + 8;
            const badgeH = 16;
            this.ctx.fillStyle = 'rgba(251, 191, 36, 0.85)';
            this.ctx.beginPath();
            this.ctx.roundRect(x - badgeW / 2, 2, badgeW, badgeH, 3);
            this.ctx.fill();
            this.ctx.fillStyle = '#1a1a1a';
            this.ctx.textAlign = 'center';
            this.ctx.textBaseline = 'middle';
            this.ctx.fillText(marker.id, x, 2 + badgeH / 2);
        }
        this.ctx.restore();
    }

    drawLoopRegion(state: AudioEngineState) {
        if (!state.loopEnabled) return;
        if (!this.ctx) return;

        const width = this.lw; const height = this.lh;
        const { timelineOffsetSec, playbackPosition, pxPerSec } = state;

        const playX = getPlayX(width);
        const eff = playbackPosition + timelineOffsetSec;

        // Check if loop is complete (both start and end set properly)
        const isComplete = state.loopEnd > state.loopStart;
        const isPartial = !isComplete; // Treat any incomplete loop as partial if enabled (Start is always >= 0)

        if (isComplete) {
            // Complete loop: Green region
            const x1 = playX + (state.loopStart - eff) * pxPerSec;
            const x2 = playX + (state.loopEnd - eff) * pxPerSec;

            const left = Math.max(0, x1);
            const right = Math.min(width, x2);
            if (right > left) {
                this.ctx.save();
                this.ctx.fillStyle = 'rgba(0, 200, 100, 0.15)';
                this.ctx.fillRect(left, 0, right - left, height);

                this.ctx.strokeStyle = 'rgba(0, 200, 100, 0.7)';
                this.ctx.lineWidth = 2;
                if (x1 >= 0 && x1 <= width) {
                    this.ctx.beginPath();
                    this.ctx.moveTo(x1, 0);
                    this.ctx.lineTo(x1, height);
                    this.ctx.stroke();
                }
                if (x2 >= 0 && x2 <= width) {
                    this.ctx.beginPath();
                    this.ctx.moveTo(x2, 0);
                    this.ctx.lineTo(x2, height);
                    this.ctx.stroke();
                }

                this.ctx.font = 'bold 10px sans-serif';
                this.ctx.fillStyle = 'rgba(0, 200, 100, 0.9)';
                this.ctx.fillText('LOOP', left + 5, 12);

                // Draw Handles (Triangles at top)
                const drawHandle = (x: number, isStart: boolean) => {
                    if (x < -10 || x > width + 10) return;
                    this.ctx.beginPath();
                    this.ctx.fillStyle = '#00E676';
                    this.ctx.strokeStyle = '#004D40';
                    this.ctx.lineWidth = 1;
                    if (isStart) {
                        // Right-pointing triangle or simple bracket
                        this.ctx.moveTo(x, 0);
                        this.ctx.lineTo(x + 10, 0);
                        this.ctx.lineTo(x, 15);
                    } else {
                        // Left-pointing
                        this.ctx.moveTo(x, 0);
                        this.ctx.lineTo(x - 10, 0);
                        this.ctx.lineTo(x, 15);
                    }
                    this.ctx.fill();
                    this.ctx.stroke();
                };

                drawHandle(x1, true);
                drawHandle(x2, false);

                this.ctx.restore();
            }
        } else if (isPartial) {
            // Partial loop: Yellow region from start to current playback
            const x1 = playX + (state.loopStart - eff) * pxPerSec;
            const currentHeadX = playX - (timelineOffsetSec * pxPerSec);

            // We want to draw from Start(x1) to CurrentHead(x2)
            const x2 = currentHeadX;

            // Only draw if x2 > x1 (positive time range)
            if (x2 > x1) {
                const left = Math.max(0, x1);
                const right = Math.min(width, x2);

                if (right > left) {
                    this.ctx.save();
                    // Yellow pulsing effect
                    const pulse = 0.1 + 0.05 * Math.sin(Date.now() / 200);
                    this.ctx.fillStyle = `rgba(234, 179, 8, ${pulse})`;
                    this.ctx.fillRect(left, 0, right - left, height);

                    // Start marker (solid yellow)
                    this.ctx.strokeStyle = 'rgba(234, 179, 8, 0.9)';
                    this.ctx.lineWidth = 3;
                    if (x1 >= 0 && x1 <= width) {
                        this.ctx.beginPath();
                        this.ctx.moveTo(x1, 0);
                        this.ctx.lineTo(x1, height);
                        this.ctx.stroke();
                    }

                    // End marker (dashed at playhead)
                    if (x2 >= 0 && x2 <= width) {
                        this.ctx.setLineDash([8, 8]);
                        this.ctx.strokeStyle = 'rgba(234, 179, 8, 0.6)';
                        this.ctx.lineWidth = 2;
                        this.ctx.beginPath();
                        this.ctx.moveTo(x2, 0);
                        this.ctx.lineTo(x2, height);
                        this.ctx.stroke();
                        this.ctx.setLineDash([]);
                    }

                    // Label
                    if (left + 100 < width) {
                        this.ctx.font = 'bold 11px sans-serif';
                        this.ctx.fillStyle = 'rgba(234, 179, 8, 1)';
                        this.ctx.fillText('▶ 開始点設定済み', left + 8, 14);
                    }

                    this.ctx.restore();
                }
            }
        }
    }
}
