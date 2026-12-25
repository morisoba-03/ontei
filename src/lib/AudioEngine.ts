import { BleedDetector, BLEED_LAGS, type BleedProbe } from './bleed';
import { migrateLatency, findOnset, settleLatency, markLatencyMeasured } from './latency';
import type { LatencyFailure } from './latency';
import { SCORE_VERSION } from './ScoreAnalyzer';
import type { AnalysisStamp } from './audio/AnalysisProcessor';
import type { AudioEngineState, Note, Track, GhostNote, PracticeConfig } from './types';
import { ScoreAnalyzer } from './ScoreAnalyzer';
import { Midi } from '@tonejs/midi';
import { storage } from './storage';

// Extend Window interface for webkitAudioContext
declare global {
    interface Window {
        webkitAudioContext?: typeof AudioContext;
    }
}


import { AnalysisProcessor } from './audio/AnalysisProcessor';
import { v3WindowSamples } from './PitchEngineV3';
import { fitOctaveToRange, type OctaveFit } from './guideRange';
import { midiToFreq, noteName } from './pitch';
import { Visualizer } from './Visualizer';
import { extractMelodyNotesFromBuffer } from './MelodyExtractor';
import { PracticePatternGenerator } from './PracticePatternGenerator';
import { toast } from './toast';

export class AudioEngine {
    state: AudioEngineState;
    visualizer: Visualizer | null = null;
    analysisProcessor: AnalysisProcessor;
    scoreAnalyzer: import('./ScoreAnalyzer').ScoreAnalyzer;

    // Sampler (Salamander Grand Piano, public/samples/salamander)
    pianoBuffers: Record<string, AudioBuffer> = {};
    pianoLoadPromise: Promise<void> | null = null;
    static readonly PIANO_SAMPLES: { name: string, midi: number }[] = [
        { name: 'A0',  midi: 21 },
        { name: 'C1',  midi: 24 },
        { name: 'Ds1', midi: 27 },
        { name: 'Fs1', midi: 30 },
        { name: 'A1',  midi: 33 },
        { name: 'C2',  midi: 36 },
        { name: 'Ds2', midi: 39 },
        { name: 'Fs2', midi: 42 },
        { name: 'A2',  midi: 45 },
        { name: 'C3',  midi: 48 },
        { name: 'Ds3', midi: 51 },
        { name: 'Fs3', midi: 54 },
        { name: 'A3',  midi: 57 },
        { name: 'C4',  midi: 60 },
        { name: 'Ds4', midi: 63 },
        { name: 'Fs4', midi: 66 },
        { name: 'A4',  midi: 69 },
        { name: 'C5',  midi: 72 },
        { name: 'Ds5', midi: 75 },
        { name: 'Fs5', midi: 78 },
        { name: 'A5',  midi: 81 },
        { name: 'C6',  midi: 84 },
        { name: 'Ds6', midi: 87 },
        { name: 'Fs6', midi: 90 },
        { name: 'A6',  midi: 93 },
        { name: 'C7',  midi: 96 },
        { name: 'Ds7', midi: 99 },
        { name: 'Fs7', midi: 102 },
        { name: 'A7',  midi: 105 },
        { name: 'C8',  midi: 108 },
    ];

    // Audio Context & Nodes
    audioCtx: AudioContext | null = null;
    micStream: MediaStream | null = null;
    micSource: MediaStreamAudioSourceNode | null = null;
    micAnalyser: AnalyserNode | null = null;
    micData: Float32Array<ArrayBuffer> | null = null;
    // モバイル用: コンプレッサのメイクアップゲインでノイズフロアが持ち上がるため、
    // ゲート（無音判定）用の RMS は圧縮前の生信号から取る
    private gateAnalyser: AnalyserNode | null = null;
    private gateData: Float32Array<ArrayBuffer> | null = null;

    // Gain Nodes
    masterGain: GainNode | null = null;
    melodyGain: GainNode | null = null;
    private refAnalyser: AnalyserNode | null = null;
    private refData: Float32Array<ArrayBuffer> | null = null;
    private bleed = new BleedDetector();
    // 解析の結果を待っている間、そのときのマイクの音と鳴らした音を取っておく
    private bleedInputs = new Map<number, { mic: Float32Array; refs: Float32Array[] }>();
    private _analysisId = 0;
    private _bleedCount = 0;
    private _bleedNotified = false;
    accompGain: GainNode | null = null;

    // Playback State
    analysisTimer: number | null = null;
    playbackStartPerf: number = 0;
    reqFrameId: number | null = null;
    private lastFrameTime: number = 0;
    private _lastDisplayFreq: number = 0; // ライブピッチ平滑化用の直近表示周波数
    // RAFループ内での解析レート制御用（壁時計秒）。曲位置基準だとループ巻き戻しで
    // 解析が止まり、テンポ変更で実効レートが変わるため、必ず壁時計を使う。
    private _lastAnalyzeWall: number = 0;

    // Config
    analysisRate: number = 60; // Hz — will be lowered to 30 on mobile in initMic()
    private readonly _isMobile: boolean = (
        /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
        (typeof navigator.maxTouchPoints === 'number' && navigator.maxTouchPoints > 1)
    );

    // Reactivity
    listeners: (() => void)[] = [];

    // History
    history: Track[][] = [];
    redoStack: Track[][] = [];

    // MIDI Import
    private loadedMidi: Midi | null = null;
    private processedPhrases: Set<string> = new Set();

    // Backing Track
    backingBuffer: AudioBuffer | null = null;
    backingSource: AudioBufferSourceNode | null = null;
    nextGuideNoteIndex: number = 0;

    // Practice Backup
    private originalGhostNotes: GhostNote[] | null = null;
    private backingMidiNotes: GhostNote[] = []; // Stores backing track notes
    private nextBackingNoteIndex: number = 0;

    // Practice
    nextPracticeTime: number = 0;
    nextMetronomeTime: number = 0;
    practiceQueue: GhostNote[] = [];
    nextNoteIndexToSchedule: number = 0;
    private practiceBlocksGenerated: number = 0;
    private practiceCompletedBlocks: number = 0;

    // 苦手区間プレイリスト（連続練習）
    private playlistQueue: { start: number; end: number }[] = [];
    private playlistIndex: number = 0;
    private playlistRepeatsLeft: number = 0;
    private playlistRepeatsEach: number = 2;

    subscribe(cb: () => void) {
        this.listeners.push(cb);
        return () => {
            this.listeners = this.listeners.filter(l => l !== cb);
        };
    }

    notify() {
        this.listeners.forEach(cb => cb());
    }

    pushHistory() {
        // Deep clone tracks
        const snapshot = JSON.parse(JSON.stringify(this.state.currentTracks));
        this.history.push(snapshot);
        if (this.history.length > 50) this.history.shift();
        this.redoStack = []; // Clear redo on new action
    }

    undo() {
        if (this.history.length === 0) return;
        const current = JSON.parse(JSON.stringify(this.state.currentTracks));
        this.redoStack.push(current);

        const prev = this.history.pop();
        if (prev) {
            this.state.currentTracks = prev;
            // Restore melody track index if needed? Assuming track structure doesn't change wildly.
            this.draw();
            this.notify();
        }
    }

    redo() {
        if (this.redoStack.length === 0) return;
        const current = JSON.parse(JSON.stringify(this.state.currentTracks));
        this.history.push(current);

        const next = this.redoStack.pop();
        if (next) {
            this.state.currentTracks = next;
            this.draw();
            this.notify();
        }
    }

    constructor() {
        this.analysisProcessor = new AnalysisProcessor();
        this.scoreAnalyzer = new ScoreAnalyzer();
        this.state = {
            isPlaying: false,
            isPracticing: false,
            isCalibrating: false,
            isPitchOnlyMode: false,
            playbackPosition: 0,
            timelineOffsetSec: 0,
            verticalZoom: 3.0,
            verticalOffset: 60,
            tempoFactor: 1.0,
            pxPerSec: 130,
            guideLineWidth: 4,
            showNoteNames: true,
            toleranceCents: 40,
            currentTracks: [],
            melodyTrackIndex: -1,
            pitchHistory: [],
            midiGhostNotes: [],
            phrases: [],
            practiceExpectedNotes: null,
            micRenderMode: 'graph',
            practiceMode: 'free',
            editTool: 'view',
            gateThreshold: -50,
            guideVolume: 0.8,
            accompVolume: 0.8,
            selectedNote: null,
            bpm: 120,
            baseBpm: 120,
            isMonophonic: true,
            guideOctaveOffset: 1,
            scoreResult: null,
            loadingProgress: null,
            isGuideSoundEnabled: true,
            isBackingSoundEnabled: true,
            tempoMap: [],
            timeSignatureMap: [],
            currentBpm: 120,
            beatTimes: [],
            measureTimes: [],
            // Loop Practice
            loopEnabled: false,
            loopStart: 0,
            loopEnd: 0,
            // Key Change
            transposeOffset: 0,
            isParticlesEnabled: true,
            noteNotation: 'katakana', // 新規ユーザーはドレミ表記（年配の方にもわかりやすい）
            metronomeMode: 'off',
            inputLatency: 0.17, // 未測定のときの目安。端末ごとに違うので、設定の「自動測定」で合わせる
            showPitchDeviation: true,
            showTuner: true,
            showTolerancePreview: false,
            markers: [],
            octaveFreeJudge: true,
            uiMode: 'simple',
            autoOctaveEstimate: true,
            whistleLowMidi: 72,
            whistleComfortMidi: 84,
            whistleHighMidi: 103,
            metronomeVolume: 0.3,
            metronomeTone: 'beep',
            pitchSmoothing: 0,
            tunerShowNote: true,
            a4Reference: 440,
            noteHeatmap: undefined,
            showHeatmap: true,
            bestGhost: undefined,
            bestGhostScore: undefined,
            showBestGhost: false
        };
        this.loadSettings();
        this.loadSongOctaves();
        if (typeof window !== 'undefined') {
            // Drive 同期でほかの端末の設定が入ったら読み直す
            window.addEventListener('ontei-library-updated', () => this.loadSongOctaves());
        }
        // Start loading piano samples immediately
        this.loadPianoSamples();
    }

    async loadPianoSamples() {
        if (!window.AudioContext && !window.webkitAudioContext) return;

        const Ctx = window.AudioContext || window.webkitAudioContext;
        const tempCtx = new Ctx();

        // Salamander Grand Piano（Alexander Holm, CC BY 3.0）。外部サイトに依存しないよう自前で配信
        const baseUrl = `${import.meta.env.BASE_URL}samples/salamander/`;

        const promises = AudioEngine.PIANO_SAMPLES.map(async ({ name }) => {
            try {
                const res = await fetch(baseUrl + encodeURIComponent(name) + '.mp3');
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const arrayBuffer = await res.arrayBuffer();
                const audioBuffer = await tempCtx.decodeAudioData(arrayBuffer);
                this.pianoBuffers[name] = audioBuffer;
            } catch (e) {
                console.warn(`[AudioEngine] Failed to load piano sample ${name}`, e);
            }
        });

        await Promise.all(promises);
        const loaded = Object.keys(this.pianoBuffers).length;
        const total = AudioEngine.PIANO_SAMPLES.length;
        console.log(`[AudioEngine] Piano samples loaded (${loaded}/${total})`);
        tempCtx.close();
        this.notify();
        if (loaded === 0) {
            toast.warning('ピアノ音源の読み込みに失敗しました（合成音で代用します）');
        } else if (loaded < total) {
            toast.warning(`ピアノ音源を一部読み込めませんでした（${loaded}/${total}）`);
        }
    }

    setCanvas(canvas: HTMLCanvasElement) {
        this.visualizer = new Visualizer(canvas);
        this.draw();
    }

    setTool(tool: 'view' | 'select' | 'pencil' | 'eraser') {
        this.state.editTool = tool;
        if (tool !== 'view' && (!this.state.currentTracks.length || this.state.melodyTrackIndex === -1)) {
            this.state.currentTracks = [{ name: 'Guide Track', notes: [] }];
            this.state.melodyTrackIndex = 0;
        }
        this.draw();
        this.notify();
    }

    /**
     * iPhone（iOS 17 以降の Safari）では、Web Audio は既定で「周りの音と混ぜる」扱いになり、
     * マナーモードだと無音になる。用途に合わせて音声セッションの種類を指定する。
     *  - 'playback': マナーモードでも鳴らす（マイクを使っていないとき）
     *  - 'play-and-record': マイクで録りながら鳴らす
     * 対応していないブラウザ（Android・PC）では何もしない。
     */
    setAudioSessionType(type: 'playback' | 'play-and-record') {
        try {
            const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
            if (session && session.type !== type) session.type = type;
        } catch { /* ignore */ }
    }

    /** マイクを止める（ボタンからオフにしたとき） */
    stopMic() {
        if (this.micStream) {
            this.micStream.getTracks().forEach(t => t.stop());
            this.micStream = null;
        }
        this.setAudioSessionType('playback');
        this.notify();
    }

    async ensureAudio() {
        if (!this.audioCtx) {
            this.setAudioSessionType(this.micStream ? 'play-and-record' : 'playback');
            const Ctx = window.AudioContext || window.webkitAudioContext;
            if (!Ctx) throw new Error('AudioContext not supported');
            this.audioCtx = new Ctx({ latencyHint: 'interactive' });
        }
        if (!this.masterGain && this.audioCtx) {
            this.masterGain = this.audioCtx.createGain();
            this.masterGain.connect(this.audioCtx.destination);
            // アプリが鳴らした音の控え（約 0.7 秒ぶん）。マイクに漏れたお手本を見分けるために使う
            this.refAnalyser = this.audioCtx.createAnalyser();
            this.refAnalyser.fftSize = 32768;
            this.refData = new Float32Array(this.refAnalyser.fftSize);
            this.masterGain.connect(this.refAnalyser);
            // Setup other nodes...
            this.melodyGain = this.audioCtx.createGain();
            this.melodyGain.connect(this.masterGain);

            this.accompGain = this.audioCtx.createGain();
            this.accompGain.connect(this.masterGain);
            this.accompGain.gain.value = this.state.accompVolume;
        }
        if (this.audioCtx?.state === 'suspended') {
            await this.audioCtx.resume();
        }
    }

    async initMic(deviceId?: string): Promise<boolean> {
        await this.ensureAudio();
        if (!this.audioCtx) return false;

        try {
            if (this.micStream) {
                this.micStream.getTracks().forEach(t => t.stop());
            }
            this.setAudioSessionType('play-and-record');

            // Use `ideal: false` instead of `false` so iOS Safari accepts the constraint
            // without throwing an OverconstrainedError (it honours `exact` constraints strictly,
            // ignores `ideal` ones it can't satisfy). PC browsers honour these fully either way.
            const constraints: MediaStreamConstraints = {
                audio: {
                    echoCancellation: { ideal: false },
                    noiseSuppression: { ideal: false },
                    autoGainControl: { ideal: false },
                    deviceId: deviceId ? { exact: deviceId } : undefined
                }
            };

            this.micStream = await navigator.mediaDevices.getUserMedia(constraints);
            this.micSource?.disconnect();
            this.micSource = this.audioCtx.createMediaStreamSource(this.micStream);
            this.micAnalyser = this.audioCtx.createAnalyser();

            if (this._isMobile) {
                // 8192-sample buffer: ~170 ms at 48 kHz → more periods for pitchy to correlate
                this.micAnalyser.fftSize = 8192;
                this.analysisRate = 40;

                // High-pass filter at 150 Hz: removes handling/wind noise that ruins MPM clarity
                const hpFilter = this.audioCtx.createBiquadFilter();
                hpFilter.type = 'highpass';
                hpFilter.frequency.value = 150;
                hpFilter.Q.value = 0.7; // Butterworth-like gentle rolloff

                // Dynamics compressor: normalises mic sensitivity differences across devices.
                // Boost quiet whistles, prevent clipping on close-mic use — amplitude-normalised
                // MPM (pitchy) is robust to level changes, so this does not affect pitch accuracy.
                const compressor = this.audioCtx.createDynamicsCompressor();
                compressor.threshold.value = -24;
                compressor.knee.value = 6;
                compressor.ratio.value = 4;
                compressor.attack.value = 0.003;
                compressor.release.value = 0.2;

                this.micSource.connect(hpFilter);
                hpFilter.connect(compressor);
                compressor.connect(this.micAnalyser);

                // ゲート用に圧縮前の生信号をタップ（gateThreshold は生マイク dBFS 基準のため）
                this.gateAnalyser = this.audioCtx.createAnalyser();
                this.gateAnalyser.fftSize = 2048;
                this.micSource.connect(this.gateAnalyser);
                this.gateData = new Float32Array(this.gateAnalyser.fftSize);
            } else {
                this.micAnalyser.fftSize = 2048;
                this.analysisRate = 60;
                this.micSource.connect(this.micAnalyser);
                this.gateAnalyser = null;
                this.gateData = null;
            }

            this.micData = new Float32Array(this.micAnalyser.fftSize);
            this.bleed.reset(); // マイクが変わると漏れ方も変わる

            // Init Processor — pass analysisRate and holdMs so pitch bridging stays appropriate
            this.analysisProcessor.init(
                this.audioCtx.sampleRate,
                this.analysisRate,
                this._isMobile ? 400 : undefined  // mobile: 400 ms hold bridges detection gaps
            );
            this.analysisProcessor.onResult = (res) => this.handleAnalysisResult(res);

            this.startAnalysis();
            this.notify(); // マイクボタンの表示を合わせる
            return true;
        } catch (e) {
            console.error('initMic failed', e);
            this.micStream = null; // 前のマイクは止めてあるので、オフとして扱う
            this.notify();
            this.setAudioSessionType('playback');
            return false;
        }
    }

    startAnalysis() {
        if (this.analysisTimer) clearInterval(this.analysisTimer);
        this.analysisTimer = null;
        // 再生中は描画ループが解析を呼ぶ。ここでも動かすと二重になる（再生中にマイクを切り替えたとき）
        if (this.state.isPlaying) return;
        this.analysisTimer = window.setInterval(() => this.analyze(), 1000 / this.analysisRate);
    }

    // メロディトラックがオーディオ（MP3 抽出）で、折れ線ガイドとして採点可能か
    hasContinuousGuide(): boolean {
        const idx = this.state.melodyTrackIndex;
        const t = idx !== -1 ? this.state.currentTracks[idx] : null;
        return !!(t && t.type === 'audio' && t.pitchData && t.pitchData.length > 1);
    }

    // 連続ガイド（MP3 折れ線）の time（秒）におけるターゲット周波数。
    // 無音区間（点が離れすぎ）や範囲外では 0 を返す。
    // オクターブシフト・移調を反映する（実音源のため A4 基準は適用しない）。
    continuousGuideFreqAt(time: number): number {
        const idx = this.state.melodyTrackIndex;
        const track = idx !== -1 ? this.state.currentTracks[idx] : null;
        if (!track || track.type !== 'audio' || !track.pitchData || track.pitchData.length < 2) return 0;
        const data = track.pitchData;

        if (time < data[0].time || time > data[data.length - 1].time) return 0;

        // data[i].time <= time < data[i+1].time となる i を二分探索
        let lo = 0, hi = data.length - 1;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (data[mid].time <= time) lo = mid + 1; else hi = mid;
        }
        const i = Math.max(0, lo - 1);
        const a = data[i];
        const b = data[i + 1] ?? a;

        const GAP = 0.12; // これ以上離れた点の間は無音とみなす
        if (b.time - a.time > GAP) return 0;
        if (a.freq <= 0 || b.freq <= 0) return 0;

        // セント（対数）領域で線形補間
        const span = b.time - a.time;
        const f = span > 1e-6 ? (time - a.time) / span : 0;
        const baseFreq = a.freq * Math.pow(b.freq / a.freq, f);

        const mult = Math.pow(2, (this.state.guideOctaveOffset * 12 + this.state.transposeOffset) / 12);
        return baseFreq * mult;
    }

    analyze() {
        if (!this.micAnalyser || !this.micData || !this.audioCtx) return;
        this.micAnalyser.getFloatTimeDomainData(this.micData);

        // マイクの音は「マイク遅延＋解析窓の半分」だけ前に吹いたもの。その時点のお手本と比べる
        const time = this.soundTimeNow();
        const { freq: guideFreq, graded } = this.guideAt(time);

        // Convert dBFS gate threshold to RMS amplitude
        const minRms = Math.pow(10, (this.state.gateThreshold || -50) / 20);

        // モバイルではコンプレッサ後の信号でなく、圧縮前の生信号 RMS でゲート判定する
        let externalRms: number | undefined;
        if (this.gateAnalyser && this.gateData) {
            this.gateAnalyser.getFloatTimeDomainData(this.gateData);
            let s = 0;
            for (let i = 0; i < this.gateData.length; i++) s += this.gateData[i] * this.gateData[i];
            externalRms = Math.sqrt(s / this.gateData.length);
        }

        // Offload analysis to Worker
        // 結果は少し遅れて届くので、「いつの音か」を一緒に渡しておく
        const at = { time, wall: this.audioCtx.currentTime, graded, id: ++this._analysisId, pass: this._passId };
        if (this.state.isPlaying) this.captureForBleed(at.id, guideFreq);
        this.analysisProcessor.processAsync(this.micData, guideFreq, minRms, externalRms, this.state.octaveFreeJudge ?? true, at);
    }

    /** マイクの音と、その時に漏れて届くはずの「鳴らした音」をそろえて取り、漏れ方を学習する */
    private captureForBleed(id: number, guideFreq: number) {
        const source = this.gateAnalyser ?? this.micAnalyser; // スマホは圧縮前の音を使う（漏れの比が変わらない）
        if (!source || !this.refAnalyser || !this.refData || !this.audioCtx) return;
        const mic = new Float32Array(source.fftSize);
        // 2 つを読む間に音声処理が進むと位置がずれるので、そのときだけ読み直す
        for (let i = 0; i < 3; i++) {
            const t = this.audioCtx.currentTime;
            source.getFloatTimeDomainData(mic);
            this.refAnalyser.getFloatTimeDomainData(this.refData);
            if (this.audioCtx.currentTime === t) break;
        }
        const refs = BLEED_LAGS.map(lag => {
            const back = Math.round(((this.state.inputLatency || 0) + lag) * this.audioCtx!.sampleRate);
            const start = Math.max(0, Math.min(this.refData!.length - mic.length, this.refData!.length - mic.length - back));
            return this.refData!.slice(start, start + mic.length);
        });
        this.bleed.learn(mic, refs, guideFreq, this.audioCtx.sampleRate);
        this.bleedInputs.set(id, { mic, refs });
        // 結果が返らなかった分をためない
        for (const k of this.bleedInputs.keys()) if (k < id - 30) this.bleedInputs.delete(k);
    }

    /** いまマイクに届いている音が、曲のどの時刻に吹かれたものか（秒） */
    soundTimeNow(): number {
        return this.state.playbackPosition + this.viewOffsetSec();
    }

    /** 曲の時刻 t（秒）でのお手本の高さ（無ければ 0）と、採点の対象か */
    guideAt(t: number): { freq: number; graded: boolean } {
        // MP3（折れ線）ガイド: 連続曲線を補間する。無音区間では 0（ターゲットなし）
        if (this.hasContinuousGuide()) return { freq: this.continuousGuideFreqAt(t), graded: true };
        const note = this.state.midiGhostNotes.find(n => t >= n.time && t <= n.time + n.duration);
        if (!note) return { freq: 0, graded: true };
        return { freq: midiToFreq(note.midi + this.guideShift(), this.state.a4Reference), graded: !this.isListenOnly(note) };
    }

    /** 自動生成の練習か（曲の演奏ではない） */
    private isGenerativePractice(): boolean {
        return this.state.isPracticing && this.state.practiceConfig?.mode !== 'Midi';
    }

    /** お手本を聴くだけの音か（自動生成の練習の「お手本」側）。吹かなくてよいので採点しない */
    private isListenOnly(note: { role?: string }): boolean {
        return note.role === 'call' && this.isGenerativePractice();
    }

    /** ピッチ推定が代表する時刻が「今」から何秒前か（＝実際に解析する窓の中心）。描画・ガイド参照の両方で使う */
    private analysisCenterSec(): number {
        if (!this.micData || !this.audioCtx) return 0;
        const sr = this.audioCtx.sampleRate;
        const win = v3WindowSamples(sr, this.micData.length);
        return win / 2 / sr;
    }

    private handleAnalysisResult(result: { freq: number, conf: number, guideFreq: number, held?: boolean, rawFreq?: number, at?: AnalysisStamp }) {
        if (!this.audioCtx) return;

        // Use the guideFreq that was computed at analysis time (avoids timing race from re-calculating here)
        const { guideFreq, held, at } = result;
        let { freq, conf } = result;

        // お手本がスピーカーからマイクに漏れただけの音は「吹いていない」と扱う
        let probe: BleedProbe | null = null;
        const input = at && this.bleedInputs.get(at.id);
        if (input) {
            this.bleedInputs.delete(at.id);
            probe = this.bleed.probe(input.mic, input.refs, result.rawFreq ?? freq, guideFreq, this.audioCtx.sampleRate);
            if (this.bleed.isBleed(probe)) {
                freq = 0;
                conf = 0;
                probe = null;
                this.noteBleed();
            }
        }

        // Update Meter Color
        let meterColor = '#00FFFF'; // Default Cyan
        if (guideFreq > 0 && freq > 0 && conf > 0.3) {
            const diffCents = 1200 * Math.log2(freq / guideFreq);
            // Check if within tolerance (exact pitch match)
            if (Math.abs(diffCents) <= (this.state.toleranceCents || 50)) {
                meterColor = '#00FF00'; // Green
            }
        }
        this.state.meterColor = meterColor;

        // Update Real-time State (for Cursor)
        // ライブカーソル/チューナー表示のみ平滑化（判定・履歴には影響させない）。
        // セント領域での EMA にしてオクターブ方向に偏らないようにする。
        const sm = this.state.pitchSmoothing ?? 0;
        if (freq <= 0) {
            this.state.currentMicPitch = 0;
            this._lastDisplayFreq = 0;
        } else if (sm > 0 && this._lastDisplayFreq > 0) {
            const smoothed = this._lastDisplayFreq * Math.pow(freq / this._lastDisplayFreq, 1 - sm);
            this._lastDisplayFreq = smoothed;
            this.state.currentMicPitch = smoothed;
        } else {
            this._lastDisplayFreq = freq;
            this.state.currentMicPitch = freq;
        }
        this.state.currentMicConf = conf;

        // Feed Score Analyzer
        // hold（つなぎ）フレームは実測でなく直前値の複製なので、音程は採点せず「吹いていない」と数える
        // 時刻はお手本を引いた時刻（遅延補正済み）。シーク直後などで、まだ再生していない範囲の音は数えない
        const current = !!at && at.pass === this._passId && at.time >= this._scoreFrom;
        // お手本が鳴っていない間・聴くだけの間の音は、音の入り（早い・遅い）を見るためだけに残す
        if (this.state.isPlaying && current) {
            this.scoreAnalyzer.feed(at.time, held ? 0 : freq, at.graded ? guideFreq : 0, at.wall, probe);
        }

        // Update History (Only when playing)
        if (freq > 0 && this.state.isPlaying && current) {
            const now = this.state.playbackPosition;

            // Overwrite mode: If recording, remove existing pitch data at current time
            if (this.isRecording) {
                const overwriteWindow = 0.1; // 100ms window
                this.state.pitchHistory = this.state.pitchHistory.filter(
                    p => p.time < (now - overwriteWindow) || p.time > (now + overwriteWindow)
                );
            }

            const entry = {
                time: at.time,
                visOff: 0.05, // 旧データとの互換用（0.05 = ずらさない）
                freq, // 表示の平滑化をかける前の値。線の色・難所・ベストの線は必ず実測で見る
                conf: conf,
                guideFreq: guideFreq > 0 ? guideFreq : undefined,
                held: held || undefined
            };
            // Insert at end (monotonically increasing during normal playback)
            // If somehow out-of-order (rare), find the correct insertion point
            const ph = this.state.pitchHistory;
            if (ph.length === 0 || ph[ph.length - 1].time <= entry.time) {
                ph.push(entry);
            } else {
                let lo = 0, hi = ph.length - 1;
                while (lo < hi) {
                    const mid = (lo + hi) >> 1;
                    if (ph[mid].time <= entry.time) lo = mid + 1; else hi = mid;
                }
                ph.splice(lo, 0, entry);
            }
            // 1 曲ぶんを丸ごと残す（毎秒 60 点で約 10 分）。上限を超えたら古い方からまとめて捨てる
            if (ph.length > 36000) ph.splice(0, 1000);
        }

        // Trigger draw if not playing (animation frame handles draw when playing)
        if (!this.state.isPlaying) {
            this.draw();
        }
    }

    /** 拾い込みが続いたら、一度だけ知らせる */
    private noteBleed() {
        this._bleedCount++;
        if (this._bleedCount < 60 || this._bleedNotified) return;
        this._bleedNotified = true;
        toast.show('お手本の音をマイクが拾っています。点数には入れませんが、イヤホンを使うとより正確です', 'info', { duration: 6000 });
    }

    // Practice State Methods
    async startPractice(config: PracticeConfig = { mode: 'Mix' }) {
        await this.ensureAudio(); // Ensure context is running

        // 1. Robust Backup Strategy
        // If we are NOT already practicing, the current notes are "The Original Guide".
        // We must back them up before doing anything else.
        if (!this.state.isPracticing) {
            if (this.state.midiGhostNotes.length > 0) {
                console.log("[Practice] Initial Backup: Saved", this.state.midiGhostNotes.length, "guide notes.");
                this.originalGhostNotes = [...this.state.midiGhostNotes];
            } else {
                // Even if empty, ensure we don't carry over stale backup
                this.originalGhostNotes = null;
            }
        } else {
            // If checking switching modes (e.g. Scale -> Midi), we rely on stopPractice() to have restored notes,
            // OR we rely on originalGhostNotes persisting.
            // If we are already practicing, originalGhostNotes should ALREADY be set. Don't overwrite it.
            if (!this.originalGhostNotes && this.state.midiGhostNotes.length > 0 && this.state.practiceConfig?.mode === 'Midi') {
                // Edge case: Maybe we started in Midi mode (so no backup needed/made), and now switching to Random?
                // If so, current notes are the "Original" (MIDI) notes.
                console.log("[Practice] Switching from MIDI practice, backing up notes.");
                this.originalGhostNotes = [...this.state.midiGhostNotes];
            }
        }

        this.stopPractice(); // This will clear notes if we were practicing, or do nothing if not.

        // If we were in Midi mode, stopPractice didn't clear.
        // If we were in Random mode, stopPractice restored original.
        // Now we are clean.

        this.state.isPracticing = true;
        this.state.isPitchOnlyMode = true; // Focus on pitch
        this.state.practiceConfig = config;

        if (!this.audioCtx) {
            console.error("Failed to initialize AudioContext");
            return;
        }

        if (this.audioCtx.state === 'suspended') {
            await this.audioCtx.resume();
        }

        // Reset timing
        this.state.playbackPosition = 0;
        console.log(`[Practice] Started (${config.mode}).`);

        this.state.isPlaying = true; // Enable Auto-play for practice
        this.state.scoreResult = null; // Reset score
        // Fix: Reset pitchHistory and analyzer state
        this.state.pitchHistory = [];
        this.analysisProcessor.reset();

        this.nextPracticeTime = 0;
        this.nextMetronomeTime = 0; // 曲の時刻（秒）
        this.nextNoteIndexToSchedule = 0;
        this.practiceBlocksGenerated = 0;
        this.practiceCompletedBlocks = 0;

        // Reset backing track index for practice
        this.nextBackingNoteIndex = 0;

        if (config.mode === 'Midi') {
            // Note: stopPractice() might have restored notes from backup if we switched from Random.
            // If we are starting fresh Midi practice, we might have loaded notes.

            // If midiGhostNotes is empty, check if we have a melody track to fallback
            if (this.state.midiGhostNotes.length === 0 && this.state.melodyTrackIndex !== -1 && this.state.currentTracks[this.state.melodyTrackIndex]) {
                this.state.midiGhostNotes = this.state.currentTracks[this.state.melodyTrackIndex].notes.map(note => ({
                    ...note,
                    role: 'call'
                }));
            }

            if (this.state.midiGhostNotes.length > 0) {
                const lastNote = this.state.midiGhostNotes[this.state.midiGhostNotes.length - 1];
                this.nextPracticeTime = lastNote.time + lastNote.duration;
            } else {
                console.warn("[Practice] MIDI mode selected but no melody track is set.");
                this.stopPractice();
                return;
            }
        } else {
            // For generative modes, we must start with fresh slate (except backup is safe)
            this.state.midiGhostNotes = [];
            this.state.phrases = [];

            // Initial Fill for non-Midi modes
            this.updatePracticeQueue();
        }

        this.beginRun();


        // Start Loop
        if (!this.reqFrameId) {
            this.loop();
        }

        this.notify();
    }

    stopPractice() {
        this.stopPlayback(); // Stop audio/animation loop

        // Only clear/restore if we were actually practicing
        if (this.state.isPracticing) {
            this.state.isPracticing = false;
            this.state.isPitchOnlyMode = false; // Restore visibility of main tracks

            // Clear generated notes if we were in a generative mode (not pure MIDI import)
            if (this.state.practiceConfig?.mode !== 'Midi') {
                if (this.originalGhostNotes) {
                    console.log("[Practice] Restoring", this.originalGhostNotes.length, "original guide notes.");
                    this.state.midiGhostNotes = [...this.originalGhostNotes];
                    this.originalGhostNotes = null;
                } else {
                    console.log("[Practice] No backup notes to restore. Clearing.");
                    this.state.midiGhostNotes = [];
                }
                this.state.scoreResult = null;
            }
        }

        // Do not clear backing MIDI here, as it might be loaded just before starting practice
        // this.backingMidiNotes = []; 
        // this.nextBackingNoteIndex = 0;


        this.practiceQueue = [];
        this.nextNoteIndexToSchedule = 0;
        this.practiceBlocksGenerated = 0;
        this.practiceCompletedBlocks = 0;
        this.notify();
    }

    updatePracticeQueue() {
        if (!this.state.isPracticing) return;

        // If in MIDI mode, we don't generate random patterns
        if (this.state.practiceConfig?.mode === 'Midi') {
            return;
        }

        const lookahead = 10.0; // keep 10s buffered
        const currentPos = this.state.playbackPosition;

        // Check if we need to generate more
        if (this.nextPracticeTime < currentPos + lookahead) {
            try {
                // Determine start time (don't schedule in past)
                const generationStart = Math.max(currentPos, this.nextPracticeTime);

                const batch = PracticePatternGenerator.generateRandomBatch(
                    generationStart,
                    15, // Generate 15s chunks
                    this.songBpm(), // 速さは tempoFactor が受け持つので、曲の時間軸でのテンポを渡す
                    this.state.practiceConfig, // Use stored config
                    this.practiceBlocksGenerated
                );

                if (batch.notes.length > 0) {
                    this.state.midiGhostNotes.push(...batch.notes);
                    this.nextPracticeTime = batch.nextStartTime;
                    this.practiceBlocksGenerated += batch.blocksGenerated;
                    this.generatePhrases();
                    this.notify();
                } else {
                    // Fallback: If no notes generated (e.g. empty config?), advance time to retry later
                    console.warn("[Practice] No notes generated. Skipping forward.");
                    this.nextPracticeTime += 5.0;
                }
            } catch (e) {
                console.error("[Practice] Error generating patterns:", e);
                this.nextPracticeTime += 5.0; // Advance to avoid stall
            }
        }
    }

    async startPlayback() {
        if (this.state.isPlaying) return; // Prevent multiple loops

        if (!this.audioCtx) return;
        this.ensureAudio();

        if (this.audioCtx.state === 'suspended') this.audioCtx.resume();

        this.state.isPlaying = true;
        this.beginRun();

        this.lastFrameTime = this.audioCtx.currentTime;
        this.playbackStartPerf = performance.now();

        // Reset Guide Scheduler
        this.onSeek(this.state.playbackPosition);

        this.loop();
        this.notify();
    }

    private _stopProcessed = false;
    // この時刻（曲の秒）より前の音は採点しない（再生開始・シーク・ループの頭）
    private _scoreFrom = 0;
    // 演奏を始めたときの曲。途中で別の曲を読み込んでも、記録が混ざらないようにする
    private _runSig = '';
    private _phraseRun = 0;
    // シークやループの折り返しのたびに増える。折り返す前に解析へ出した音を、次の周に混ぜないため
    private _passId = 0;

    /** 演奏開始時に、前回の採点・フレーズ評価を消し、解析を描画ループ側に一本化する */
    private beginRun() {
        this._stopProcessed = false; // 停止フラグをリセット（次回の停止で1回だけ難所検出される）
        this.state.scoreResult = null; // Clear previous score
        this.state.noteHeatmap = undefined; // 前回のヒートマップを消去
        this.scoreAnalyzer.reset();
        this.bleedInputs.clear();
        this._bleedCount = 0;
        this.processedPhrases.clear();
        this._scoreFrom = this.state.playbackPosition;
        this._runSig = this.isGenerativePractice() ? '' : this.songSignature();
        if (!this.isGenerativePractice()) this.generatePhrases();

        // During playback, analysis is driven by the RAF loop.
        // Pause the setInterval timer to avoid double-analysis.
        if (this.analysisTimer) {
            clearInterval(this.analysisTimer);
            this.analysisTimer = null;
        }
        this._lastAnalyzeWall = 0;
    }

    stopPlayback() {
        // 既に停止処理済みなら何もしない（同フレーム内で複数回呼ばれる対策）
        if (!this.state.isPlaying && this._stopProcessed) return;
        this._stopProcessed = true;

        this.state.isPlaying = false;
        this.clearPlaylist(); // 連続練習プレイリストを解除
        if (this.reqFrameId) cancelAnimationFrame(this.reqFrameId);
        this.reqFrameId = null;

        if (this.backingSource) {
            try { this.backingSource.stop(); } catch { /* ignore */ }
            this.backingSource = null;
        }

        // Save playback position for session restore
        try {
            const pos = this.state.playbackPosition;
            if (pos > 1) localStorage.setItem('ontei-session-pos', String(pos));
        } catch { /* ignore */ }

        if (this.scoreAnalyzer) {
            // 学習が済む前に見逃した拾い込みを取り除く（線の記録からも消す）
            const silenced = this.scoreAnalyzer.silence(p => this.bleed.isBleed(p));
            if (silenced.size > 0) this.state.pitchHistory = this.state.pitchHistory.filter(p => !silenced.has(p.time));
            // ループしたときは、周を混ぜずに最後の 1 周だけを採点する
            const looped = this.scoreAnalyzer.settlePasses(this.state.playbackPosition);
            const result = this.scoreAnalyzer.summarize(this.state.phrases);
            result.looped = looped;
            result.bleed = this._bleedCount + silenced.size >= 30;
            if (result.bleed && result.totalScore === 0) {
                result.comment = '吹いている音は見つかりませんでした。マイクが拾っていたのは、スピーカーから出たお手本の音です。';
            }
            // 複数の苦手区間を検出して結果に添付
            if (result) {
                result.difficultSections = this.detectDifficultSections();
                result.fixSpots = this.scoreAnalyzer.findFixSpots().map(f => ({ ...f, ...this.practiceRange(f.start, f.end) }));
            }
            // 音の入り。MP3 から抽出したお手本は、音の頭の時刻が正確でないので測らない
            result.timing = this.hasContinuousGuide() ? null
                : this.scoreAnalyzer.measureTiming(this.state.midiGhostNotes.filter(n => !this.isListenOnly(n)));
            // ノート別ヒートマップを集計（演奏後の色分け表示用）
            const heatmap = this.scoreAnalyzer.computeHeatmap(this.state.midiGhostNotes);
            this.updateState({ scoreResult: result, noteHeatmap: heatmap.length > 0 ? heatmap : undefined });
            // 色の説明は、この端末で最初の一度だけ
            if (heatmap.length > 0 && this.state.showHeatmap && !localStorage.getItem('ontei_heatmap_hint')) {
                try { localStorage.setItem('ontei_heatmap_hint', '1'); } catch { /* ignore */ }
                toast.show('ノートの色は音程の正確さを表します（緑=良 / 赤=要練習）', 'info', { duration: 4000 });
            }
            // 自己ベスト更新ならゴーストを保存。毎回変わる自動生成の練習と、曲の一部だけの演奏は対象外
            if (result && result.totalScore > 0 && this._runSig && this._runSig === this.songSignature()
                && this.scoreAnalyzer.playedRatio(this.guideNotes()) >= 0.8) {
                this.saveBestRunIfImproved(result.totalScore);
            }

            // Suggest difficult section loop after a brief delay (1回のみ)
            const spot = result.fixSpots?.[0];
            if (spot && result.totalScore > 0 && result.totalScore < 95) {
                setTimeout(() => this.suggestFixSpot(spot), 800);
            }
        }
        // Resume setInterval-based analysis for idle tuner display
        if (this.micAnalyser) this.startAnalysis();
        this.draw();
        this.notify();
    }

    // 現在ロード中の曲のシグネチャ（ノート列から算出）。ベスト記録のキーに使う。
    // 練習モードのランダム生成では毎回変わるため、固定曲のみゴーストが一致する。
    private songSignature(): string {
        const notes = this.state.midiGhostNotes;
        if (notes && notes.length > 0) {
            let h = notes.length >>> 0;
            for (let i = 0; i < notes.length; i++) {
                h = (Math.imul(h, 31) + Math.round(notes[i].time * 100) + notes[i].midi * 7) >>> 0;
            }
            return 'sig' + h.toString(36);
        }
        // MP3 折れ線ガイド: 抽出ノート列からシグネチャを作る
        const idx = this.state.melodyTrackIndex;
        const track = idx !== -1 ? this.state.currentTracks[idx] : null;
        if (track && track.type === 'audio' && track.notes.length > 0) {
            const an = track.notes;
            let h = an.length >>> 0;
            for (let i = 0; i < an.length; i++) {
                h = (Math.imul(h, 31) + Math.round(an[i].time * 100) + an[i].midi * 7) >>> 0;
            }
            return 'sigA' + h.toString(36);
        }
        return '';
    }

    /** 採点・フレーズ分けの基準になるお手本の音（MIDI、無ければ MP3 から抽出した音） */
    private guideNotes(): import('./types').GhostNote[] {
        if (this.state.midiGhostNotes.length > 0) return this.state.midiGhostNotes;
        const track = this.state.melodyTrackIndex !== -1 ? this.state.currentTracks[this.state.melodyTrackIndex] : null;
        return (track?.notes ?? []).map(n => ({ midi: n.midi, time: n.time, duration: n.duration, role: 'call' }));
    }

    /** 今のキー・オクターブ設定（半音）。ベスト記録の線がお手本とずれないかの確認に使う */
    private guideShift(): number {
        return this.state.guideOctaveOffset * 12 + (this.state.transposeOffset || 0);
    }

    // 曲ロード時に呼び、ベスト記録のゴーストを読み込んで state に反映する。
    async refreshBestGhost() {
        const sig = this.songSignature();
        if (!sig) {
            this.state.bestGhost = undefined;
            this.state.bestGhostScore = undefined;
            this.notify();
            return;
        }
        try {
            const best = await storage.loadBestRun(sig);
            if (sig !== this.songSignature()) return; // 読み込み中に別の曲へ切り替わった
            if (best && Array.isArray(best.ghost)) {
                // 線は、記録したときと同じキー・オクターブのときだけ重ねる
                const sameKey = best.shift === undefined || best.shift === this.guideShift();
                this.state.bestGhost = sameKey ? best.ghost as import('./types').PitchPoint[] : undefined;
                // 古い採点方式の点数とは比べられないので、点数は出さない
                this.state.bestGhostScore = best.v === SCORE_VERSION ? best.score : undefined;
            } else {
                this.state.bestGhost = undefined;
                this.state.bestGhostScore = undefined;
            }
        } catch {
            this.state.bestGhost = undefined;
            this.state.bestGhostScore = undefined;
        }
        this.notify();
    }

    // 演奏終了時、スコアが従来ベストを上回ればゴーストを保存する。
    private async saveBestRunIfImproved(score: number) {
        const sig = this.songSignature();
        if (!sig || score <= 0) return;
        const shift = this.guideShift();
        // ピッチ軌跡（信頼度のある点のみ）。長い曲でも同期が重くならないよう毎秒約 25 点に間引く
        const ghost: import('./types').PitchPoint[] = [];
        for (const p of this.state.pitchHistory) {
            if (p.conf < 0.5 || p.held) continue;
            const last = ghost[ghost.length - 1];
            if (last && p.time - last.time < 0.035) continue;
            ghost.push({
                time: Math.round(p.time * 1000) / 1000,
                visOff: p.visOff,
                freq: Math.round(p.freq * 10) / 10,
                conf: Math.round(p.conf * 100) / 100,
            });
        }
        if (ghost.length < 5) return;
        try {
            const best = await storage.loadBestRun(sig);
            if (best && best.v === SCORE_VERSION && best.score >= score) return;
            await storage.saveBestRun(sig, { score, ghost, v: SCORE_VERSION, shift });
            if (sig === this.songSignature()) {
                this.state.bestGhost = shift === this.guideShift() ? ghost : undefined;
                this.state.bestGhostScore = score;
            }
            toast.show(`自己ベスト更新！ スコア ${Math.round(score)}`, 'success', { duration: 3000 });
            this.notify();
        } catch { /* ignore */ }
    }

    dispose() {
        this.stopPlayback();
        if (this.analysisTimer) {
            clearInterval(this.analysisTimer);
            this.analysisTimer = null;
        }
        if (this.micStream) {
            this.micStream.getTracks().forEach(t => t.stop());
            this.micStream = null;
        }
        this.analysisProcessor.terminate();
        if (this.audioCtx) {
            this.audioCtx.close();
            this.audioCtx = null;
        }
    }

    /** 「そこだけ練習」の範囲: 直したい音の少し前から少し後まで。途中で切れないよう音の区切りに合わせる */
    private practiceRange(start: number, end: number): { practiceStart: number; practiceEnd: number } {
        let from = Math.max(0, start - 2);
        let to = end + 1.5;
        for (const n of this.guideNotes()) {
            // 1〜3 秒前に始まる音があれば、その頭から
            if (n.time >= start - 3 && n.time <= start - 1) from = n.time;
        }
        const after = this.guideNotes().find(n => n.time + n.duration >= end + 0.8 && n.time + n.duration <= end + 3);
        // 最後の音がマイクから届くまでの余裕も足す
        if (after) to = after.time + after.duration + 0.3;
        return { practiceStart: Math.max(0, from - 0.2), practiceEnd: to };
    }

    // 複数の苦手区間を検出（克服リスト用）。前後 2 小節を含めた拡張範囲も返す。
    detectDifficultSections(): {
        start: number;
        end: number;
        extendedStart: number;
        extendedEnd: number;
        badRatio: number;
        avgCents: number;
    }[] {
        const { toleranceCents, measureTimes } = this.state;
        // 採点と同じ記録を使う（曲の最初から最後まで残っていて、音の変わり目のズレは除いてある）
        const bad = this.scoreAnalyzer.findBadSpans(toleranceCents || 40);
        const totalBad = bad.reduce((n, b) => n + b.frames, 0);
        if (totalBad < 5) return [];

        // 近い箇所（1.5 秒以内）はひとまとめにする
        const clusters: (typeof bad)[] = [];
        for (const b of bad) {
            const c = clusters[clusters.length - 1];
            if (c && b.start - Math.max(...c.map(x => x.end)) < 1.5) c.push(b); else clusters.push([b]);
        }

        // 前後 2 小節を含む範囲を計算
        const ext = (t: number, dir: -1 | 1): number => {
            if (!measureTimes || measureTimes.length === 0) {
                return Math.max(0, t + dir * 2); // フォールバック ±2 秒
            }
            let idx = 0;
            for (let i = 0; i < measureTimes.length; i++) {
                if (measureTimes[i] <= t) idx = i; else break;
            }
            const tgt = dir === -1 ? Math.max(0, idx - 2) : Math.min(measureTimes.length - 1, idx + 2);
            return measureTimes[tgt];
        };

        return clusters.map(c => ({ c, frames: c.reduce((n, b) => n + b.frames, 0) })).filter(x => x.frames >= 3).map(({ c, frames }) => {
            const start = c[0].start;
            const end = Math.max(...c.map(b => b.end));
            const avgCents = c.reduce((sum, b) => sum + b.avgCents * b.frames, 0) / frames;
            return {
                start,
                end,
                extendedStart: ext(start, -1),
                extendedEnd: ext(end, 1),
                badRatio: frames / totalBad,
                avgCents,
            };
        }).sort((a, b) => b.badRatio - a.badRatio);
    }

    private suggestFixSpot(spot: { guidePitch: number; start: number; practiceStart: number; practiceEnd: number }) {
        if (this.state.isPlaying) return;
        const at = `${Math.floor(spot.start / 60)}:${String(Math.floor(spot.start % 60)).padStart(2, '0')}`;
        const name = noteName(spot.guidePitch, this.state.a4Reference, this.state.noteNotation);
        toast.show(`直したい音: ${name}（${at} あたり）`, 'info', {
            action: {
                label: 'そこだけ練習',
                onClick: () => this.practiceSection(spot.practiceStart, spot.practiceEnd),
            },
            duration: 8000,
        });
    }

    // 苦手区間プレイリストから1区間を選んでループ練習を開始する。
    async practiceSection(start: number, end: number) {
        if (end <= start) return;
        this.clearPlaylist();
        await this.ensureAudio();
        this.updateState({
            loopEnabled: true,
            loopStart: start,
            loopEnd: end,
            playbackPosition: start,
        });
        if (!this.state.isPlaying) {
            this.startPlayback();
        }
    }

    // 全苦手区間を順番にループ練習する「連続練習」プレイリストを開始する。
    // 各区間を repeatsEach 回ループしたら次へ進み、最後まで終わったらループを解除する。
    async startDifficultPlaylist(sections: { start: number; end: number }[], repeatsEach: number = 2) {
        const valid = sections.filter(s => s.end > s.start);
        if (valid.length === 0) return;
        await this.ensureAudio();
        this.playlistQueue = valid;
        this.playlistIndex = 0;
        this.playlistRepeatsEach = Math.max(1, repeatsEach);
        this.playlistRepeatsLeft = this.playlistRepeatsEach;
        const first = valid[0];
        this.updateState({
            loopEnabled: true,
            loopStart: first.start,
            loopEnd: first.end,
            playbackPosition: first.start,
        });
        toast.show(`連続練習を開始（${valid.length}区間 × ${this.playlistRepeatsEach}回）`, 'info', { duration: 2500 });
        if (!this.state.isPlaying) {
            this.startPlayback();
        }
    }

    clearPlaylist() {
        this.playlistQueue = [];
        this.playlistIndex = 0;
        this.playlistRepeatsLeft = 0;
    }

    // ループ終端に達したときに呼ばれ、プレイリストが有効なら次区間へ進める。
    // 進めた場合 true を返す（呼び出し側で通常のループ巻き戻しをスキップする）。
    private advancePlaylistIfActive(): boolean {
        if (this.playlistQueue.length === 0) return false;
        this.playlistRepeatsLeft--;
        if (this.playlistRepeatsLeft > 0) return false; // まだ同じ区間を繰り返す

        // 次の区間へ
        this.playlistIndex++;
        if (this.playlistIndex >= this.playlistQueue.length) {
            // 全区間終了
            this.clearPlaylist();
            // 終わったら止めて、練習した区間の結果を見られるようにする
            this.stopPlayback();
            this.state.loopEnabled = false;
            toast.show('連続練習が完了しました', 'success', { duration: 3000 });
            this.notify();
            return true;
        }
        this.playlistRepeatsLeft = this.playlistRepeatsEach;
        const next = this.playlistQueue[this.playlistIndex];
        this.state.loopStart = next.start;
        this.state.loopEnd = next.end;
        this.state.playbackPosition = next.start;
        this.onSeek(next.start);
        this.syncBackingTrack();
        toast.show(`次の区間（${this.playlistIndex + 1}/${this.playlistQueue.length}）`, 'info', { duration: 1500 });
        this.notify();
        return true;
    }

    /** 吹き終えたフレーズを評価する。atEdge = ループの終端（これ以上待っても音は届かない） */
    private checkPhraseCompletion(atEdge = false) {
        if (!this.state.isPlaying || !this.scoreAnalyzer || this.state.phrases.length === 0) return;

        const currentPos = this.state.playbackPosition;
        // マイク遅延と解析のぶん、最後の音が届くのを待ってから評価する
        const delay = atEdge ? 0 : this.viewLagSec() + 0.15;

        for (const phrase of this.state.phrases) {
            if (this.processedPhrases.has(phrase.id)) continue;

            // ループの終端では、フレーズの途中でもその周に吹いた分を評価する
            if (atEdge ? phrase.startTime < currentPos : currentPos > phrase.endTime + delay) {
                // Phrase finished
                this.processedPhrases.add(phrase.id);

                // In practice mode, skip scoring for call-only phrases (player is listening, not playing)
                if (!phrase.notes.every(n => this.isListenOnly(n))) {
                    const phraseResult = this.scoreAnalyzer.scorePhrase(phrase);
                    if (phraseResult) {
                        // 同じフレーズを繰り返しても毎回演出が出るよう、回ごとに別の id にする
                        this.updateState({ lastPhraseResult: { ...phraseResult, phraseId: `${phrase.id}#${++this._phraseRun}` } });
                    }
                }

                // Analyze LongTone stability for resp phrases (feature ③)
                if (this.state.isPracticing && phrase.notes.some(n => n.role === 'resp' && n.duration >= 1.2)) {
                    this.analyzeLongToneStability(phrase);
                }

                // Tempo progression: increment completed blocks on resp phrase completion (feature ⑥)
                if (this.state.isPracticing && phrase.notes.some(n => n.role === 'resp') &&
                    this.state.practiceConfig?.tempoProgression) {
                    this.practiceCompletedBlocks++;
                    const every = this.state.practiceConfig?.tempoProgressionEvery ?? 2;
                    const step = this.state.practiceConfig?.tempoProgressionStep ?? 5;
                    const maxBpm = 200;
                    if (this.practiceCompletedBlocks % every === 0) {
                        const newBpm = Math.min(maxBpm, this.state.bpm + step);
                        this.updateState({ bpm: newBpm, tempoFactor: newBpm / this.songBpm() });
                        toast.show(`テンポ上昇: ${newBpm} BPM`, 'info', { duration: 2000 });
                    }
                }
            }
        }
    }

    private analyzeLongToneStability(phrase: import('./types').Phrase) {
        const respNote = phrase.notes.find(n => n.role === 'resp' && n.duration >= 1.2);
        if (!respNote) return;
        const targetFreq = midiToFreq(respNote.midi + (this.state.guideOctaveOffset * 12) + (this.state.transposeOffset || 0), this.state.a4Reference);
        const pts = this.state.pitchHistory.filter(p =>
            // 吹き始めと終わりの 0.15 秒は音が定まらないので除く
            p.conf >= 0.5 && !p.held && p.time >= respNote.time + 0.15 && p.time <= respNote.time + respNote.duration - 0.15
        );
        if (pts.length < 5) return;
        const centsArr = pts.map(p => 1200 * Math.log2(p.freq / targetFreq));
        const mean = centsArr.reduce((s, c) => s + c, 0) / centsArr.length;
        const stdDev = Math.sqrt(centsArr.reduce((s, c) => s + (c - mean) ** 2, 0) / centsArr.length);
        const third = Math.floor(centsArr.length / 3);
        const drift = third > 0
            ? (centsArr.slice(-third).reduce((s, c) => s + c, 0) / third) - (centsArr.slice(0, third).reduce((s, c) => s + c, 0) / third)
            : 0;
        let rating = '△ 要練習';
        if (stdDev < 15 && Math.abs(mean) < 20) rating = '◎ 優秀';
        else if (stdDev < 30 && Math.abs(mean) < 35) rating = '○ 良好';
        else if (stdDev < 50) rating = '△ 普通';
        const driftStr = Math.abs(drift) > 8
            ? (drift > 0 ? ` ／ 後半↑${drift.toFixed(0)}¢` : ` ／ 後半↓${Math.abs(drift).toFixed(0)}¢`)
            : '';
        toast.show(`ロングトーン ${rating}  安定度±${stdDev.toFixed(0)}¢${driftStr}`, 'info', { duration: 4000 });
    }

    syncBackingTrack() {
        // Stop existing
        if (this.backingSource) {
            try { this.backingSource.stop(); } catch { /* ignore */ }
            this.backingSource = null;
        }

        if (!this.state.isPlaying || !this.audioCtx || !this.backingBuffer || !this.state.isBackingSoundEnabled) return;

        // Create new source
        this.backingSource = this.audioCtx.createBufferSource();
        this.backingSource.buffer = this.backingBuffer;
        if (this.accompGain) {
            this.backingSource.connect(this.accompGain);
        } else {
            this.backingSource.connect(this.masterGain!);
        }
        this.backingSource.playbackRate.value = this.state.tempoFactor;

        let offset = this.state.playbackPosition;
        let when = this.audioCtx.currentTime;

        // Handle negative offset (pre-roll)
        if (offset < 0) {
            when += Math.abs(offset) / this.state.tempoFactor; // Schedule start in the future
            offset = 0; // Start playback from the beginning of the buffer
        }

        if (offset < this.backingBuffer.duration) {
            this.backingSource.start(when, offset);
        }
    }

    onSeek(newTime: number) {
        // console.log(`[AudioEngine] onSeek(${newTime})`);

        // Update anchor
        if (this.audioCtx) {
            this.lastFrameTime = this.audioCtx.currentTime;
            // Sync metronome to next beat in track time（シーク先の位置のBPMで計算）
            const beatDur = 60 / this.getBpmAt(Math.max(0, newTime));
            this.nextMetronomeTime = Math.ceil(newTime / beatDur) * beatDur;
        }

        // Sync Backing (Audio)
        if (this.state.isPlaying && !this._isSeeking) {
            this.syncBackingTrack();
        }

        // Sync Guide Index
        {
            const trackNotes = this.state.melodyTrackIndex !== -1 && this.state.currentTracks[this.state.melodyTrackIndex]
                ? this.state.currentTracks[this.state.melodyTrackIndex].notes
                : [];
            const guideNotes = trackNotes.length > 0 ? trackNotes : this.state.midiGhostNotes;
            let idx = 0;
            while (idx < guideNotes.length && guideNotes[idx].time + guideNotes[idx].duration < newTime) {
                idx++;
            }
            this.nextGuideNoteIndex = idx;
        }

        // Sync Backing MIDI Index
        let bIdx = 0;
        while (bIdx < this.backingMidiNotes.length && this.backingMidiNotes[bIdx].time < newTime) {
            bIdx++;
        }
        this.nextBackingNoteIndex = bIdx;

        // Sync Practice/Ghost Note Index
        let pIdx = 0;
        const pNotes = this.state.midiGhostNotes;
        if (pNotes && pNotes.length > 0) {
            while (pIdx < pNotes.length && pNotes[pIdx].time + pNotes[pIdx].duration < newTime) {
                pIdx++;
            }
        }
        this.nextNoteIndexToSchedule = pIdx;

        // Clear pitch history points after the seek position so old recordings
        // don't reappear when playback passes that time again.
        if (this.state.pitchHistory.length > 0) {
            this.state.pitchHistory = this.state.pitchHistory.filter(p => p.time <= newTime);
        }

        // Allow phrases to be re-evaluated when seeking back over them
        // ただし、移動先より前で終わっているフレーズは評価し直さない
        this._scoreFrom = newTime;
        this._passId++;
        // 線の記録と同じく、戻った先より後の採点記録は消して、吹き直した分だけを採点する
        this.scoreAnalyzer.dropFrom(newTime);
        this.processedPhrases = new Set(this.state.phrases.filter(p => p.endTime <= newTime).map(p => p.id));
    }

    private _isSeeking = false;

    startSeek() {
        if (this._isSeeking) return;
        this._isSeeking = true;
        // Mute during scrub to prevent old audio continuation / glitching
        if (this.masterGain) {
            this.masterGain.gain.setValueAtTime(0, this.audioCtx?.currentTime || 0);
        }
    }

    endSeek() {
        if (!this._isSeeking) return;
        this._isSeeking = false;

        // Restore volume
        if (this.masterGain) {
            this.masterGain.gain.setValueAtTime(1, this.audioCtx?.currentTime || 0);
        }

        // Force Sync at final position
        if (this.state.isPlaying) {
            this.syncBackingTrack();
        }
    }

    // Persistence
    /** localStorage に保存する設定（ここに 1 か所でまとめる） */
    static readonly PERSISTENT_KEYS: (keyof AudioEngineState)[] = [
        'verticalZoom', 'pxPerSec', 'noteNotation',
        // guideOctaveOffset は曲ごとに保存する（songOctaves）。全体設定には入れない
        'guideVolume', 'accompVolume', 'gateThreshold', 'toleranceCents',
        'isParticlesEnabled', 'showPitchDeviation', 'inputLatency',
        'micRenderMode', 'showTuner', 'selectedMidiTrackId',
        'autoOctaveEstimate', 'octaveFreeJudge', 'whistleLowMidi', 'whistleComfortMidi', 'whistleHighMidi',
        'metronomeVolume', 'metronomeTone', 'pitchSmoothing', 'tunerShowNote',
        'a4Reference', 'showHeatmap', 'showBestGhost', 'uiMode',
    ];

    private loadSettings() {
        try {
            const saved = localStorage.getItem('ontei-settings');
            if (saved) {
                const parsed = JSON.parse(saved);
                // Validate/Sanitize keys if needed, for now direct merge
                // Only merge known persistent keys to avoid state corruption
                const persistentKeys = AudioEngine.PERSISTENT_KEYS;

                const updates: Partial<AudioEngineState> = {};
                persistentKeys.forEach(key => {
                    if (parsed[key] !== undefined) {
                        (updates as Record<string, unknown>)[key] = parsed[key];
                    }
                });

                if (typeof updates.inputLatency === 'number' && parsed.latencyRev !== 2) {
                    updates.inputLatency = migrateLatency(updates.inputLatency, this._isMobile);
                }

                this.state = { ...this.state, ...updates };
                console.log("[AudioEngine] Settings loaded", updates);
            }
        } catch (e) {
            console.error("Failed to load settings", e);
        }
    }

    private saveSettings() {
        try {
            const persistentKeys = AudioEngine.PERSISTENT_KEYS;

            const toSave = persistentKeys.reduce((acc, key) => {
                (acc as Record<string, unknown>)[key] = this.state[key];
                return acc;
            }, {} as Record<string, unknown>);

            toSave.latencyRev = 2;
            localStorage.setItem('ontei-settings', JSON.stringify(toSave));
        } catch (e) {
            console.error("Failed to save settings", e);
        }
    }

    updateState(updates: Partial<AudioEngineState>) {

        // 判定エンジンのバージョン切替時はアナライザ内部状態をリセット（旧エンジンの残留を防ぐ）
        if ((updates.octaveFreeJudge !== undefined && updates.octaveFreeJudge !== this.state.octaveFreeJudge)) {
            this.analysisProcessor.reset();
        }

        const shiftBefore = this.guideShift();
        if (updates.inputLatency !== undefined && updates.inputLatency !== this.state.inputLatency) this.bleed.reset();
        this.state = { ...this.state, ...updates };

        // Seek detection
        // Seek detection
        if (updates.playbackPosition !== undefined) {
            // Always sync updates from UI (Manual Seek)
            // console.log(`[AudioEngine] Seek: ${oldPos} -> ${updates.playbackPosition}`);
            this.onSeek(updates.playbackPosition);
        }

        // Toggle detection
        if (updates.isBackingSoundEnabled !== undefined) {
            this.syncBackingTrack();
        }

        if (updates.tempoFactor !== undefined) {
            if (this.backingSource) {
                this.backingSource.playbackRate.setValueAtTime(updates.tempoFactor, this.audioCtx?.currentTime || 0);
            }
        }

        if (updates.accompVolume !== undefined && this.accompGain) {
            this.accompGain.gain.setTargetAtTime(updates.accompVolume, this.audioCtx?.currentTime || 0, 0.05);
        }
        if (updates.guideVolume !== undefined && this.melodyGain) {
            this.melodyGain.gain.setTargetAtTime(updates.guideVolume, this.audioCtx?.currentTime || 0, 0.05);
        }

        // キーやオクターブが変わったら、ベスト記録の線を読み直す（記録時と違う設定なら隠し、戻せばまた出す）
        if (this.guideShift() !== shiftBefore) {
            this.state.bestGhost = undefined;
            this.refreshBestGhost();
        }

        // Auto-save on relevant changes
        // Simple check: if any persistent key is in updates, trigger save
        const persistentKeys = AudioEngine.PERSISTENT_KEYS;

        if (Object.keys(updates).some(k => persistentKeys.includes(k as typeof persistentKeys[number]))) {
            this.saveSettings();
        }

        this.draw();
        this.notify();
    }



    loop() {
        if (!this.state.isPlaying) return;

        // Update Position
        if (this.audioCtx) {
            const now = this.audioCtx.currentTime;
            const dt = now - this.lastFrameTime;
            this.lastFrameTime = now;

            if (dt < 0.5) { // Skip large gaps
                this.state.playbackPosition += dt * this.state.tempoFactor;
            }

            // 再生位置に応じて表示用currentBpmを更新（state.bpmはユーザー設定なので触らない）
            if (this.state.tempoMap && this.state.tempoMap.length > 1) {
                const bpmHere = Math.round(this.getBpmAt(Math.max(0, this.state.playbackPosition)));
                if (bpmHere !== this.state.currentBpm) {
                    this.state.currentBpm = bpmHere;
                }
            }
        }

        // Loop Practice: Auto-rewind if past loop end
        if (this.state.loopEnabled && this.state.loopEnd > this.state.loopStart) {
            if (this.state.playbackPosition >= this.state.loopEnd) {
                this.checkPhraseCompletion(true);
                this.scoreAnalyzer.closePass(this.state.loopStart, this.state.loopEnd);
                // 連続練習プレイリストが有効なら次区間へ進める（進めたら巻き戻し不要）
                if (!this.advancePlaylistIfActive()) {
                    this.state.playbackPosition = this.state.loopStart;
                    this.onSeek(this.state.loopStart);
                    this.syncBackingTrack();
                }
            }
        }

        if (!this.state.isPlaying) return; // 連続練習が終わって停止した

        // Auto-Stop at End of Track
        const endPadding = 1.0; // Seconds to wait after last event
        let maxDuration = 0;

        if (this.backingBuffer) {
            maxDuration = Math.max(maxDuration, this.backingBuffer.duration);
        }

        // Check Guide Track Duration
        if (this.state.melodyTrackIndex !== -1 && this.state.currentTracks[this.state.melodyTrackIndex]) {
            const notes = this.state.currentTracks[this.state.melodyTrackIndex].notes;
            if (notes.length > 0) {
                const lastNote = notes[notes.length - 1];
                maxDuration = Math.max(maxDuration, lastNote.time + lastNote.duration);
            }
        }

        // Check Practice/Ghost Notes Duration
        if (this.state.midiGhostNotes.length > 0) {
            const lastNote = this.state.midiGhostNotes[this.state.midiGhostNotes.length - 1];
            maxDuration = Math.max(maxDuration, lastNote.time + lastNote.duration);
        }

        if (maxDuration > 0 && this.state.playbackPosition > maxDuration + endPadding) {
            console.log("Auto-stopping at end of track");
            this.stopPlayback();
            return;
        }

        // Scheduler
        if (this.state.isPracticing && this.state.isGuideSoundEnabled) {
            this.schedulePracticeNotes();
            this.updatePracticeQueue(); // Check if we need more patterns
        } else if (this.state.isPracticing) {
            this.updatePracticeQueue(); // Still generate queue even if sound is off
        }

        if (this.state.isGuideSoundEnabled && (this.state.melodyTrackIndex !== -1 || this.state.midiGhostNotes.length > 0)) {
            this.scheduleGuideNotes();
        }

        if (this.state.isPlaying && this.state.isBackingSoundEnabled && this.backingMidiNotes.length > 0) {
            this.scheduleBackingMidiNotes();
        }

        this.scheduleMetronome();
        this.checkPhraseCompletion();

        // Mic analysis: RAF-synchronized rate-limiting.
        // Replaces setInterval during playback so analysis is always in sync with the render frame,
        // preventing the stuttering / delayed-dot appearance seen on mobile with setInterval drift.
        // Rate-limit on wall-clock time (not song position): song position goes backwards on
        // loop rewinds/seeks and advances slower at reduced tempo, both of which would stall analysis.
        if (this.micAnalyser && this.micData) {
            const nowWall = performance.now() / 1000;
            if (nowWall - this._lastAnalyzeWall >= 1 / this.analysisRate) {
                this._lastAnalyzeWall = nowWall;
                this.analyze();
            }
        }

        this.draw();
        this.reqFrameId = requestAnimationFrame(() => this.loop());
    }

    /** 曲の時間軸でのテンポ。実際の速さ（state.bpm）から再生速度の倍率を除いたもの */
    private songBpm(): number {
        return (this.state.bpm || 120) / (this.state.tempoFactor || 1);
    }

    // テンポマップから指定時刻のBPMを取得（テンポチェンジ未満の最後のエントリ）
    getBpmAt(time: number): number {
        const map = this.state.tempoMap;
        if (!map || map.length === 0) return this.songBpm();
        let bpm = map[0].bpm;
        for (let i = 0; i < map.length; i++) {
            if (map[i].time <= time) bpm = map[i].bpm;
            else break;
        }
        return bpm;
    }

    // 拍子マップから指定時刻の拍子を取得
    getTimeSigAt(time: number): { numerator: number, denominator: number } {
        const map = this.state.timeSignatureMap;
        if (!map || map.length === 0) return { numerator: 4, denominator: 4 };
        let sig = { numerator: map[0].numerator, denominator: map[0].denominator };
        for (let i = 0; i < map.length; i++) {
            if (map[i].time <= time) sig = { numerator: map[i].numerator, denominator: map[i].denominator };
            else break;
        }
        return sig;
    }

    private scheduleMetronome() {
        if (this.state.metronomeMode === 'off' || !this.audioCtx) return;

        const currentPos = this.state.playbackPosition;

        // 現在位置のBPMでビート長を計算（テンポ変化に追従）
        const beatDurationAtPos = 60 / this.getBpmAt(Math.max(0, currentPos));

        // Ensure nextMetronomeTime is valid (track time)
        if (this.nextMetronomeTime < currentPos - 0.2) {
            this.nextMetronomeTime = Math.ceil(currentPos / beatDurationAtPos) * beatDurationAtPos;
        }

        const lookahead = 0.2; // Short lookahead

        while (this.nextMetronomeTime < currentPos + lookahead) {
            // 各拍ごとに、その時点でのBPM/拍子を引き直す
            const bpmHere = this.getBpmAt(Math.max(0, this.nextMetronomeTime));
            const beatDuration = 60 / bpmHere;
            const sigHere = this.getTimeSigAt(Math.max(0, this.nextMetronomeTime));

            // 小節内の拍位置を判定（直近の拍子変化時刻からの拍数で算出）
            const sigStart = this.findTimeSigStart(this.nextMetronomeTime);
            const beatsSinceSigStart = Math.round((this.nextMetronomeTime - sigStart) / beatDuration);
            const isMeasureStart = ((beatsSinceSigStart % sigHere.numerator) + sigHere.numerator) % sigHere.numerator === 0;

            let playSound = false;

            if (this.state.metronomeMode === 'on') {
                playSound = true;
            } else if (this.state.metronomeMode === 'rec_only' && (this.isRecording || this.state.isPracticing)) {
                playSound = true;
            }

            if (playSound) {
                const when = this.audioCtx.currentTime + (this.nextMetronomeTime - currentPos) / this.state.tempoFactor;
                if (when >= this.audioCtx.currentTime) {
                    this.playClick(when, isMeasureStart);
                }
            }

            this.nextMetronomeTime += beatDuration;
        }
    }

    // 指定時刻が属する拍子区間の開始時刻
    private findTimeSigStart(time: number): number {
        const map = this.state.timeSignatureMap;
        if (!map || map.length === 0) return 0;
        let start = map[0].time;
        for (let i = 0; i < map.length; i++) {
            if (map[i].time <= time) start = map[i].time;
            else break;
        }
        return start;
    }

    private playClick(time: number, isHigh: boolean) {
        if (!this.audioCtx || !this.masterGain) return;
        const vol = this.state.metronomeVolume ?? 0.3;
        if (vol <= 0) return;
        const tone = this.state.metronomeTone ?? 'beep';

        const osc = this.audioCtx.createOscillator();
        const gain = this.audioCtx.createGain();

        if (tone === 'wood') {
            osc.type = 'triangle';
            osc.frequency.setValueAtTime(isHigh ? 900 : 650, time);
        } else if (tone === 'click') {
            osc.type = 'square';
            osc.frequency.setValueAtTime(isHigh ? 2000 : 1500, time);
        } else { // beep
            osc.type = 'sine';
            osc.frequency.setValueAtTime(isHigh ? 1600 : 1200, time);
        }

        gain.gain.setValueAtTime(0, time);
        gain.gain.linearRampToValueAtTime(vol, time + 0.005);
        gain.gain.exponentialRampToValueAtTime(0.01, time + 0.1);

        osc.connect(gain);
        gain.connect(this.masterGain);

        osc.start(time);
        osc.stop(time + 0.1);

        setTimeout(() => {
            osc.disconnect();
            gain.disconnect();
        }, 200);
    }

    scheduleGuideNotes() {
        if (!this.audioCtx) return;

        // MP3（オーディオ）ガイドは原音をバッキングとして再生するため、合成ガイド音は鳴らさない
        const mIdx = this.state.melodyTrackIndex;
        if (mIdx !== -1 && this.state.currentTracks[mIdx]?.type === 'audio') return;

        const lookahead = 0.1;
        const currentTime = this.state.playbackPosition;

        const trackNotes: (Note | GhostNote)[] =
            this.state.melodyTrackIndex !== -1 && this.state.currentTracks[this.state.melodyTrackIndex]
                ? this.state.currentTracks[this.state.melodyTrackIndex].notes
                : [];

        // Fall back to ghost notes during regular (non-practice) playback
        const notes: (Note | GhostNote)[] =
            trackNotes.length > 0 || this.state.isPracticing
                ? trackNotes
                : this.state.midiGhostNotes;

        while (this.nextGuideNoteIndex < notes.length) {
            const note = notes[this.nextGuideNoteIndex];
            if (note.time > currentTime + lookahead) break;

            const when = this.audioCtx.currentTime + (note.time - currentTime) / this.state.tempoFactor;
            if (when >= this.audioCtx.currentTime - 0.05) {
                const offset = this.state.guideOctaveOffset * 12 + this.state.transposeOffset;
                this.scheduleNote(note.midi + offset, when, note.duration / this.state.tempoFactor);
            }
            this.nextGuideNoteIndex++;
        }
    }

    schedulePracticeNotes() {
        if (!this.audioCtx) return;

        const lookahead = 0.1; // 100ms lookahead
        const currentTime = this.state.playbackPosition;
        const notes = this.state.midiGhostNotes;

        while (this.nextNoteIndexToSchedule < notes.length) {
            const note = notes[this.nextNoteIndexToSchedule];

            // If note is too far in future, stop
            if (note.time > currentTime + lookahead) break;

            // Schedule if it's a 'call' note and hasn't been played
            // (We assume notes are sorted by time, which they should be from generator)
            if (note.role === 'call') {
                // Calculate Exact Audio Time (note.time is in song seconds, 0 at start)
                const when = this.audioCtx.currentTime + (note.time - currentTime) / this.state.tempoFactor;

                // Only schedule if it's in the near future (not way in past if we lagged)
                if (when >= this.audioCtx.currentTime - 0.05) {
                    const offset = this.state.guideOctaveOffset * 12 + this.state.transposeOffset;
                    this.scheduleNote(note.midi + offset, when, note.duration / this.state.tempoFactor);
                }
            }

            this.nextNoteIndexToSchedule++;
        }
    }

    scheduleBackingMidiNotes() {
        if (!this.audioCtx) return;
        const lookahead = 0.1;
        const currentTime = this.state.playbackPosition;

        while (this.nextBackingNoteIndex < this.backingMidiNotes.length) {
            const note = this.backingMidiNotes[this.nextBackingNoteIndex];
            if (note.time > currentTime + lookahead) break;

            const when = this.audioCtx.currentTime + (note.time - currentTime) / this.state.tempoFactor;
            if (when >= this.audioCtx.currentTime - 0.05) {
                // Simple backing sound (lower volume/different tone)
                // Use volumeScale 0.3 for backing
                this.scheduleNote(note.midi, when, Math.min(note.duration, 0.5) / this.state.tempoFactor, false, 0.3, true);
            }
            this.nextBackingNoteIndex++;
        }
    }

    scheduleNote(midi: number, when: number, duration: number, isResume = false, volumeScale = 1.0, isBacking = false) {
        if (!this.audioCtx || !this.masterGain) return;

        // Use Sampler if available
        if (Object.keys(this.pianoBuffers).length > 0) {
            this.playSampledNote(midi, when, duration, isResume, volumeScale, isBacking);
            return;
        }

        // Fallback to Synth
        const osc = this.audioCtx.createOscillator();
        const gain = this.audioCtx.createGain();

        // Synth Sound
        osc.type = 'triangle'; // Clear tone
        const freq = midiToFreq(midi, this.state.a4Reference);
        osc.frequency.value = freq;

        const baseVol = isBacking ? this.state.accompVolume : this.state.guideVolume;
        const vol = baseVol * volumeScale;

        // Envelope
        if (isResume) {
            gain.gain.setValueAtTime(0, when);
            gain.gain.linearRampToValueAtTime(0.4 * vol, when + 0.05);
        } else {
            gain.gain.setValueAtTime(0, when);
            gain.gain.linearRampToValueAtTime(0.4 * vol, when + 0.01);
        }
        gain.gain.exponentialRampToValueAtTime(0.01, when + duration - 0.01);
        gain.gain.setValueAtTime(0, when + duration);

        osc.connect(gain);
        gain.connect(this.masterGain);

        osc.start(when);
        osc.stop(when + duration + 0.1);

        // Cleanup
        setTimeout(() => {
            osc.disconnect();
            gain.disconnect();
        }, (when - this.audioCtx.currentTime + duration + 0.2) * 1000);
    }

    playSampledNote(midi: number, when: number, duration: number, isResume: boolean, volumeScale: number, isBacking = false) {
        if (!this.audioCtx || !this.masterGain) return;

        // Find the closest loaded sample (skip any that failed to load)
        let closest: { name: string, midi: number } | null = null;
        let minDiff = Infinity;
        for (const s of AudioEngine.PIANO_SAMPLES) {
            if (!this.pianoBuffers[s.name]) continue;
            const diff = Math.abs(midi - s.midi);
            if (diff < minDiff) {
                minDiff = diff;
                closest = s;
            }
        }
        if (!closest) return;

        const buffer = this.pianoBuffers[closest.name];
        if (!buffer) return;

        // Calc Playback Rate
        // If sample is C4 (60) and we want D4 (62), we shift up 2 semitones
        // rate = 2 ^ (semitones / 12)
        const semitones = midi - closest.midi;
        const rate = Math.pow(2, semitones / 12);

        const source = this.audioCtx.createBufferSource();
        source.buffer = buffer;
        source.playbackRate.value = rate;

        const gain = this.audioCtx.createGain();
        const baseVol = isBacking ? this.state.accompVolume : this.state.guideVolume;
        const vol = baseVol * 0.8 * volumeScale; // Normalize volume

        // ADSR Envelope — clamp attack/release to note duration
        const attackTime = Math.min(isResume ? 0.05 : 0.02, duration * 0.15);
        const releaseTime = Math.min(0.08, duration * 0.3);
        const stopTime = when + duration;
        const peakTime = when + attackTime;
        const releaseStart = Math.max(peakTime + 0.001, stopTime - releaseTime);

        gain.gain.setValueAtTime(0, when);
        gain.gain.linearRampToValueAtTime(vol, peakTime);
        gain.gain.setValueAtTime(vol, releaseStart);
        gain.gain.linearRampToValueAtTime(0, stopTime);

        source.connect(gain);
        gain.connect(this.masterGain);

        source.start(when);
        source.stop(stopTime + 0.1);

        // Cleanup
        setTimeout(() => {
            source.disconnect();
            gain.disconnect();
        }, (stopTime - this.audioCtx.currentTime + 1) * 1000);
    }

    draw() {
        if (this.visualizer) {
            this.visualizer.draw(this.viewState());
        }
    }

    /**
     * 音の遅れ（曲の時間で何秒か）。歌った線はマイク遅延補正＋解析窓のぶん過去の時刻に記録されるので、
     * 表示全体（ガイド・小節線・線）をこのぶん過去にずらし、再生位置の縦線＝「今歌っている音が
     * ガイドのどこに当たるか」になるようにする。判定・採点も同じ値を使う。
     */
    viewLagSec(): number {
        if (!this.micData || !this.audioCtx) return 0;
        // 遅延は実時間なので、再生速度を掛けて「曲の時間」に直す（半分の速さなら曲は半分しか進まない）
        return ((this.state.inputLatency || 0) + this.analysisCenterSec()) * (this.state.tempoFactor || 1);
    }

    /** 表示用の timelineOffsetSec（描画・タップ位置の換算はすべてこれを使う） */
    viewOffsetSec(): number {
        return this.state.timelineOffsetSec - this.viewLagSec();
    }

    /** 描画・ヒットテスト用の状態（timelineOffsetSec だけ表示用に置き換えたもの） */
    viewState(): AudioEngineState {
        const lag = this.viewLagSec();
        return lag ? { ...this.state, timelineOffsetSec: this.state.timelineOffsetSec - lag } : this.state;
    }

    // Tools
    async loadAudioFile(file: File) {
        // Safety Check
        if (this.state.midiGhostNotes.length > 0) {
            // No confirmation prompt as per request
            this.state.midiGhostNotes = []; // Clear old data silently
            this.state.scoreResult = null;
        }

        this.updateState({ loadingProgress: 0 });
        await this.ensureAudio();
        if (!this.audioCtx) {
            this.updateState({ loadingProgress: null });
            return;
        }

        try {
            const arrayBuffer = await file.arrayBuffer();
            this.updateState({ loadingProgress: 10 }); // Read

            const audioBuffer = await this.audioCtx.decodeAudioData(arrayBuffer);
            this.updateState({ loadingProgress: 15 }); // Decoded

            this.backingBuffer = audioBuffer;
            // 原音をガイドとして再生（折れ線ガイドの「お手本」は MP3 原音）
            this.state.isBackingSoundEnabled = true;

            // Auto-extract melody (Progress 15 -> 95)
            // Octave Error Fix: strictOctaveMode true (using raw MPM+SHS)
            const result = await extractMelodyNotesFromBuffer(
                audioBuffer,
                20,
                440,
                true, // strictOctaveMode true
                null,
                (p) => this.updateState({ loadingProgress: p })
            );

            // Set track
            this.state.currentTracks = [{
                name: file.name,
                notes: result.notes,
                pitchData: result.pitchData,
                type: 'audio'
            }];
            this.state.melodyTrackIndex = 0;
            this.state.playbackPosition = 0;

            // Clear existing practice data on new audio load (as requested by workflow)
            this.state.midiGhostNotes = [];
            this.state.scoreResult = null;

            // Clear backing tracks when loading new main track
            this.backingMidiNotes = [];
            this.nextBackingNoteIndex = 0;

            // MP3 折れ線ガイド: 口笛で吹きやすい音域へ自動調整し、全体が見えるよう縦位置を合わせる。
            // 折れ線はそのまま連続採点の対象になる（バー型ノートには変換しない）。
            if (result.notes.length > 0) {
                const midiNums = result.notes.map(n => n.midi);
                this.state.guideOctaveOffset = this.resolveSongOctave(result.notes);
                const octShift = this.state.guideOctaveOffset * 12;
                const minMidi = Math.min(...midiNums) + octShift;
                const maxMidi = Math.max(...midiNums) + octShift;
                const centerMidi = (minMidi + maxMidi) / 2;
                const total = this.state.verticalZoom * 12;
                const range = 132 - 36 - total;
                if (range > 0) {
                    const vminDesired = centerMidi - total / 2;
                    const offset = (vminDesired - 36) / range * 100;
                    this.state.verticalOffset = Math.max(0, Math.min(100, offset));
                }
            }

            this.refreshBestGhost(); // この MP3 のベスト記録ゴーストを読み込む

        } catch (e) {
            console.error("Load Audio Failed", e);
            toast.error("音声ファイルの読み込みに失敗しました");
        } finally {
            this.updateState({ loadingProgress: null });
            this.draw();
        }
    }



    // Editing Features
    addNote(note: Note) {
        if (this.state.melodyTrackIndex === -1) return;
        this.pushHistory(); // Save state
        const track = this.state.currentTracks[this.state.melodyTrackIndex];
        // Insert and sort
        track.notes.push(note);
        track.notes.sort((a, b) => a.time - b.time);
        this.draw();
        this.notify();
    }

    removeNote(note: Note) {
        if (this.state.melodyTrackIndex === -1) return;
        this.pushHistory(); // Save state
        const track = this.state.currentTracks[this.state.melodyTrackIndex];
        track.notes = track.notes.filter(n => n !== note);
        this.draw();
        this.notify();
    }

    async previewNote(midi: number) {
        if (!this.audioCtx) await this.ensureAudio();
        if (!this.audioCtx) return;

        // Use Piano Sampler if ready
        if (Object.keys(this.pianoBuffers).length > 0) {
            this.playSampledNote(midi, this.audioCtx.currentTime, 0.5, false, 1.0);
            return;
        }

        const osc = this.audioCtx.createOscillator();
        const gain = this.audioCtx.createGain();
        // Piano-ish synthesis (Triangle wave with specific envelope)
        osc.type = 'triangle';
        const freq = midiToFreq(midi, this.state.a4Reference);
        osc.frequency.setValueAtTime(freq, this.audioCtx.currentTime);

        // Envelope
        const now = this.audioCtx.currentTime;
        gain.gain.setValueAtTime(0, now);
        gain.gain.linearRampToValueAtTime(0.5, now + 0.02); // Attack
        gain.gain.exponentialRampToValueAtTime(0.01, now + 0.5); // Decay

        osc.connect(gain);
        gain.connect(this.masterGain!); // safe use

        osc.start(now);
        osc.stop(now + 0.6);

        // Schedule cleanup
        setTimeout(() => {
            osc.disconnect();
            gain.disconnect();
        }, 600);
    }

    async loadMidiFile(file: File) {
        const arrayBuffer = await file.arrayBuffer();
        this.state.loadedMidiFileName = file.name.replace(/\.[^.]+$/, '');

        // Save to IndexedDB for session restoration
        try {
            await storage.saveMidi(arrayBuffer);
            console.log('[AudioEngine] MIDI saved to storage');
        } catch (e) {
            console.warn('[AudioEngine] Failed to save MIDI to storage', e);
        }

        return this.loadMidiFromBuffer(arrayBuffer);
    }

    /** noSelector=true: トラック選択画面を出さない（呼び出し側が importMidiTrack で選ぶ） */
    loadMidiFromBuffer(arrayBuffer: ArrayBuffer, opts: { noSelector?: boolean } = {}) {
        const midi = new Midi(arrayBuffer);
        this.loadedMidi = midi;

        const candidates = midi.tracks.map((t, i) => ({
            id: i,
            name: t.name,
            instrument: t.instrument.name,
            noteCount: t.notes.length,
            channel: t.channel
        }));

        const playableTracks = candidates.filter(t => t.noteCount > 0);

        this.updateState({ scoreResult: null, midiAvailableTracks: candidates, transposeOffset: 0, guideOctaveOffset: 0 }); // Reset result, offsets, persist track list

        if (opts.noSelector) return candidates;

        // Logic Refinement: Check for auto-import match BEFORE showing the selector
        if (candidates.length === 1) {
            this.importMidiTrack(candidates[0].id);
            return candidates;
        }

        if (playableTracks.length === 1) {
            this.importMidiTrack(playableTracks[0].id);
            return candidates;
        }

        // If generic/ambiguous, show selector
        this.updateState({
            midiTrackCandidates: candidates
        });

        return candidates;
    }

    async loadMidiFromUrl(url: string) {
        try {
            const res = await fetch(url);
            if (!res.ok) throw new Error(`Failed to fetch MIDI: ${res.statusText} (${url})`);
            const buffer = await res.arrayBuffer();
            return this.loadMidiFromBuffer(buffer);
        } catch (e) {
            console.error("loadMidiFromUrl failed", e);
            toast.error(`MIDIファイルの読み込みに失敗しました: ${url}`);
            throw e;
        }
    }

    async loadBackingMidiFromUrl(url: string): Promise<string | null> {
        try {
            console.log(`[AudioEngine] Loading backing MIDI from ${url}`);
            const res = await fetch(url);
            if (!res.ok) throw new Error(`Failed to fetch Backing MIDI: ${res.statusText}`);
            const buffer = await res.arrayBuffer();
            const midi = new Midi(buffer);

            // Extract all notes from all tracks
            const allNotes: GhostNote[] = [];
            midi.tracks.forEach(t => {
                t.notes.forEach(n => {
                    allNotes.push({
                        midi: n.midi,
                        time: n.time,
                        duration: n.duration,
                        role: 'call' // Dummy role
                    });
                });
            });
            // Sort
            allNotes.sort((a, b) => a.time - b.time);
            this.backingMidiNotes = allNotes;
            this.nextBackingNoteIndex = 0;
            this.updateState({ isBackingSoundEnabled: true });
            console.log(`[AudioEngine] Loaded ${allNotes.length} backing notes.`);
            const fileName = url.split('/').pop() || '伴奏データ';
            return fileName;
        } catch (e) {
            console.error("loadBackingMidiFromUrl failed", e);
            toast.error(`伴奏MIDIの読み込みに失敗しました: ${url}`);
            return null;
        }
    }

    // Recording
    mediaRecorder: MediaRecorder | null = null;
    recordedChunks: Blob[] = [];
    isRecording: boolean = false;

    async startRecording() {
        if (!this.micStream) {
            await this.initMic();
        }
        if (!this.micStream) {
            console.error("No mic stream available for recording");
            return;
        }

        this.recordedChunks = [];
        // We only record the mic stream, not the system output (to avoid feedback/backing track duplication)
        this.mediaRecorder = new MediaRecorder(this.micStream);

        this.mediaRecorder.ondataavailable = (event) => {
            if (event.data.size > 0) {
                this.recordedChunks.push(event.data);
            }
        };

        this.mediaRecorder.start();
        this.isRecording = true;
        this.notify();
    }

    async stopRecording(): Promise<Blob | null> {
        return new Promise((resolve) => {
            if (!this.mediaRecorder || this.mediaRecorder.state === 'inactive') {
                resolve(null);
                return;
            }

            this.mediaRecorder.onstop = () => {
                const blob = new Blob(this.recordedChunks, { type: 'audio/webm' });
                this.recordedChunks = [];
                this.isRecording = false;
                this.notify();
                resolve(blob);
            };

            this.mediaRecorder.stop();
        });
    }

    generatePhrases() {
        const generative = this.isGenerativePractice();
        // お手本側と演奏側が交互に並ぶ練習では、入れ替わりでも区切る
        const notes = [...this.guideNotes()].sort((a, b) => a.time - b.time);
        const phrases: import('./types').Phrase[] = [];
        let cur: import('./types').GhostNote[] = [];
        let end = 0;

        const flush = () => {
            if (cur.length === 0) return;
            // id は開始位置から作る（練習曲を継ぎ足して作り直しても、評価済みのフレーズを見分けられる）
            phrases.push({ id: `p${cur[0].time.toFixed(3)}`, startTime: cur[0].time, endTime: end, notes: cur });
            cur = [];
        };

        for (const note of notes) {
            if (cur.length > 0) {
                const gap = note.time - end;
                const len = end - cur[0].time;
                const split = generative
                    ? gap > 1.5 || note.role !== cur[cur.length - 1].role
                    // 曲: 休符で区切る。短すぎる断片と、いつまでも終わらない長いフレーズは作らない
                    : gap > 1.5 || (gap >= 0.4 && len >= 2) || (gap >= 0.1 && len >= 8) || len >= 16;
                if (split) flush();
            }
            end = cur.length > 0 ? Math.max(end, note.time + note.duration) : note.time + note.duration;
            cur.push(note);
        }
        flush();

        this.updateState({ phrases });
    }

    // ── 曲ごとのオクターブ ──────────────────────────────
    // 曲のシグネチャ → { o: オクターブ, t: 変更時刻 }。IndexedDB に保存し、Drive 同期にも載る
    private songOctaves: Record<string, { o: number; t: number }> = {};

    private loadSongOctaves() {
        storage.loadSongOctaves().then(m => { this.songOctaves = m || {}; }).catch(() => {});
    }

    /** 読み込み時に使うオクターブ: 保存値 → 曲データの設定（fallback）→ 自動調整 → 0 */
    private resolveSongOctave(notes: { midi: number; duration?: number }[], fallback?: number): number {
        const sig = this.songSignature();
        const saved = sig ? this.songOctaves[sig] : undefined;
        if (saved && Number.isFinite(saved.o)) return saved.o;
        if (fallback !== undefined) return fallback;
        if (this.state.autoOctaveEstimate && notes.length > 0) return this.fitGuideOctave(notes).offset;
        return 0;
    }

    /** 曲リストから読み込んだ後に呼ぶ。保存値が無いときだけ曲データの設定（古い保存形式）を使う */
    applySongOctave(fallback?: number) {
        const notes = this.currentGuideNotes();
        if (notes.length === 0) return;
        const o = this.resolveSongOctave(notes, fallback);
        if (o === this.state.guideOctaveOffset) return;
        this.updateState({ guideOctaveOffset: o });
        this.centerViewOnGuide();
    }

    /** ユーザーがオクターブを変えたとき（ボタン・スライダー・自動調整ボタン）。今の曲にだけ保存する */
    setGuideOctave(o: number) {
        o = Math.max(-4, Math.min(4, Math.round(o)));
        this.updateState({ guideOctaveOffset: o });
        const sig = this.songSignature();
        if (!sig) return;
        this.songOctaves = { ...this.songOctaves, [sig]: { o, t: Date.now() } };
        storage.saveSongOctaves(this.songOctaves).catch(() => {});
    }

    /** ガイド全体が見えるよう縦位置を合わせる */
    private centerViewOnGuide() {
        const r = this.getGuideRange();
        if (!r) return;
        const total = this.state.verticalZoom * 12;
        const range = 132 - 36 - total;
        if (range <= 0) return;
        const offset = ((r.lo + r.hi) / 2 - total / 2 - 36) / range * 100;
        this.updateState({ verticalOffset: Math.max(0, Math.min(100, offset)) });
    }

    /**
     * ガイドを口笛の音域 [whistleLowMidi, whistleHighMidi] に収めるオクターブシフト（12 半音単位）を求める。
     *  1. 音域からはみ出す量（半音 × 音の長さ）が最小のシフトを優先する
     *  2. はみ出しが同じなら、曲の中心音（長さで重み付けした中央値）が whistleComfortMidi に最も近いもの
     *  3. それも同じなら、シフト量が小さいもの
     * キー（transposeOffset）は変更しない。notes の midi には移調を含めないこと（ここで加える）。
     */
    fitGuideOctave(notes: { midi: number; duration?: number }[]): OctaveFit {
        return fitOctaveToRange(notes, {
            low: this.state.whistleLowMidi ?? 72,
            high: this.state.whistleHighMidi ?? 103,
            comfort: this.state.whistleComfortMidi ?? 84,
            transpose: this.state.transposeOffset || 0,
            current: this.state.guideOctaveOffset,
        });
    }

    /** 今読み込まれているガイド（MIDI ノート or 音声解析ノート）。オクターブ・移調を含まない素の音 */
    private currentGuideNotes(): { midi: number; duration?: number }[] {
        if (Array.isArray(this.state.midiGhostNotes) && this.state.midiGhostNotes.length > 0) return this.state.midiGhostNotes;
        const t = this.state.currentTracks?.[this.state.melodyTrackIndex ?? 0];
        return t?.notes ?? [];
    }

    /** 今表示されているガイドの最低音・最高音（オクターブ・移調込み）。ガイドが無ければ null */
    getGuideRange(): { lo: number; hi: number } | null {
        const notes = this.currentGuideNotes();
        if (notes.length === 0) return null;
        const sh = this.state.guideOctaveOffset * 12 + (this.state.transposeOffset || 0);
        let lo = Infinity, hi = -Infinity;
        for (const n of notes) { lo = Math.min(lo, n.midi + sh); hi = Math.max(hi, n.midi + sh); }
        return { lo, hi };
    }

    /** 今のガイドを口笛の音域に合わせ直す（設定画面のボタン用） */
    autoFitGuideOctaveNow(): boolean {
        const notes = this.currentGuideNotes();
        if (notes.length === 0) {
            toast.show('ガイドが読み込まれていません', 'info', { duration: 2500 });
            return false;
        }
        const r = this.fitGuideOctave(notes);
        this.setGuideOctave(r.offset);
        this.notifyAutoFit(r);
        return true;
    }

    private notifyAutoFit(r: { offset: number; fits: boolean }) {
        const sign = r.offset > 0 ? '+' : '';
        toast.show(
            r.fits
                ? `ガイドを ${sign}${r.offset} オクターブに調整しました`
                : `ガイドを ${sign}${r.offset} オクターブに調整しました（曲の音域が広く、一部が口笛の音域外です）`,
            'info', { duration: 3500 });
    }

    importMidiTrack(trackIndex: number, transpose: number = 0) {
        if (!this.loadedMidi) return;

        // Safety Check
        // Safety Check Removed
        if (this.state.midiGhostNotes.length > 0) {
            // Just clear silently
            this.state.midiGhostNotes = [];
            this.state.scoreResult = null;
        }

        // Clear backing tracks when loading new main track
        this.backingMidiNotes = [];
        this.nextBackingNoteIndex = 0;

        const track = this.loadedMidi.tracks[trackIndex];
        if (!track) return;

        // Set BPM if available (using first tempo change or initial)
        const tempos = this.loadedMidi.header.tempos.map(t => ({
            time: t.time || 0,
            bpm: t.bpm
        }));

        if (tempos.length > 0) {
            this.state.bpm = Math.round(tempos[0].bpm);
            this.state.baseBpm = this.state.bpm;
            this.state.tempoFactor = 1.0;
            this.state.currentBpm = this.state.bpm;
        }
        this.state.tempoMap = tempos;

        // Time signatures (default 4/4 if absent)
        const header = this.loadedMidi.header;
        const timeSigs = (header.timeSignatures || []).map(ts => ({
            time: header.ticksToSeconds(ts.ticks || 0),
            numerator: ts.timeSignature?.[0] ?? 4,
            denominator: ts.timeSignature?.[1] ?? 4,
        }));
        this.state.timeSignatureMap = timeSigs.length > 0 ? timeSigs : [{ time: 0, numerator: 4, denominator: 4 }];

        // ビート/小節の絶対時刻を事前計算（テンポ・拍子変化を ticksToSeconds() で正確に反映）
        {
            const ppq = header.ppq;
            let endTick = 0;
            for (const tr of this.loadedMidi.tracks) {
                for (const n of tr.notes) endTick = Math.max(endTick, n.ticks + n.durationTicks);
            }
            // 終端に少し余裕を持たせる
            endTick += ppq * 16;

            // 拍子イベントを ticks 昇順にソートし、先頭に 0/4 が無ければ補う
            const tsEvts = (header.timeSignatures || []).slice().sort((a, b) => a.ticks - b.ticks);
            if (tsEvts.length === 0 || tsEvts[0].ticks > 0) {
                tsEvts.unshift({ ticks: 0, timeSignature: [4, 4] } as typeof tsEvts[number]);
            }

            const beatTimes: number[] = [];
            const measureTimes: number[] = [];

            for (let i = 0; i < tsEvts.length; i++) {
                const ts = tsEvts[i];
                const [num, den] = ts.timeSignature;
                const segStart = ts.ticks;
                const segEnd = (i + 1 < tsEvts.length) ? tsEvts[i + 1].ticks : endTick;

                const beatTicks = ppq * 4 / den; // 1 拍の tick 数
                const measureTicks = beatTicks * num;

                for (let tick = segStart; tick < segEnd; tick += measureTicks) {
                    measureTimes.push(header.ticksToSeconds(tick));
                    for (let b = 0; b < num; b++) {
                        const beatTick = tick + b * beatTicks;
                        if (beatTick >= segEnd) break;
                        beatTimes.push(header.ticksToSeconds(beatTick));
                    }
                    if (beatTimes.length > 200000) break; // 安全弁
                }
                if (beatTimes.length > 200000) break;
            }

            this.state.beatTimes = beatTimes;
            this.state.measureTimes = measureTimes;
        }

        const ghostNotes: GhostNote[] = track.notes.map(n => ({
            midi: n.midi + transpose,
            time: n.time,
            duration: n.duration,
            role: 'call'
        }));

        this.state.midiGhostNotes = ghostNotes;

        if (ghostNotes.length > 0) {
            const midiNums = ghostNotes.map(n => n.midi);

            // オクターブ: この曲で前に決めた値があればそれ、無ければ口笛の音域へ自動調整
            this.state.guideOctaveOffset = this.resolveSongOctave(ghostNotes);

            // 音域全体が見えるよう verticalOffset を自動調整（縦ズームは変えない）
            // 表示音程は guideOctaveOffset 込みなので、それを反映して中心を求める
            const octShift = this.state.guideOctaveOffset * 12;
            const minMidi = Math.min(...midiNums) + octShift;
            const maxMidi = Math.max(...midiNums) + octShift;
            const centerMidi = (minMidi + maxMidi) / 2;
            const total = this.state.verticalZoom * 12;
            const range = 132 - 36 - total;
            if (range > 0) {
                const vminDesired = centerMidi - total / 2;
                const offset = (vminDesired - 36) / range * 100;
                this.state.verticalOffset = Math.max(0, Math.min(100, offset));
            }
        }

        this.state.playbackPosition = 0; // Reset so instructions start from 0
        this.state.selectedMidiTrackId = trackIndex;
        this.notify();
        this.refreshBestGhost(); // 曲のベスト記録ゴーストを読み込む
    }
    // Session Management
    exportSession(): string {
        const session = {
            version: 1,
            timestamp: new Date().toISOString(),
            bpm: this.state.bpm,
            tempoMap: this.state.tempoMap,
            timeSignatureMap: this.state.timeSignatureMap,
            practiceConfig: this.state.practiceConfig,
            ghostNotes: this.state.midiGhostNotes
        };
        return JSON.stringify(session, null, 2);
    }

    async importSession(file: File) {
        const text = await file.text();
        try {
            const json = JSON.parse(text);

            // New format: ontei-song export (version 2)
            if (json.type === 'ontei-song' && json.song) {
                const { song, midiData } = json;

                // Restore MIDI binary and load it if present
                if (midiData) {
                    try {
                        const binary = atob(midiData);
                        const buf = new ArrayBuffer(binary.length);
                        const view = new Uint8Array(buf);
                        for (let i = 0; i < binary.length; i++) view[i] = binary.charCodeAt(i);
                        await storage.saveMidi(buf);
                        const candidates = this.loadMidiFromBuffer(buf);
                        if (candidates && candidates.length > 0) {
                            const track = candidates.find(t => t.noteCount > 0);
                            if (track) this.importMidiTrack(track.id, 0);
                        }
                    } catch (e) {
                        console.warn('[importSession] Failed to restore MIDI:', e);
                    }
                }

                // Fall back to stored notes if MIDI didn't populate ghost notes
                if (this.state.midiGhostNotes.length === 0 && song.notes?.length > 0) {
                    this.state.midiGhostNotes = song.notes;
                    this.state.isPracticing = true;
                }

                if (song.bpm) this.state.bpm = song.bpm;

                // Restore per-song settings
                if (song.settings) {
                    if (song.settings.guideOctaveOffset !== undefined) this.state.guideOctaveOffset = song.settings.guideOctaveOffset;
                    if (song.settings.transposeOffset !== undefined) this.state.transposeOffset = song.settings.transposeOffset;
                    if (song.settings.toleranceCents !== undefined) this.state.toleranceCents = song.settings.toleranceCents;
                }

                this.notify();
                this.refreshBestGhost();
                return true;
            }

            // Legacy format: plain session JSON
            if (json.bpm) this.state.bpm = json.bpm;
            if (json.tempoMap) this.state.tempoMap = json.tempoMap;
            if (json.timeSignatureMap) this.state.timeSignatureMap = json.timeSignatureMap;
            if (json.practiceConfig) this.state.practiceConfig = json.practiceConfig;
            if (json.ghostNotes) {
                this.state.midiGhostNotes = json.ghostNotes;
                this.state.isPracticing = true;
            }
            this.notify();
            this.refreshBestGhost();
            return true;
        } catch (e) {
            console.error("Failed to import session", e);
            return false;
        }
    }

    triggerSessionDownload() {
        const json = this.exportSession();
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `practice_session_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }
    async importBackingFile(file: File) {
        if (!this.audioCtx) await this.ensureAudio();
        if (!this.audioCtx) return;

        try {
            const buffer = await file.arrayBuffer();

            // Save to storage
            try {
                await storage.saveBacking(buffer);
            } catch (e) {
                console.warn('[AudioEngine] Failed to save backing to storage', e);
            }

            const audioBuffer = await this.audioCtx.decodeAudioData(buffer);
            this.backingBuffer = audioBuffer;
            this.state.isBackingSoundEnabled = true;
            console.log(`[AudioEngine] Loaded Backing Track: ${file.name} (${audioBuffer.duration.toFixed(2)}s)`);
            this.notify();
        } catch (e) {
            console.error("Failed to load backing file:", e);
            toast.error("伴奏ファイルの読み込みに失敗しました");
        }
    }

    // Session Restoration from IndexedDB
    async initFromStorage() {
        try {
            // Restore playback position
            try {
                const savedPos = parseFloat(localStorage.getItem('ontei-session-pos') || '0');
                if (savedPos > 1) {
                    this.state.playbackPosition = savedPos;
                    console.log(`[AudioEngine] Restored playback position: ${savedPos.toFixed(1)}s`);
                }
            } catch { /* ignore */ }

            const midiData = await storage.loadMidi();
            if (midiData) {
                console.log('[AudioEngine] Restoring MIDI from storage...');
                // Save persisted track selection before loadMidiFromBuffer may change state
                const savedTrackId = this.state.selectedMidiTrackId;
                const candidates = this.loadMidiFromBuffer(midiData);
                if (candidates && candidates.length > 0) {
                    const playable = candidates.filter((t: { noteCount: number }) => t.noteCount > 0);
                    // Re-select the previously chosen track if it's still valid
                    const restoredTrack = savedTrackId !== undefined
                        ? playable.find(t => t.id === savedTrackId)
                        : null;
                    if (restoredTrack) {
                        this.importMidiTrack(restoredTrack.id);
                        this.updateState({ midiTrackCandidates: undefined }); // suppress selector
                        console.log(`[AudioEngine] Restored previously selected track ${restoredTrack.id}`);
                    } else if (playable.length === 1) {
                        this.importMidiTrack(playable[0].id);
                    }
                    // If multiple tracks and no saved preference, let selector appear
                }
            }

            // Restore Backing Audio
            const backingData = await storage.loadBacking();
            if (backingData && this.audioCtx) {
                try {
                    // Start decoding
                    const audioBuffer = await this.audioCtx.decodeAudioData(backingData);
                    this.backingBuffer = audioBuffer;
                    this.state.isBackingSoundEnabled = true;
                    console.log('[AudioEngine] Restored backing track from storage');
                } catch (e) {
                    console.warn('[AudioEngine] Failed to decode restored backing track', e);
                }
            }

        } catch (e) {
            console.warn('[AudioEngine] Failed to restore from storage', e);
        }
    }

    // Reset Session
    addMarker() {
        const LABELS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
        const used = new Set(this.state.markers.map(m => m.id));
        const id = LABELS.split('').find(l => !used.has(l));
        if (!id) return; // All 26 slots used
        const time = this.state.playbackPosition;
        const markers = [...this.state.markers, { id, time }].sort((a, b) => a.time - b.time);
        this.state.markers = markers;
        this.notify();
    }

    removeMarker(id: string) {
        this.state.markers = this.state.markers.filter(m => m.id !== id);
        this.notify();
    }

    resetSession(mode: 'all' | 'pitchOnly') {
        this.stopPlayback();
        this.stopPractice();

        if (mode === 'all') {
            // Clear everything
            this.state.currentTracks = [];
            this.state.melodyTrackIndex = -1;
            this.state.midiGhostNotes = [];
            this.state.pitchHistory = [];
            this.state.phrases = [];
            this.state.scoreResult = null;
            this.state.playbackPosition = 0;
            this.backingBuffer = null;
            this.loadedMidi = null;
            this.originalGhostNotes = null;
            this.processedPhrases.clear();

            this.state.markers = [];
            this.state.playbackPosition = 0;
            try { localStorage.removeItem('ontei-session-pos'); } catch { /* ignore */ }

            // Clear storage
            storage.saveMidi(new ArrayBuffer(0)).catch(() => { });
            storage.saveBacking(new ArrayBuffer(0)).catch(() => { });

            console.log('[AudioEngine] Session fully reset');
        } else {
            // Clear only pitch history (green lines)
            this.state.pitchHistory = [];
            this.state.scoreResult = null;
            console.log('[AudioEngine] Pitch history cleared');
        }

        this.draw();
        this.notify();
    }
    /** 測って設定に反映する。失敗したときは設定を変えず、理由を返す */
    async calibrateLatency(onBeep?: (n: number) => void): Promise<number | LatencyFailure> {
        const measured = await this.measureLatency(onBeep);
        if (typeof measured === 'number') {
            this.updateState({ inputLatency: measured });
            try { markLatencyMeasured(localStorage); } catch { /* ignore */ }
        }
        return measured;
    }

    private async measureLatency(onBeep?: (n: number) => void): Promise<number | LatencyFailure> {

        // お手本や伴奏が鳴っていると測れないので止める
        if (this.state.isPlaying) this.stopPlayback();

        // マイクを開き直す。選んであるマイクがあれば、同じものを使う
        const current = this.micStream?.getAudioTracks()[0]?.getSettings().deviceId;
        const micOk = await this.initMic(current || undefined);
        if (!micOk || !this.micAnalyser || !this.audioCtx) {
            console.error("Mic init failed for calibration");
            return 'no-mic';
        }
        const analyser = this.micAnalyser;
        const ctx = this.audioCtx;
        const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

        // バッファは必ず全長で受け取る（短い配列だと古い側だけが入り、その分だけ長く測ってしまう）
        const data = new Float32Array(analyser.fftSize);
        const BEEPS = 5;
        const results: number[] = [];
        await sleep(300);

        for (let i = 0; i < BEEPS; i++) {
            // 部屋の雑音の大きさを測り、それより十分大きい音だけをビープとみなす
            await sleep(350);
            analyser.getFloatTimeDomainData(data);
            let noise = 0;
            for (const x of data) noise = Math.max(noise, Math.abs(x));
            const threshold = Math.max(0.02, noise * 3);

            onBeep?.(i + 1);
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.connect(gain);
            gain.connect(this.masterGain!);
            osc.type = 'square'; // Sharper attack
            osc.frequency.value = 1000;
            gain.gain.value = 0.5;
            const startTime = ctx.currentTime + 0.1;
            osc.start(startTime);
            osc.stop(startTime + 0.05);

            // 着信などで音の時計が止まっても、待ち続けないようにする
            const giveUp = performance.now() + 2000;
            while (ctx.currentTime < startTime + 0.8 && performance.now() < giveUp) {
                analyser.getFloatTimeDomainData(data);
                const now = ctx.currentTime;
                const onset = findOnset(data, threshold);
                if (onset >= 0) {
                    const latency = now - (data.length - onset) / ctx.sampleRate - startTime;
                    if (latency > 0) results.push(latency);
                    break;
                }
                await sleep(10);
            }
            osc.onended = () => gain.disconnect();
        }

        const measured = settleLatency(results);
        console.log('[Calibration]', results.map(x => x.toFixed(3)), '→', measured);
        return measured ?? (results.length < 3 ? 'not-heard' : 'unstable');
    }
}

export const audioEngine = new AudioEngine();
(window as unknown as { audioEngine: AudioEngine }).audioEngine = audioEngine;
