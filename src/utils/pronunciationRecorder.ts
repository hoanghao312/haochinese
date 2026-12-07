export interface WordPronunciationScore {
  index: number;
  char: string;
  pinyin: string;
  score: number;
  status: 'good' | 'fair' | 'poor';
  reason: string;
}

export interface ErrorAnalysisItem {
  char: string;
  pinyin: string;
  errorType: string;
  issue: string;
  practiceTip: string;
}

export interface PronunciationErrorAnalysis {
  summary: string;
  errors: ErrorAnalysisItem[];
  generalTips: string[];
}

export interface AcousticSyllableHint {
  index: number;
  char: string;
  rmsRatio: number;
  activeRatio: number;
  durationMs: number;
}

export interface RecordedAcousticHints {
  durationMs: number;
  overallRms: number;
  peakAmplitude: number;
  voicedRatio: number;
  syllableMetrics: AcousticSyllableHint[];
}

export interface PronunciationEvalResult {
  score: number;
  feedback: string;
  scoreExplanation: string;
  scoringSource?: 'gemini-audio' | 'speech-recognition' | 'acoustic-fallback';
  wordScores: WordPronunciationScore[];
  mispronounced: string[];
  correctChars: string[];
  errorReasons: Record<string, string>;
  recognizedText?: string;
  isOfflineFallback?: boolean;
}

export async function analyzeRecordedAudioBlob(
  blob: Blob,
  targetText: string
): Promise<RecordedAcousticHints | null> {
  if (typeof window === 'undefined') return null;
  const targetChars = Array.from(targetText || '').filter((ch) =>
    /[\u4e00-\u9fa5]/.test(ch)
  );
  if (targetChars.length === 0) return null;

  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;

  let tempCtx: AudioContext | null = null;
  try {
    const arrayBuf = await blob.arrayBuffer();
    tempCtx = new AudioCtx();
    const audioBuf = await tempCtx.decodeAudioData(arrayBuf.slice(0));
    const samples = audioBuf.getChannelData(0);
    const sampleRate = audioBuf.sampleRate;
    const durationMs = Math.round(audioBuf.duration * 1000);

    if (!samples || samples.length === 0) return null;

    let sumSq = 0;
    let peakAmplitude = 0;
    for (let i = 0; i < samples.length; i++) {
      const v = Math.abs(samples[i]);
      sumSq += v * v;
      if (v > peakAmplitude) peakAmplitude = v;
    }
    const overallRms = Math.sqrt(sumSq / samples.length);

    // Detect active speech envelope in 20ms frames
    const frameSize = Math.max(1, Math.floor(sampleRate * 0.02));
    const totalFrames = Math.max(1, Math.floor(samples.length / frameSize));
    const frameRms: number[] = [];
    const silenceThreshold = Math.max(0.008, overallRms * 0.28);

    let voicedFrames = 0;
    let firstVoicedFrame = -1;
    let lastVoicedFrame = -1;

    for (let f = 0; f < totalFrames; f++) {
      const start = f * frameSize;
      const end = Math.min(samples.length, start + frameSize);
      let fSumSq = 0;
      for (let i = start; i < end; i++) {
        fSumSq += samples[i] * samples[i];
      }
      const rms = Math.sqrt(fSumSq / Math.max(1, end - start));
      frameRms.push(rms);
      if (rms >= silenceThreshold) {
        voicedFrames++;
        if (firstVoicedFrame === -1) firstVoicedFrame = f;
        lastVoicedFrame = f;
      }
    }

    const voicedRatio = voicedFrames / totalFrames;
    const activeStartSample =
      firstVoicedFrame !== -1 ? firstVoicedFrame * frameSize : 0;
    const activeEndSample =
      lastVoicedFrame !== -1
        ? Math.min(samples.length, (lastVoicedFrame + 1) * frameSize)
        : samples.length;
    const activeSpan = Math.max(frameSize, activeEndSample - activeStartSample);
    const slotLen = activeSpan / targetChars.length;

    const refRms = Math.max(overallRms, 0.015);
    const syllableMetrics: AcousticSyllableHint[] = targetChars.map((ch, idx) => {
      const sStart = Math.floor(activeStartSample + idx * slotLen);
      const sEnd = Math.min(
        samples.length,
        Math.max(sStart + 1, Math.floor(activeStartSample + (idx + 1) * slotLen))
      );
      let sSumSq = 0;
      let activeCount = 0;
      for (let i = sStart; i < sEnd; i++) {
        const amp = Math.abs(samples[i]);
        sSumSq += amp * amp;
        if (amp >= silenceThreshold) activeCount++;
      }
      const count = Math.max(1, sEnd - sStart);
      const slotRms = Math.sqrt(sSumSq / count);
      return {
        index: idx,
        char: ch,
        rmsRatio: Number((slotRms / refRms).toFixed(2)),
        activeRatio: Number((activeCount / count).toFixed(2)),
        durationMs: Math.round((count / sampleRate) * 1000),
      };
    });

    return {
      durationMs,
      overallRms: Number(overallRms.toFixed(4)),
      peakAmplitude: Number(peakAmplitude.toFixed(4)),
      voicedRatio: Number(voicedRatio.toFixed(2)),
      syllableMetrics,
    };
  } catch {
    return null;
  } finally {
    if (tempCtx) {
      tempCtx.close().catch(() => {});
    }
  }
}

export interface SpeechRecognizerController {
  start: () => void;
  stop: () => string;
}

export function createChineseSpeechRecognizer(): SpeechRecognizerController {
  let finalTranscript = '';
  let interimTranscript = '';
  let recognition: any = null;

  const SpeechRecognitionCtor =
    typeof window !== 'undefined'
      ? (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition
      : null;

  return {
    start: () => {
      if (!SpeechRecognitionCtor) return;
      try {
        recognition = new SpeechRecognitionCtor();
        recognition.lang = 'zh-CN';
        recognition.continuous = true;
        recognition.interimResults = true;
        recognition.onresult = (event: any) => {
          let nextFinal = '';
          let nextInterim = '';
          for (let i = 0; i < event.results.length; i++) {
            const res = event.results[i];
            const txt = res[0]?.transcript || '';
            if (res.isFinal) nextFinal += txt;
            else nextInterim += txt;
          }
          if (nextFinal) finalTranscript = nextFinal;
          interimTranscript = nextInterim;
        };
        recognition.onerror = () => {};
        recognition.start();
      } catch {
        recognition = null;
      }
    },
    stop: () => {
      if (recognition) {
        try {
          recognition.stop();
        } catch {}
        recognition = null;
      }
      return (finalTranscript || interimTranscript || '').trim();
    },
  };
}
