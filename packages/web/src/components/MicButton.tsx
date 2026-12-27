import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, Mic, MicOff, Square } from 'lucide-react';
import { api } from '../api';
import { recordingToWav } from '../utils/wav';

/** Holding the button (or the shortcut) longer than this means hold-to-talk: release stops. */
const HOLD_MS = 400;
/** Safety stop for a forgotten recording. */
const MAX_RECORDING_MS = 10 * 60_000;
/** Recordings shorter than this are dropped (accidental clicks). */
const MIN_RECORDING_MS = 300;

type Phase = 'idle' | 'starting' | 'recording' | 'transcribing';

/** Browsers only give the microphone to HTTPS pages and localhost. */
export function micUnavailableReason(): string | null {
  if (typeof window === 'undefined') return 'No browser.';
  if (!window.isSecureContext) {
    return 'Voice input needs HTTPS or localhost. Over the phone remote (plain HTTP) the browser blocks the microphone; use the PC, or open AgenticDeck over HTTPS (e.g. Tailscale Serve).';
  }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    return 'This browser cannot record audio.';
  }
  return null;
}

function formatElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

interface Props {
  disabled?: boolean;
  /** Called with the recognised text (never sent automatically) */
  onText: (text: string) => void;
  onError: (message: string) => void;
  /** Opens Settings → Voice when the engine or a model is missing */
  onSetup: () => void;
}

/**
 * Composer mic: click to start/stop, or hold to talk. Ctrl+Shift+M (⌘⇧M) does the same from
 * the keyboard. Shows the recording time and a level meter while listening.
 */
export const MicButton: React.FC<Props> = ({ disabled, onText, onError, onSetup }) => {
  const [phase, setPhase] = useState<Phase>('idle');
  const [elapsed, setElapsed] = useState(0);
  const [level, setLevel] = useState(0);
  const unavailable = micUnavailableReason();

  const phaseRef = useRef<Phase>('idle');
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const startedAtRef = useRef(0);
  const pressAtRef = useRef(0);
  const rafRef = useRef(0);
  const cancelledRef = useRef(false);
  const callbacks = useRef({ onText, onError, onSetup });
  callbacks.current = { onText, onError, onSetup };

  const setPhaseBoth = (p: Phase) => {
    phaseRef.current = p;
    setPhase(p);
  };

  const cleanup = () => {
    cancelAnimationFrame(rafRef.current);
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    void audioCtxRef.current?.close().catch(() => {});
    audioCtxRef.current = null;
    recorderRef.current = null;
    setLevel(0);
  };

  const finish = useCallback(async (blob: Blob, durationMs: number) => {
    if (cancelledRef.current || durationMs < MIN_RECORDING_MS || blob.size === 0) {
      setPhaseBoth('idle');
      return;
    }
    setPhaseBoth('transcribing');
    try {
      const wav = await recordingToWav(blob);
      const result = await api.voiceTranscribe(wav);
      if (result.text) callbacks.current.onText(result.text);
    } catch (err) {
      callbacks.current.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setPhaseBoth('idle');
    }
  }, []);

  const start = useCallback(async () => {
    if (phaseRef.current !== 'idle') return;
    setPhaseBoth('starting');
    cancelledRef.current = false;
    try {
      const status = await api.voiceStatus();
      if (!status.ready) {
        setPhaseBoth('idle');
        callbacks.current.onError(
          status.supported
            ? 'Voice input is not set up yet: install the speech engine and a model in Settings → Voice.'
            : status.unsupportedReason ?? 'Voice input is not available on this computer.'
        );
        if (status.supported) callbacks.current.onSetup();
        return;
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
      streamRef.current = stream;
      const recorder = new MediaRecorder(stream);
      recorderRef.current = recorder;
      chunksRef.current = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };
      recorder.onstop = () => {
        const duration = Date.now() - startedAtRef.current;
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        cleanup();
        void finish(blob, duration);
      };

      // Level meter
      const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new Ctx();
      audioCtxRef.current = ctx;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      ctx.createMediaStreamSource(stream).connect(analyser);
      const data = new Float32Array(analyser.fftSize);
      const tick = () => {
        analyser.getFloatTimeDomainData(data);
        let sum = 0;
        for (const v of data) sum += v * v;
        setLevel(Math.min(1, Math.sqrt(sum / data.length) * 4));
        const ms = Date.now() - startedAtRef.current;
        setElapsed(ms);
        if (ms > MAX_RECORDING_MS && recorder.state === 'recording') recorder.stop();
        rafRef.current = requestAnimationFrame(tick);
      };

      startedAtRef.current = Date.now();
      setElapsed(0);
      recorder.start(250);
      setPhaseBoth('recording');
      rafRef.current = requestAnimationFrame(tick);
    } catch (err) {
      cleanup();
      setPhaseBoth('idle');
      const name = err instanceof DOMException ? err.name : '';
      callbacks.current.onError(
        name === 'NotAllowedError'
          ? 'Microphone access was blocked. Allow it for AgenticDeck and try again.'
          : name === 'NotFoundError'
            ? 'No microphone found.'
            : err instanceof Error
              ? err.message
              : String(err)
      );
    }
  }, [finish]);

  const stop = useCallback(() => {
    const r = recorderRef.current;
    if (r && r.state === 'recording') r.stop();
  }, []);

  // Press: start (or stop when already recording). Release after a long press: stop (hold-to-talk).
  const press = useCallback(() => {
    if (phaseRef.current === 'recording') {
      stop();
      return;
    }
    if (phaseRef.current !== 'idle') return;
    pressAtRef.current = Date.now();
    void start();
  }, [start, stop]);

  const release = useCallback(() => {
    if (!pressAtRef.current) return;
    const held = Date.now() - pressAtRef.current;
    pressAtRef.current = 0;
    if (held < HOLD_MS) return; // a click: keep recording until the next click
    if (phaseRef.current === 'recording') stop();
    else if (phaseRef.current === 'starting') cancelledRef.current = true; // released before it started
  }, [stop]);

  // Keyboard shortcut
  useEffect(() => {
    if (unavailable || disabled) return;
    const isShortcut = (e: KeyboardEvent) => (e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'm';
    const down = (e: KeyboardEvent) => {
      if (!isShortcut(e)) return;
      e.preventDefault();
      if (!e.repeat) press();
    };
    const up = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === 'm' || e.key === 'Shift' || e.key === 'Control' || e.key === 'Meta') release();
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
  }, [press, release, unavailable, disabled]);

  // Stop the microphone if the composer goes away mid-recording
  useEffect(
    () => () => {
      cancelledRef.current = true;
      const r = recorderRef.current;
      if (r && r.state === 'recording') r.stop();
      cleanup();
    },
    []
  );

  // A started recording that was cancelled (released during startup) stops right away
  useEffect(() => {
    if (phase === 'recording' && cancelledRef.current) stop();
  }, [phase, stop]);

  if (unavailable) {
    return (
      <button type="button" id="btn-voice-input" className="btn-icon mic-btn" disabled title={unavailable} aria-label="Voice input unavailable">
        <MicOff size={15} />
      </button>
    );
  }

  const recording = phase === 'recording';
  return (
    <span className={`mic-wrap${recording ? ' recording' : ''}`}>
      <button
        type="button"
        id="btn-voice-input"
        className={`btn-icon mic-btn${recording ? ' active' : ''}`}
        disabled={disabled || phase === 'transcribing'}
        title={
          recording
            ? 'Stop and insert the text (click), or release to stop'
            : phase === 'transcribing'
              ? 'Transcribing…'
              : 'Voice input: click to start/stop, or hold to talk (Ctrl+Shift+M)'
        }
        aria-label={recording ? 'Stop recording' : 'Start voice input'}
        aria-pressed={recording}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault(); // keep the composer's cursor where it is
          press();
        }}
        onPointerUp={release}
        onPointerLeave={release}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (!e.repeat) press();
          }
        }}
        onKeyUp={(e) => {
          if (e.key === 'Enter' || e.key === ' ') release();
        }}
      >
        {phase === 'transcribing' || phase === 'starting' ? (
          <Loader2 size={15} className="spin" />
        ) : recording ? (
          <Square size={13} />
        ) : (
          <Mic size={15} />
        )}
      </button>
      {recording && (
        <span className="mic-status" aria-live="polite">
          <span className="mic-dot" />
          <span className="mic-time">{formatElapsed(elapsed)}</span>
          <span className="mic-meter" aria-hidden>
            <span className="mic-meter-fill" style={{ width: `${Math.round(level * 100)}%` }} />
          </span>
        </span>
      )}
      {phase === 'transcribing' && <span className="mic-status mic-time">Transcribing…</span>}
    </span>
  );
};
