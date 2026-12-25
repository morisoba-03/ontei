import { useState, useEffect, useCallback, useRef } from 'react';
import { CanvasView } from './components/CanvasView';
import { Controls } from './components/Controls';
import { SettingsPanel } from './components/SettingsPanel';
import { audioEngine } from './lib/AudioEngine';
import { PracticeControlPanel } from './components/PracticeControlPanel';
import { ScoreResultModal } from './components/ScoreResultModal';
import { RecordingPlayer } from './components/RecordingPlayer';
import { ResetConfirmModal } from './components/ResetConfirmModal';
import { LatencyGuideModal } from './components/LatencyGuideModal';
import { shouldInviteLatency, markLatencyLater } from './lib/latency';
import { ToastContainer } from './components/Toast';
import { toast } from './lib/toast';
import { PitchIndicator } from './components/PitchIndicator';
import { PresetSongModal } from './components/PresetSongModal';
import { SaveSongModal } from './components/SaveSongModal';
import { ImportExportModal } from './components/ImportExportModal';
import { ScalePracticeModal } from './components/ScalePracticeModal';
import { WelcomeModal } from './components/WelcomeModal';
import { MicPermissionModal } from './components/MicPermissionModal';
import { ResumeModal } from './components/ResumeModal';
import { storage } from './lib/storage';
import { Trophy, Trash2, BookOpen, Save, Mic, ArrowLeftRight, ListMusic, ChevronDown, Check } from 'lucide-react';
import { cn } from './lib/utils';
import { MidiTrackSelector } from './components/MidiTrackSelector';
import { InAppBrowserNotice } from './components/InAppBrowserNotice';
import { setKeepAwake } from './lib/wakeLock';

const VISITED_KEY = 'ontei_visited';
const MIC_EXPLAINED_KEY = 'ontei_mic_explained';

function App() {
  const [engine] = useState(() => audioEngine);
  const [showSettings, setShowSettings] = useState(false);
  const [showPractice, setShowPractice] = useState(false);
  const [showResult, setShowResult] = useState(false);
  const [showReset, setShowReset] = useState(false);
  const [showPresets, setShowPresets] = useState(false);
  const [showSaveModal, setShowSaveModal] = useState(false);
  const [showImportExport, setShowImportExport] = useState(false);
  const [showScalePractice, setShowScalePractice] = useState(false);
  const [showWelcome, setShowWelcome] = useState(() => {
    try { return !localStorage.getItem(VISITED_KEY); } catch { return false; }
  });
  const [showMicPermission, setShowMicPermission] = useState(false);
  const [showResume, setShowResume] = useState(false);
  const [showTrackSelector, setShowTrackSelector] = useState(false);
  const [showMicSelector, setShowMicSelector] = useState(false);
  const [micDevices, setMicDevices] = useState<MediaDeviceInfo[]>([]);
  const [micDropdownPos, setMicDropdownPos] = useState<{ top: number; right: number } | null>(null);
  const micChevronRef = useRef<HTMLButtonElement>(null);
  const [recordingBlob, setRecordingBlob] = useState<Blob | null>(null);
  const [state, setState] = useState(audioEngine.state);
  // 点が付いたとき。0 点でも、お手本の拾い込みの説明があるときは開ける
  const hasResult = !!state.scoreResult && (state.scoreResult.totalScore > 0 || !!state.scoreResult.bleed);
  const [isMicOn, setIsMicOn] = useState(!!audioEngine.micStream);

  // マイクの遅れの測定。'invite' = 初めての人への案内、'manual' = 設定から開いた
  const [latencyGuide, setLatencyGuide] = useState<'invite' | 'manual' | null>(null);
  const latencyInvited = useRef(false);
  // マイクが使えて、ほかの画面を開いておらず、まだ演奏していないときだけ案内する
  const canInviteLatency = isMicOn && !state.isPlaying && !state.scoreResult && state.loadingProgress === null
    && !showWelcome && !showResume && !showMicPermission && !showSettings && !showPractice && !showPresets
    && !showReset && !showSaveModal && !showImportExport && !showScalePractice && !showTrackSelector
    && !showMicSelector && !recordingBlob;
  useEffect(() => {
    if (!canInviteLatency || latencyInvited.current) return;
    const timer = setTimeout(() => {
      latencyInvited.current = true; // 1 回の起動で 1 度だけ
      try { if (shouldInviteLatency(localStorage)) setLatencyGuide('invite'); } catch { /* ignore */ }
    }, 800);
    return () => clearTimeout(timer);
  }, [canInviteLatency]);

  const closeLatencyGuide = () => {
    if (latencyGuide === 'invite') {
      // 測定できていれば、この回数は使われない
      try { markLatencyLater(localStorage); } catch { /* ignore */ }
    }
    setLatencyGuide(null);
  };

  const handleWelcomeClose = () => {
    localStorage.setItem(VISITED_KEY, '1');
    setShowWelcome(false);
  };

  // On mount: check if previous session data exists → show resume dialog
  useEffect(() => {
    storage.hasStoredMidi().then(has => {
      if (has) {
        setShowResume(true);
      }
    });
  }, []);

  // Auto-start mic on page load.
  // Silently fails if permission is denied — user can still toggle manually.
  useEffect(() => {
    const timer = setTimeout(async () => {
      try {
        await audioEngine.initMic();
        localStorage.setItem(MIC_EXPLAINED_KEY, '1');
      } catch {
        // Permission denied or no mic available — ignore silently
      }
    }, 600);
    return () => clearTimeout(timer);
  }, []);

  // 再生中は画面が自動で消えないようにする
  useEffect(() => {
    setKeepAwake(state.isPlaying);
  }, [state.isPlaying]);

  const simple = state.uiMode !== 'full';

  useEffect(() => {
    return engine.subscribe(() => {
      setState({ ...engine.state });
      setIsMicOn(!!audioEngine.micStream);
    });
  }, [engine]);

  const toggleMic = useCallback(async () => {
    if (audioEngine.micStream) {
      audioEngine.stopMic();
    } else {
      if (!localStorage.getItem(MIC_EXPLAINED_KEY)) {
        setShowMicPermission(true);
      } else {
        await audioEngine.initMic();
      }
    }
  }, []);

  const openMicSelector = useCallback(async () => {
    const btn = micChevronRef.current;
    if (btn) {
      const rect = btn.getBoundingClientRect();
      setMicDropdownPos({ top: rect.bottom + 4, right: window.innerWidth - rect.right });
    }
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      const inputs = all.filter(d => d.kind === 'audioinput');
      setMicDevices(inputs);
      setShowMicSelector(true);
    } catch {
      setMicDevices([]);
      setShowMicSelector(true);
    }
  }, []);

  const handleMicPermissionConfirm = async () => {
    localStorage.setItem(MIC_EXPLAINED_KEY, '1');
    setShowMicPermission(false);
    await audioEngine.initMic();
  };

  const handleMicPermissionCancel = () => {
    setShowMicPermission(false);
  };

  // Keyboard shortcuts
  useEffect(() => {
    const handleKey = async (e: KeyboardEvent) => {
      if (latencyGuide) return; // 測定中に再生や録音が始まらないように
      const tag = (e.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target as HTMLElement).isContentEditable) return;

      if (e.code === 'Space') {
        e.preventDefault();
        if (audioEngine.state.isPlaying) {
          audioEngine.stopPlayback();
        } else {
          await audioEngine.ensureAudio();
          audioEngine.startPlayback();
        }
      } else if (e.code === 'KeyR' && !e.ctrlKey && !e.metaKey) {
        if (audioEngine.isRecording) {
          const blob = await audioEngine.stopRecording();
          if (blob) setRecordingBlob(blob);
        } else {
          await audioEngine.startRecording();
        }
      } else if (e.code === 'KeyM' && !e.ctrlKey && !e.metaKey) {
        await toggleMic();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [toggleMic, latencyGuide]);

  return (
    <div className="w-screen h-[100dvh] bg-[#1a1a1a] text-white overflow-hidden flex flex-col">
      {/* Top Bar */}
      <div className="h-14 border-b border-white/10 flex items-center bg-white/5 backdrop-blur-sm z-10 overflow-hidden">

        {/* Left: scrollable file management buttons */}
        <div className="flex-1 flex items-center gap-2 overflow-x-auto no-scrollbar pl-2 min-w-0">
          <h1 className="font-bold text-sm md:text-base tracking-tight bg-gradient-to-r from-blue-400 to-indigo-400 bg-clip-text text-transparent shrink-0">
            Ontei
          </h1>

          <div id="top-bar-import-controls" className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => setShowPresets(true)}
              className="h-11 w-12 md:w-14 rounded-lg bg-pink-500/20 text-pink-300 text-[9px] md:text-[10px] hover:bg-pink-500/30 transition-all border border-pink-500/30 flex flex-col items-center justify-center gap-0.5 leading-none p-1"
              title="曲リスト"
            >
              <BookOpen className="w-5 h-5" /> <span>曲リスト</span>
            </button>

            {!simple && <button
              onClick={() => setShowImportExport(true)}
              className="h-11 w-12 md:w-14 rounded-lg bg-blue-500/20 text-blue-300 text-[9px] md:text-[10px] hover:bg-blue-500/30 transition-all border border-blue-500/30 flex flex-col items-center justify-center gap-0.5 leading-none p-1"
              title="インポート・エクスポート"
            >
              <ArrowLeftRight className="w-5 h-5" /> <span>入出力</span>
            </button>}

            {!simple && <button
              onClick={() => setShowSaveModal(true)}
              className="h-11 w-12 md:w-14 rounded-lg bg-green-500/20 text-green-300 text-[9px] md:text-[10px] hover:bg-green-500/30 transition-all border border-green-500/30 flex flex-col items-center justify-center gap-0.5 leading-none p-1"
              title="曲リストに保存"
            >
              <Save className="w-5 h-5" /> <span>保存</span>
            </button>}

            {/* Track Selector — shown when MIDI with multiple playable tracks is loaded */}
            {!simple && (state.midiAvailableTracks ?? []).filter(t => t.noteCount > 0).length > 1 && (
              <button
                onClick={() => setShowTrackSelector(true)}
                className="h-11 w-12 md:w-14 rounded-lg bg-emerald-500/20 text-emerald-300 text-[9px] md:text-[10px] hover:bg-emerald-500/30 transition-all border border-emerald-500/30 flex flex-col items-center justify-center gap-0.5 leading-none p-1"
                title={`トラック変更: ${(state.midiAvailableTracks ?? []).find(t => t.id === state.selectedMidiTrackId)?.name || `Track ${(state.selectedMidiTrackId ?? 0) + 1}`}`}
              >
                <ListMusic className="w-5 h-5" /> <span>トラック</span>
              </button>
            )}

            <button
              onClick={() => hasResult && setShowResult(true)}
              disabled={!hasResult}
              className={`h-11 w-12 md:w-14 rounded-lg text-[9px] md:text-[10px] transition-all border flex flex-col items-center justify-center gap-0.5 leading-none p-1 ${hasResult
                ? "bg-yellow-500/20 text-yellow-300 border-yellow-500/30 hover:bg-yellow-500/30 cursor-pointer"
                : "bg-gray-800/50 text-gray-500 border-gray-700/50 cursor-not-allowed opacity-70"
                }`}
              title={hasResult ? "結果を見る" : "まだ結果がありません"}
            >
              <Trophy className={`w-5 h-5 ${hasResult ? 'text-yellow-300' : 'text-gray-500'}`} />
              <span>結果</span>
            </button>
          </div>
        </div>

        {/* Right: always-visible controls */}
        <div className="flex items-center gap-1.5 shrink-0 px-2 border-l border-white/10">
          {/* Mic Button + Device Selector */}
          <div className="relative">
            <div className="flex items-center">
              <button
                onClick={toggleMic}
                className={cn(
                  "h-11 rounded-l-lg text-[9px] transition-all border-y border-l flex flex-col items-center justify-center gap-0.5 leading-none px-2",
                  isMicOn
                    ? "bg-red-500 text-white border-red-500 shadow-lg shadow-red-500/30 animate-pulse"
                    : "bg-white/5 border-white/10 text-white/70 hover:bg-white/10 hover:text-white"
                )}
                title={isMicOn ? `マイクOFF (M)${audioEngine.micStream?.getAudioTracks()[0]?.label ? ` — ${audioEngine.micStream.getAudioTracks()[0].label}` : ''}` : "マイクON (M)"}
              >
                <Mic className="w-5 h-5" />
                <span>{isMicOn ? 'ON' : 'MIC'}</span>
              </button>
              <button
                ref={micChevronRef}
                onClick={openMicSelector}
                className={cn(
                  "h-11 w-5 rounded-r-lg border transition-all flex items-center justify-center",
                  isMicOn
                    ? "bg-red-600 text-white border-red-500"
                    : "bg-white/5 border-white/10 text-white/40 hover:text-white hover:bg-white/10"
                )}
                title="マイクデバイスを選択"
              >
                <ChevronDown className="w-3 h-3" />
              </button>
            </div>

            {/* Mic device dropdown is rendered at app root level to escape overflow-hidden */}
          </div>

          {/* BPM - hidden on mobile */}
          <div className="hidden md:flex items-center gap-2 bg-black/20 rounded-full px-3 py-1 border border-white/10">
            <span className="text-xs text-white/60 font-medium">BPM: {state.bpm}</span>
          </div>


          {/* Reset Button */}
          {!simple && <button
            onClick={() => setShowReset(true)}
            className="h-8 w-8 rounded-full bg-red-500/10 text-red-400 hover:bg-red-500/20 transition-all border border-red-500/20 flex items-center justify-center"
            title="リセット"
          >
            <Trash2 className="w-4 h-4" />
          </button>}
        </div>
      </div>

      {/* Main Area */}
      <div className="flex-1 relative min-h-0">
        <CanvasView />
        <InAppBrowserNotice />

        {/* Real-time Pitch Indicator */}
        <PitchIndicator />

        {/* Overlays */}
        {showSettings && <SettingsPanel onClose={() => setShowSettings(false)} onMeasureLatency={() => setLatencyGuide('manual')} />}
        {showPractice && <PracticeControlPanel audioEngine={engine} isPracticing={state.isPracticing} onClose={() => {
          engine.stopPractice();
          setShowPractice(false);
        }} />}
        {showReset && (
          <ResetConfirmModal
            open={showReset}
            onClose={() => setShowReset(false)}
            onResetAll={() => engine.resetSession('all')}
            onResetPitchOnly={() => engine.resetSession('pitchOnly')}
          />
        )}
        {showScalePractice && <ScalePracticeModal audioEngine={engine} onClose={() => setShowScalePractice(false)} />}

        <PresetSongModal open={showPresets} onClose={() => setShowPresets(false)} />
        <SaveSongModal open={showSaveModal} onClose={() => setShowSaveModal(false)} />
        <MidiTrackSelector
          open={showTrackSelector}
          tracks={state.midiAvailableTracks ?? []}
          selectedId={state.selectedMidiTrackId}
          onSelect={(trackId) => {
            audioEngine.importMidiTrack(trackId);
            audioEngine.startPractice({ mode: 'Midi' });
            setShowTrackSelector(false);
          }}
          onCancel={() => setShowTrackSelector(false)}
        />
        <ImportExportModal open={showImportExport} onClose={() => setShowImportExport(false)} />
        {recordingBlob && (
          <RecordingPlayer
            audioBlob={recordingBlob}
            onClose={() => setRecordingBlob(null)}
          />
        )}

        {showResult && state.scoreResult && (
          <ScoreResultModal
            result={state.scoreResult}
            onClose={() => { toast.clear(); setShowResult(false); }}
          />
        )}

        {/* Loading Overlay */}
        {state.loadingProgress !== null && (
          <div className="absolute inset-0 z-[200] bg-black/80 backdrop-blur-md flex flex-col items-center justify-center gap-4 animate-in fade-in duration-300">
            <div className="w-16 h-16 border-4 border-white/20 border-t-blue-500 rounded-full animate-spin" />
            <div className="text-xl font-bold bg-gradient-to-r from-blue-400 to-cyan-400 bg-clip-text text-transparent">
              Analyzing Audio...
            </div>
            <div className="text-white/60 font-mono text-sm">
              {Math.round(state.loadingProgress)}%
            </div>
            <div className="w-64 h-1.5 bg-white/10 rounded-full overflow-hidden">
              <div
                className="h-full bg-blue-500 transition-all duration-100 ease-out"
                style={{ width: `${state.loadingProgress}%` }}
              />
            </div>
          </div>
        )}

        <Controls
          onOpenSettings={() => setShowSettings(true)}
          onOpenPractice={() => {
            if (showPractice || state.isPracticing) {
              engine.stopPractice();
              setShowPractice(false);
            } else {
              setShowPractice(true);
            }
          }}
          onRecordingComplete={(blob) => setRecordingBlob(blob)}
          onOpenScalePractice={() => setShowScalePractice(true)}
        />
      </div>

      {/* Modals */}
      {showResume && (
        <ResumeModal
          onResume={() => {
            audioEngine.initFromStorage();
            setShowResume(false);
          }}
          onNew={() => {
            storage.saveMidi(new ArrayBuffer(0)).catch(() => {});
            setShowResume(false);
          }}
        />
      )}
      {showWelcome && <WelcomeModal onClose={handleWelcomeClose} />}
      {showMicPermission && (
        <MicPermissionModal
          onConfirm={handleMicPermissionConfirm}
          onCancel={handleMicPermissionCancel}
        />
      )}
      {latencyGuide && <LatencyGuideModal onClose={closeLatencyGuide} />}
      {/* Toast Notifications */}
      <ToastContainer hidden={showResult && !!state.scoreResult} />

      {/* Mic device dropdown — fixed position to escape overflow-hidden top bar */}
      {showMicSelector && micDropdownPos && (
        <>
          <div
            className="fixed inset-0 z-[9998]"
            onClick={() => setShowMicSelector(false)}
          />
          <div
            style={{ position: 'fixed', top: micDropdownPos.top, right: micDropdownPos.right, zIndex: 9999 }}
            className="bg-zinc-900 border border-white/15 rounded-xl shadow-2xl min-w-[220px] max-w-[300px] overflow-hidden animate-in fade-in zoom-in-95 duration-150"
          >
            <div className="px-3 py-2 border-b border-white/10 text-[10px] text-white/40 font-medium">マイクデバイス</div>
            {micDevices.length === 0 ? (
              <div className="px-3 py-3 text-xs text-white/40">デバイスが見つかりません</div>
            ) : (
              micDevices.map(d => {
                const label = d.label || `マイク (${d.deviceId.slice(0, 6)}…)`;
                const isActive = isMicOn && audioEngine.micStream?.getAudioTracks()[0]?.label === d.label;
                return (
                  <button
                    key={d.deviceId}
                    onClick={async () => {
                      setShowMicSelector(false);
                      await audioEngine.initMic(d.deviceId);
                    }}
                    className={cn(
                      "w-full text-left px-3 py-2.5 text-xs flex items-center gap-2 transition-colors",
                      isActive
                        ? "bg-red-500/20 text-red-300"
                        : "text-white/70 hover:bg-white/10 hover:text-white"
                    )}
                  >
                    <Check className={cn("w-3.5 h-3.5 shrink-0", isActive ? "opacity-100 text-red-400" : "opacity-0")} />
                    <span className="truncate">{label}</span>
                  </button>
                );
              })
            )}
          </div>
        </>
      )}
    </div>
  )
}

export default App
