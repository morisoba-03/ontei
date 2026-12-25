// 音程（MIDI）と周波数（Hz）の相互変換。基準ピッチ A4 を指定できる（既定 440Hz）。
export const DEFAULT_A4 = 440;

export function midiToFreq(midi: number, a4: number = DEFAULT_A4): number {
    return a4 * Math.pow(2, (midi - 69) / 12);
}

export function freqToMidi(freq: number, a4: number = DEFAULT_A4): number {
    return 69 + 12 * Math.log2(Math.max(1e-9, freq) / a4);
}

const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const NAMES_KATA = ['ド', 'ド#', 'レ', 'レ#', 'ミ', 'ファ', 'ファ#', 'ソ', 'ソ#', 'ラ', 'ラ#', 'シ'];

/** 音名の一覧（ドレミ / アルファベット） */
export const pitchClassNames = (notation?: string) => (notation === 'katakana' ? NAMES_KATA : NAMES);

/** 周波数 → 「ソ5」「G5」のような音名 */
export function noteName(freq: number, a4: number = DEFAULT_A4, notation?: string): string {
    if (!(freq > 0)) return '';
    const midi = Math.round(freqToMidi(freq, a4));
    return pitchClassNames(notation)[((midi % 12) + 12) % 12] + (Math.floor(midi / 12) - 1);
}
