/**
 * Comprehensive Voice-to-Voice Manager
 * - Continuous Web Audio stream with echo cancellation
 * - Real-time Voice Activity Detection (VAD) for:
 *    1) Natural voice interruption (Barge-In) while AI is speaking
 *    2) Automatic silence detection after user speaks (triggers reply even if Web Speech API fails)
 * - Dual transcription: Web Speech API for instant interim text + MediaRecorder fallback via /api/transcribe
 * - Microphone level feedback for live UI visualizer
 */

export interface VoiceManagerCallbacks {
  onInterrupted: () => void;
  onLiveTranscript: (text: string) => void;
  onUtteranceComplete: (text: string) => void;
  onMicLevel: (level: number) => void;
  onError: (err: string) => void;
  onStateChange: (state: 'idle' | 'listening' | 'transcribing' | 'speaking') => void;
}

class GaspiracyVoiceManager {
  private mediaStream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private micData: Uint8Array | null = null;
  private animFrameId: number | null = null;

  private recognition: any = null;
  private mediaRecorder: MediaRecorder | null = null;
  private recordedChunks: Blob[] = [];

  private isEnabled: boolean = false;
  private isMuted: boolean = false;
  private isSpeakingAI: boolean = false;
  private isListening: boolean = false;
  private aiSpeechStartedAt: number = 0;

  // VAD state
  private hasSpokenInThisTurn: boolean = false;
  private speechFramesCount: number = 0;
  private silenceFramesCount: number = 0;
  private isProcessingUtterance: boolean = false;

  private currentTranscript: string = '';
  // Transcript accumulation across recognition segments/restarts.
  // Android Chrome delivers interim-only results and restarts recognition
  // often; taking only the latest segment loses the start of the turn.
  private baseTranscript: string = '';
  private finalTranscript: string = '';
  // Fallback auto-send: if the transcript stops changing, the turn is
  // over even if the VAD level never drops below its threshold (ambient
  // noise / speaker echo can hold it up indefinitely, which left the
  // live transcript on screen with no reply until Send was clicked).
  private transcriptSilenceTimer: ReturnType<typeof setTimeout> | null = null;
  private silenceStartedAt: number = 0;
  private callbacks: VoiceManagerCallbacks | null = null;

  // VAD speech threshold, calibrated against room noise at mic init
  // (see calibrateNoiseFloor). 0.07 is the floor/default.
  private speechThreshold: number = 0.07;
  private noiseCalibrationUntil: number = 0;
  private noiseSamples: number[] = [];
  private noiseCalibrated: boolean = false;
  private lastVadLogAt: number = 0;

  // On-screen debug log (ChatArea "Debug" toggle): timestamped ring
  // buffer Nikker can copy back if auto-send still fails on his phone.
  private debugLines: string[] = [];

  private logDebug(message: string) {
    const now = new Date();
    const ts = now.toTimeString().slice(0, 8) + '.' + String(now.getMilliseconds()).padStart(3, '0');
    this.debugLines.push(`[${ts}] ${message}`);
    if (this.debugLines.length > 600) {
      this.debugLines.splice(0, this.debugLines.length - 600);
    }
  }

  public getDebugLog(): string {
    return this.debugLines.join('\n');
  }

  public clearDebugLog() {
    this.debugLines = [];
    this.logDebug('debug log cleared');
  }

  private guardState(): string {
    return `isEnabled=${this.isEnabled} isListening=${this.isListening} isMuted=${this.isMuted} isSpeakingAI=${this.isSpeakingAI} isProcessingUtterance=${this.isProcessingUtterance} hasSpoken=${this.hasSpokenInThisTurn} transcript="${this.currentTranscript}"`;
  }

  /**
   * Explicitly clear the in-flight utterance guard. Called when an
   * utterance settles (success, API/TTS error) and on user interrupt,
   * so a stuck true can never block VAD + fallback timer indefinitely.
   */
  public resetProcessingUtterance(reason: string) {
    if (this.isProcessingUtterance) {
      this.logDebug(`isProcessingUtterance reset (${reason})`);
    }
    this.isProcessingUtterance = false;
  }

  private clearTranscriptTimer() {
    if (this.transcriptSilenceTimer) {
      clearTimeout(this.transcriptSilenceTimer);
      this.transcriptSilenceTimer = null;
    }
  }

  private armTranscriptTimer(delayMs: number = 2000, isRearm: boolean = false) {
    this.clearTranscriptTimer();
    // Longer than the VAD's 1200ms so VAD still wins in the normal case;
    // this only fires when VAD silence detection is stuck. 2000ms:
    // 2500ms feels sluggish when this path does the work, much lower
    // risks cutting off a thinking pause.
    this.logDebug(`transcript timer armed (${delayMs}ms${isRearm ? ', re-arm' : ''})`);
    this.transcriptSilenceTimer = setTimeout(() => {
      this.transcriptSilenceTimer = null;
      this.logDebug(`transcript timer fired; guards: ${this.guardState()}`);
      const blockers: string[] = [];
      if (!this.isEnabled) blockers.push('isEnabled=false');
      if (!this.isListening) blockers.push('isListening=false');
      if (this.isMuted) blockers.push('isMuted=true');
      if (this.isSpeakingAI) blockers.push('isSpeakingAI=true');
      if (this.isProcessingUtterance) blockers.push('isProcessingUtterance=true');
      if (!this.currentTranscript.trim()) blockers.push('transcript empty');
      if (blockers.length === 0) {
        this.logDebug('transcript timer: sending utterance');
        this.finishUtterance();
      } else if (!isRearm) {
        // Never silently drop the turn: name the blocker, retry once.
        this.logDebug(`transcript timer BLOCKED by ${blockers.join(', ')}; re-arming once for 1000ms`);
        this.armTranscriptTimer(1000, true);
      } else {
        this.logDebug(`transcript timer BLOCKED by ${blockers.join(', ')} after re-arm; turn dropped`);
      }
    }, delayMs);
  }

  public setCallbacks(callbacks: VoiceManagerCallbacks) {
    this.callbacks = callbacks;
  }

  public setAISpeaking(speaking: boolean) {
    this.isSpeakingAI = speaking;
    this.logDebug(`setAISpeaking(${speaking})`);
    if (speaking) {
      this.clearTranscriptTimer();
      this.aiSpeechStartedAt = Date.now();
      this.hasSpokenInThisTurn = false;
      this.speechFramesCount = 0;
      this.silenceFramesCount = 0;
    } else {
      // Anything captured while she was speaking is her own voice
      // echoing back; never let it become the next user turn.
      this.currentTranscript = '';
      this.baseTranscript = '';
      this.finalTranscript = '';
      this.hasSpokenInThisTurn = false;
      this.speechFramesCount = 0;
      this.silenceFramesCount = 0;
      this.silenceStartedAt = 0;
    }
  }

  /**
   * True mute: silences the mic at the track level while keeping the voice
   * session, mic stream, and VAD loop alive. Voice chat stays on; only the
   * microphone input is muted, so background noise cannot be heard or
   * trigger a barge-in. Unmuting resumes listening.
   */
  public setMuted(muted: boolean) {
    if (muted === this.isMuted) return;
    this.isMuted = muted;

    if (this.mediaStream) {
      this.mediaStream.getAudioTracks().forEach((track) => {
        track.enabled = !muted;
      });
    }

    this.clearTranscriptTimer();
    // Reset VAD state so stale speech frames can't fire on unmute
    this.hasSpokenInThisTurn = false;
    this.speechFramesCount = 0;
    this.silenceFramesCount = 0;

    if (muted) {
      this.isListening = false;
      if (this.recognition) {
        try {
          this.recognition.stop();
        } catch (e) {}
      }
      if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
        try {
          this.mediaRecorder.stop();
        } catch (e) {}
      }
    } else if (this.isEnabled && !this.isSpeakingAI) {
      this.startListening();
    }
  }

  public isMicMuted(): boolean {
    return this.isMuted;
  }

  /**
   * Get instantaneous mic volume level (0.0 to 1.0) with vocal sensitivity curve
   */
  public getMicLevel(): number {
    if (!this.isEnabled || this.isMuted || !this.analyser || !this.micData) return 0;
    try {
      this.analyser.getByteFrequencyData(this.micData as any);
      let sum = 0;
      const count = Math.min(this.micData.length, 32);
      for (let i = 0; i < count; i++) {
        sum += this.micData[i];
      }
      const raw = (sum / count) / 128;
      // Vocal boost curve so normal speaking volume creates vibrant pulsations
      return Math.min(Math.pow(raw, 0.7) * 1.5, 1.0);
    } catch {
      return 0;
    }
  }

  /**
   * Request microphone permission and initialize persistent audio analyzer
   */
  public async initMic(): Promise<boolean> {
    try {
      if (!this.mediaStream) {
        this.mediaStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
      }

      if (!this.audioCtx) {
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        this.audioCtx = new AudioCtx();
        const source = this.audioCtx.createMediaStreamSource(this.mediaStream);
        this.analyser = this.audioCtx.createAnalyser();
        this.analyser.fftSize = 256;
        this.analyser.smoothingTimeConstant = 0.3;
        this.micData = new Uint8Array(new ArrayBuffer(this.analyser.frequencyBinCount));
        source.connect(this.analyser);
      }

      if (this.audioCtx.state === 'suspended') {
        await this.audioCtx.resume();
      }

      // Calibrate the VAD threshold against the first ~500ms of room
      // noise: the level averages only the lowest ~32 frequency bins
      // (roughly 0-750Hz), where hum and speaker bleed live, so a fixed
      // 0.07 can sit under the room's noise floor and silence would
      // never register.
      if (!this.noiseCalibrated) {
        this.noiseSamples = [];
        this.noiseCalibrationUntil = Date.now() + 500;
        this.logDebug('noise calibration started (500ms)');
      }
      this.startVADLoop();
      return true;
    } catch (err: any) {
      console.warn('Microphone initialization failed:', err);
      if (this.callbacks) {
        this.callbacks.onError(
          'Microphone permission blocked. Please allow microphone access to talk to GaspiracyAI.'
        );
      }
      return false;
    }
  }

  /**
   * Continuous VAD Loop:
   * Runs at ~60fps checking microphone audio levels.
   */
  private startVADLoop() {
    if (this.animFrameId) cancelAnimationFrame(this.animFrameId);

    const checkLevel = () => {
      // Level first: noise calibration runs even before listening starts.
      let rawLevel = 0;
      if (this.analyser && this.micData) {
        this.analyser.getByteFrequencyData(this.micData as any);
        let sum = 0;
        const count = Math.min(this.micData.length, 32);
        for (let i = 0; i < count; i++) {
          sum += this.micData[i];
        }
        rawLevel = Math.min((sum / count) / 128, 1.0);
      }

      if (!this.noiseCalibrated && this.noiseCalibrationUntil) {
        if (Date.now() < this.noiseCalibrationUntil) {
          this.noiseSamples.push(rawLevel);
        } else {
          this.noiseCalibrated = true;
          if (this.noiseSamples.length >= 5) {
            const sorted = [...this.noiseSamples].sort((a, b) => a - b);
            const median = sorted[Math.floor(sorted.length / 2)];
            // Conservative: never below the old fixed 0.07, never above
            // 0.16 (normal speech clears that easily; the transcript
            // fallback timer rescues anything the VAD misses anyway).
            this.speechThreshold = Math.min(0.16, Math.max(0.07, median * 1.8 + 0.02));
            this.logDebug(
              `noise calibration done: ${this.noiseSamples.length} samples, median=${median.toFixed(3)}, speechThreshold=${this.speechThreshold.toFixed(3)}`
            );
          } else {
            this.logDebug('noise calibration skipped (too few samples); threshold stays 0.070');
          }
        }
      }

      if (!this.isEnabled) {
        this.animFrameId = requestAnimationFrame(checkLevel);
        return;
      }

      // Muted: report silence and skip all speech detection, so background
      // noise can't trigger a barge-in while muted. The loop keeps running
      // so unmuting resumes instantly.
      if (this.isMuted) {
        if (this.callbacks) {
          this.callbacks.onMicLevel(0);
        }
        this.animFrameId = requestAnimationFrame(checkLevel);
        return;
      }

      const currentLevel = rawLevel;

      if (this.callbacks) {
        this.callbacks.onMicLevel(currentLevel);
      }

      // ~4x/sec VAD trace for the debug log
      if (Date.now() - this.lastVadLogAt >= 250) {
        this.lastVadLogAt = Date.now();
        this.logDebug(
          `VAD level=${currentLevel.toFixed(3)} threshold=${this.speechThreshold.toFixed(3)} speakingAI=${this.isSpeakingAI} processing=${this.isProcessingUtterance} hasSpoken=${this.hasSpokenInThisTurn}`
        );
      }

      // Voice Activity Threshold (distinguish voice from ambient noise)
      const SPEECH_THRESHOLD = this.speechThreshold;

      if (this.isSpeakingAI) {
        // AI is talking: check if user starts speaking to interrupt (Barge-In).
        // Hardened against the AI's own voice feeding back through the
        // speakers into the live mic: ignore the first 500ms of AI speech
        // (playback ramp-up is the loudest echo window), and require a
        // louder, longer burst than room noise / speaker echo before
        // treating it as a real interruption.
        const BARGE_IN_THRESHOLD = 0.30;
        const BARGE_IN_FRAMES = 18; // ~300ms at 60fps
        const BARGE_IN_GRACE_MS = 500;
        if (Date.now() - this.aiSpeechStartedAt < BARGE_IN_GRACE_MS) {
          this.speechFramesCount = 0;
        } else if (currentLevel > BARGE_IN_THRESHOLD) {
          this.speechFramesCount++;
          if (this.speechFramesCount >= BARGE_IN_FRAMES) {
            console.log('Interruption detected: user spoke over AI');
            this.speechFramesCount = 0;
            if (this.callbacks) {
              this.callbacks.onInterrupted();
            }
          }
        } else {
          this.speechFramesCount = Math.max(0, this.speechFramesCount - 1);
        }
      } else if (!this.isProcessingUtterance) {
        // AI is NOT talking: user turn
        if (currentLevel > SPEECH_THRESHOLD) {
          this.speechFramesCount++;
          this.silenceFramesCount = 0;
          this.silenceStartedAt = 0;

          // If user speaks for >= 3 frames, flag that speech occurred in this turn
          if (this.speechFramesCount >= 3) {
            this.hasSpokenInThisTurn = true;
          }
        } else {
          this.speechFramesCount = 0;

          // If user previously spoke and now there is silence.
          // Time-based, not frame-count: 72 frames is 1200ms at 60fps
          // but 600ms on a 120Hz phone and 2400ms at 30fps.
          if (this.hasSpokenInThisTurn) {
            if (!this.silenceStartedAt) this.silenceStartedAt = Date.now();
            if (Date.now() - this.silenceStartedAt >= 1200) {
              console.log('VAD: silence detected after user speech. Triggering finishUtterance.');
              this.logDebug(`VAD silence 1200ms reached; guards: ${this.guardState()}`);
              this.silenceStartedAt = 0;
              this.silenceFramesCount = 0;
              this.hasSpokenInThisTurn = false;
              this.finishUtterance();
            }
          }
        }
      }

      this.animFrameId = requestAnimationFrame(checkLevel);
    };

    this.animFrameId = requestAnimationFrame(checkLevel);
  }

  /**
   * Start listening for user speech
   */
  public startListening() {
    // Never start capturing while muted
    if (this.isMuted) return;
    // Idempotent: if the pipeline is already listening, don't tear the
    // recorder down and rebuild it — that churn is what made the mic
    // indicator stop/start on every pause/resume toggle.
    if (this.isListening) return;
    this.isEnabled = true;
    this.isProcessingUtterance = false;
    this.hasSpokenInThisTurn = false;
    this.speechFramesCount = 0;
    this.silenceFramesCount = 0;
    this.currentTranscript = '';
    this.baseTranscript = '';
    this.finalTranscript = '';
    this.silenceStartedAt = 0;
    this.clearTranscriptTimer();
    this.recordedChunks = [];

    // 1. Start MediaRecorder
    if (this.mediaStream) {
      try {
        // Stop any previous recorder first so chunks don't double up
        if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
          try {
            this.mediaRecorder.stop();
          } catch (e) {}
        }

        const mimeType = MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : MediaRecorder.isTypeSupported('audio/mp4')
          ? 'audio/mp4'
          : '';

        const options = mimeType ? { mimeType } : undefined;
        this.mediaRecorder = new MediaRecorder(this.mediaStream, options);
        this.recordedChunks = [];

        this.mediaRecorder.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) {
            this.recordedChunks.push(e.data);
          }
        };

        this.mediaRecorder.start(200);
      } catch (e) {
        console.warn('MediaRecorder start error:', e);
      }
    }

    // 2. Start Web Speech API if supported
    const SpeechRecognitionClass =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;

    if (SpeechRecognitionClass) {
      try {
        if (!this.recognition) {
          const rec = new SpeechRecognitionClass();
          rec.continuous = true;
          rec.interimResults = true;
          rec.lang = 'en-US';

          rec.onresult = (event: any) => {
            // Raw results to the debug log: Android Chrome's continuous
            // behavior is unconfirmed, this shows what it actually sends.
            const rawParts: string[] = [];
            for (let i = 0; i < event.results.length; ++i) {
              rawParts.push(
                `[${i} ${event.results[i].isFinal ? 'final' : 'interim'} "${event.results[i][0].transcript}"]`
              );
            }
            this.logDebug(`rec.onresult ${rawParts.join(' ')}`);

            // Rebuild from every result, not just the newest segment:
            // continuous recognition appends segments, and taking only
            // the latest one drops the beginning of multi-part turns.
            // Cumulative-results guard: Android Chrome can return
            // entries that repeat earlier text with more added
            // ("hello", "hello how", ...); concatenating those would
            // duplicate words, so a result that starts with the
            // previous result's text replaces it instead of appending.
            const segments: { text: string; isFinal: boolean }[] = [];
            for (let i = 0; i < event.results.length; ++i) {
              const text = event.results[i][0].transcript.trim();
              if (!text) continue;
              const prev = segments[segments.length - 1];
              if (prev && text.startsWith(prev.text)) {
                segments[segments.length - 1] = { text, isFinal: event.results[i].isFinal };
              } else {
                segments.push({ text, isFinal: event.results[i].isFinal });
              }
            }
            const final = segments.filter((seg) => seg.isFinal).map((seg) => seg.text).join(' ');
            const interim = segments.filter((seg) => !seg.isFinal).map((seg) => seg.text).join(' ');
            this.finalTranscript = final.trim();

            const spoken = [this.baseTranscript, this.finalTranscript, interim]
              .filter(Boolean)
              .join(' ')
              .replace(/\s+/g, ' ')
              .trim();
            if (spoken && spoken !== this.currentTranscript) {
              this.logDebug(`transcript changed: "${spoken}"`);
              this.currentTranscript = spoken;
              this.hasSpokenInThisTurn = true;
              if (this.callbacks) {
                this.callbacks.onLiveTranscript(spoken);
              }
              // Only a changed transcript postpones the fallback send;
              // repeated identical interim events cannot stall it.
              if (!this.isSpeakingAI && !this.isProcessingUtterance) {
                this.armTranscriptTimer();
              }
            }
          };

          rec.onerror = (e: any) => {
            console.warn('SpeechRecognition error:', e.error);
            this.logDebug(`rec.onerror: ${e.error}`);
          };

          rec.onend = () => {
            // Commit everything heard so far before a restart:
            // currentTranscript already holds base + final + interim,
            // so interim-only text (common on Android) survives the
            // restart instead of being lost.
            this.logDebug(`rec.onend; guards: ${this.guardState()}`);
            this.baseTranscript = this.currentTranscript;
            this.finalTranscript = '';
            // Only auto-restart while actively listening: never while muted
            // (muting stops recognition on purpose) or paused for AI speech.
            if (this.isEnabled && this.isListening && !this.isMuted && !this.isSpeakingAI && !this.isProcessingUtterance) {
              try {
                rec.start();
              } catch (e) {}
            }
          };

          this.recognition = rec;
        }

        try {
          this.recognition.start();
        } catch (e) {}
      } catch (e) {
        console.warn('SpeechRecognition init note:', e);
      }
    }

    this.isListening = true;
    this.logDebug(`startListening; guards: ${this.guardState()}`);

    if (this.callbacks) {
      this.callbacks.onStateChange('listening');
    }
  }

  /**
   * Called when silence is detected after user speaks
   */
  public finishUtterance() {
    this.clearTranscriptTimer();
    this.logDebug(`finishUtterance called; guards: ${this.guardState()}`);
    if (this.isProcessingUtterance) {
      this.logDebug('finishUtterance ignored: already processing');
      return;
    }
    this.isProcessingUtterance = true;
    this.isListening = false;
    this.hasSpokenInThisTurn = false;
    this.silenceStartedAt = 0;

    const transcript = this.currentTranscript.trim();

    // Stop Web Speech API
    if (this.recognition) {
      try {
        this.recognition.stop();
      } catch (e) {}
    }

    // Flush MediaRecorder
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      this.mediaRecorder.onstop = () => {
        this.handleCapturedAudio(transcript);
      };
      try {
        this.mediaRecorder.stop();
      } catch (e) {
        this.handleCapturedAudio(transcript);
      }
    } else {
      this.handleCapturedAudio(transcript);
    }
  }

  private async handleCapturedAudio(transcript: string) {
    // Consume the recorded chunks now: with an idempotent startListening,
    // stale chunks from this turn must not leak into the next turn's audio.
    const chunks = this.recordedChunks;
    this.recordedChunks = [];

      if (transcript) {
      // Primary: Web Speech API transcript captured
      this.logDebug(`onUtteranceComplete: "${transcript}"`);
      this.currentTranscript = '';
      if (this.callbacks) {
        this.callbacks.onUtteranceComplete(transcript);
      }
      return;
    }

    // Secondary: Transcribe recorded audio chunks via /api/transcribe
    if (chunks.length > 0) {
      if (this.callbacks) {
        this.callbacks.onStateChange('transcribing');
      }

      try {
        const audioBlob = new Blob(chunks, {
          type: this.mediaRecorder?.mimeType || 'audio/webm',
        });

        // If audio blob is too tiny (< 500 bytes), it was likely just a click
        if (audioBlob.size < 500) {
          this.isProcessingUtterance = false;
          this.startListening();
          return;
        }

        const reader = new FileReader();
        reader.readAsDataURL(audioBlob);
        reader.onloadend = async () => {
          const base64Data = (reader.result as string)?.split(',')[1];
          if (!base64Data) {
            this.isProcessingUtterance = false;
            this.startListening();
            return;
          }

          try {
            const res = await fetch('/api/transcribe', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                audioBase64: base64Data,
                mimeType: audioBlob.type || 'audio/webm',
              }),
            });

            if (res.ok) {
              const data = await res.json();
              if (data.transcript && data.transcript.trim()) {
                console.log('Server transcription success:', data.transcript);
                if (this.callbacks) {
                  this.callbacks.onUtteranceComplete(data.transcript.trim());
                }
                return;
              }
            }
          } catch (err) {
            console.warn('Server transcribe error:', err);
          }

          // If no speech recognized from audio, resume listening
          this.isProcessingUtterance = false;
          this.startListening();
        };
      } catch (err) {
        console.warn('Audio processing error:', err);
        this.isProcessingUtterance = false;
        this.startListening();
      }
    } else {
      // Nothing captured, resume listening
      this.isProcessingUtterance = false;
      this.startListening();
    }
  }

  /**
   * Pause listening (when GaspiracyAI is speaking or thinking).
   * Deliberately does NOT clear isProcessingUtterance: the guard stays up
   * from submission until listening resumes (startListening clears it),
   * so VAD can't double-submit the same turn during the thinking phase.
   */
  public pauseListening() {
    this.logDebug(`pauseListening; guards: ${this.guardState()}`);
    this.clearTranscriptTimer();
    this.silenceStartedAt = 0;
    this.isListening = false;
    this.hasSpokenInThisTurn = false;
    this.speechFramesCount = 0;
    this.silenceFramesCount = 0;

    if (this.recognition) {
      try {
        this.recognition.stop();
      } catch (e) {}
    }

    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      try {
        this.mediaRecorder.stop();
      } catch (e) {}
    }
  }

  /**
   * Stop voice mode completely
   */
  public stop() {
    this.isEnabled = false;
    this.isMuted = false;
    if (this.mediaStream) {
      this.mediaStream.getAudioTracks().forEach((track) => {
        track.enabled = true;
      });
    }
    this.pauseListening();
    // Full stop resets the in-flight guard (pauseListening no longer does).
    this.isProcessingUtterance = false;
    this.currentTranscript = '';
    if (this.animFrameId) {
      cancelAnimationFrame(this.animFrameId);
      this.animFrameId = null;
    }
  }
}

export const voiceManager = new GaspiracyVoiceManager();
