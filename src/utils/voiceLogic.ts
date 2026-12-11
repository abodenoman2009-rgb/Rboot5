export interface SpeechSegmentResult {
  segments: string[];
  remainder: string;
}

export interface SpeechSegmentOptions {
  minSentenceChars?: number;
  minClauseChars?: number;
  maxChars?: number;
}

export interface VadState {
  speaking: boolean;
  speechStartedAt: number;
  lastSpeechAt: number;
}

export interface VadStepOutput {
  state: VadState;
  isSpeaking: boolean;
  shouldCommit: boolean;
  bargeIn: boolean;
}

export function cleanSpeechText(text: string): string {
  return (
    text
      // Strip fenced code blocks completely so code syntax is never read aloud
      .replace(/```[\s\S]*?```/g, " ")
      // Unwrap markdown links [label](url) -> keep readable label
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1")
      // Strip bare URLs
      .replace(/https?:\/\/\S+/g, " ")
      // Strip inline code spans that look like technical identifiers/syntax
      .replace(/`([^`]+)`/g, (_match, inner: string) =>
        /[{}()[\];=<>\\/_]/.test(inner) ? " " : ` ${inner} `
      )
      // Remove markdown/formatting symbols and bullet glyphs
      .replace(/[*_`#>~|•▪◦]/g, " ")
      // Remove standalone code-like symbols
      .replace(/[{}\[\]<>\\]/g, " ")
      // Remove emojis and pictographs
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, " ")
      // Natural Arabic unit pronunciation
      .replace(/(\d+)\s*%/g, "$1 بالمئة")
      .replace(/°\s*[cCم]/g, " درجة مئوية")
      // Collapse repeated punctuation for natural pauses
      .replace(/([.؟!،؛])\1+/g, "$1")
      .replace(/\s+/g, " ")
      .trim()
  );
}

/**
 * Splits a streaming LLM text buffer into natural speakable chunks so TTS
 * starts on the very first sentence rapidly while subsequent segments batch
 * larger semantic clauses for smooth, continuous prosody without API spam.
 */
export function extractReadySpeechSegments(
  rawBuffer: string,
  flush: boolean = false,
  options: SpeechSegmentOptions = {}
): SpeechSegmentResult {
  const minSentenceChars = options.minSentenceChars ?? 10;
  const minClauseChars = options.minClauseChars ?? 36;
  const maxChars = options.maxChars ?? 95;

  // Strip completed fenced code blocks and pause segmentation if an open ``` fence is mid-stream
  let working = rawBuffer.replace(/```[\s\S]*?```/g, " ");
  const openFenceIdx = working.indexOf("```");
  let heldOpenFence = "";
  if (openFenceIdx !== -1 && !flush) {
    heldOpenFence = working.slice(openFenceIdx);
    working = working.slice(0, openFenceIdx);
  } else if (openFenceIdx !== -1 && flush) {
    working = working.slice(0, openFenceIdx);
  }

  working = working.replace(/[*_`#>~]/g, "");
  const segments: string[] = [];

  const sentenceRegex = new RegExp(
    `^(.{${minSentenceChars},}?[.؟!۔\\n]+)(?:\\s+|$)`
  );
  const clauseRegex = new RegExp(
    `^(.{${minClauseChars},}?[،,;؛])(?:\\s+|$)`
  );

  while (working.length > 0) {
    // 1. Strong sentence boundary (. ؟ ! ۔ newline)
    const sentenceMatch = working.match(sentenceRegex);
    if (sentenceMatch) {
      const candidate = cleanSpeechText(sentenceMatch[1]);
      if (candidate.length > 0) {
        segments.push(candidate);
      }
      working = working.slice(sentenceMatch[0].length);
      continue;
    }

    // 2. Natural comma/semicolon pause once chunk meets minimum clause length
    const clauseMatch = working.match(clauseRegex);
    if (clauseMatch) {
      const candidate = cleanSpeechText(clauseMatch[1]);
      if (candidate.length > 0) {
        segments.push(candidate);
      }
      working = working.slice(clauseMatch[0].length);
      continue;
    }

    // 3. Hard cap at maxChars on a word boundary so unpunctuated streams never stall
    if (working.length >= maxChars) {
      const slice = working.slice(0, maxChars);
      const lastSpace = slice.lastIndexOf(" ");
      const minWordBreak = Math.min(40, Math.floor(maxChars * 0.4));
      const splitIdx = lastSpace >= minWordBreak ? lastSpace : maxChars;
      const candidate = cleanSpeechText(working.slice(0, splitIdx));
      if (candidate.length > 0) {
        segments.push(candidate);
      }
      working = working.slice(splitIdx).replace(/^\s+/, "");
      continue;
    }

    break;
  }

  if (flush) {
    const tail = cleanSpeechText(working);
    if (tail.length > 0) {
      segments.push(tail);
    }
    working = "";
  }

  return {
    segments,
    remainder: `${working}${heldOpenFence}`,
  };
}

export function computeRmsEnergy(samples: ArrayLike<number>): number {
  const len = samples.length;
  if (len === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const val = samples[i];
    sumSq += val * val;
  }
  return Math.sqrt(sumSq / len);
}

export function createInitialVadState(): VadState {
  return {
    speaking: false,
    speechStartedAt: 0,
    lastSpeechAt: 0,
  };
}

export function stepVad(
  prev: VadState,
  rms: number,
  now: number,
  options: {
    isAssistantSpeaking: boolean;
    idleThreshold?: number;
    bargeInThreshold?: number;
    silenceHangoverMs?: number;
    minSpeechMs?: number;
  }
): VadStepOutput {
  const idleThreshold = options.idleThreshold ?? 0.028;
  const bargeInThreshold = options.bargeInThreshold ?? 0.072;
  const silenceHangoverMs = options.silenceHangoverMs ?? 520;
  const minSpeechMs = options.minSpeechMs ?? 200;

  const threshold = options.isAssistantSpeaking ? bargeInThreshold : idleThreshold;

  if (rms >= threshold) {
    const started = prev.speaking ? prev.speechStartedAt : now;
    return {
      state: {
        speaking: true,
        speechStartedAt: started,
        lastSpeechAt: now,
      },
      isSpeaking: true,
      shouldCommit: false,
      bargeIn: options.isAssistantSpeaking,
    };
  }

  if (prev.speaking) {
    const silenceDuration = now - prev.lastSpeechAt;
    const speechDuration = prev.lastSpeechAt - prev.speechStartedAt;
    if (silenceDuration >= silenceHangoverMs) {
      return {
        state: createInitialVadState(),
        isSpeaking: false,
        shouldCommit: speechDuration >= minSpeechMs,
        bargeIn: false,
      };
    }
    return {
      state: prev,
      isSpeaking: true,
      shouldCommit: false,
      bargeIn: false,
    };
  }

  return {
    state: prev,
    isSpeaking: false,
    shouldCommit: false,
    bargeIn: false,
  };
}

export function shouldTriggerSearchQuickly(query: string): boolean {
  const q = query.trim();
  if (!q) return false;
  return /(ابحث|ما هو|ما هي|من هو|من هي|أخبار|اخبار|طقس|الطقس|تاريخ|عاصمة|سعر|كم يبلغ|كم عمر|أين|اين|متى|موعد|نتيجة|نتائج|تعريف|ويكيبيديا|معلومات عن|أحدث)/.test(
    q
  );
}

export function isDuplicateFinalTranscript(
  lastText: string,
  lastAt: number,
  nextText: string,
  now: number,
  windowMs: number = 1800
): boolean {
  const a = lastText.trim();
  const b = nextText.trim();
  if (!a || !b) return false;
  return a === b && now - lastAt < windowMs;
}
