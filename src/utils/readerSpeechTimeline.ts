import { Token } from "../types";
import { parseDialogueTurns, getCachedSpeechDurationSec, getCachedCharStartSec } from "./speech";
import {
  SentenceGroup,
  computeDialogueTokenMetadata,
  groupTokensIntoSentences,
  isTranslatableSentenceText,
} from "./sentenceTranslation";

export interface SpeechPlanSegment {
  index: number;
  rawStartIndex: number;
  rawEndIndex: number;
  optimizedText: string;
  charMap: Map<number, number>;
  firstActualCharIndex: number;
  voiceURI: string;
  estDurationSec: number;
  realDurationSec: number | null;
  gapAfterSec: number;
}

export const READER_SPEECH_RATE = 0.9;
export const DIALOGUE_TURN_GAP_SEC = 0.3;

export function estimateTextDurationSec(
  optimizedText: string,
  rate: number = READER_SPEECH_RATE
): number {
  let baseUnits = 0;
  for (const ch of Array.from(optimizedText)) {
    if (/[，,、；;]/.test(ch)) {
      baseUnits += 0.16;
    } else if (/[。！？!?.…]/.test(ch)) {
      baseUnits += 0.3;
    } else if (/[\u4e00-\u9fa5]/.test(ch)) {
      baseUnits += 0.24;
    } else if (/[a-zA-Z0-9]/.test(ch)) {
      baseUnits += 0.14;
    } else {
      baseUnits += 0.08;
    }
  }
  return Math.max(0.6, baseUnits / Math.max(0.25, rate));
}

export function buildOptimizedSpeechSegment(rawText: string, baseStartIndex: number) {
  let optimizedText = "";
  const charMap = new Map<number, number>();
  for (let j = 0; j < rawText.length; j++) {
    const actualCharIndex = baseStartIndex + j;
    const ch = rawText[j];
    if (ch === "\n" || ch === "\r") {
      optimizedText += "，";
      charMap.set(optimizedText.length - 1, actualCharIndex);
    } else if (ch === " " || ch === "\t") {
      // Skip whitespace to align indices with TTS boundary events
    } else {
      optimizedText += ch;
      charMap.set(optimizedText.length - 1, actualCharIndex);
    }
  }
  const firstActualCharIndex = charMap.get(0) ?? baseStartIndex;
  return { optimizedText, charMap, firstActualCharIndex };
}

export function buildParagraphSpeechPlan(
  activeTokens: Token[],
  defaultVoiceURI: string,
  knownDurations?: Map<string, number>
): { hasDialogue: boolean; segments: SpeechPlanSegment[] } {
  const plainChineseText = (Array.isArray(activeTokens) ? activeTokens : []).map((t) => t?.text || "").join("");
  if (!plainChineseText.trim()) {
    return { hasDialogue: false, segments: [] };
  }

  const dialogueTurns = parseDialogueTurns(plainChineseText, defaultVoiceURI);
  const hasDialogue = dialogueTurns.some((t) => t.gender === "male" || t.gender === "female");
  const segments: SpeechPlanSegment[] = [];

  if (hasDialogue) {
    for (const turn of dialogueTurns) {
      if (!turn.speechText.trim()) continue;
      const { optimizedText, charMap, firstActualCharIndex } = buildOptimizedSpeechSegment(
        turn.speechText,
        turn.speechStartIndex
      );
      if (!optimizedText.trim()) continue;
      const cacheKey = `${turn.voiceURI}:${optimizedText}`;
      const cachedReal =
        knownDurations?.get(cacheKey) ??
        getCachedSpeechDurationSec(optimizedText, READER_SPEECH_RATE, turn.voiceURI);
      segments.push({
        index: segments.length,
        rawStartIndex: turn.speechStartIndex,
        rawEndIndex: turn.speechEndIndex,
        optimizedText,
        charMap,
        firstActualCharIndex,
        voiceURI: turn.voiceURI,
        estDurationSec: estimateTextDurationSec(optimizedText, READER_SPEECH_RATE),
        realDurationSec: cachedReal,
        gapAfterSec: DIALOGUE_TURN_GAP_SEC,
      });
    }
    if (segments.length > 0) {
      segments[segments.length - 1].gapAfterSec = 0;
    }
  } else {
    const { optimizedText, charMap, firstActualCharIndex } = buildOptimizedSpeechSegment(
      plainChineseText,
      0
    );
    if (optimizedText.trim()) {
      const cacheKey = `${defaultVoiceURI}:${optimizedText}`;
      const cachedReal =
        knownDurations?.get(cacheKey) ??
        getCachedSpeechDurationSec(optimizedText, READER_SPEECH_RATE, defaultVoiceURI);
      segments.push({
        index: 0,
        rawStartIndex: 0,
        rawEndIndex: plainChineseText.length,
        optimizedText,
        charMap,
        firstActualCharIndex,
        voiceURI: defaultVoiceURI,
        estDurationSec: estimateTextDurationSec(optimizedText, READER_SPEECH_RATE),
        realDurationSec: cachedReal,
        gapAfterSec: 0,
      });
    }
  }

  return { hasDialogue, segments };
}

export function computeSentenceStartTimes(
  sentenceGroups: SentenceGroup[],
  tokenIndices: number[],
  segments: SpeechPlanSegment[]
): Record<number, number> {
  const result: Record<number, number> = {};
  if (sentenceGroups.length === 0 || segments.length === 0) return result;

  for (const group of sentenceGroups) {
    if (group.rowIndex === 0) {
      result[group.rowIndex] = 0;
      continue;
    }
    const anchorCharIdx =
      tokenIndices[group.firstContentTokenIndex] ??
      tokenIndices[group.firstTokenIndex] ??
      0;

    let matchedSegIdx = segments.findIndex(
      (seg) => anchorCharIdx >= seg.rawStartIndex && anchorCharIdx < seg.rawEndIndex
    );
    if (matchedSegIdx === -1) {
      for (let i = segments.length - 1; i >= 0; i--) {
        if (anchorCharIdx >= segments[i].rawStartIndex) {
          matchedSegIdx = i;
          break;
        }
      }
      if (matchedSegIdx === -1) matchedSegIdx = 0;
    }

    const seg = segments[matchedSegIdx];
    const segStartSec = getSegmentStartSec(segments, matchedSegIdx);

    // Tìm vị trí ký tự đầu tiên của câu trong optimizedText của segment
    let optIdx = -1;
    for (const [k, rawIdx] of seg.charMap.entries()) {
      if (rawIdx >= anchorCharIdx) {
        optIdx = k;
        break;
      }
    }

    if (optIdx <= 0) {
      result[group.rowIndex] = segStartSec;
      continue;
    }

    const cachedExactOffset = getCachedCharStartSec(
      seg.optimizedText,
      optIdx,
      READER_SPEECH_RATE,
      seg.voiceURI
    );
    if (cachedExactOffset !== null) {
      result[group.rowIndex] = segStartSec + cachedExactOffset;
      continue;
    }

    const prefixText = seg.optimizedText.slice(0, optIdx);
    const prefixEst = estimateTextDurationSec(prefixText, READER_SPEECH_RATE);
    const segEst = Math.max(0.1, seg.estDurationSec);
    const ratio = Math.min(0.98, Math.max(0, prefixEst / segEst));
    result[group.rowIndex] = segStartSec + ratio * getSegmentResolvedDuration(seg);
  }

  return result;
}

export function getSegmentResolvedDuration(seg: SpeechPlanSegment): number {
  return seg.realDurationSec && seg.realDurationSec > 0
    ? seg.realDurationSec
    : seg.estDurationSec;
}

export function computeTotalTimelineDuration(segments: SpeechPlanSegment[]): number {
  let total = 0;
  for (let i = 0; i < segments.length; i++) {
    total += getSegmentResolvedDuration(segments[i]);
    if (i < segments.length - 1) {
      total += segments[i].gapAfterSec;
    }
  }
  return total;
}

export function getSegmentStartSec(segments: SpeechPlanSegment[], targetIdx: number): number {
  let acc = 0;
  for (let i = 0; i < targetIdx && i < segments.length; i++) {
    acc += getSegmentResolvedDuration(segments[i]) + segments[i].gapAfterSec;
  }
  return acc;
}

export function resolveSeekTargetInPlan(
  segments: SpeechPlanSegment[],
  targetGlobalSec: number
): { segmentIndex: number; localOffsetSec: number; clampedGlobalSec: number } | null {
  if (segments.length === 0) return null;
  const total = computeTotalTimelineDuration(segments);
  const clamped = Math.max(0, Math.min(targetGlobalSec, Math.max(0, total - 0.05)));
  let acc = 0;
  for (let i = 0; i < segments.length; i++) {
    const dur = getSegmentResolvedDuration(segments[i]);
    const gap = i < segments.length - 1 ? segments[i].gapAfterSec : 0;
    if (clamped < acc + dur + gap || i === segments.length - 1) {
      const localOffsetSec = Math.min(Math.max(0, clamped - acc), Math.max(0, dur - 0.05));
      return { segmentIndex: i, localOffsetSec, clampedGlobalSec: clamped };
    }
    acc += dur + gap;
  }
  return { segmentIndex: 0, localOffsetSec: 0, clampedGlobalSec: 0 };
}

export function resolveTimeForCharIndex(
  segments: SpeechPlanSegment[],
  charIndex: number
): number | null {
  if (segments.length === 0) return null;

  const normalizedCharIndex = Math.max(0, charIndex);
  let matchedSegIdx = segments.findIndex(
    (seg) => normalizedCharIndex >= seg.rawStartIndex && normalizedCharIndex < seg.rawEndIndex
  );

  if (matchedSegIdx === -1) {
    for (let i = segments.length - 1; i >= 0; i--) {
      if (normalizedCharIndex >= segments[i].rawStartIndex) {
        matchedSegIdx = i;
        break;
      }
    }
  }
  if (matchedSegIdx === -1) matchedSegIdx = 0;

  const seg = segments[matchedSegIdx];
  let optIdx = -1;
  for (const [optimizedIndex, rawIndex] of seg.charMap.entries()) {
    if (rawIndex >= normalizedCharIndex) {
      optIdx = optimizedIndex;
      break;
    }
  }
  if (optIdx <= 0) optIdx = 0;

  let localOffsetSec = 0;
  const cachedOffset = getCachedCharStartSec(
    seg.optimizedText,
    optIdx,
    READER_SPEECH_RATE,
    seg.voiceURI
  );
  if (cachedOffset !== null) {
    localOffsetSec = cachedOffset;
  } else {
    const segEst = Math.max(0.1, seg.estDurationSec);
    const prefixEst = estimateTextDurationSec(
      seg.optimizedText.slice(0, optIdx),
      READER_SPEECH_RATE
    );
    const ratio = Math.min(0.98, Math.max(0, prefixEst / segEst));
    localOffsetSec = ratio * getSegmentResolvedDuration(seg);
  }

  const segStartSec = getSegmentStartSec(segments, matchedSegIdx);
  const clampedLocal = Math.min(
    Math.max(0, localOffsetSec),
    Math.max(0, getSegmentResolvedDuration(seg) - 0.05)
  );
  return segStartSec + clampedLocal;
}

export function formatAudioTime(secs: number): string {
  if (!Number.isFinite(secs) || secs < 0) return "00:00";
  const total = Math.floor(secs);
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return `${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

export interface ReaderSentenceTimelineEntry {
  rowIndex: number;
  startSec: number;
  rowStartCharIndex: number;
  firstContentCharIndex: number;
  lastCharEndIndex: number;
  gender: 'male' | 'female' | 'other';
}

export function buildReaderSentenceTimeline(
  tokens: Token[],
  segments: SpeechPlanSegment[]
): ReaderSentenceTimelineEntry[] {
  if (tokens.length === 0) return [];
  const {
    tokenIndices,
    isSpeakerTagArr,
    dialogueLinePrefixMap,
    tokenGenderArray,
  } = computeDialogueTokenMetadata(tokens);

  const sentenceGroups = groupTokensIntoSentences(
    tokens,
    isSpeakerTagArr,
    dialogueLinePrefixMap
  );
  if (sentenceGroups.length === 0) return [];

  const sentenceStartTimes = computeSentenceStartTimes(
    sentenceGroups,
    tokenIndices,
    segments
  );

  const entries: ReaderSentenceTimelineEntry[] = [];
  for (const group of sentenceGroups) {
    if (!isTranslatableSentenceText(group.zhText)) continue;
    const rowStartCharIndex = tokenIndices[group.firstTokenIndex] ?? 0;
    const contentAnchorTokIdx =
      group.firstContentTokenIndex !== undefined
        ? group.firstContentTokenIndex
        : group.firstTokenIndex;
    const firstContentCharIndex = tokenIndices[contentAnchorTokIdx] ?? rowStartCharIndex;
    const lastTok = tokens[group.lastTokenIndex];
    const lastCharEndIndex =
      (tokenIndices[group.lastTokenIndex] ?? firstContentCharIndex) +
      (lastTok ? lastTok.text.length : 0);

    entries.push({
      rowIndex: group.rowIndex,
      startSec: sentenceStartTimes[group.rowIndex] ?? 0,
      rowStartCharIndex,
      firstContentCharIndex,
      lastCharEndIndex,
      gender:
        group.prefixGender ||
        (group.speakerTokenIndices.length > 0
          ? tokenGenderArray[group.speakerTokenIndices[0]] || 'other'
          : 'other'),
    });
  }
  return entries;
}

export function resolveActiveSentenceTimelineIndex(
  entries: ReaderSentenceTimelineEntry[],
  speakingCharIndex: number | null | undefined,
  audioElapsedSec: number
): number {
  if (entries.length === 0) return -1;

  if (speakingCharIndex !== null && speakingCharIndex !== undefined) {
    const exactIdx = entries.findIndex(
      (e) =>
        speakingCharIndex >= e.rowStartCharIndex &&
        speakingCharIndex < e.lastCharEndIndex
    );
    if (exactIdx !== -1) return exactIdx;

    let fallbackIdx = 0;
    for (let i = 0; i < entries.length; i++) {
      if (speakingCharIndex >= entries[i].rowStartCharIndex) {
        fallbackIdx = i;
      } else {
        break;
      }
    }
    return fallbackIdx;
  }

  if (audioElapsedSec <= 0.05) {
    return -1;
  }

  let timeIdx = 0;
  for (let i = 0; i < entries.length; i++) {
    if (audioElapsedSec + 0.02 >= entries[i].startSec) {
      timeIdx = i;
    } else {
      break;
    }
  }
  return timeIdx;
}
