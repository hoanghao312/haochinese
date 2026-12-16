// Audio element singleton and client blob cache for unified high-fidelity Edge Neural TTS
interface CachedSpeechAudio {
  blobUrl: string;
  subtitles: Array<{ part: string; start: number; end: number }>;
  bytes: Uint8Array;
  mimeType: string;
  durationSec?: number;
  audioBuffer?: AudioBuffer;
  decodePromise?: Promise<AudioBuffer | null>;
}

const SILENT_WAV_DATA_URL =
  "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

let sharedAudioElement: HTMLAudioElement | null = null;
let sharedAudioUnlocked = false;
let sharedAudioContext: AudioContext | null = null;
let currentAudioElement: HTMLAudioElement | null = null;
let activeWebAudioControls: {
  pause: () => void;
  resume: () => void;
  stop: () => void;
  fadeOut: (durationMs: number) => Promise<void>;
} | null = null;
let currentRafId: number | null = null;
const MAX_SPEECH_BLOB_CACHE = 350;
const speechAudioBlobCache = new Map<string, CachedSpeechAudio>();
const inFlightTtsRequests = new Map<string, Promise<CachedSpeechAudio | null>>();
let activeInteractiveTtsFetches = 0;
let activeSpeechResolver: (() => void) | null = null;
let activeAudioSeekFn: ((targetPlaybackSec: number) => boolean) | null = null;
let activeSpeechGeneration = 0;

export function normalizeAudioMimeType(mime?: string): string {
  const m = (mime || "").trim().toLowerCase();
  if (!m || m === "audio/mp3") return "audio/mpeg";
  return m;
}

function getSharedAudioElement(): HTMLAudioElement | null {
  if (typeof window === "undefined" || typeof Audio === "undefined") return null;
  if (!sharedAudioElement) {
    sharedAudioElement = new Audio();
    sharedAudioElement.preload = "auto";
  }
  return sharedAudioElement;
}

function getSharedAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedAudioContext) {
    try {
      sharedAudioContext = new AudioCtx();
    } catch {
      return null;
    }
  }
  return sharedAudioContext;
}

/**
 * Mở khóa phần tử Audio dùng chung & AudioContext ngay trong cử chỉ chạm/click của người dùng
 * để Safari, Chrome mobile, Firefox và mọi trình duyệt khác không chặn phát audio sau async fetch.
 */
export function unlockAudioPlayback(): void {
  if (typeof window === "undefined") return;
  const ctx = getSharedAudioContext();
  if (ctx && ctx.state === "suspended") {
    ctx.resume().catch(() => {});
  }
  if (sharedAudioUnlocked) return;
  const el = getSharedAudioElement();
  if (!el) return;
  if (currentAudioElement && !currentAudioElement.paused && !currentAudioElement.ended) {
    sharedAudioUnlocked = true;
    return;
  }
  try {
    el.dataset.silentUnlock = "1";
    el.muted = true;
    el.src = SILENT_WAV_DATA_URL;
    const playPromise = el.play();
    if (playPromise && typeof playPromise.then === "function") {
      playPromise
        .then(() => {
          if (el.dataset.silentUnlock === "1") {
            try {
              el.pause();
              el.currentTime = 0;
              el.muted = false;
              delete el.dataset.silentUnlock;
            } catch {}
          }
          sharedAudioUnlocked = true;
        })
        .catch(() => {
          if (el.dataset.silentUnlock === "1") {
            try {
              el.muted = false;
              delete el.dataset.silentUnlock;
            } catch {}
          }
        });
    }
  } catch {
    try {
      el.muted = false;
      delete el.dataset.silentUnlock;
    } catch {}
  }
}

if (typeof window !== "undefined") {
  const handleFirstGestureUnlock = () => {
    unlockAudioPlayback();
    if (sharedAudioUnlocked) {
      window.removeEventListener("pointerdown", handleFirstGestureUnlock, true);
      window.removeEventListener("touchstart", handleFirstGestureUnlock, true);
      window.removeEventListener("keydown", handleFirstGestureUnlock, true);
    }
  };
  window.addEventListener("pointerdown", handleFirstGestureUnlock, { capture: true, passive: true });
  window.addEventListener("touchstart", handleFirstGestureUnlock, { capture: true, passive: true });
  window.addEventListener("keydown", handleFirstGestureUnlock, { capture: true, passive: true });
}

function setSpeechBlobCacheEntry(key: string, value: CachedSpeechAudio) {
  if (speechAudioBlobCache.has(key)) {
    speechAudioBlobCache.delete(key);
  } else if (speechAudioBlobCache.size >= MAX_SPEECH_BLOB_CACHE) {
    const oldestKey = speechAudioBlobCache.keys().next().value;
    if (oldestKey !== undefined) {
      const oldestVal = speechAudioBlobCache.get(oldestKey);
      speechAudioBlobCache.delete(oldestKey);
      if (oldestVal?.blobUrl && sharedAudioElement?.src !== oldestVal.blobUrl) {
        try { URL.revokeObjectURL(oldestVal.blobUrl); } catch {}
      }
    }
  }
  speechAudioBlobCache.set(key, value);
}

let synthTimeout: any = null;
let currentResumeInterval: any = null;
export let isManuallyPaused = false;

let globalVoiceURI: string | undefined;

export const setGlobalVoiceURI = (uri: string) => {
  globalVoiceURI = uri;
};

export const pauseSpeech = () => {
  isManuallyPaused = true;
  if (currentAudioElement) {
    try { currentAudioElement.pause(); } catch {}
  }
  if (activeWebAudioControls) {
    try { activeWebAudioControls.pause(); } catch {}
  }
  if (typeof window !== "undefined" && window.speechSynthesis) {
    window.speechSynthesis.pause();
  }
};

export const resumeSpeech = () => {
  isManuallyPaused = false;
  if (currentAudioElement) {
    try { currentAudioElement.play().catch(() => {}); } catch {}
  }
  if (activeWebAudioControls) {
    try { activeWebAudioControls.resume(); } catch {}
  }
  if (typeof window !== "undefined" && window.speechSynthesis) {
    window.speechSynthesis.resume();
  }
};

export const cancelSpeech = () => {
  isManuallyPaused = false;
  activeAudioSeekFn = null;
  if (currentRafId !== null && typeof window !== "undefined") {
    cancelAnimationFrame(currentRafId);
    currentRafId = null;
  }
  if (activeWebAudioControls) {
    try { activeWebAudioControls.stop(); } catch {}
    activeWebAudioControls = null;
  }
  if (currentAudioElement) {
    try {
      currentAudioElement.onloadedmetadata = null;
      currentAudioElement.onplay = null;
      currentAudioElement.ontimeupdate = null;
      currentAudioElement.onpause = null;
      currentAudioElement.onended = null;
      currentAudioElement.onerror = null;
      currentAudioElement.pause();
      currentAudioElement.currentTime = 0;
    } catch {}
    currentAudioElement = null;
  }
  if (typeof window !== "undefined" && window.speechSynthesis) {
    window.speechSynthesis.cancel();
  }
  if (synthTimeout) {
    clearTimeout(synthTimeout);
    synthTimeout = null;
  }
  if (currentResumeInterval) {
    clearInterval(currentResumeInterval);
    currentResumeInterval = null;
  }
  activeSpeechGeneration += 1;
  if (activeSpeechResolver) {
    const resolvePending = activeSpeechResolver;
    activeSpeechResolver = null;
    resolvePending();
  }
};

export const fadeOutSpeech = async (durationMs: number = 80): Promise<void> => {
  const fadeMs = Math.max(30, Math.min(250, durationMs));
  const audio = currentAudioElement;
  const webControls = activeWebAudioControls;

  if (audio) {
    const originalVolume = audio.volume;
    const startedAt = performance.now();
    await new Promise<void>((resolve) => {
      const step = (now: number) => {
        if (currentAudioElement !== audio) {
          audio.volume = originalVolume;
          resolve();
          return;
        }
        const progress = Math.min(1, (now - startedAt) / fadeMs);
        audio.volume = originalVolume * (1 - progress);
        if (progress < 1) {
          requestAnimationFrame(step);
        } else {
          resolve();
        }
      };
      requestAnimationFrame(step);
    });
    if (currentAudioElement === audio) cancelSpeech();
    audio.volume = originalVolume;
    return;
  }

  if (webControls) {
    await webControls.fadeOut(fadeMs);
    if (activeWebAudioControls === webControls) webControls.stop();
    return;
  }

  cancelSpeech();
};

export interface SpeakableTimelineCue {
  charIndex: number;
  charLength: number;
  startMs: number;
  endMs: number;
}

const isSpeakableTimelineChar = (ch: string): boolean => !/[\s\p{P}\p{S}]/u.test(ch);

/**
 * Chuẩn hóa danh sách subtitle (WordBoundary) thành timeline chi tiết theo từng ký tự phát âm được trong cleanText,
 * đảm bảo tách cụm đa ký tự thành từng ký tự và lấp các khoảng trống không khớp để không bỏ sót từ.
 */
export function buildSpeakableTimeline(
  cleanText: string,
  subtitles: Array<{ part: string; start: number; end: number }>
): SpeakableTimelineCue[] {
  if (!cleanText || !Array.isArray(subtitles) || subtitles.length === 0) {
    return [];
  }

  const chars = Array.from(cleanText);
  const codeUnitOffsets: number[] = [];
  let cuPos = 0;
  for (const ch of chars) {
    codeUnitOffsets.push(cuPos);
    cuPos += ch.length;
  }

  const speakablePositions: number[] = [];
  for (let idx = 0; idx < chars.length; idx++) {
    if (isSpeakableTimelineChar(chars[idx])) {
      speakablePositions.push(idx);
    }
  }
  if (speakablePositions.length === 0) return [];

  type MatchedBlock = {
    startSpkIdx: number;
    endSpkIdx: number;
    startMs: number;
    endMs: number;
  };

  const blocks: MatchedBlock[] = [];
  let spkCursor = 0;

  const tryMatchAt = (targetChars: string[], fromSpkIdx: number, maxLookahead: number): number => {
    const limit = Math.min(speakablePositions.length - targetChars.length, fromSpkIdx + maxLookahead);
    for (let s = fromSpkIdx; s <= limit; s++) {
      let ok = true;
      for (let k = 0; k < targetChars.length; k++) {
        if (chars[speakablePositions[s + k]] !== targetChars[k]) {
          ok = false;
          break;
        }
      }
      if (ok) return s;
    }
    return -1;
  };

  const pendingUnmatched: Array<{ startMs: number; endMs: number }> = [];

  for (let cueIdx = 0; cueIdx < subtitles.length; cueIdx++) {
    const sub = subtitles[cueIdx];
    const cuePartChars = Array.from((sub.part || "").trim()).filter(isSpeakableTimelineChar);
    if (cuePartChars.length === 0) continue;

    const cueStart = Math.max(0, sub.start || 0);
    const cueEnd = Math.max(cueStart + cuePartChars.length * 40, sub.end || 0);

    const matchSpkIdx = tryMatchAt(cuePartChars, spkCursor, 3);
    if (matchSpkIdx !== -1) {
      if (matchSpkIdx > spkCursor) {
        const gapCount = matchSpkIdx - spkCursor;
        const gapStart = pendingUnmatched.length > 0
          ? pendingUnmatched[0].startMs
          : blocks.length > 0
          ? blocks[blocks.length - 1].endMs
          : cueStart;
        const gapEnd = cueStart > gapStart ? cueStart : gapStart + gapCount * 45;
        blocks.push({
          startSpkIdx: spkCursor,
          endSpkIdx: matchSpkIdx,
          startMs: gapStart,
          endMs: gapEnd,
        });
      }
      pendingUnmatched.length = 0;
      blocks.push({
        startSpkIdx: matchSpkIdx,
        endSpkIdx: matchSpkIdx + cuePartChars.length,
        startMs: cueStart,
        endMs: cueEnd,
      });
      spkCursor = matchSpkIdx + cuePartChars.length;
    } else {
      pendingUnmatched.push({ startMs: cueStart, endMs: cueEnd });
      if (cueIdx + 1 < subtitles.length) {
        const nextChars = Array.from((subtitles[cueIdx + 1].part || "").trim()).filter(isSpeakableTimelineChar);
        if (nextChars.length > 0) {
          const anchorIdx = tryMatchAt(nextChars, spkCursor + 1, 16);
          if (anchorIdx !== -1) {
            const gapStart = pendingUnmatched[0].startMs;
            const gapEnd = Math.max(gapStart + 45, pendingUnmatched[pendingUnmatched.length - 1].endMs);
            blocks.push({
              startSpkIdx: spkCursor,
              endSpkIdx: anchorIdx,
              startMs: gapStart,
              endMs: gapEnd,
            });
            pendingUnmatched.length = 0;
            spkCursor = anchorIdx;
          }
        }
      }
    }
  }

  if (spkCursor < speakablePositions.length) {
    const tailStart = pendingUnmatched.length > 0
      ? pendingUnmatched[0].startMs
      : blocks.length > 0
      ? blocks[blocks.length - 1].endMs
      : 0;
    const tailEnd = pendingUnmatched.length > 0
      ? pendingUnmatched[pendingUnmatched.length - 1].endMs
      : tailStart + (speakablePositions.length - spkCursor) * 140;
    blocks.push({
      startSpkIdx: spkCursor,
      endSpkIdx: speakablePositions.length,
      startMs: tailStart,
      endMs: Math.max(tailStart + 45, tailEnd),
    });
  }

  const result: SpeakableTimelineCue[] = [];
  for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
    const blk = blocks[bIdx];
    const count = blk.endSpkIdx - blk.startSpkIdx;
    if (count <= 0) continue;
    const nextStart = bIdx + 1 < blocks.length ? blocks[bIdx + 1].startMs : Number.POSITIVE_INFINITY;
    const effectiveEnd = Math.min(blk.endMs, nextStart > blk.startMs ? nextStart : blk.endMs);
    const span = Math.max(count * 35, effectiveEnd - blk.startMs);

    for (let k = 0; k < count; k++) {
      const charIdx = codeUnitOffsets[speakablePositions[blk.startSpkIdx + k]];
      const sStart = blk.startMs + Math.floor((k * span) / count);
      const sEnd = blk.startMs + Math.floor(((k + 1) * span) / count);
      result.push({
        charIndex: charIdx,
        charLength: chars[speakablePositions[blk.startSpkIdx + k]].length,
        startMs: sStart,
        endMs: Math.max(sStart + 35, sEnd),
      });
    }
  }

  return result;
}

/** Tạo timeline theo tỷ lệ âm tiết + khoảng nghỉ dấu câu khi TTS dự phòng không trả về WordBoundary subtitles. */
export function buildWeightedFallbackTimeline(cleanText: string, durationMs: number): SpeakableTimelineCue[] {
  if (!cleanText || !Number.isFinite(durationMs) || durationMs <= 0) return [];
  const chars = Array.from(cleanText);
  const items: Array<{ charIndex: number; charLength: number; weightAfter: number }> = [];
  let cuPos = 0;

  for (const ch of chars) {
    if (isSpeakableTimelineChar(ch)) {
      items.push({ charIndex: cuPos, charLength: ch.length, weightAfter: 0 });
    } else if (items.length > 0) {
      if (/[。？！.?!…]/.test(ch)) {
        items[items.length - 1].weightAfter += 1.8;
      } else if (/[，、；：,;:]/.test(ch)) {
        items[items.length - 1].weightAfter += 0.9;
      }
    }
    cuPos += ch.length;
  }

  if (items.length === 0) return [];

  const totalWeight = items.reduce((acc, it) => acc + 1.0 + it.weightAfter, 0);
  const usableDuration = durationMs * 0.96;
  const result: SpeakableTimelineCue[] = [];
  let accWeight = 0;

  for (const it of items) {
    const startMs = Math.floor((accWeight / totalWeight) * usableDuration);
    const speakEndWeight = accWeight + 1.0;
    const endMs = Math.max(startMs + 35, Math.floor((speakEndWeight / totalWeight) * usableDuration));
    result.push({
      charIndex: it.charIndex,
      charLength: it.charLength,
      startMs,
      endMs,
    });
    accWeight += 1.0 + it.weightAfter;
  }

  return result;
}

function resolveEffectiveNeuralVoice(voiceURI?: string): string {
  const targetURI = (voiceURI || globalVoiceURI || "").toLowerCase();
  const isYunxi = targetURI.includes("yunxi") || targetURI.includes("云希") || targetURI.includes("nam") || targetURI.includes("male");
  return isYunxi ? "zh-CN-YunxiNeural" : "zh-CN-XiaoxiaoNeural";
}

function estimateDurationFromSubtitles(subtitles: Array<{ part: string; start: number; end: number }>): number {
  if (!Array.isArray(subtitles) || subtitles.length === 0) return 0;
  const last = subtitles[subtitles.length - 1];
  const rawEnd = typeof last?.end === "number" ? last.end : 0;
  return rawEnd > 0 ? Math.max(0.2, rawEnd / 1000) : 0;
}

async function probeBlobDurationSec(
  blobUrl: string,
  subtitles: Array<{ part: string; start: number; end: number }>
): Promise<number> {
  const subtitleFallback = estimateDurationFromSubtitles(subtitles);
  if (typeof window === "undefined" || typeof Audio === "undefined") {
    return subtitleFallback;
  }
  return new Promise((resolve) => {
    const probe = new Audio();
    let done = false;
    const finish = (val: number) => {
      if (done) return;
      done = true;
      probe.onloadedmetadata = null;
      probe.onerror = null;
      try { probe.removeAttribute("src"); probe.load(); } catch {}
      resolve(val);
    };
    const timer = setTimeout(() => finish(subtitleFallback), 1500);
    probe.onloadedmetadata = () => {
      clearTimeout(timer);
      const dur = probe.duration;
      finish(Number.isFinite(dur) && dur > 0 ? dur : subtitleFallback);
    };
    probe.onerror = () => {
      clearTimeout(timer);
      finish(subtitleFallback);
    };
    probe.preload = "metadata";
    probe.src = blobUrl;
  });
}

function predecodeCachedSpeechAudio(entry: CachedSpeechAudio): void {
  if (entry.audioBuffer || entry.decodePromise || !entry.bytes || entry.bytes.length === 0 || entry.bytes.length > 450_000) {
    return;
  }
  const ctx = getSharedAudioContext();
  if (!ctx || ctx.state === "closed") return;
  entry.decodePromise = ctx
    .decodeAudioData(entry.bytes.slice().buffer)
    .then((decoded) => {
      entry.audioBuffer = decoded;
      if (decoded.duration > 0 && Number.isFinite(decoded.duration)) {
        entry.durationSec = decoded.duration;
      }
      return decoded;
    })
    .catch(() => null);
}

async function fetchEdgeNeuralSpeechAudio(cleanText: string, effectiveVoice: string): Promise<CachedSpeechAudio | null> {
  const cacheKey = `v5_edge_neural:${effectiveVoice}:${cleanText}`;
  const existing = speechAudioBlobCache.get(cacheKey);
  if (existing) {
    setSpeechBlobCacheEntry(cacheKey, existing);
    predecodeCachedSpeechAudio(existing);
    return existing;
  }

  const inFlight = inFlightTtsRequests.get(cacheKey);
  if (inFlight) {
    return inFlight;
  }

  const requestPromise = (async (): Promise<CachedSpeechAudio | null> => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 20000);
    try {
      const res = await fetch("/api/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: cleanText, voice: effectiveVoice }),
        signal: controller.signal
      });
      if (!res.ok) return null;
      const data = await res.json();
      if (!data.audioBase64) return null;

      const binary = atob(data.audioBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const mimeType = normalizeAudioMimeType(data.mimeType);
      const blob = new Blob([bytes], { type: mimeType });
      const blobUrl = URL.createObjectURL(blob);
      const subtitles = Array.isArray(data.subtitles) ? data.subtitles : [];
      const initialDurationSec = estimateDurationFromSubtitles(subtitles);
      const cachedEntry: CachedSpeechAudio = {
        blobUrl,
        subtitles,
        bytes,
        mimeType,
        ...(initialDurationSec > 0 ? { durationSec: initialDurationSec } : {}),
      };
      setSpeechBlobCacheEntry(cacheKey, cachedEntry);
      predecodeCachedSpeechAudio(cachedEntry);
      // Probe exact metadata duration in the background if audioBuffer decode did not run
      if (!cachedEntry.decodePromise) {
        void probeBlobDurationSec(blobUrl, subtitles).then((probedDur) => {
          if (probedDur > 0 && Number.isFinite(probedDur)) {
            cachedEntry.durationSec = probedDur;
          }
        });
      }
      return cachedEntry;
    } catch {
      return null;
    } finally {
      clearTimeout(timeoutId);
      inFlightTtsRequests.delete(cacheKey);
    }
  })();

  inFlightTtsRequests.set(cacheKey, requestPromise);
  return requestPromise;
}

export const getCachedSpeechDurationSec = (
  text: string,
  rate: number = 1.0,
  voiceURI?: string
): number | null => {
  if (typeof window === "undefined") return null;
  const cleanText = (text || "").trim();
  if (!cleanText) return null;
  const safeRate = Number.isFinite(rate) && rate > 0 ? Math.min(3.0, Math.max(0.25, rate)) : 1.0;
  const effectiveVoice = resolveEffectiveNeuralVoice(voiceURI);
  const entry = speechAudioBlobCache.get(`v5_edge_neural:${effectiveVoice}:${cleanText}`);
  if (!entry?.durationSec || !Number.isFinite(entry.durationSec)) return null;
  return entry.durationSec / safeRate;
};

export const getCachedCharStartSec = (
  text: string,
  charIndexInText: number,
  rate: number = 1.0,
  voiceURI?: string
): number | null => {
  if (typeof window === "undefined") return null;
  const cleanText = (text || "").trim();
  if (!cleanText) return null;
  const safeRate = Number.isFinite(rate) && rate > 0 ? Math.min(3.0, Math.max(0.25, rate)) : 1.0;
  const effectiveVoice = resolveEffectiveNeuralVoice(voiceURI);
  const entry = speechAudioBlobCache.get(`v5_edge_neural:${effectiveVoice}:${cleanText}`);
  if (!entry || !entry.subtitles || entry.subtitles.length === 0) return null;
  const timeline = buildSpeakableTimeline(cleanText, entry.subtitles);
  if (timeline.length === 0) return null;
  const cue = timeline.find((c) => c.charIndex >= charIndexInText);
  if (!cue) return null;
  return (cue.startMs / 1000) / safeRate;
};

export const seekCurrentSpeech = (targetPlaybackSec: number): boolean => {
  if (!activeAudioSeekFn) return false;
  return activeAudioSeekFn(targetPlaybackSec);
};

export interface SpeakMandarinOptions {
  startTimeSec?: number;
  onProgress?: (currentSec: number, durationSec: number) => void;
}

/** Tải trước âm thanh Edge Neural (Xiaoxiao/Yunxi) cho từ/câu tiếp theo để phát tức thì không trễ trên mọi trình duyệt. */
export const prefetchMandarinSpeech = (text: string, voiceURI?: string): void => {
  if (typeof window === "undefined") return;
  const cleanText = (text || "").trim();
  if (!cleanText) return;
  const effectiveVoice = resolveEffectiveNeuralVoice(voiceURI);
  void fetchEdgeNeuralSpeechAudio(cleanText, effectiveVoice);
};

let activeBatchPrefetchToken = 0;

/**
 * Tải trước hàng loạt danh sách từ/câu ở chế độ nền có nhường ưu tiên cho thao tác click trực tiếp.
 */
export const prefetchMandarinQueue = (
  texts: string[],
  voiceURI?: string,
  maxItems: number = 90
): (() => void) => {
  if (typeof window === "undefined" || !Array.isArray(texts) || texts.length === 0) {
    return () => {};
  }
  const myToken = ++activeBatchPrefetchToken;
  const effectiveVoice = resolveEffectiveNeuralVoice(voiceURI);
  const uniquePending: string[] = [];
  const seen = new Set<string>();

  for (const raw of texts) {
    const clean = (raw || "").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    const cacheKey = `v5_edge_neural:${effectiveVoice}:${clean}`;
    if (!speechAudioBlobCache.has(cacheKey) && !inFlightTtsRequests.has(cacheKey)) {
      uniquePending.push(clean);
    }
    if (uniquePending.length >= maxItems) break;
  }

  if (uniquePending.length === 0) {
    return () => {};
  }

  let cursor = 0;
  const CONCURRENCY = 3;

  const runWorker = async () => {
    while (myToken === activeBatchPrefetchToken && cursor < uniquePending.length) {
      if (activeInteractiveTtsFetches > 0) {
        await new Promise((r) => setTimeout(r, 120));
        continue;
      }
      const nextText = uniquePending[cursor++];
      if (!nextText) continue;
      await fetchEdgeNeuralSpeechAudio(nextText, effectiveVoice);
    }
  };

  for (let i = 0; i < Math.min(CONCURRENCY, uniquePending.length); i++) {
    void runWorker();
  }

  return () => {
    if (activeBatchPrefetchToken === myToken) {
      activeBatchPrefetchToken++;
    }
  };
};

export const speakMandarin = async (
  text: string, 
  rate: number = 1.0, 
  onBoundary?: (charIndex: number, charLength: number) => void, 
  voiceURI?: string, 
  onStart?: () => void, 
  queue: boolean = false,
  options?: SpeakMandarinOptions
): Promise<void> => {
  if (typeof window === "undefined") return;

  const cleanText = (text || "").trim();
  if (!cleanText) return;

  const safeRate = Number.isFinite(rate) && rate > 0 ? Math.min(3.0, Math.max(0.25, rate)) : 1.0;

  if (!queue) {
    cancelSpeech();
  } else {
    activeSpeechGeneration += 1;
  }

  const speechGen = activeSpeechGeneration;

  isManuallyPaused = false;

  const targetURI = (voiceURI || globalVoiceURI || "").toLowerCase();
  const isYunxi = targetURI.includes("yunxi") || targetURI.includes("云希") || targetURI.includes("nam") || targetURI.includes("male");
  const effectiveVoice = resolveEffectiveNeuralVoice(voiceURI);
  const cacheKey = `v5_edge_neural:${effectiveVoice}:${cleanText}`;

  // Fallback helper using standard browser SpeechSynthesis
  const fallbackToSpeechSynthesis = (): Promise<void> => {
    return new Promise((resolve) => {
      if (!window.speechSynthesis) {
        resolve();
        return;
      }

      window.speechSynthesis.resume();

      const utterance = new SpeechSynthesisUtterance(cleanText);
      utterance.lang = "zh-CN";
      utterance.rate = safeRate;

      const voices = window.speechSynthesis.getVoices();
      const nonMandarinRegex = /zh[-_]?hk|yue|cantonese|sin[-_]?hui|wanlung|hiumaan|min[-_]?nan|hakka/i;
      const isMandarinVoice = (v: SpeechSynthesisVoice) => {
        const meta = `${v.lang} ${v.name} ${v.voiceURI}`;
        if (nonMandarinRegex.test(meta)) return false;
        const lang = (v.lang || "").toLowerCase();
        return (
          lang.startsWith("zh-cn") ||
          lang.startsWith("zh_cn") ||
          lang.startsWith("cmn") ||
          lang === "zh" ||
          lang.startsWith("zh-tw") ||
          lang.startsWith("zh_tw")
        );
      };

      const cnVoices = voices.filter((v) => {
        const lang = (v.lang || "").toLowerCase();
        return !nonMandarinRegex.test(`${v.lang} ${v.name} ${v.voiceURI}`) && (lang.startsWith("zh-cn") || lang.startsWith("zh_cn") || lang.startsWith("cmn"));
      });
      const mandarinPool = cnVoices.length > 0 ? cnVoices : voices.filter(isMandarinVoice);
      let zhVoice: SpeechSynthesisVoice | undefined;

      if (isYunxi) {
        zhVoice = mandarinPool.find(v => v.voiceURI === "zh-CN-YunxiNeural" || v.voiceURI.toLowerCase().includes("yunxi") || v.name.toLowerCase().includes("yunxi") || v.name.includes("云希") || v.voiceURI.includes("云希"));
        if (!zhVoice) {
          zhVoice = mandarinPool.find(v =>
            v.name.toLowerCase().includes("male") || v.name.toLowerCase().includes("kangkang") || v.name.toLowerCase().includes("zhiwei") || v.name.toLowerCase().includes("yunjian") || v.name.toLowerCase().includes("yunyang")
          );
        }
        if (!zhVoice) {
          zhVoice = mandarinPool.length > 1 ? mandarinPool[1] : mandarinPool[0];
        }
      } else {
        zhVoice = mandarinPool.find(v => v.voiceURI === "zh-CN-XiaoxiaoNeural" || v.voiceURI.toLowerCase().includes("xiaoxiao") || v.name.toLowerCase().includes("xiaoxiao") || v.name.includes("晓晓") || v.voiceURI.includes("晓晓"));
        if (!zhVoice) {
          zhVoice = mandarinPool.find(v =>
            v.name.toLowerCase().includes("female") || v.name.toLowerCase().includes("tingting") || v.name.toLowerCase().includes("huihui") || v.name.toLowerCase().includes("xiaoyi") || v.name.toLowerCase().includes("meijia")
          );
        }
        if (!zhVoice) {
          zhVoice = mandarinPool[0];
        }
      }

      // Strictly forbid speaking in any non-Mandarin voice when browser voices are loaded
      if (voices.length > 0 && !zhVoice) {
        resolve();
        return;
      }

      if (zhVoice) {
        utterance.voice = zhVoice;
        utterance.lang = zhVoice.lang || "zh-CN";
      }

      let isFinished = false;
      let synthStepTimer: any = null;
      const finish = () => {
        if (!isFinished) {
          isFinished = true;
          if (activeSpeechResolver === finish) {
            activeSpeechResolver = null;
          }
          if (synthStepTimer) {
            clearTimeout(synthStepTimer);
            synthStepTimer = null;
          }
          if (synthTimeout) clearTimeout(synthTimeout);
          if (currentResumeInterval) clearInterval(currentResumeInterval);
          resolve();
        }
      };
      activeSpeechResolver = finish;

      utterance.onend = finish;
      utterance.onerror = finish;

      const synthSpeakableOffsets: number[] = [];
      let synthCuPos = 0;
      for (const ch of Array.from(cleanText)) {
        if (isSpeakableTimelineChar(ch)) {
          synthSpeakableOffsets.push(synthCuPos);
        }
        synthCuPos += ch.length;
      }
      let lastSynthSpkIdx = -1;
      const synthQueue: number[] = [];

      const flushSynthQueue = () => {
        synthStepTimer = null;
        if (isFinished || !onBoundary || synthQueue.length === 0) return;
        const nextCharIdx = synthQueue.shift()!;
        onBoundary(nextCharIdx, 1);
        if (synthQueue.length > 0) {
          synthStepTimer = setTimeout(flushSynthQueue, Math.max(24, Math.floor(38 / safeRate)));
        }
      };

      utterance.onstart = () => {
        if (onStart) onStart();
        const dynamicTimeout = Math.max(10000, cleanText.length * 500 / safeRate);
        if (synthTimeout) clearTimeout(synthTimeout);
        synthTimeout = setTimeout(() => {
          if (!isFinished && !isManuallyPaused) {
            window.speechSynthesis.cancel();
            finish();
          }
        }, dynamicTimeout);

        if (currentResumeInterval) clearInterval(currentResumeInterval);
        currentResumeInterval = setInterval(() => {
          if (!isFinished && window.speechSynthesis.speaking && !isManuallyPaused) {
            window.speechSynthesis.pause();
            window.speechSynthesis.resume();
          } else if (isFinished) {
            clearInterval(currentResumeInterval);
          }
        }, 12000);
      };

      utterance.onboundary = (event) => {
        if (!onBoundary) return;
        if (synthSpeakableOffsets.length === 0) {
          onBoundary(event.charIndex, event.charLength);
          return;
        }
        const len = Math.max(1, event.charLength || 1);
        const targetEnd = event.charIndex + len - 1;
        let targetSpkIdx = lastSynthSpkIdx;
        for (let k = Math.max(0, lastSynthSpkIdx + 1); k < synthSpeakableOffsets.length; k++) {
          if (synthSpeakableOffsets[k] <= targetEnd) {
            targetSpkIdx = k;
          } else {
            break;
          }
        }
        if (targetSpkIdx > lastSynthSpkIdx) {
          for (let k = lastSynthSpkIdx + 1; k <= targetSpkIdx; k++) {
            synthQueue.push(synthSpeakableOffsets[k]);
          }
          lastSynthSpkIdx = targetSpkIdx;
          if (!synthStepTimer) {
            flushSynthQueue();
          }
        }
      };

      window.speechSynthesis.speak(utterance);
    });
  };

  // 1. Primary: Instant pre-decoded AudioBuffer path + Edge Neural TTS (/api/tts)
  try {
    let cached = speechAudioBlobCache.get(cacheKey);
    if (cached) {
      setSpeechBlobCacheEntry(cacheKey, cached);
      predecodeCachedSpeechAudio(cached);

      // Synchronous <1ms playback path when decoded AudioBuffer is already ready in RAM
      if (cached.audioBuffer && !onBoundary && (!options?.startTimeSec || options.startTimeSec <= 0)) {
        const ctx = getSharedAudioContext();
        if (ctx && ctx.state !== "closed") {
          const playBufferSync = () =>
            new Promise<void>((resolveBuf) => {
              const source = ctx.createBufferSource();
              const gainNode = ctx.createGain();
              source.buffer = cached!.audioBuffer!;
              source.playbackRate.value = safeRate;
              source.connect(gainNode);
              gainNode.connect(ctx.destination);

              let settledBuf = false;
              const finishBuf = () => {
                if (settledBuf) return;
                settledBuf = true;
                if (activeSpeechResolver === finishBuf) {
                  activeSpeechResolver = null;
                }
                if (activeWebAudioControls === controlsBuf) {
                  activeWebAudioControls = null;
                }
                resolveBuf();
              };

              const controlsBuf = {
                pause: () => {
                  try { source.onended = null; source.stop(); } catch {}
                  finishBuf();
                },
                resume: () => {},
                stop: () => {
                  try { source.onended = null; source.stop(); } catch {}
                  finishBuf();
                },
                fadeOut: (durationMs: number) => new Promise<void>((resolveFade) => {
                  const now = ctx.currentTime;
                  gainNode.gain.cancelScheduledValues(now);
                  gainNode.gain.setValueAtTime(gainNode.gain.value, now);
                  gainNode.gain.linearRampToValueAtTime(0, now + durationMs / 1000);
                  window.setTimeout(resolveFade, durationMs);
                }),
              };
              activeWebAudioControls = controlsBuf;
              activeSpeechResolver = finishBuf;
              source.onended = finishBuf;

              if (onStart) onStart();
              source.start(0);
              options?.onProgress?.(0, cached!.audioBuffer!.duration / safeRate);
            });

          if ((ctx.state as string) === "running") {
            return await playBufferSync();
          }
          // Resume suspended context cleanly on user interaction
          await ctx.resume().catch(() => {});
          if (speechGen !== activeSpeechGeneration) return;
          if ((ctx.state as string) === "running") {
            return await playBufferSync();
          }
        }
      }
    } else {
      // Mở khóa audio ngay trong click/tap trước khi await fetch để Safari/Chrome mobile/Firefox không chặn
      unlockAudioPlayback();
      activeInteractiveTtsFetches += 1;
      const isQuickSingleWord = cleanText.length <= 8 && !onBoundary;
      const fetchPromise = fetchEdgeNeuralSpeechAudio(cleanText, effectiveVoice).finally(() => {
        activeInteractiveTtsFetches = Math.max(0, activeInteractiveTtsFetches - 1);
      });

      if (isQuickSingleWord && typeof window !== "undefined" && window.speechSynthesis) {
        const voicesLoaded = window.speechSynthesis.getVoices();
        const hasMandarinLocal = voicesLoaded.some((v) =>
          /zh[-_]?cn|cmn/i.test(v.lang || "") && !/hk|yue|cantonese/i.test(`${v.lang} ${v.name}`)
        );
        if (hasMandarinLocal) {
          const raceWinner = await Promise.race([
            fetchPromise.then((res) => ({ kind: "edge" as const, res })),
            new Promise<{ kind: "fast_timeout" }>((resolveFast) =>
              setTimeout(() => resolveFast({ kind: "fast_timeout" }), 180)
            ),
          ]);
          if (speechGen !== activeSpeechGeneration) return;
          if (raceWinner.kind === "fast_timeout") {
            // Instant native Mandarin playback (<180ms cold-miss guard), while Edge audio finishes caching for future clicks
            void fetchPromise;
            return await fallbackToSpeechSynthesis();
          }
          cached = raceWinner.res ?? undefined;
        } else {
          cached = (await fetchPromise) ?? undefined;
        }
      } else {
        cached = (await fetchPromise) ?? undefined;
      }
      if (speechGen !== activeSpeechGeneration) return;
    }

    if (cached && cached.blobUrl) {
      const { blobUrl, subtitles, bytes, durationSec: cachedDurationSec } = cached;
      const requestedStartMediaSec =
        options?.startTimeSec && Number.isFinite(options.startTimeSec) && options.startTimeSec > 0
          ? options.startTimeSec * safeRate
          : 0;

      let charTimeline = onBoundary && subtitles && subtitles.length > 0
        ? buildSpeakableTimeline(cleanText, subtitles)
        : [];
      let syntheticFallbackBuilt = charTimeline.length > 0;

      const emitStepAtMediaMs = (
        currentMs: number,
        durationMs: number,
        state: { lastEmittedStepIdx: number; lastEmitPerfMs: number }
      ) => {
        if (!onBoundary) return;
        if (!syntheticFallbackBuilt && Number.isFinite(durationMs) && durationMs > 0) {
          charTimeline = buildWeightedFallbackTimeline(cleanText, durationMs);
          syntheticFallbackBuilt = true;
        }
        if (charTimeline.length === 0) return;

        const leadMs = 30 * safeRate;
        const targetThreshold = currentMs + leadMs;

        // Chọn mốc mới nhất đã bắt đầu (không còn phần đuôi endMs + 40 ăn vào từ ngắn)
        let targetStepIdx = -1;
        for (let i = Math.max(0, state.lastEmittedStepIdx); i < charTimeline.length; i++) {
          if (charTimeline[i].startMs <= targetThreshold) {
            targetStepIdx = i;
          } else {
            break;
          }
        }
        if (targetStepIdx < 0) {
          targetStepIdx = 0;
        }

        if (targetStepIdx > state.lastEmittedStepIdx) {
          const nowPerf = performance.now();
          const minDwellMs = targetStepIdx - state.lastEmittedStepIdx > 4 ? 18 : 34;
          if (state.lastEmittedStepIdx !== -1 && nowPerf - state.lastEmitPerfMs < minDwellMs) {
            return;
          }
          // Tiến tuần tự từng bước một (+1) khi bị hụt khung hình để mọi từ đều kịp hiện màu trên màn hình; khi vừa seek thì nhảy thẳng
          const nextStepIdx =
            state.lastEmittedStepIdx === -1 || targetStepIdx - state.lastEmittedStepIdx > 8
              ? targetStepIdx
              : state.lastEmittedStepIdx + 1;
          const item = charTimeline[nextStepIdx];
          state.lastEmittedStepIdx = nextStepIdx;
          state.lastEmitPerfMs = nowPerf;
          onBoundary(item.charIndex, item.charLength);
        }
      };

      const playViaWebAudioFallback = async (): Promise<boolean> => {
        const ctx = getSharedAudioContext();
        if (!ctx || !bytes || bytes.length === 0) return false;
        try {
          if (ctx.state === "suspended") {
            await ctx.resume();
          }
          const audioBuffer = await ctx.decodeAudioData(bytes.slice().buffer);
          const durationMs = audioBuffer.duration * 1000;
          const stepState = { lastEmittedStepIdx: -1, lastEmitPerfMs: 0 };

          return await new Promise<boolean>((resolveWebAudio) => {
            const source = ctx.createBufferSource();
            const gainNode = ctx.createGain();
            source.buffer = audioBuffer;
            source.playbackRate.value = safeRate;
            source.connect(gainNode);
            gainNode.connect(ctx.destination);

            let webSettled = false;
            let webRafId: number | null = null;
            let accumulatedMediaSec = 0;
            let segmentStartCtxSec = ctx.currentTime;
            let isWebPaused = false;

            const stopWebAudioLoop = () => {
              if (webRafId !== null) {
                cancelAnimationFrame(webRafId);
                webRafId = null;
              }
            };

            const finishWebAudio = (playedOk: boolean) => {
              if (webSettled) return;
              webSettled = true;
              stopWebAudioLoop();
              if (activeWebAudioControls === controls) {
                activeWebAudioControls = null;
              }
              resolveWebAudio(playedOk);
            };

            const controls = {
              pause: () => {
                if (webSettled || isWebPaused) return;
                isWebPaused = true;
                accumulatedMediaSec += Math.max(0, ctx.currentTime - segmentStartCtxSec) * safeRate;
                stopWebAudioLoop();
                ctx.suspend().catch(() => {});
              },
              resume: () => {
                if (webSettled || !isWebPaused) return;
                isWebPaused = false;
                ctx.resume().then(() => {
                  segmentStartCtxSec = ctx.currentTime;
                  if (!webSettled && onBoundary) {
                    webRafId = requestAnimationFrame(webTick);
                  }
                }).catch(() => {});
              },
              stop: () => {
                try { source.onended = null; source.stop(); } catch {}
                finishWebAudio(true);
              },
              fadeOut: (durationMs: number) => new Promise<void>((resolveFade) => {
                const now = ctx.currentTime;
                gainNode.gain.cancelScheduledValues(now);
                gainNode.gain.setValueAtTime(gainNode.gain.value, now);
                gainNode.gain.linearRampToValueAtTime(0, now + durationMs / 1000);
                window.setTimeout(resolveFade, durationMs);
              })
            };
            activeWebAudioControls = controls;

            const webTick = () => {
              if (webSettled || isWebPaused) return;
              const currentSec = accumulatedMediaSec + Math.max(0, ctx.currentTime - segmentStartCtxSec) * safeRate;
              emitStepAtMediaMs(currentSec * 1000, durationMs, stepState);
              options?.onProgress?.(currentSec / safeRate, audioBuffer.duration / safeRate);
              if (currentSec < audioBuffer.duration) {
                webRafId = requestAnimationFrame(webTick);
              }
            };

            const startOffsetMedia = Math.min(requestedStartMediaSec, Math.max(0, audioBuffer.duration - 0.05));
            accumulatedMediaSec = startOffsetMedia;
            source.onended = () => finishWebAudio(true);
            if (onStart) onStart();
            source.start(0, startOffsetMedia);
            options?.onProgress?.(startOffsetMedia / safeRate, audioBuffer.duration / safeRate);
            if (onBoundary) {
              emitStepAtMediaMs(startOffsetMedia * 1000, durationMs, stepState);
              webRafId = requestAnimationFrame(webTick);
            }
          });
        } catch {
          return false;
        }
      };

      return new Promise((resolve) => {
        const audio = getSharedAudioElement() || new Audio();
        audio.onloadedmetadata = null;
        audio.onplay = null;
        audio.ontimeupdate = null;
        audio.onpause = null;
        audio.onended = null;
        audio.onerror = null;
        delete audio.dataset.silentUnlock;
        audio.muted = false;
        audio.pause();
        audio.src = blobUrl;
        audio.playbackRate = safeRate;
        currentAudioElement = audio;

        let settled = false;
        let started = false;
        let pendingInitialSeek = requestedStartMediaSec;
        const stepState = { lastEmittedStepIdx: -1, lastEmitPerfMs: 0 };

        const seekHandler = (targetPlaybackSec: number): boolean => {
          if (currentAudioElement !== audio || settled) return false;
          const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (cachedDurationSec || 0);
          if (dur <= 0) return false;
          const targetMediaSec = Math.max(0, Math.min(targetPlaybackSec * safeRate, Math.max(0, dur - 0.04)));
          audio.currentTime = targetMediaSec;
          stepState.lastEmittedStepIdx = -1;
          emitStepAtMediaMs(targetMediaSec * 1000, dur * 1000, stepState);
          options?.onProgress?.(targetMediaSec / safeRate, dur / safeRate);
          return true;
        };
        activeAudioSeekFn = seekHandler;

        const finishAudio = () => {
          if (settled) return;
          settled = true;
          if (activeSpeechResolver === finishAudio) {
            activeSpeechResolver = null;
          }
          if (activeAudioSeekFn === seekHandler) {
            activeAudioSeekFn = null;
          }
          cleanupRaf();
          if (currentAudioElement === audio) {
            currentAudioElement = null;
          }
          resolve();
        };
        activeSpeechResolver = finishAudio;

        const emitProgressAndBoundary = () => {
          if (!audio || audio.paused || audio.ended) return;
          const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (cachedDurationSec || 0);
          if (dur > 0) {
            options?.onProgress?.(audio.currentTime / safeRate, dur / safeRate);
          }
          if (onBoundary) {
            emitStepAtMediaMs(audio.currentTime * 1000, (dur > 0 ? dur : 0) * 1000, stepState);
          }
        };

        const tickLoop = () => {
          if (currentAudioElement !== audio) return;
          emitProgressAndBoundary();
          if (!audio.paused && !audio.ended) {
            currentRafId = requestAnimationFrame(tickLoop);
          }
        };

        audio.onloadedmetadata = () => {
          audio.playbackRate = safeRate;
          const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (cachedDurationSec || 0);
          if (pendingInitialSeek > 0 && dur > 0) {
            const clamped = Math.min(pendingInitialSeek, Math.max(0, dur - 0.04));
            pendingInitialSeek = 0;
            audio.currentTime = clamped;
          }
          if (onBoundary && !syntheticFallbackBuilt && dur > 0) {
            charTimeline = buildWeightedFallbackTimeline(cleanText, dur * 1000);
            syntheticFallbackBuilt = true;
          }
          if (dur > 0) {
            options?.onProgress?.(audio.currentTime / safeRate, dur / safeRate);
          }
        };

        audio.onplay = () => {
          audio.playbackRate = safeRate;
          if (!started) {
            started = true;
            if (onStart) onStart();
          }
          emitProgressAndBoundary();
          if (currentRafId !== null) cancelAnimationFrame(currentRafId);
          currentRafId = requestAnimationFrame(tickLoop);
        };

        audio.ontimeupdate = emitProgressAndBoundary;

        const cleanupRaf = () => {
          if (currentRafId !== null) {
            cancelAnimationFrame(currentRafId);
            currentRafId = null;
          }
        };

        audio.onpause = cleanupRaf;

        audio.onended = finishAudio;

        const triggerSynthFallback = () => {
          if (settled) return;
          cleanupRaf();
          if (currentAudioElement === audio) {
            currentAudioElement = null;
          }
          settled = true;
          // Thử phát bằng Web Audio API trước khi rớt xuống giọng hệ thống để giữ đúng giọng Xiaoxiao/Yunxi
          playViaWebAudioFallback().then((playedViaWebAudio) => {
            if (activeSpeechResolver === finishAudio) {
              activeSpeechResolver = null;
            }
            if (playedViaWebAudio) {
              resolve();
            } else {
              fallbackToSpeechSynthesis().then(resolve);
            }
          });
        };

        audio.onerror = triggerSynthFallback;

        audio.play().catch(triggerSynthFallback);
      });
    }
  } catch {
    // If network fails or timed out, fallback to browser SpeechSynthesis
  }

  return fallbackToSpeechSynthesis();
};

export interface CuratedVoice {
  id: string;
  name: string;
  uri: string;
  gender: 'Nữ' | 'Nam' | string;
  description?: string;
}

/**
 * 2 giọng đọc chuẩn duy nhất được sử dụng trong toàn bộ ứng dụng:
 * 1. 晓晓 (Xiaoxiao) - Giọng Nữ Chuẩn
 * 2. 云希 (Yunxi) - Giọng Nam Chuẩn
 */
export const DEFAULT_CURATED_CHINESE_VOICES: CuratedVoice[] = [
  { 
    id: 'zh-CN-XiaoxiaoNeural', 
    name: '晓晓 Online (Natural) - Chinese (Mandarin, Simplified)', 
    uri: 'zh-CN-XiaoxiaoNeural', 
    gender: 'Nữ', 
    description: 'Giọng Nữ chuẩn Phổ thông (Xiaoxiao)' 
  },
  { 
    id: 'zh-CN-YunxiNeural', 
    name: '云希 Online (Natural) - Chinese (Mandarin, Simplified)', 
    uri: 'zh-CN-YunxiNeural', 
    gender: 'Nam', 
    description: 'Giọng Nam chuẩn Phổ thông (Yunxi)' 
  }
];

/**
 * Chỉ trả về đúng 2 giọng đọc chuẩn Xiaoxiao và Yunxi trong toàn bộ app
 */
export const getCuratedChineseVoices = (): CuratedVoice[] => {
  return [...DEFAULT_CURATED_CHINESE_VOICES];
};

export interface DialogueTurn {
  speakerTag: string;
  gender: 'male' | 'female' | 'other';
  voiceURI: string;
  tagStartIndex: number;
  tagEndIndex: number;
  speechStartIndex: number;
  speechEndIndex: number;
  speechText: string;
}

/**
 * Phân tích đoạn hội thoại giữa 2 người (Nam & Nữ):
 * - Nam: giọng đọc Yunxi (zh-CN-YunxiNeural)
 * - Nữ: giọng đọc Xiaoxiao (zh-CN-XiaoxiaoNeural)
 * - Không đọc từ '男' và '女' (hoặc tiền tố người nói) ở trước câu thoại
 */
export function parseDialogueTurns(fullText: string, defaultVoiceURI?: string): DialogueTurn[] {
  if (!fullText || !fullText.trim()) return [];

  const regex = /(?:^|[\r\n]+|[。！？!?…\s]\s*)([^\r\n:：。！？!?…，,、]{0,10}?(男|女)[^\r\n:：。！？!?…，,、]{0,10}?\s*[:：]\s*)/g;
  
  const matches: Array<{ tagStr: string; genderChar: string; tagStart: number; speechStart: number }> = [];
  let m: RegExpExecArray | null;

  while ((m = regex.exec(fullText)) !== null) {
    const fullMatch = m[0];
    const tagStr = m[1];
    const genderChar = m[2];
    
    // An toàn: nếu tiền tố chứa cả 男 và 女 (như 男女) thì không phải người nói đơn lẻ
    if (tagStr.includes('男') && tagStr.includes('女')) {
      continue;
    }

    const tagStart = m.index + fullMatch.lastIndexOf(tagStr);
    const speechStart = tagStart + tagStr.length;
    matches.push({ tagStr, genderChar, tagStart, speechStart });
  }

  if (matches.length === 0) {
    return [];
  }

  const turns: DialogueTurn[] = [];

  // Nếu có phần mở đầu trước lượt thoại đầu tiên
  if (matches[0].tagStart > 0) {
    const introText = fullText.substring(0, matches[0].tagStart);
    if (introText.trim().length > 0) {
      turns.push({
        speakerTag: '',
        gender: 'other',
        voiceURI: defaultVoiceURI || 'zh-CN-XiaoxiaoNeural',
        tagStartIndex: 0,
        tagEndIndex: 0,
        speechStartIndex: 0,
        speechEndIndex: matches[0].tagStart,
        speechText: introText
      });
    }
  }

  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    const next = matches[i + 1];
    const speechEnd = next ? next.tagStart : fullText.length;
    const speechText = fullText.substring(cur.speechStart, speechEnd);

    const isMale = cur.genderChar === '男';
    const voice = isMale ? 'zh-CN-YunxiNeural' : 'zh-CN-XiaoxiaoNeural';

    turns.push({
      speakerTag: cur.tagStr,
      gender: isMale ? 'male' : 'female',
      voiceURI: voice,
      tagStartIndex: cur.tagStart,
      tagEndIndex: cur.speechStart,
      speechStartIndex: cur.speechStart,
      speechEndIndex: speechEnd,
      speechText: speechText
    });
  }

  return turns;
}

