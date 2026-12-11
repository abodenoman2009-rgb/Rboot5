import type { SpeechRate, VoiceType } from "../types";
import { cleanSpeechText } from "./voiceLogic";

function decodeBase64ToBytes(base64: string): Uint8Array {
  const binary = window.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Pitch-preserving Hann-windowed Overlap-Add (OLA) time-scaler for mono PCM.
 * Keeps the speaker's natural vocal pitch unchanged when speechRate != 1.0.
 */
export function timeScaleFloat32Pcm(
  input: Float32Array,
  rate: number
): Float32Array {
  if (Math.abs(rate - 1) < 0.02 || input.length < 1024) {
    return input;
  }

  const winSize = 1024;
  const synHop = 512;
  const anaHop = Math.max(128, Math.round(synHop * rate));
  const estimatedOutLen = Math.max(
    winSize,
    Math.ceil(input.length / rate) + winSize
  );
  const output = new Float32Array(estimatedOutLen);
  const norm = new Float32Array(estimatedOutLen);

  const hann = new Float32Array(winSize);
  for (let i = 0; i < winSize; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (winSize - 1)));
  }

  let inPos = 0;
  let outPos = 0;
  while (
    inPos + synHop <= input.length &&
    outPos + winSize <= output.length
  ) {
    for (let i = 0; i < winSize; i++) {
      const sample = inPos + i < input.length ? input[inPos + i] : 0;
      const w = hann[i];
      output[outPos + i] += sample * w;
      norm[outPos + i] += w;
    }
    inPos += anaHop;
    outPos += synHop;
  }

  const finalLen = Math.max(
    1,
    Math.min(output.length, Math.round(input.length / rate))
  );
  const result = new Float32Array(finalLen);
  for (let i = 0; i < finalLen; i++) {
    result[i] = norm[i] > 1e-4 ? output[i] / norm[i] : output[i];
  }
  return result;
}

export interface AudioSessionCallbacks {
  onSpeakingChange: (speaking: boolean, messageId: string | null) => void;
  onAllFinished: () => void;
}

type QueueItem =
  | {
      kind: "pcm";
      turnId: number;
      floatSamples: Float32Array;
      sampleRate: number;
      messageId: string;
    }
  | {
      kind: "clip";
      turnId: number;
      audioBase64: string;
      mimeType: string;
      messageId: string;
      rate: SpeechRate;
    };

export class AudioSessionManager {
  private callbacks: AudioSessionCallbacks;
  private speechRate: SpeechRate = 1;
  private streamTtsFinished = true;
  private activeTurnId = 0;

  private audioCtx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private analyserData: Float32Array<ArrayBuffer> | null = null;
  private pcmNextStartTime = 0;
  private pcmSources = new Set<AudioBufferSourceNode>();
  private unlockedOnce = false;

  private playbackQueue: QueueItem[] = [];
  private isDraining = false;
  private isClipPlaying = false;
  private htmlAudio: HTMLAudioElement | null = null;
  private htmlAudioUrl: string | null = null;
  private clipWatchdogTimer: number | null = null;
  private pcmLeftoverByte: number | null = null;

  private browserQueue: Array<{
    text: string;
    messageId: string;
    voice: VoiceType;
    rate: SpeechRate;
  }> = [];
  private isBrowserSpeaking = false;
  private browserStartedAt = 0;
  private browserWatchdogTimer: number | null = null;
  private browserDelayTimer: number | null = null;
  private lastCancelAt = 0;
  private voices: SpeechSynthesisVoice[] = [];
  private activeMessageId: string | null = null;

  constructor(callbacks: AudioSessionCallbacks) {
    this.callbacks = callbacks;
  }

  public setVoices(voices: SpeechSynthesisVoice[]) {
    this.voices = voices;
  }

  public setRate(rate: SpeechRate) {
    this.speechRate = rate;
    if (this.htmlAudio) {
      this.htmlAudio.playbackRate = rate;
    }
  }

  public beginTurn(turnId: number, expectAudio: boolean = true) {
    this.activeTurnId = turnId;
    this.pcmLeftoverByte = null;
    this.streamTtsFinished = !expectAudio;
    this.syncIdleState();
  }

  public setStreamFinished(finished: boolean, turnId?: number) {
    if (typeof turnId === "number" && turnId !== this.activeTurnId) {
      return;
    }
    this.streamTtsFinished = finished;
    this.syncIdleState();
  }

  public isActive(): boolean {
    return (
      this.isBrowserSpeaking ||
      this.browserQueue.length > 0 ||
      this.isClipPlaying ||
      this.playbackQueue.length > 0 ||
      this.isDraining ||
      this.pcmSources.size > 0
    );
  }

  private ensureAudioGraph(): AudioContext | null {
    if (typeof window === "undefined") return null;
    const Ctx =
      window.AudioContext ||
      (window as Window & { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!Ctx) return null;

    if (!this.audioCtx || this.audioCtx.state === "closed") {
      this.audioCtx = new Ctx();
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.connect(this.audioCtx.destination);
      this.analyserData = new Float32Array(
        new ArrayBuffer(this.analyser.fftSize * 4)
      );
      this.masterGain = this.audioCtx.createGain();
      this.masterGain.gain.value = 1;
      this.masterGain.connect(this.analyser);
      this.pcmNextStartTime = 0;
      this.unlockedOnce = false;
    } else if (!this.masterGain) {
      this.masterGain = this.audioCtx.createGain();
      this.masterGain.gain.value = 1;
      this.masterGain.connect(this.analyser || this.audioCtx.destination);
    }

    if (this.audioCtx.state === "suspended") {
      void this.audioCtx.resume().catch(() => {});
    }

    return this.audioCtx;
  }

  public unlockAudio() {
    if (typeof window === "undefined") return;
    try {
      const ctx = this.ensureAudioGraph();
      if (ctx && !this.unlockedOnce) {
        const silentBuf = ctx.createBuffer(1, 1, ctx.sampleRate || 24000);
        const src = ctx.createBufferSource();
        src.buffer = silentBuf;
        src.connect(ctx.destination);
        src.start(0);
        this.unlockedOnce = true;
      }
      if ("speechSynthesis" in window && this.voices.length === 0) {
        this.voices = window.speechSynthesis.getVoices();
      }
    } catch {
      // AudioContext unavailable in restricted headless environment
    }
  }

  public getOutputAmplitude(): number {
    if (!this.isActive()) return 0;

    if (this.analyser && this.analyserData && this.pcmSources.size > 0) {
      this.analyser.getFloatTimeDomainData(this.analyserData);
      let sumSq = 0;
      for (let i = 0; i < this.analyserData.length; i++) {
        const s = this.analyserData[i];
        sumSq += s * s;
      }
      const rms = Math.sqrt(sumSq / this.analyserData.length);
      return Math.min(1, rms * 4.4);
    }

    if (this.isBrowserSpeaking || this.isClipPlaying) {
      const t = performance.now() * 0.014;
      const pulse = 0.45 + 0.35 * Math.sin(t) + 0.2 * Math.sin(t * 2.3);
      return Math.max(0.12, Math.min(1, pulse));
    }

    return 0;
  }

  private syncIdleState() {
    if (!this.isActive() && this.streamTtsFinished) {
      this.activeMessageId = null;
      this.callbacks.onSpeakingChange(false, null);
      this.callbacks.onAllFinished();
    }
  }

  private revokeHtmlAudioUrl() {
    if (this.htmlAudioUrl) {
      try {
        URL.revokeObjectURL(this.htmlAudioUrl);
      } catch {
        // Ignore revoke errors
      }
      this.htmlAudioUrl = null;
    }
  }

  public stop() {
    this.activeTurnId += 1;
    this.streamTtsFinished = true;
    this.playbackQueue = [];
    this.isDraining = false;
    this.pcmLeftoverByte = null;
    this.browserQueue = [];
    this.isBrowserSpeaking = false;
    this.isClipPlaying = false;
    this.activeMessageId = null;

    if (this.browserWatchdogTimer !== null) {
      window.clearTimeout(this.browserWatchdogTimer);
      this.browserWatchdogTimer = null;
    }
    if (this.browserDelayTimer !== null) {
      window.clearTimeout(this.browserDelayTimer);
      this.browserDelayTimer = null;
    }
    if (this.clipWatchdogTimer !== null) {
      window.clearTimeout(this.clipWatchdogTimer);
      this.clipWatchdogTimer = null;
    }

    if (this.htmlAudio) {
      this.htmlAudio.onended = null;
      this.htmlAudio.onerror = null;
      this.htmlAudio.pause();
      this.htmlAudio.src = "";
      this.htmlAudio = null;
    }
    this.revokeHtmlAudioUrl();

    // Smooth gain fade-out prevents speaker click/pop on interruption
    if (this.masterGain && this.audioCtx && this.audioCtx.state !== "closed") {
      const oldGain = this.masterGain;
      const now = this.audioCtx.currentTime;
      try {
        oldGain.gain.cancelScheduledValues(now);
        oldGain.gain.setValueAtTime(oldGain.gain.value, now);
        oldGain.gain.linearRampToValueAtTime(0, now + 0.012);
      } catch {
        // Ignore ramp error
      }
      this.masterGain = this.audioCtx.createGain();
      this.masterGain.gain.value = 1;
      this.masterGain.connect(this.analyser || this.audioCtx.destination);
      window.setTimeout(() => {
        try {
          oldGain.disconnect();
        } catch {
          // Ignore disconnect error
        }
      }, 25);
    }

    this.pcmSources.forEach((src) => {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {
        // Ignore already stopped sources
      }
    });
    this.pcmSources.clear();
    this.pcmNextStartTime = 0;

    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      if (window.speechSynthesis.speaking || window.speechSynthesis.pending) {
        window.speechSynthesis.cancel();
        this.lastCancelAt = Date.now();
      }
    }

    this.callbacks.onSpeakingChange(false, null);
  }

  public dispose() {
    this.stop();
    if (this.audioCtx && this.audioCtx.state !== "closed") {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
      this.masterGain = null;
      this.analyser = null;
      this.analyserData = null;
    }
  }

  public schedulePcmChunk(
    base64Pcm: string,
    sampleRate: number,
    messageId: string,
    turnId: number = this.activeTurnId
  ) {
    if (turnId !== this.activeTurnId) return;
    try {
      const rawBytes = decodeBase64ToBytes(base64Pcm);
      if (rawBytes.byteLength === 0) return;

      let bytes: Uint8Array;
      if (this.pcmLeftoverByte !== null) {
        bytes = new Uint8Array(rawBytes.byteLength + 1);
        bytes[0] = this.pcmLeftoverByte;
        bytes.set(rawBytes, 1);
        this.pcmLeftoverByte = null;
      } else {
        bytes = rawBytes;
      }

      if (bytes.byteLength % 2 === 1) {
        this.pcmLeftoverByte = bytes[bytes.byteLength - 1];
        bytes = bytes.subarray(0, bytes.byteLength - 1);
      }

      const sampleCount = bytes.byteLength / 2;
      if (sampleCount <= 0) return;

      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const floatSamples = new Float32Array(sampleCount);
      for (let i = 0; i < sampleCount; i++) {
        floatSamples[i] = view.getInt16(i * 2, true) / 32768;
      }

      const scaledSamples =
        Math.abs(this.speechRate - 1) < 0.02
          ? floatSamples
          : timeScaleFloat32Pcm(floatSamples, this.speechRate);

      this.playbackQueue.push({
        kind: "pcm",
        turnId,
        floatSamples: scaledSamples,
        sampleRate,
        messageId,
      });
      void this.drainPlaybackQueue();
    } catch {
      this.syncIdleState();
    }
  }

  public enqueueWav(
    audioBase64: string,
    messageId: string,
    rate: SpeechRate = this.speechRate,
    turnId: number = this.activeTurnId
  ) {
    this.enqueueAudioClip(audioBase64, "audio/wav", messageId, rate, turnId);
  }

  public enqueueAudioClip(
    audioBase64: string,
    mimeType: string,
    messageId: string,
    rate: SpeechRate = this.speechRate,
    turnId: number = this.activeTurnId
  ) {
    if (turnId !== this.activeTurnId) return;
    this.playbackQueue.push({
      kind: "clip",
      turnId,
      audioBase64,
      mimeType: mimeType || "audio/wav",
      messageId,
      rate,
    });
    void this.drainPlaybackQueue();
  }

  private async drainPlaybackQueue() {
    if (this.isDraining || this.isClipPlaying) return;
    this.isDraining = true;

    try {
      while (this.playbackQueue.length > 0 && !this.isClipPlaying) {
        const nextItem = this.playbackQueue.shift();
        if (!nextItem || nextItem.turnId !== this.activeTurnId) continue;

        const ctx = this.ensureAudioGraph();
        if (ctx && ctx.state === "suspended") {
          await ctx.resume().catch(() => {});
        }
        if (nextItem.turnId !== this.activeTurnId) continue;

        if (nextItem.kind === "pcm") {
          if (!ctx || ctx.state === "closed") continue;
          const buffer = ctx.createBuffer(
            1,
            nextItem.floatSamples.length,
            nextItem.sampleRate
          );
          buffer.copyToChannel(
            new Float32Array(nextItem.floatSamples),
            0
          );

          const source = ctx.createBufferSource();
          source.buffer = buffer;
          source.playbackRate.value = 1;
          source.connect(
            this.masterGain || this.analyser || ctx.destination
          );

          // Use small lookahead only on first buffer when nothing is playing yet
          const leadIn = this.pcmSources.size === 0 ? 0.035 : 0;
          const startAt = Math.max(
            ctx.currentTime + leadIn,
            this.pcmNextStartTime
          );
          this.pcmNextStartTime = startAt + buffer.duration;

          this.pcmSources.add(source);
          this.activeMessageId = nextItem.messageId;
          this.callbacks.onSpeakingChange(true, nextItem.messageId);

          source.onended = () => {
            this.pcmSources.delete(source);
            try {
              source.disconnect();
            } catch {
              // Ignore disconnect error
            }
            this.syncIdleState();
            if (this.playbackQueue.length > 0 && !this.isDraining) {
              void this.drainPlaybackQueue();
            }
          };

          source.start(startAt);
          continue;
        }

        // Clip item (WAV/MP3): decode onto the same WebAudio timeline so it stays gapless and ordered
        if (ctx && ctx.state !== "closed") {
          try {
            const bytes = decodeBase64ToBytes(nextItem.audioBase64);
            const ab = new ArrayBuffer(bytes.byteLength);
            new Uint8Array(ab).set(bytes);
            const decoded = await ctx.decodeAudioData(ab);
            if (nextItem.turnId !== this.activeTurnId) continue;

            const monoSamples = decoded.getChannelData(0);
            const finalSamples =
              Math.abs(nextItem.rate - 1) < 0.02
                ? monoSamples
                : timeScaleFloat32Pcm(monoSamples, nextItem.rate);
            const finalBuf = ctx.createBuffer(
              1,
              finalSamples.length,
              decoded.sampleRate
            );
            finalBuf.copyToChannel(new Float32Array(finalSamples), 0);

            const source = ctx.createBufferSource();
            source.buffer = finalBuf;
            source.playbackRate.value = 1;
            source.connect(
              this.masterGain || this.analyser || ctx.destination
            );

            const leadIn = this.pcmSources.size === 0 ? 0.02 : 0;
            const startAt = Math.max(
              ctx.currentTime + leadIn,
              this.pcmNextStartTime
            );
            this.pcmNextStartTime = startAt + finalBuf.duration;

            this.pcmSources.add(source);
            this.activeMessageId = nextItem.messageId;
            this.callbacks.onSpeakingChange(true, nextItem.messageId);

            source.onended = () => {
              this.pcmSources.delete(source);
              try {
                source.disconnect();
              } catch {
                // Ignore disconnect error
              }
              this.syncIdleState();
              if (this.playbackQueue.length > 0 && !this.isDraining) {
                void this.drainPlaybackQueue();
              }
            };

            source.start(startAt);
            continue;
          } catch {
            // Fall through to Blob HTMLAudioElement fallback below
          }
        }

        // Wait until any scheduled WebAudio buffers finish before HTMLAudioElement plays
        if (this.pcmSources.size > 0 && ctx) {
          const waitMs = Math.max(
            0,
            Math.ceil((this.pcmNextStartTime - ctx.currentTime) * 1000) + 20
          );
          if (waitMs > 0) {
            await new Promise((r) => setTimeout(r, Math.min(waitMs, 8000)));
          }
        }
        if (nextItem.turnId !== this.activeTurnId) continue;

        this.playClipViaHtmlAudio(nextItem);
        break;
      }
    } finally {
      this.isDraining = false;
      this.syncIdleState();
    }
  }

  private playClipViaHtmlAudio(item: {
    turnId: number;
    audioBase64: string;
    mimeType: string;
    messageId: string;
    rate: SpeechRate;
  }) {
    if (item.turnId !== this.activeTurnId) {
      this.syncIdleState();
      return;
    }

    this.isClipPlaying = true;
    this.activeMessageId = item.messageId;
    this.callbacks.onSpeakingChange(true, item.messageId);

    this.revokeHtmlAudioUrl();
    const bytes = decodeBase64ToBytes(item.audioBase64);
    const blob = new Blob([bytes.buffer as ArrayBuffer], {
      type: item.mimeType || "audio/wav",
    });
    const url = URL.createObjectURL(blob);
    this.htmlAudioUrl = url;

    const audio = new Audio(url);
    audio.playbackRate = item.rate;
    const pitchAudio = audio as HTMLAudioElement & {
      preservesPitch?: boolean;
      webkitPreservesPitch?: boolean;
      mozPreservesPitch?: boolean;
    };
    pitchAudio.preservesPitch = true;
    pitchAudio.webkitPreservesPitch = true;
    pitchAudio.mozPreservesPitch = true;
    this.htmlAudio = audio;

    const finishClip = () => {
      if (this.clipWatchdogTimer !== null) {
        window.clearTimeout(this.clipWatchdogTimer);
        this.clipWatchdogTimer = null;
      }
      if (this.htmlAudio === audio) {
        audio.onended = null;
        audio.onerror = null;
        this.htmlAudio = null;
      }
      this.revokeHtmlAudioUrl();
      if (!this.isClipPlaying) return;
      this.isClipPlaying = false;
      if (this.playbackQueue.length > 0) {
        void this.drainPlaybackQueue();
      } else {
        this.syncIdleState();
      }
    };

    audio.onended = finishClip;
    audio.onerror = finishClip;

    if (this.clipWatchdogTimer !== null) {
      window.clearTimeout(this.clipWatchdogTimer);
    }
    this.clipWatchdogTimer = window.setTimeout(finishClip, 30000);

    void audio.play().catch(finishClip);
  }

  public enqueueBrowserSpeech(
    text: string,
    messageId: string,
    voice: VoiceType,
    rate: SpeechRate = this.speechRate
  ) {
    this.browserQueue.push({ text, messageId, voice, rate });
    this.pumpBrowserQueue();
  }

  private pickArabicVoice(voiceType: VoiceType): SpeechSynthesisVoice | undefined {
    const voices =
      this.voices.length > 0
        ? this.voices
        : window.speechSynthesis.getVoices();
    const arVoices = voices.filter((v) =>
      v.lang.toLowerCase().startsWith("ar")
    );
    if (arVoices.length === 0) return undefined;

    if (voiceType === "female") {
      return (
        arVoices.find((v) =>
          /(laila|mariam|salma|fatima|zaynab|zariyah|female|woman|google)/i.test(
            v.name
          )
        ) || arVoices[0]
      );
    }
    return (
      arVoices.find((v) =>
        /(tarik|maged|hamza|naayf|omar|hamed|male|man|google)/i.test(v.name)
      ) || arVoices[0]
    );
  }

  private pumpBrowserQueue() {
    if (
      this.isBrowserSpeaking ||
      this.isClipPlaying ||
      this.pcmSources.size > 0 ||
      this.playbackQueue.length > 0 ||
      this.browserQueue.length === 0 ||
      typeof window === "undefined" ||
      !("speechSynthesis" in window)
    ) {
      this.syncIdleState();
      return;
    }

    const nextItem = this.browserQueue.shift();
    if (!nextItem) {
      this.syncIdleState();
      return;
    }

    const cleaned = cleanSpeechText(nextItem.text);
    if (!cleaned) {
      this.pumpBrowserQueue();
      return;
    }

    this.isBrowserSpeaking = true;
    this.browserStartedAt = Date.now();
    this.activeMessageId = nextItem.messageId;
    this.callbacks.onSpeakingChange(true, nextItem.messageId);

    const utterance = new SpeechSynthesisUtterance(cleaned);
    utterance.lang = "ar-SA";
    utterance.rate = nextItem.rate;
    utterance.pitch = nextItem.voice === "female" ? 1.1 : 0.94;

    const chosenVoice = this.pickArabicVoice(nextItem.voice);
    if (chosenVoice) {
      utterance.voice = chosenVoice;
    }

    const finishCurrent = () => {
      if (this.browserWatchdogTimer !== null) {
        window.clearTimeout(this.browserWatchdogTimer);
        this.browserWatchdogTimer = null;
      }
      if (!this.isBrowserSpeaking) return;
      this.isBrowserSpeaking = false;
      this.pumpBrowserQueue();
    };

    utterance.onend = finishCurrent;
    utterance.onerror = finishCurrent;

    const estimatedMs = Math.max(4000, Math.min(25000, cleaned.length * 115));
    if (this.browserWatchdogTimer !== null) {
      window.clearTimeout(this.browserWatchdogTimer);
    }
    this.browserWatchdogTimer = window.setTimeout(() => {
      if (
        this.isBrowserSpeaking &&
        Date.now() - this.browserStartedAt >= estimatedMs - 50
      ) {
        window.speechSynthesis.cancel();
        this.lastCancelAt = Date.now();
        finishCurrent();
      }
    }, estimatedMs);

    const speakNow = () => {
      if (!this.isBrowserSpeaking || this.activeMessageId !== nextItem.messageId) {
        return;
      }
      try {
        window.speechSynthesis.resume();
      } catch {
        // Ignore resume error
      }
      window.speechSynthesis.speak(utterance);
    };

    const sinceCancel = Date.now() - this.lastCancelAt;
    if (sinceCancel < 80) {
      this.browserDelayTimer = window.setTimeout(() => {
        this.browserDelayTimer = null;
        speakNow();
      }, 80 - sinceCancel);
    } else {
      speakNow();
    }
  }
}
