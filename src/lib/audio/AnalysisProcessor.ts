import AnalysisWorker from './analysis.worker?worker';

/** 解析に出した音が「いつのものか」。結果と一緒に返ってくる */
export interface AnalysisStamp {
    time: number;    // 曲の時刻（遅延補正済み）
    wall: number;    // 実時間（秒）
    graded: boolean; // 採点の対象か
    id: number;      // 解析に出した順の番号
    pass: number;    // 何周目か（シーク・ループの折り返しごとに変わる）
}

export interface AnalysisResult {
    freq: number;
    conf: number;
    guideFreq: number;
    held?: boolean;
    rawFreq?: number;
    octaveShift?: number;
    at?: AnalysisStamp;
}

export class AnalysisProcessor {
    private worker: Worker;

    // Callback to receive results
    public onResult: ((res: AnalysisResult) => void) | null = null;

    constructor() {
        this.worker = new AnalysisWorker();
        this.worker.onmessage = (e) => {
            if (e.data.type === 'result' && this.onResult) {
                this.onResult(e.data.payload);
            }
        };
    }

    init(sampleRate: number, analysisRate?: number, holdMs?: number) {
        this.worker.postMessage({ type: 'init', payload: { sampleRate, analysisRate, holdMs } });
    }

    processAsync(inputBuffer: Float32Array, guideFreq: number = 0, minRms?: number, externalRms?: number, octaveFree: boolean = true, at?: AnalysisStamp) {
        // Send buffer to worker for processing
        this.worker.postMessage({
            type: 'process',
            payload: { buffer: inputBuffer, guideFreq, minRms, externalRms, octaveFree, at }
        });
    }

    reset() {
        this.worker.postMessage({ type: 'reset' });
    }

    terminate() {
        this.worker.terminate();
    }
}
