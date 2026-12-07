import { Token } from "../types";
import { parseDialogueTurns } from "./speech";

export interface ContentUnit {
  type: "single" | "group";
  index: number;
  indices?: number[];
}

export interface SentenceGroup {
  /** Index inside sentenceGroups array */
  rowIndex: number;
  /** First and last token indices belonging to this rendered sentence row */
  firstTokenIndex: number;
  lastTokenIndex: number;
  /** First token index of spoken content (excluding speaker prefix) */
  firstContentTokenIndex: number;
  /** Token indices belonging to an inline speaker prefix such as 男：/女： */
  speakerTokenIndices: number[];
  /** Auto-injected speaker prefix from dialogueLinePrefixMap, if any */
  prefixGender?: "male" | "female";
  prefixAnchorIndex?: number;
  /** Content tokens grouped with attachable trailing punctuation */
  contentUnits: ContentUnit[];
  /** Extracted Chinese/content text (excluding speaker tags) for translation */
  zhText: string;
  /** Paragraph gap divider needed right before this row (due to blank lines in source text) */
  gapBefore: boolean;
}

/** Kiểm tra token tại vị trí idx có phải dấu kết thúc câu (., ?, !) cần tách xuống hàng hay không (loại trừ số thập phân và dấu ...). */
export function isSentenceBreakTokenAt(tokens: Token[], idx: number): boolean {
  const tok = tokens[idx];
  if (!tok || tok.text.includes("\n") || tok.text.includes("\r")) {
    return false;
  }
  const txt = tok.text.trim();
  if (!txt) return false;
  if (tok.type !== "punctuation" && !/^[。？！.?!]+$/.test(txt)) {
    return false;
  }
  const isDotDecimal =
    txt === "." &&
    idx > 0 &&
    /\d$/.test(tokens[idx - 1].text) &&
    idx < tokens.length - 1 &&
    /^\d/.test(tokens[idx + 1].text);
  if (isDotDecimal) return false;
  if (
    (txt === "." && idx + 1 < tokens.length && tokens[idx + 1].text.trim().startsWith(".")) ||
    (txt.includes("..") && !/[。？！?!]/.test(txt))
  ) {
    return false;
  }
  return /[。？！.?!]/.test(txt);
}

export function isAttachableTrailingPunc(t: Token): boolean {
  return (
    t.type === "punctuation" &&
    !t.text.includes("\n") &&
    !t.text.includes("\r") &&
    /^[，。！？、；：”’」』）)》】,.!?;:\s]+$/.test(t.text)
  );
}

export function isTranslatableSentenceText(zhText: string): boolean {
  return /[\u4e00-\u9fa5a-zA-Z0-9]/.test(zhText);
}

export function computeDialogueTokenMetadata(
  tokens: Token[],
  providedIndices?: number[]
): {
  tokenIndices: number[];
  dialogueLinePrefixMap: Map<number, "male" | "female">;
  tokenGenderArray: Array<"male" | "female" | "other">;
  isSpeakerTagArr: boolean[];
} {
  let tokenIndices: number[];
  if (providedIndices && providedIndices.length === tokens.length) {
    tokenIndices = providedIndices;
  } else {
    let currStart = 0;
    tokenIndices = tokens.map((t) => {
      const s = currStart;
      currStart += t.text.length;
      return s;
    });
  }

  const isNewlineTok = (t: Token) => t.text.includes("\n") || t.text.includes("\r");
  const isInlineSpaceTok = (t: Token) => t.type === "whitespace" && !isNewlineTok(t);
  const isClosingAttachPunc = (t: Token) =>
    (t.type === "punctuation" || /^["”’」』）)》】！？!。]+$/.test(t.text.trim())) &&
    /^["”’」』）)》】！？!。\.\s]*$/.test(t.text) &&
    t.text.trim().length > 0 &&
    !isNewlineTok(t);

  const plainText = (Array.isArray(tokens) ? tokens : []).map((t) => t?.text || "").join("");
  const dTurns = parseDialogueTurns(plainText);
  const hasDialogue = dTurns.some((t) => t.gender === "male" || t.gender === "female");
  const dialogueLinePrefixMap = new Map<number, "male" | "female">();
  const tokenGenderArray: Array<"male" | "female" | "other"> = new Array(tokens.length).fill("other");
  const isSpeakerTagArr: boolean[] = new Array(tokens.length).fill(false);

  if (hasDialogue) {
    for (let i = 0; i < tokens.length; i++) {
      const charIdx = tokenIndices[i];
      const turn = dTurns.find((tr) => charIdx >= tr.tagStartIndex && charIdx < tr.speechEndIndex);
      if (turn) {
        tokenGenderArray[i] = turn.gender;
        if (charIdx < turn.speechStartIndex && !isInlineSpaceTok(tokens[i]) && !isNewlineTok(tokens[i])) {
          isSpeakerTagArr[i] = true;
        }
      }
    }

    let atLineStart = true;
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (isNewlineTok(tok)) {
        atLineStart = true;
        continue;
      }
      if (atLineStart) {
        if (isInlineSpaceTok(tok)) continue;
        const charIdx = tokenIndices[i];
        const turn = dTurns.find((tr) => charIdx >= tr.speechStartIndex && charIdx < tr.speechEndIndex);
        if (turn && (turn.gender === "male" || turn.gender === "female")) {
          dialogueLinePrefixMap.set(i, turn.gender);
        }
        atLineStart = false;
      }
      if (isSentenceBreakTokenAt(tokens, i)) {
        let endIdx = i;
        while (endIdx + 1 < tokens.length && isClosingAttachPunc(tokens[endIdx + 1])) {
          endIdx++;
        }
        i = endIdx;
        atLineStart = true;
      }
    }
  }

  return { tokenIndices, dialogueLinePrefixMap, tokenGenderArray, isSpeakerTagArr };
}

export function groupTokensIntoSentences(
  tokens: Token[],
  isSpeakerTagArr: boolean[],
  dialogueLinePrefixMap: Map<number, "male" | "female">
): SentenceGroup[] {
  const groups: SentenceGroup[] = [];
  let speakerIndices: number[] = [];
  let prefixGender: "male" | "female" | undefined;
  let prefixAnchorIndex: number | undefined;
  let contentUnits: ContentUnit[] = [];
  let zhParts: string[] = [];
  let skipLeadingNewlineAfterBreak = false;
  let pendingGapBefore = false;

  const isInlineSpace = (t: Token) =>
    t.type === "whitespace" && !t.text.includes("\n") && !t.text.includes("\r");

  const flushRow = () => {
    if (
      speakerIndices.length === 0 &&
      contentUnits.length === 0 &&
      prefixGender === undefined
    ) {
      return;
    }
    const zhText = zhParts.join("").replace(/\s+/g, " ").trim();
    const contentTokenStart =
      contentUnits.length > 0 ? contentUnits[0].index : (speakerIndices[0] ?? 0);
    const allIndices: number[] = [...speakerIndices];
    for (const u of contentUnits) {
      if (u.type === "group" && u.indices) {
        allIndices.push(...u.indices);
      } else {
        allIndices.push(u.index);
      }
    }
    let firstTokenIndex = allIndices.length > 0 ? allIndices[0] : 0;
    let lastTokenIndex = firstTokenIndex;
    for (let idxPos = 1; idxPos < allIndices.length; idxPos++) {
      const val = allIndices[idxPos];
      if (val < firstTokenIndex) firstTokenIndex = val;
      if (val > lastTokenIndex) lastTokenIndex = val;
    }
    groups.push({
      rowIndex: groups.length,
      firstTokenIndex,
      lastTokenIndex,
      firstContentTokenIndex: contentTokenStart,
      speakerTokenIndices: speakerIndices,
      prefixGender,
      prefixAnchorIndex,
      contentUnits,
      zhText,
      gapBefore: pendingGapBefore,
    });
    speakerIndices = [];
    prefixGender = undefined;
    prefixAnchorIndex = undefined;
    contentUnits = [];
    zhParts = [];
    pendingGapBefore = false;
  };

  for (let i = 0; i < tokens.length; i++) {
    const cur = tokens[i];
    if (cur.text.includes("\n") || cur.text.includes("\r")) {
      const nlCount = (cur.text.match(/\r\n|\r|\n/g) || []).length;
      const hadOpenRow =
        speakerIndices.length > 0 ||
        contentUnits.length > 0 ||
        prefixGender !== undefined;
      if (hadOpenRow) {
        flushRow();
      }
      const consumed = hadOpenRow || skipLeadingNewlineAfterBreak ? 1 : 0;
      if (nlCount - consumed >= 1 && groups.length > 0) {
        pendingGapBefore = true;
      }
      skipLeadingNewlineAfterBreak = false;
      while (i + 1 < tokens.length && isInlineSpace(tokens[i + 1])) {
        i++;
      }
      continue;
    }

    skipLeadingNewlineAfterBreak = false;

    if (contentUnits.length === 0 && isSpeakerTagArr[i]) {
      speakerIndices.push(i);
      let j = i + 1;
      while (
        j < tokens.length &&
        isAttachableTrailingPunc(tokens[j]) &&
        isSpeakerTagArr[j]
      ) {
        speakerIndices.push(j);
        j++;
      }
      let k = j;
      while (k < tokens.length && isInlineSpace(tokens[k])) {
        k++;
      }
      i = k - 1;
      continue;
    }

    if (
      speakerIndices.length === 0 &&
      contentUnits.length === 0 &&
      prefixGender === undefined
    ) {
      const pGender = dialogueLinePrefixMap.get(i);
      if (pGender) {
        prefixGender = pGender;
        prefixAnchorIndex = i;
      }
    }

    let lastRenderedIdx = i;
    let hasSentenceBreak = false;

    if (
      cur.type === "word" &&
      i + 1 < tokens.length &&
      isAttachableTrailingPunc(tokens[i + 1])
    ) {
      const indices: number[] = [i];
      zhParts.push(cur.text);
      let j = i + 1;
      while (j < tokens.length && isAttachableTrailingPunc(tokens[j])) {
        if (isSentenceBreakTokenAt(tokens, j)) hasSentenceBreak = true;
        indices.push(j);
        zhParts.push(tokens[j].text);
        j++;
      }
      contentUnits.push({ type: "group", index: i, indices });
      lastRenderedIdx = j - 1;
    } else {
      if (isSentenceBreakTokenAt(tokens, i)) hasSentenceBreak = true;
      contentUnits.push({ type: "single", index: i });
      zhParts.push(cur.text);
    }

    if (hasSentenceBreak) {
      flushRow();
      skipLeadingNewlineAfterBreak = true;
      let k = lastRenderedIdx + 1;
      while (k < tokens.length && isInlineSpace(tokens[k])) {
        k++;
      }
      i = k - 1;
    } else if (isSpeakerTagArr[lastRenderedIdx]) {
      let k = lastRenderedIdx + 1;
      while (k < tokens.length && isInlineSpace(tokens[k])) {
        k++;
      }
      i = k - 1;
    } else {
      i = lastRenderedIdx;
    }
  }

  flushRow();
  return groups;
}

const MAX_CACHE_ENTRIES = 80;
const SENTENCE_CACHE_STORAGE_KEY = "chinese_app_sentence_translations_v1";
const passageTranslationCache = new Map<string, Record<number, string>>();
const inFlightPassageTranslations = new Map<string, Promise<Record<number, string>>>();
let hasHydratedStorageCache = false;

function ensureCacheHydrated() {
  if (hasHydratedStorageCache) return;
  hasHydratedStorageCache = true;
  if (typeof localStorage === "undefined") return;
  try {
    const raw = localStorage.getItem(SENTENCE_CACHE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;
    for (const entry of parsed) {
      if (Array.isArray(entry) && typeof entry[0] === "string" && entry[1] && typeof entry[1] === "object") {
        passageTranslationCache.set(entry[0], entry[1]);
      }
    }
  } catch {}
}

function persistStorageCache() {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(
      SENTENCE_CACHE_STORAGE_KEY,
      JSON.stringify(Array.from(passageTranslationCache.entries()))
    );
  } catch {
    // Trim oldest half if quota exceeded
    const keys = Array.from(passageTranslationCache.keys());
    const trimCount = Math.ceil(keys.length / 2);
    for (let i = 0; i < trimCount; i++) {
      passageTranslationCache.delete(keys[i]);
    }
    try {
      localStorage.setItem(
        SENTENCE_CACHE_STORAGE_KEY,
        JSON.stringify(Array.from(passageTranslationCache.entries()))
      );
    } catch {}
  }
}

export function buildSentenceCacheKey(sentences: Array<{ rowIndex: number; zhText: string }>): string {
  return sentences.map((s) => `${s.rowIndex}:${s.zhText}`).join("\n");
}

export function getCachedPassageTranslations(cacheKey: string): Record<number, string> | undefined {
  ensureCacheHydrated();
  return passageTranslationCache.get(cacheKey);
}

function savePassageTranslationCache(cacheKey: string, map: Record<number, string>) {
  ensureCacheHydrated();
  if (passageTranslationCache.has(cacheKey)) {
    passageTranslationCache.delete(cacheKey);
  } else if (passageTranslationCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = passageTranslationCache.keys().next().value;
    if (oldestKey !== undefined) {
      passageTranslationCache.delete(oldestKey);
    }
  }
  passageTranslationCache.set(cacheKey, map);
  persistStorageCache();
}

async function translateSingleFallback(zhText: string, signal?: AbortSignal): Promise<string> {
  const res = await fetch("/api/translate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: zhText }),
    signal,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.text()).trim();
}

export async function translateSentenceBatch(
  entries: Array<{ rowIndex: number; zhText: string }>,
  options?: {
    cacheKey?: string;
    contextSummary?: string;
    signal?: AbortSignal;
    onPartialUpdate?: (partial: Record<number, string>) => void;
  }
): Promise<Record<number, string>> {
  const translatable = entries.filter((e) => isTranslatableSentenceText(e.zhText));
  if (translatable.length === 0) return {};

  ensureCacheHydrated();
  const cacheKey = options?.cacheKey || buildSentenceCacheKey(translatable);
  const cached = passageTranslationCache.get(cacheKey);
  if (cached && translatable.every((e) => Boolean(cached[e.rowIndex]))) {
    return cached;
  }

  const existingInFlight = inFlightPassageTranslations.get(cacheKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const taskPromise = (async (): Promise<Record<number, string>> => {
    const resultMap: Record<number, string> = cached ? { ...cached } : {};
    const CHUNK_SIZE = 25;

    for (let start = 0; start < translatable.length; start += CHUNK_SIZE) {
      if (options?.signal?.aborted) break;
      const chunk = translatable.slice(start, start + CHUNK_SIZE);
      const pendingIndices: number[] = [];

      let batchSucceeded = false;
      try {
        const res = await fetch("/api/translate-sentences", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sentences: chunk.map((c) => c.zhText),
            contextSummary: options?.contextSummary,
          }),
          signal: options?.signal,
        });

        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data?.translations)) {
            batchSucceeded = true;
            chunk.forEach((item, localIdx) => {
              const vi =
                typeof data.translations[localIdx] === "string"
                  ? data.translations[localIdx].trim()
                  : "";
              if (vi) {
                resultMap[item.rowIndex] = vi;
              } else {
                pendingIndices.push(localIdx);
              }
            });
          }
        }
      } catch (err: any) {
        if (err?.name === "AbortError") throw err;
      }

      if (!batchSucceeded) {
        chunk.forEach((_, localIdx) => pendingIndices.push(localIdx));
      }

      // Fallback for any sentence missing from batch response
      if (pendingIndices.length > 0 && !options?.signal?.aborted) {
        const CONCURRENCY = 3;
        for (let idx = 0; idx < pendingIndices.length; idx += CONCURRENCY) {
          const slice = pendingIndices.slice(idx, idx + CONCURRENCY);
          await Promise.all(
            slice.map(async (localIdx) => {
              const item = chunk[localIdx];
              try {
                const vi = await translateSingleFallback(item.zhText, options?.signal);
                if (vi) resultMap[item.rowIndex] = vi;
              } catch (err: any) {
                if (err?.name === "AbortError") throw err;
              }
            })
          );
        }
      }

      savePassageTranslationCache(cacheKey, { ...resultMap });
      options?.onPartialUpdate?.({ ...resultMap });
    }

    return resultMap;
  })();

  inFlightPassageTranslations.set(cacheKey, taskPromise);
  try {
    return await taskPromise;
  } finally {
    inFlightPassageTranslations.delete(cacheKey);
  }
}

export async function prewarmSentenceTranslationsForTokens(
  tokens: Token[],
  signal?: AbortSignal,
  maxWaitMs?: number
): Promise<Record<number, string>> {
  if (!tokens || tokens.length === 0) return {};
  const { dialogueLinePrefixMap, isSpeakerTagArr } = computeDialogueTokenMetadata(tokens);
  const sentenceGroups = groupTokensIntoSentences(tokens, isSpeakerTagArr, dialogueLinePrefixMap);
  const translatable = sentenceGroups.filter((g) => isTranslatableSentenceText(g.zhText));
  if (translatable.length === 0) return {};

  const cacheKey = buildSentenceCacheKey(
    sentenceGroups.map((g) => ({ rowIndex: g.rowIndex, zhText: g.zhText }))
  );
  const cached = getCachedPassageTranslations(cacheKey);
  if (cached && translatable.every((g) => Boolean(cached[g.rowIndex]))) {
    return cached;
  }

  const contextSummary = sentenceGroups
    .map((g) => g.zhText)
    .filter(Boolean)
    .join(" ")
    .slice(0, 800);

  const task = translateSentenceBatch(
    translatable.map((g) => ({ rowIndex: g.rowIndex, zhText: g.zhText })),
    {
      cacheKey,
      contextSummary,
      signal,
    }
  );

  if (maxWaitMs && maxWaitMs > 0) {
    return Promise.race([
      task,
      new Promise<Record<number, string>>((resolve) =>
        setTimeout(() => resolve(getCachedPassageTranslations(cacheKey) || {}), maxWaitMs)
      ),
    ]);
  }

  return task;
}
