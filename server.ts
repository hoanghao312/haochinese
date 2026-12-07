import express from "express";
import http from "http";
import path from "path";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI, Type } from "@google/genai";
import dotenv from "dotenv";
import { EdgeTTS } from "node-edge-tts";
import { synthesizeEdgeNeuralV2 } from "./server/edgeTtsV2";
import fs from "fs";
import os from "os";
import dns from "dns/promises";
import net from "net";
import { PRESEGMENTED_LESSONS_CACHE, offlineSegmentText } from "./server/fallbackData";
import { getHskLevel } from "./server/hskLookup";
import { decomposeWordInstantly, PRECOMPUTED_CHARACTERS, KANGXI_RADICALS } from "./src/data/hanziDecompositions";
import { pinyin } from "pinyin-pro";
import hanzi from "hanzi";

let isHanziInitialized = false;
function ensureHanziStarted() {
  if (!isHanziInitialized) {
    try {
      hanzi.start();
      isHanziInitialized = true;
    } catch (_) {}
  }
}

dotenv.config();

function injectHskLevels(tokens: any[]) {
  return tokens.map(token => {
    if (token.type === 'word' && !token.hskLevel) {
      const level = getHskLevel(token.text);
      if (level) {
        return { ...token, hskLevel: level };
      }
    }
    return token;
  });
}

function parseGeminiJson(text: string) {
  try {
    let cleaned = text.trim();
    const fencedMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fencedMatch && fencedMatch[1]) {
      cleaned = fencedMatch[1].trim();
    } else {
      cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
    }
    try {
      return JSON.parse(cleaned);
    } catch {
      const firstBrace = cleaned.indexOf("{");
      const firstBracket = cleaned.indexOf("[");
      let startIdx = -1;
      let closeChar = "}";
      if (firstBrace !== -1 && (firstBracket === -1 || firstBrace < firstBracket)) {
        startIdx = firstBrace;
      } else if (firstBracket !== -1) {
        startIdx = firstBracket;
        closeChar = "]";
      }
      if (startIdx !== -1) {
        const lastIdx = cleaned.lastIndexOf(closeChar);
        if (lastIdx > startIdx) {
          return JSON.parse(cleaned.slice(startIdx, lastIdx + 1));
        }
      }
      throw new Error("Invalid JSON structure from Gemini");
    }
  } catch (e) {
    console.log("Failed to parse Gemini JSON:", text);
    throw e;
  }
}

class LruCache<K, V> {
  private map = new Map<K, V>();
  constructor(private readonly maxEntries: number) {}
  has(key: K): boolean {
    return this.map.has(key);
  }
  get(key: K): V | undefined {
    if (!this.map.has(key)) return undefined;
    const val = this.map.get(key)!;
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }
  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey);
      }
    }
    this.map.set(key, value);
  }
}

function decodeJsSingleQuotedString(raw: string): string {
  return raw.replace(
    /\\(\r?\n|\r|u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([0-7]{1,3})|.)/g,
    (_match, seq: string, uBrace?: string, u4?: string, x2?: string, oct?: string) => {
      if (seq === "\n" || seq === "\r\n" || seq === "\r") return "";
      if (uBrace) return String.fromCodePoint(parseInt(uBrace, 16));
      if (u4) return String.fromCharCode(parseInt(u4, 16));
      if (x2) return String.fromCharCode(parseInt(x2, 16));
      if (oct) return String.fromCharCode(parseInt(oct, 8));
      switch (seq) {
        case "n": return "\n";
        case "r": return "\r";
        case "t": return "\t";
        case "b": return "\b";
        case "f": return "\f";
        case "v": return "\v";
        case "0": return "\0";
        default: return seq;
      }
    }
  );
}


// Initialize Gemini Client
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY || "MOCK_KEY_FOR_FALLBACK",
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    }
  }
});

// Candidate Flash models with prioritized fallback - healthy Gemini 3 Flash models first
const CANDIDATE_FLASH_MODELS = [
  "gemini-3-flash-preview",
  "gemini-3.1-flash-lite-preview",
  "gemini-3.1-flash-lite",
  "gemini-flash-lite-latest",
  "gemini-flash-latest",
  "gemini-2.5-flash",
];
const modelCooldownUntil = new Map<string, number>();
const PRIMARY_FLASH_MODEL = CANDIDATE_FLASH_MODELS[0];
const BACKUP_FLASH_MODEL = CANDIDATE_FLASH_MODELS[1];

function getOrderedCandidateModels(initialModel?: string): string[] {
  const ordered = [
    ...(initialModel ? [initialModel] : []),
    ...CANDIDATE_FLASH_MODELS.filter(m => m !== initialModel),
  ];
  const now = Date.now();
  const healthy = ordered.filter(m => (modelCooldownUntil.get(m) || 0) <= now);
  return healthy.length > 0 ? healthy : ordered;
}

async function generateContentWithRetry(params: any, timeoutMs = 25000, maxPasses = 2) {
  let lastError: any = null;
  const modelList = getOrderedCandidateModels(params.model);

  for (let pass = 0; pass < maxPasses; pass++) {
    for (let i = 0; i < modelList.length; i++) {
      const model = modelList[i];
      let timeoutId: NodeJS.Timeout | null = null;
      try {
        const timeoutPromise = new Promise<any>((_, reject) => 
          timeoutId = setTimeout(() => reject(new Error("Gemini API Timeout")), timeoutMs)
        );
        const currentParams = { ...params, model };
        const result = await Promise.race([
          ai.models.generateContent(currentParams),
          timeoutPromise
        ]);
        if (timeoutId) clearTimeout(timeoutId);
        modelCooldownUntil.delete(model);
        return result;
      } catch (error: any) {
        if (timeoutId) clearTimeout(timeoutId);
        lastError = error;
        const errorMsg = String(error?.message || error?.status || error);
        const isOverloaded = error?.status === 503 || errorMsg.includes("503") || errorMsg.includes("high demand") || errorMsg.includes("spikes in demand");
        const isRateLimited = error?.status === 429 || errorMsg.includes("429") || errorMsg.includes("RESOURCE_EXHAUSTED");
        const isTimeout = errorMsg.includes("Timeout");

        if (isOverloaded || isRateLimited) {
          modelCooldownUntil.set(model, Date.now() + 60_000);
        }

        console.log(`[Gemini candidate switch] Model ${model} unavailable (status: ${error?.status || 'network'}). Switching to next candidate...`);

        // Apply backoff on 503 high demand or 429 rate limit to give Google API gateway time to clear
        if (isOverloaded || isRateLimited) {
          const waitTime = Math.min(2200, 400 * Math.pow(1.5, i) + Math.floor(Math.random() * 250));
          await new Promise(resolve => setTimeout(resolve, waitTime));
        } else if (!isTimeout) {
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      }
    }
    // If all models failed in the current pass, wait briefly before next pass
    if (pass < maxPasses - 1) {
      await new Promise(resolve => setTimeout(resolve, 800 + Math.floor(Math.random() * 400)));
    }
  }
  throw lastError || new Error("All Gemini models failed or timed out");
}

async function generateContentStreamWithRetry(params: any, timeoutMs = 25000, maxPasses = 2) {
  let lastError: any = null;
  const modelList = getOrderedCandidateModels(params.model);

  for (let pass = 0; pass < maxPasses; pass++) {
    for (let i = 0; i < modelList.length; i++) {
      const model = modelList[i];
      let timeoutId: NodeJS.Timeout | null = null;
      try {
        const timeoutPromise = new Promise<any>((_, reject) => 
          timeoutId = setTimeout(() => reject(new Error("Gemini API Timeout")), timeoutMs)
        );
        const currentParams = { ...params, model };
        const result = await Promise.race([
          ai.models.generateContentStream(currentParams),
          timeoutPromise
        ]);
        if (timeoutId) clearTimeout(timeoutId);
        modelCooldownUntil.delete(model);
        return result;
      } catch (error: any) {
        if (timeoutId) clearTimeout(timeoutId);
        lastError = error;
        const errorMsg = String(error?.message || error?.status || error);
        const isOverloaded = error?.status === 503 || errorMsg.includes("503") || errorMsg.includes("high demand") || errorMsg.includes("spikes in demand");
        const isRateLimited = error?.status === 429 || errorMsg.includes("429") || errorMsg.includes("RESOURCE_EXHAUSTED");
        const isTimeout = errorMsg.includes("Timeout");

        if (isOverloaded || isRateLimited) {
          modelCooldownUntil.set(model, Date.now() + 60_000);
        }

        console.log(`[Gemini stream switch] Model ${model} unavailable. Switching candidate...`);

        if (isOverloaded || isRateLimited) {
          const waitTime = Math.min(2200, 400 * Math.pow(1.5, i) + Math.floor(Math.random() * 250));
          await new Promise(resolve => setTimeout(resolve, waitTime));
        } else if (!isTimeout) {
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      }
    }
    if (pass < maxPasses - 1) {
      await new Promise(resolve => setTimeout(resolve, 800 + Math.floor(Math.random() * 400)));
    }
  }
  throw lastError || new Error("All Gemini models failed or timed out");
}

async function sendMessageStreamWithRetry(chatParams: any, message: any, timeoutMs = 25000, maxPasses = 2) {
  let lastError: any = null;
  const modelList = getOrderedCandidateModels(chatParams.model);

  for (let pass = 0; pass < maxPasses; pass++) {
    for (let i = 0; i < modelList.length; i++) {
      const model = modelList[i];
      let timeoutId: NodeJS.Timeout | null = null;
      try {
        const timeoutPromise = new Promise<any>((_, reject) => 
          timeoutId = setTimeout(() => reject(new Error("Gemini Chat Timeout")), timeoutMs)
        );
        const currentParams = { ...chatParams, model };
        const chat = ai.chats.create(currentParams);
        const streamPromise = chat.sendMessageStream(message);
        const result = await Promise.race([streamPromise, timeoutPromise]);
        if (timeoutId) clearTimeout(timeoutId);
        modelCooldownUntil.delete(model);
        return result;
      } catch (error: any) {
        if (timeoutId) clearTimeout(timeoutId);
        lastError = error;
        const errorMsg = String(error?.message || error?.status || error);
        const isOverloaded = error?.status === 503 || errorMsg.includes("503") || errorMsg.includes("high demand") || errorMsg.includes("spikes in demand");
        const isRateLimited = error?.status === 429 || errorMsg.includes("429") || errorMsg.includes("RESOURCE_EXHAUSTED");
        const isTimeout = errorMsg.includes("Timeout");

        if (isOverloaded || isRateLimited) {
          modelCooldownUntil.set(model, Date.now() + 60_000);
        }

        console.log(`[Gemini chat switch] Model ${model} unavailable. Switching candidate...`);

        if (isOverloaded || isRateLimited) {
          const waitTime = Math.min(2200, 400 * Math.pow(1.5, i) + Math.floor(Math.random() * 250));
          await new Promise(resolve => setTimeout(resolve, waitTime));
        } else if (!isTimeout) {
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      }
    }
    if (pass < maxPasses - 1) {
      await new Promise(resolve => setTimeout(resolve, 800 + Math.floor(Math.random() * 400)));
    }
  }
  throw lastError || new Error("All Gemini chat models failed or timed out");
}

const app = express();
app.set("trust proxy", 1);
const PORT = Number(process.env.PORT) || 3000;

app.use(express.json({ limit: "10mb" }));

// Lightweight in-memory rate limiter for /api/ endpoints
const apiRateBuckets = new Map<string, { count: number; resetAt: number }>();
const API_RATE_WINDOW_MS = 60_000;
const API_RATE_MAX_REQUESTS = 240;

app.use("/api", (req, res, next) => {
  // Image proxy thumbnails shouldn't trip the per-minute API rate bucket
  if (req.path === "/image-proxy") {
    return next();
  }
  const now = Date.now();
  if (apiRateBuckets.size > 2000) {
    for (const [key, bucket] of apiRateBuckets) {
      if (bucket.resetAt <= now) apiRateBuckets.delete(key);
    }
  }
  const clientIp = req.ip || req.socket?.remoteAddress || "unknown";
  let bucket = apiRateBuckets.get(clientIp);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 1, resetAt: now + API_RATE_WINDOW_MS };
    apiRateBuckets.set(clientIp, bucket);
    return next();
  }
  bucket.count += 1;
  if (bucket.count > API_RATE_MAX_REQUESTS) {
    const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res.setHeader("Retry-After", String(retryAfterSec));
    return res.status(429).json({ error: "Quá nhiều yêu cầu, vui lòng thử lại sau giây lát." });
  }
  return next();
});

// Helper to normalize text for reliable comparison
function normalizeTextForMatch(input: string): string {
  return input.replace(/\s+/g, "").trim();
}

// Map normalized lesson texts to their lesson ids
const NORMALIZED_LESSON_MAP: Record<string, string> = {
  [normalizeTextForMatch("你好！我叫李华。我是中国留学生，今年二十岁。很高兴认识你！你叫什么名字？也是学生吗？")]: "lesson-1",
  [normalizeTextForMatch("阿姨，请问这个新鲜的苹果一斤多少钱？八块钱。太贵了，可以便宜一点儿吗？那给你七块钱一斤。好的，我买三斤，可以用微信支付吗？当然可以。")]: "lesson-2",
  [normalizeTextForMatch("周末你有什么打算？我特别喜欢运动，打算和朋友去体育馆打篮球。如果下雨的话，我就在家里听中文歌、看电影。你呢？我喜欢静静地写汉字和看书。")]: "lesson-3",
  [normalizeTextForMatch("最近公司的工作非常多，大家每天都要加班，感觉有些累。虽然辛苦，但是通过这个大项目，我学到了很多宝贵的经验。下个月结项后，我一定要向经理请假，去海边好好旅游一次。")]: "lesson-4",
  [normalizeTextForMatch("服务员，我们要一个鸳鸯火锅。请问你们能吃辣吗？我们可以吃微辣。好的，那再点一份肥牛、一份豆腐和新鲜的蔬菜。请问要喝点什么？给我们两瓶冰镇可乐，谢谢。")]: "lesson-5"
};


const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const WIKIMEDIA_USER_AGENT =
  "ThaoMochiReader/1.0 (https://localhost; educational-chinese-reader)";

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 6000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function buildImageSearchTerms(query: string, meaning: string): string[] {
  const terms: string[] = [query];
  const cleanMeaning = meaning.trim();
  if (cleanMeaning && cleanMeaning.toLowerCase() !== query.toLowerCase()) {
    const firstMeaning = cleanMeaning.split(/[,;/]/)[0].trim();
    if (firstMeaning && !terms.includes(firstMeaning)) {
      terms.push(firstMeaning);
    }
    if (!terms.includes(cleanMeaning)) {
      terms.push(cleanMeaning);
    }
  }
  return terms;
}

function isDisallowedIpAddress(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  if (normalized.startsWith("::ffff:")) {
    return isDisallowedIpAddress(normalized.slice(7));
  }
  if (net.isIPv4(normalized)) {
    const parts = normalized.split(".").map((n) => parseInt(n, 10));
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    return (
      a === 0 || // "This" network
      a === 10 || // RFC1918
      a === 127 || // Loopback
      (a === 100 && b >= 64 && b <= 127) || // CGNAT
      (a === 169 && b === 254) || // Link-local / cloud metadata
      (a === 172 && b >= 16 && b <= 31) || // RFC1918
      (a === 192 && b === 168) || // RFC1918
      a >= 224 // Multicast & reserved
    );
  }
  if (net.isIPv6(normalized)) {
    return (
      normalized === "::" ||
      normalized === "::1" ||
      normalized.startsWith("fe80:") ||
      normalized.startsWith("fc") ||
      normalized.startsWith("fd") ||
      normalized.startsWith("ff")
    );
  }
  return true;
}

async function assertPublicHttpUrl(rawUrl: string): Promise<URL> {
  const urlObj = new URL(rawUrl);
  if (urlObj.protocol !== "http:" && urlObj.protocol !== "https:") {
    throw new Error("Chỉ hỗ trợ URL HTTP/HTTPS.");
  }
  if (urlObj.username || urlObj.password) {
    throw new Error("Không hỗ trợ URL có thông tin đăng nhập.");
  }
  const hostname = urlObj.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new Error("Tên miền không hợp lệ.");
  }
  if (net.isIP(hostname)) {
    if (isDisallowedIpAddress(hostname)) {
      throw new Error("Địa chỉ IP nội bộ không được phép.");
    }
    return urlObj;
  }
  const records = await dns.lookup(hostname, { all: true });
  if (!records || records.length === 0 || records.some((r) => isDisallowedIpAddress(r.address))) {
    throw new Error("Tên miền phân giải về địa chỉ nội bộ.");
  }
  return urlObj;
}

async function fetchWikimediaImages(
  searchTerms: string[],
  fallbackPageUrl: string,
  limit = 20
): Promise<any[]> {
  const items: any[] = [];
  const seen = new Set<string>();
  const allowedMimes = new Set([
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif",
    "image/bmp"
  ]);

  for (const term of searchTerms) {
    if (items.length >= limit) break;
    try {
      const wikiUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(term)}&gsrlimit=15&prop=imageinfo&iiprop=url|size|mime|extmetadata&iiurlwidth=480&format=json`;
      const wikiRes = await fetchWithTimeout(wikiUrl, {
        headers: {
          "User-Agent": WIKIMEDIA_USER_AGENT,
          "Accept": "application/json"
        }
      });
      if (!wikiRes.ok) continue;
      const wData = await wikiRes.json();
      const pages = wData.query?.pages ? Object.values(wData.query.pages) : [];
      for (const p of pages as any[]) {
        if (items.length >= limit) break;
        const info = p.imageinfo?.[0];
        if (!info?.url) continue;
        if (info.mime && !allowedMimes.has(String(info.mime).toLowerCase())) continue;
        if (/\.(pdf|djvu|webm|ogv|ogg|mp3|wav|tiff?)(?:$|\?)/i.test(info.url)) continue;

        const thumb = info.thumburl || info.url;
        if (seen.has(thumb)) continue;
        seen.add(thumb);

        const rawDesc =
          info.extmetadata?.ObjectName?.value ||
          p.title?.replace(/^File:/, "").replace(/\.[^.]+$/, "") ||
          term;
        items.push({
          id: `wiki-${p.pageid || items.length}`,
          thumbnail: thumb,
          image: info.url,
          title: String(rawDesc).replace(/<[^>]+>/g, "").trim() || term,
          source: "Google Images",
          sourceType: "google",
          url: info.descriptionurl || fallbackPageUrl,
          width: info.thumbwidth || info.width || 0,
          height: info.thumbheight || info.height || 0
        });
      }
    } catch {
      // ignore per-term Wikimedia transient errors
    }
  }
  return items;
}

async function fetchBingImages(
  searchTerms: string[],
  fallbackPageUrl: string,
  limit = 30
): Promise<any[]> {
  const items: any[] = [];
  const seen = new Set<string>();

  for (const term of searchTerms) {
    if (items.length >= limit) break;
    try {
      const bingUrl = `https://www.bing.com/images/async?q=${encodeURIComponent(term)}&first=1&count=25&adlt=moderate&mmasync=1`;
      const resp = await fetchWithTimeout(bingUrl, {
        headers: {
          "User-Agent": BROWSER_USER_AGENT,
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "vi-VN,vi;q=0.9,zh-CN;q=0.8,en;q=0.7"
        }
      });
      if (!resp.ok) continue;
      const html = await resp.text();

      const metaMatches = [...html.matchAll(/\bm=(["'])([^"']*murl[^"']*)\1/g)];
      for (const match of metaMatches) {
        if (items.length >= limit) break;
        try {
          const parsed = JSON.parse(decodeHtmlEntities(match[2]));
          const fullUrl = typeof parsed.murl === "string" ? parsed.murl.trim() : "";
          const thumbUrl = typeof parsed.turl === "string" ? parsed.turl.trim() : fullUrl;
          const displayThumb = thumbUrl || fullUrl;
          if (!displayThumb || !/^https?:\/\//i.test(displayThumb)) continue;
          const dedupKey = fullUrl || displayThumb;
          if (seen.has(dedupKey)) continue;
          seen.add(dedupKey);

          items.push({
            id: `bing-${items.length}-${parsed.cid || items.length}`,
            thumbnail: displayThumb,
            image: fullUrl && /^https?:\/\//i.test(fullUrl) ? fullUrl : displayThumb,
            title: String(parsed.t || parsed.desc || term).replace(/<[^>]+>/g, "").trim() || term,
            source: "Google Images",
            sourceType: "google",
            url: parsed.purl && /^https?:\/\//i.test(parsed.purl) ? parsed.purl : fallbackPageUrl,
            width: 0,
            height: 0
          });
        } catch {
          // ignore malformed entity JSON
        }
      }

      if (items.length === 0) {
        const tseMatches = [...html.matchAll(/https:\/\/tse[0-9]+\.mm\.bing\.net\/th\?id=[^"'\s&<>]+[^"'\s<>]*/g)];
        for (const m of tseMatches) {
          if (items.length >= limit) break;
          const tUrl = decodeHtmlEntities(m[0]);
          if (seen.has(tUrl)) continue;
          seen.add(tUrl);
          items.push({
            id: `bing-tse-${items.length}`,
            thumbnail: tUrl,
            image: tUrl,
            title: term,
            source: "Google Images",
            sourceType: "google",
            url: fallbackPageUrl,
            width: 0,
            height: 0
          });
        }
      }
    } catch {
      // ignore per-term Bing transient errors
    }
  }
  return items;
}

// SSRF-safe proxy fallback for hotlink-protected external images (e.g. Baidu/Sogou CDN)
app.get("/api/image-proxy", async (req, res): Promise<any> => {
  try {
    const rawUrl = ((req.query.url as string) || "").trim();
    if (!rawUrl) {
      return res.status(400).send("Missing url");
    }

    let currentUrl = rawUrl;
    let upstream: Response | null = null;
    const maxRedirects = 2;

    for (let hop = 0; hop <= maxRedirects; hop++) {
      const targetUrl = await assertPublicHttpUrl(currentUrl);
      const isBaiduCdn = /(^|\.)baidu\.com$|bdstatic\.com$/i.test(targetUrl.hostname);
      const isSogouCdn = /(^|\.)sogoucdn\.com$|sogou\.com$/i.test(targetUrl.hostname);
      const referer = isBaiduCdn
        ? "https://image.baidu.com/"
        : isSogouCdn
          ? "https://pic.sogou.com/"
          : `${targetUrl.origin}/`;

      upstream = await fetchWithTimeout(
        targetUrl.toString(),
        {
          redirect: "manual",
          headers: {
            "User-Agent": BROWSER_USER_AGENT,
            "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
            "Referer": referer
          }
        },
        5500
      );

      if (upstream.status >= 300 && upstream.status < 400) {
        const location = upstream.headers.get("location");
        if (!location || hop === maxRedirects) {
          return res.status(502).send("Too many redirects");
        }
        currentUrl = new URL(location, targetUrl).toString();
        continue;
      }
      break;
    }

    if (!upstream || !upstream.ok) {
      return res.status(502).send("Upstream image fetch failed");
    }

    const contentType = (upstream.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!contentType.startsWith("image/") && contentType !== "application/octet-stream") {
      return res.status(415).send("Unsupported content type");
    }

    const maxBytes = 5 * 1024 * 1024;
    const contentLength = Number(upstream.headers.get("content-length") || 0);
    if (contentLength > maxBytes) {
      return res.status(413).send("Image too large");
    }

    const buf = Buffer.from(await upstream.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > maxBytes) {
      return res.status(413).send("Invalid image size");
    }

    res.setHeader("Content-Type", contentType.startsWith("image/") ? contentType : "image/jpeg");
    res.setHeader("Cache-Control", "public, max-age=86400");
    return res.send(buf);
  } catch (err: any) {
    return res.status(400).send(err?.message || "Invalid image proxy request");
  }
});

const NON_MANDARIN_CJK_REGEX = /[嘅啲咗喺唔佢乜嘢咁嗰冇睇嚟係啩㗎嘞咩]/;
const OTHER_LANGUAGE_SCRIPT_REGEX = /[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF\u0600-\u06FF\u0E00-\u0E7F\u3040-\u30FF\uAC00-\uD7AF\u1100-\u11FF]/;

function isMandarinYouglishSegment(item: any): boolean {
  if (!item || !item.vid) return false;
  const display = String(item.display || "").trim();
  const seg = String(item.seg || "").trim();
  const combined = `${display} ${seg}`.trim();
  if (!/[\u4e00-\u9fa5]/.test(display)) return false;
  if (NON_MANDARIN_CJK_REGEX.test(combined)) return false;
  if (OTHER_LANGUAGE_SCRIPT_REGEX.test(combined)) return false;
  return true;
}

interface TimedCue {
  start: number;
  end: number;
  text: string;
}

const youtubeTimedCuesCache = new Map<string, { fetchedAt: number; cues: TimedCue[] }>();
const TIMED_CUES_CACHE_TTL_MS = 30 * 60 * 1000;
const SENTENCE_END_PUNCT_REGEX = /[。！？!?]$/;

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number(dec) || 32))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16) || 32))
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchYoutubeMandarinCues(videoId: string): Promise<TimedCue[] | null> {
  if (!videoId) return null;
  const cached = youtubeTimedCuesCache.get(videoId);
  if (cached && Date.now() - cached.fetchedAt < TIMED_CUES_CACHE_TTL_MS) {
    return cached.cues;
  }

  try {
    const playerRes = await fetchWithTimeout(
      "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip"
        },
        body: JSON.stringify({
          videoId,
          context: {
            client: {
              clientName: "ANDROID",
              clientVersion: "20.10.38",
              hl: "zh-CN"
            }
          }
        })
      },
      2200
    );
    if (!playerRes.ok) return null;

    const playerJson: any = await playerRes.json();
    const tracks: any[] = playerJson?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    if (!Array.isArray(tracks) || tracks.length === 0) return null;

    // Select Mandarin subtitle track only (never Cantonese zh-HK)
    const mandarinTrack =
      tracks.find((t) => /^(zh|zh-cn|zh-hans|cmn)/i.test(String(t?.languageCode || ""))) ||
      tracks.find((t) => /^(zh-tw|zh-hant)/i.test(String(t?.languageCode || ""))) ||
      tracks.find((t) => String(t?.languageCode || "").toLowerCase().startsWith("zh") && !/hk|yue/i.test(String(t?.languageCode || "")));

    if (!mandarinTrack?.baseUrl) return null;

    const ttRes = await fetchWithTimeout(String(mandarinTrack.baseUrl), {}, 2000);
    if (!ttRes.ok) return null;

    const xml = await ttRes.text();
    const rawCues: TimedCue[] = [];
    const cueRegex = /<p\s+t="(\d+)"(?:\s+d="(\d+)")?[^>]*>([\s\S]*?)<\/p>/g;
    let m: RegExpExecArray | null;
    while ((m = cueRegex.exec(xml)) !== null) {
      const start = Number(m[1]) / 1000;
      const dur = m[2] ? Number(m[2]) / 1000 : 0;
      const text = decodeXmlEntities(m[3] || "");
      if (!text || !/[\u4e00-\u9fa5]/.test(text)) continue;
      rawCues.push({
        start,
        end: dur > 0 ? start + dur : start + 2.5,
        text
      });
    }

    if (rawCues.length === 0) return null;

    // Prevent overlap artifacts between back-to-back cues
    for (let i = 0; i < rawCues.length - 1; i++) {
      const nextStart = rawCues[i + 1].start;
      if (rawCues[i].end > nextStart + 0.08) {
        rawCues[i].end = nextStart;
      }
    }

    if (youtubeTimedCuesCache.size >= 80) {
      const oldestKey = youtubeTimedCuesCache.keys().next().value;
      if (oldestKey) youtubeTimedCuesCache.delete(oldestKey);
    }
    youtubeTimedCuesCache.set(videoId, { fetchedAt: Date.now(), cues: rawCues });
    return rawCues;
  } catch {
    return null;
  }
}

async function resolveExactSentenceTiming(
  videoId: string,
  approxStart: number,
  approxEnd: number,
  displayText: string
): Promise<{ exactStart: number; exactEnd: number; sentenceText?: string } | null> {
  const cues = await fetchYoutubeMandarinCues(videoId);
  if (!cues || cues.length === 0) return null;

  const targetCjk = Array.from(displayText).filter((c) => /[\u4e00-\u9fa5]/.test(c));
  const targetSet = new Set(targetCjk);

  let bestIdx = -1;
  let bestScore = -Infinity;
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    if (c.start < approxStart - 10 || c.start > Math.max(approxEnd, approxStart + 4) + 10) continue;

    const cueCjk = Array.from(c.text).filter((ch) => /[\u4e00-\u9fa5]/.test(ch));
    let overlap = 0;
    for (const ch of cueCjk) {
      if (targetSet.has(ch)) overlap += 1;
    }
    const overlapRatio = overlap / Math.max(1, Math.min(targetCjk.length || 1, cueCjk.length || 1));
    const timePenalty = Math.abs(c.start - approxStart) * 0.25;
    const score = overlap * 2 + overlapRatio * 4 - timePenalty;
    if (score > bestScore && overlap >= 2) {
      bestScore = score;
      bestIdx = i;
    }
  }

  if (bestIdx === -1) return null;

  // Check if nearby captions in this video use explicit sentence punctuation (。！？)
  const winStart = Math.max(0, bestIdx - 12);
  const winEnd = Math.min(cues.length - 1, bestIdx + 12);
  let hasPunctuatedSentences = false;
  for (let i = winStart; i <= winEnd; i++) {
    if (SENTENCE_END_PUNCT_REGEX.test(cues[i].text.trim())) {
      hasPunctuatedSentences = true;
      break;
    }
  }

  let startIdx = bestIdx;
  let endIdx = bestIdx;

  if (hasPunctuatedSentences) {
    for (let i = bestIdx - 1; i >= Math.max(0, bestIdx - 2); i--) {
      if (SENTENCE_END_PUNCT_REGEX.test(cues[i].text.trim())) break;
      if (cues[i + 1].start - cues[i].end > 0.45) break;
      startIdx = i;
    }
    for (let i = bestIdx; i < Math.min(cues.length - 1, bestIdx + 4); i++) {
      if (SENTENCE_END_PUNCT_REGEX.test(cues[i].text.trim())) {
        endIdx = i;
        break;
      }
      if (cues[i + 1].start - cues[i].end > 0.65) {
        endIdx = i;
        break;
      }
      endIdx = i + 1;
    }
  }

  const exactStart = Math.max(0, Number(cues[startIdx].start.toFixed(2)));
  const exactEnd = Math.max(exactStart + 1.2, Number((cues[endIdx].end + 0.12).toFixed(2)));
  const mergedText = cues
    .slice(startIdx, endIdx + 1)
    .map((c) => c.text.trim())
    .join(" ")
    .trim();

  const isCleanMandarin =
    /[\u4e00-\u9fa5]/.test(mergedText) &&
    !NON_MANDARIN_CJK_REGEX.test(mergedText) &&
    !OTHER_LANGUAGE_SCRIPT_REGEX.test(mergedText);

  return {
    exactStart,
    exactEnd,
    ...(isCleanMandarin && hasPunctuatedSentences ? { sentenceText: mergedText } : {})
  };
}

async function fetchYouglishByAccent(query: string, accent: "cn" | "tw") {
  const youglishUrl = `https://youglish.com/pronounce/${encodeURIComponent(query)}/chinese/${accent}`;
  const response = await fetchWithTimeout(
    youglishUrl,
    {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9",
        "Referer": "https://youglish.com/"
      }
    },
    8000
  );

  if (!response.ok) return null;

  const html = await response.text();
  const match = html.match(/(?:params\.jsonData|var\s+jsonData)\s*=\s*'((?:\\.|[^'\\])*)'\s*;/);
  if (!match || !match[1]) return null;

  let parsed: any = null;
  try {
    parsed = JSON.parse(decodeJsSingleQuotedString(match[1]));
  } catch (parseErr) {
    try {
      const cleaned = match[1]
        .replace(/(^|[^\\])((?:\\\\)*)\\'/g, "$1$2'")
        .split('\\"').join('"');
      parsed = JSON.parse(cleaned);
    } catch {
      console.warn("[YouGlish Parse Warning]:", parseErr);
      return null;
    }
  }

  if (!parsed || !Array.isArray(parsed.results)) return null;

  const mandarinResults = parsed.results
    .filter(isMandarinYouglishSegment)
    .map((r: any) => ({
      display: r.display || "",
      seg: r.seg || "",
      pinyin: r.pinyin || "",
      vid: r.vid || "",
      start: parseInt(r.start || "0", 10),
      end: parseInt(r.end || "0", 10),
      speaker: r.speaker || "",
      id: r.id || ""
    }));

  if (mandarinResults.length === 0) return null;

  // Enrich the first 5 clips in parallel (max 2.4s budget) with fractional start/end & period-bounded sentence text
  const enrichTargetCount = Math.min(5, mandarinResults.length);
  await Promise.race([
    Promise.allSettled(
      mandarinResults.slice(0, enrichTargetCount).map(async (item: any) => {
        const resolved = await resolveExactSentenceTiming(item.vid, item.start, item.end, item.display);
        if (resolved) {
          item.exactStart = resolved.exactStart;
          item.exactEnd = resolved.exactEnd;
          if (resolved.sentenceText && resolved.sentenceText.includes(query)) {
            item.display = resolved.sentenceText;
            item.seg = "";
          }
        }
      })
    ),
    new Promise((resolve) => setTimeout(resolve, 2400))
  ]);

  return {
    accent,
    totalResults: parseInt(parsed.total_results || "0", 10),
    total: parseInt(parsed.total || "0", 10),
    results: mandarinResults
  };
}

// Lazy exact sentence timing endpoint for clips not pre-enriched in initial batch
app.get("/api/youglish-timing", async (req, res): Promise<any> => {
  try {
    const vid = String(req.query.vid || "").trim();
    const start = Number(req.query.start || 0);
    const end = Number(req.query.end || 0);
    const text = String(req.query.text || "").trim();
    if (!vid || !text) {
      return res.json({ resolved: null });
    }
    const resolved = await resolveExactSentenceTiming(vid, start, end, text);
    return res.json({ resolved });
  } catch {
    return res.json({ resolved: null });
  }
});

// API proxy for YouGlish Mandarin Chinese (Quan thoại / 普通话) video queries and subtitles
app.get("/api/youglish", async (req, res): Promise<any> => {
  try {
    const query = (req.query.query as string || "").trim();
    if (!query) {
      return res.status(400).json({ error: "Yêu cầu cung cấp từ khóa tra cứu (query)." });
    }

    // Strictly query Mandarin Chinese ONLY ("cn" Putonghua first, then "tw" Mandarin; never "all" or Cantonese/HK)
    const mandarinData =
      (await fetchYouglishByAccent(query, "cn")) ||
      (await fetchYouglishByAccent(query, "tw"));

    if (!mandarinData) {
      return res.json({ totalResults: 0, total: 0, results: [], fallbackToWidget: true });
    }

    return res.json({
      totalResults: mandarinData.totalResults,
      total: mandarinData.total,
      accent: mandarinData.accent,
      fallbackToWidget: false,
      results: mandarinData.results
    });
  } catch (err: any) {
    console.warn("[YouGlish Proxy Fallback]:", err?.message || err);
    return res.json({ totalResults: 0, total: 0, results: [], fallbackToWidget: true });
  }
});

// API endpoint to search images from Google/Bing/Wikimedia + Baidu/Sogou for vocabulary visual learning
app.get("/api/images", async (req, res): Promise<any> => {
  try {
    const query = (req.query.query as string || "").trim();
    if (!query) {
      return res.status(400).json({ error: "Yêu cầu cung cấp từ khóa tra cứu (query)." });
    }

    const requestedSource = ((req.query.source as string) || "all").toLowerCase();
    const meaning = ((req.query.meaning as string) || "").trim();
    const googleImagesUrl = `https://www.google.com/search?tbm=isch&q=${encodeURIComponent(query)}`;
    const searchTerms = buildImageSearchTerms(query, meaning);

    // Helper 1: Fetch Baidu Images (with Chinese Sogou fallback when Baidu returns empty)
    const fetchBaidu = async (): Promise<any[]> => {
      try {
        const baiduUrl = `https://image.baidu.com/search/acjson?tn=resultjson_com&logid=123&ipn=rj&ct=201326592&is=&fp=result&queryWord=${encodeURIComponent(query)}&cl=2&lm=-1&ie=utf-8&oe=utf-8&adpicid=&st=-1&z=&ic=0&hd=&latest=&copyright=&word=${encodeURIComponent(query)}&s=&se=&tab=&width=&height=&face=0&istype=2&qc=&nc=1&fr=&expermode=&nojc=&pn=0&rn=30`;
        const baiduRes = await fetchWithTimeout(baiduUrl, {
          headers: {
            "User-Agent": BROWSER_USER_AGENT,
            "Accept": "application/json, text/plain, */*",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
            "Referer": "https://image.baidu.com/"
          }
        });

        if (baiduRes.ok) {
          const rawText = await baiduRes.text();
          let bData: any = null;

          try {
            bData = JSON.parse(rawText);
          } catch {
            try {
              // Clean bad escapes in JSON: replace odd \' escapes and invalid escape backslashes
              let sanitized = rawText.replace(/(^|[^\\])((?:\\\\)*)\\'/g, "$1$2'");
              sanitized = sanitized.replace(/\\(?![\\/bfnrt"]|u[0-9a-fA-F]{4})/g, "\\\\");
              bData = JSON.parse(sanitized);
            } catch {
              bData = null;
            }
          }

          if (bData && Array.isArray(bData.data) && bData.data.length > 0) {
            const rawItems = bData.data.filter((x: any) => x && (x.thumbURL || x.middleURL || x.hoverURL));
            if (rawItems.length > 0) {
              return rawItems.map((item: any, idx: number) => ({
                id: `baidu-${idx}-${item.di || idx}`,
                thumbnail: item.middleURL || item.thumbURL || item.hoverURL,
                image: item.middleURL || item.thumbURL || item.hoverURL,
                title: item.fromPageTitleEnc ? String(item.fromPageTitleEnc).replace(/<[^>]+>/g, "") : query,
                source: "Baidu Images",
                sourceType: "baidu",
                url: item.fromURL || `https://image.baidu.com/search/index?tn=baiduimage&word=${encodeURIComponent(query)}`,
                width: item.width || 0,
                height: item.height || 0
              }));
            }
          }

          // Resilient regex extraction fallback when JSON has non-standard encoding
          const items: any[] = [];
          const thumbMatches = [...rawText.matchAll(/"thumbURL"\s*:\s*"([^"]+)"/g)];
          const middleMatches = [...rawText.matchAll(/"middleURL"\s*:\s*"([^"]+)"/g)];
          const hoverMatches = [...rawText.matchAll(/"hoverURL"\s*:\s*"([^"]+)"/g)];
          const titleMatches = [...rawText.matchAll(/"fromPageTitleEnc"\s*:\s*"([^"]+)"/g)];
          const count = Math.max(thumbMatches.length, middleMatches.length, hoverMatches.length);

          for (let i = 0; i < count; i++) {
            const thumb = thumbMatches[i]?.[1] || middleMatches[i]?.[1] || hoverMatches[i]?.[1];
            const middle = middleMatches[i]?.[1] || hoverMatches[i]?.[1] || thumb;
            const title = titleMatches[i]?.[1] ? titleMatches[i][1].replace(/<[^>]+>/g, "") : query;
            if (thumb || middle) {
              items.push({
                id: `baidu-rgx-${i}`,
                thumbnail: middle || thumb,
                image: middle || thumb,
                title,
                source: "Baidu Images",
                sourceType: "baidu",
                url: `https://image.baidu.com/search/index?tn=baiduimage&word=${encodeURIComponent(query)}`,
                width: 0,
                height: 0
              });
            }
          }
          if (items.length > 0) return items;
        }
      } catch {
        // fallback to Sogou Chinese images below
      }

      try {
        const sogouUrl = `https://pic.sogou.com/napi/pc/searchList?mode=1&start=0&xml_len=24&query=${encodeURIComponent(query)}`;
        const sogouRes = await fetchWithTimeout(sogouUrl, {
          headers: {
            "User-Agent": BROWSER_USER_AGENT,
            "Accept": "application/json, text/plain, */*",
            "Accept-Language": "zh-CN,zh;q=0.9",
            "Referer": "https://pic.sogou.com/"
          }
        });
        if (sogouRes.ok) {
          const sData = await sogouRes.json();
          const rawList = Array.isArray(sData?.data?.items) ? sData.data.items : [];
          return rawList
            .filter((item: any) => item && (item.thumbUrl || item.picUrl))
            .map((item: any, idx: number) => ({
              id: `baidu-sg-${idx}`,
              thumbnail: item.thumbUrl || item.picUrl,
              image: item.picUrl || item.thumbUrl,
              title: String(item.title || query).replace(/<[^>]+>/g, "").trim() || query,
              source: "Baidu / Sogou Images",
              sourceType: "baidu",
              url: item.pageUrl || `https://image.baidu.com/search/index?tn=baiduimage&word=${encodeURIComponent(query)}`,
              width: item.width || 0,
              height: item.height || 0
            }));
        }
      } catch {
        // ignore Sogou fallback error
      }
      return [];
    };

    // Helper 2: Fetch Openverse (short timeout so rate-limited responses don't stall)
    const fetchOpenverseImages = async (): Promise<any[]> => {
      const items: any[] = [];
      for (const term of searchTerms.slice(0, 2)) {
        if (items.length >= 15) break;
        try {
          const ovUrl = `https://api.openverse.org/v1/images/?q=${encodeURIComponent(term)}&page_size=15`;
          const ovRes = await fetchWithTimeout(ovUrl, {
            headers: { "User-Agent": WIKIMEDIA_USER_AGENT }
          }, 4500);
          if (!ovRes.ok) continue;
          const ovData = await ovRes.json();
          if (ovData && Array.isArray(ovData.results)) {
            for (const item of ovData.results) {
              const imgUrl = item.thumbnail || item.url;
              if (!imgUrl) continue;
              items.push({
                id: `google-ov-${item.id || items.length}`,
                thumbnail: item.thumbnail || item.url,
                image: item.url || item.thumbnail,
                title: item.title || query,
                source: "Google Images",
                sourceType: "google",
                url: item.foreign_landing_url || item.url || googleImagesUrl,
                width: item.width || 0,
                height: item.height || 0
              });
            }
          }
        } catch {
          // ignore Openverse errors
        }
      }
      return items;
    };

    // Helper 3: Fetch Google / Web Images in parallel (Bing + Wikimedia Commons + Openverse)
    const fetchGoogle = async (): Promise<any[]> => {
      const [bingRes, wikiRes, ovRes] = await Promise.allSettled([
        fetchBingImages(searchTerms, googleImagesUrl, 30),
        fetchWikimediaImages(searchTerms, googleImagesUrl, 15),
        fetchOpenverseImages()
      ]);

      const merged: any[] = [];
      const seenUrls = new Set<string>();
      const pushUnique = (list: any[]) => {
        for (const item of list) {
          if (merged.length >= 30) break;
          const key = item.image || item.thumbnail;
          if (!key || seenUrls.has(key)) continue;
          seenUrls.add(key);
          merged.push(item);
        }
      };

      if (bingRes.status === "fulfilled") pushUnique(bingRes.value);
      if (wikiRes.status === "fulfilled") pushUnique(wikiRes.value);
      if (ovRes.status === "fulfilled") pushUnique(ovRes.value);

      return merged;
    };

    let results: any[] = [];

    if (requestedSource === "google") {
      // ONLY Google / Web Images - NEVER fallback to Baidu to prevent mixing sources!
      results = await fetchGoogle();
    } else if (requestedSource === "baidu") {
      // ONLY Baidu Images
      results = await fetchBaidu();
    } else {
      // Both sources in parallel
      const [googleItems, baiduItems] = await Promise.all([fetchGoogle(), fetchBaidu()]);
      const maxLen = Math.max(googleItems.length, baiduItems.length);
      for (let i = 0; i < maxLen; i++) {
        if (i < googleItems.length) results.push(googleItems[i]);
        if (i < baiduItems.length) results.push(baiduItems[i]);
      }
    }

    // Shared Wikimedia fallback if requested source still returned nothing
    if (results.length === 0) {
      results = await fetchWikimediaImages([query], googleImagesUrl, 20);
    }

    return res.json({
      query,
      source: requestedSource,
      googleImagesUrl,
      total: results.length,
      results
    });
  } catch (err: any) {
    console.error("[API Images Error]:", err);
    return res.status(500).json({ error: "Lỗi hệ thống khi tìm kiếm hình ảnh." });
  }
});

// In-memory cache for Chinese word definitions to prevent redundant Gemini API calls
const wordDefinitionCache = new LruCache<string, any>(1500);

// API endpoint to segment Chinese text and translate/provide pinyin, optimized for Vietnamese learners
app.post("/api/segment", async (req, res): Promise<any> => {
  try {
    const { text, customDictKeys = [] } = req.body;
    if (!text || typeof text !== "string") {
      return res.status(400).json({ error: "Yêu cầu cung cấp đoạn văn tiếng Trung (text)." });
    }
    const safeCustomDictKeys = Array.isArray(customDictKeys) ? customDictKeys : [];

    // 1. Check offline lesson cache first to guarantee 0 latency and 100% success for samples
    const normInput = normalizeTextForMatch(text);
    const matchedLessonId = NORMALIZED_LESSON_MAP[normInput];
    if (matchedLessonId && PRESEGMENTED_LESSONS_CACHE[matchedLessonId]) {
      console.log(`[Cache Hit] Trả về dữ liệu phân tích sẵn cho bài học: ${matchedLessonId}`);
      return res.json({ tokens: injectHskLevels(PRESEGMENTED_LESSONS_CACHE[matchedLessonId]) });
    }

    // 2. Pre-segment using offline segmenter to GUARANTEE 100% coverage without skipping any text
    // This solves the problem of Gemini dropping text when hitting output token limits on long paragraphs.
    const initialTokens = offlineSegmentText(text, safeCustomDictKeys);

    // 3. Find unique unknown words that need definition from Gemini
    const unknownWords = Array.from(new Set(
      initialTokens
        .filter(t => t.type === "word" && t.translation === "(Từ chưa rõ nghĩa)" && !/^\d+$/.test(t.text))
        .map(t => t.text)
    ));

    const definitionsMap: Record<string, any> = {};
    const wordsToFetch: string[] = [];

    for (const w of unknownWords) {
      if (wordDefinitionCache.has(w)) {
        definitionsMap[w] = wordDefinitionCache.get(w);
      } else {
        wordsToFetch.push(w);
      }
    }

    if (wordsToFetch.length === 0 || !process.env.GEMINI_API_KEY) {
      // Return immediately if everything is in cache, known, or no API key
      const enrichedTokens = initialTokens.map(token => {
        if (token.type === "word" && definitionsMap[token.text]) {
          const def = definitionsMap[token.text];
          return {
            ...token,
            pinyin: def.pinyin,
            translation: def.translation,
            partOfSpeech: def.partOfSpeech,
            hskLevel: def.hskLevel,
            example: def.example
          };
        }
        return token;
      });

      const needsAiFallback = wordsToFetch.length > 0 && !process.env.GEMINI_API_KEY;
      return res.json({
        tokens: injectHskLevels(enrichedTokens),
        isOfflineFallback: needsAiFallback,
        offlineReason: needsAiFallback ? "no_key" : undefined
      });
    }

    // 4. Batch query in chunks of at most 10 words to prevent timeouts
    const systemInstruction = 
      "You are a Chinese-Vietnamese linguist tool. Provide precise vocabulary details: " +
      "pinyin with tone marks, Vietnamese translation, part of speech (Danh từ, Động từ, Tính từ...), " +
      "and a short example sentence in Chinese, its pinyin, and Vietnamese translation.";

    const CHUNK_SIZE = 10;
    const chunks: string[][] = [];
    for (let i = 0; i < wordsToFetch.length; i += CHUNK_SIZE) {
      chunks.push(wordsToFetch.slice(i, i + CHUNK_SIZE));
    }

    let failedChunkReason: string | undefined = undefined;
    for (const chunk of chunks) {
      const prompt = `Hãy giải nghĩa chi tiết các từ tiếng Trung sau: ${JSON.stringify(chunk)}`;
      try {
        const response = await generateContentWithRetry({
          model: PRIMARY_FLASH_MODEL,
          contents: prompt,
          config: {
            systemInstruction: systemInstruction,
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              required: ["definitions"],
              properties: {
                definitions: {
                  type: Type.ARRAY,
                  description: "Danh sách giải nghĩa cho từng từ vựng được yêu cầu.",
                  items: {
                    type: Type.OBJECT,
                    required: ["text", "pinyin", "translation", "partOfSpeech", "example"],
                    properties: {
                      text: { type: Type.STRING, description: "Từ vựng tiếng Trung tương ứng." },
                      pinyin: { type: Type.STRING, description: "Phiên âm pinyin kèm dấu." },
                      translation: { type: Type.STRING, description: "Nghĩa tiếng Việt." },
                      partOfSpeech: { type: Type.STRING, description: "Loại từ." },
                      hskLevel: { type: Type.STRING, description: "Cấp độ HSK tương ứng (VD: HSK 1, HSK 2, ...). Trả về chuỗi rỗng nếu không thuộc cấp HSK nào." },
                      example: {
                        type: Type.OBJECT,
                        required: ["chinese", "pinyin", "vietnamese"],
                        properties: {
                          chinese: { type: Type.STRING },
                          pinyin: { type: Type.STRING },
                          vietnamese: { type: Type.STRING }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }, 20000);

        const parsedData = parseGeminiJson(response.text || "{}");
        const definitionsArr = parsedData.definitions || [];
        definitionsArr.forEach((def: any) => {
          if (def.text) {
            definitionsMap[def.text] = def;
            wordDefinitionCache.set(def.text, def);
          }
        });
      } catch (chunkErr: any) {
        const errStr = String(chunkErr?.message || chunkErr || "");
        failedChunkReason = errStr.includes("429") || errStr.includes("RESOURCE_EXHAUSTED")
          ? "quota_exceeded"
          : errStr.includes("Timeout")
            ? "timeout"
            : "api_error";
        console.warn("[Segment] Chunk failed, continuing with remaining:", chunkErr?.message || chunkErr);
      }
    }

    // Merge definitions back to initialTokens
    const enrichedTokens = initialTokens.map(token => {
      if (token.type === "word" && definitionsMap[token.text]) {
        const def = definitionsMap[token.text];
        return {
          ...token,
          pinyin: def.pinyin,
          translation: def.translation,
          partOfSpeech: def.partOfSpeech,
          hskLevel: def.hskLevel,
          example: def.example
        };
      }
      return token;
    });

    const hasUnresolvedWords = wordsToFetch.some(w => !definitionsMap[w]);
    return res.json({
      tokens: injectHskLevels(enrichedTokens),
      ...(hasUnresolvedWords ? { isOfflineFallback: true, offlineReason: failedChunkReason || "api_error" } : {})
    });
  } catch (error: any) {
    console.warn("Lỗi hệ thống phân tích văn bản:", error?.message || error);
    try {
      const { text, customDictKeys = [] } = req.body;
      const safeCustomDictKeys = Array.isArray(customDictKeys) ? customDictKeys : [];
      return res.json({ tokens: injectHskLevels(offlineSegmentText(text, safeCustomDictKeys)), isOfflineFallback: true, offlineReason: "api_error" });
    } catch (fallbackError: any) {
      return res.status(500).json({ 
        error: "Không thể phân tích đoạn văn.",
        details: error.message 
      });
    }
  }
});

// API endpoint to lookup a single Chinese word using Gemini (with robust offline fallback catalog search)
app.post("/api/lookup-word", async (req, res): Promise<any> => {
  try {
    const { word } = req.body;
    if (!word || typeof word !== "string" || !word.trim()) {
      return res.status(400).json({ error: "Yêu cầu cung cấp từ vựng tiếng Trung (word)." });
    }

    const trimmedWord = word.trim();

    let offlineReason = "api_key_missing";
    // 1. Try process.env.GEMINI_API_KEY
    if (process.env.GEMINI_API_KEY) {
      try {
        const systemInstruction = 
          "You are a Chinese-Vietnamese linguist tool. Provide precise single vocabulary details: " +
          "pinyin with correct tone marks, Vietnamese translation, part of speech (e.g. Danh từ, Động từ, Tính từ...), " +
          "and a clear, short example sentence in Chinese, its pinyin, and Vietnamese translation. " +
          "If the provided word is completely unknown, meaningless, or not a valid Chinese word, do not struggle. " +
          "Instead, quickly return pinyin: '?', translation: 'Từ lạ / Không có nghĩa', partOfSpeech: 'N/A', and use '?' for example fields.";

        const prompt = `Hãy giải nghĩa chi tiết từ tiếng Trung sau: "${trimmedWord}"`;
        
        const response = await generateContentWithRetry({
          model: PRIMARY_FLASH_MODEL,
          contents: prompt,
          config: {
            systemInstruction: systemInstruction,
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              required: ["pinyin", "translation", "partOfSpeech", "example"],
              properties: {
                pinyin: { type: Type.STRING, description: "Accurate pinyin with tone marks, e.g. 'nǐ hǎo'" },
                translation: { type: Type.STRING, description: "Correct Vietnamese translation according to typical context, e.g. 'xin chào'" },
                partOfSpeech: { type: Type.STRING, description: "Vietnamese part of speech, e.g. 'Danh từ', 'Động từ', 'Tính từ'..." },
                hskLevel: { type: Type.STRING, description: "HSK level (e.g. 'HSK 1', 'HSK 2', ...). Return empty string if none." },
                example: {
                  type: Type.OBJECT,
                  required: ["chinese", "pinyin", "vietnamese"],
                  properties: {
                    chinese: { type: Type.STRING, description: "Short example sentence using this word" },
                    pinyin: { type: Type.STRING, description: "Pinyin of example" },
                    vietnamese: { type: Type.STRING, description: "Vietnamese meaning of example" }
                  }
                }
              }
            }
          }
        });
        const parsed = parseGeminiJson(response.text || "{}");
        if (parsed.pinyin && parsed.translation) {
          return res.json({
            text: trimmedWord,
            type: "word",
            hskLevel: parsed.hskLevel || getHskLevel(trimmedWord),
            ...parsed
          });
        }
      } catch (geminiErr: any) {
        const errorStr = String(geminiErr?.message || geminiErr || "");
        const isQuotaError = errorStr.includes("429") || errorStr.includes("quota") || errorStr.includes("RESOURCE_EXHAUSTED");
        const isTimeout = errorStr.includes("Timeout");
        if (isQuotaError) {
          offlineReason = "quota_exceeded";
          console.log(`[Gemini Quota Limit] Chạm hạn mức cuộc gọi Gemini (429) khi tra cứu từ "${trimmedWord}". Kích hoạt bộ từ điển Offline.`);
        } else if (isTimeout) {
          offlineReason = "timeout";
          console.log("[Lookup Gemini Error] Failed to fetch lookup via Gemini. Falling back to offline dictionaries for word:", trimmedWord, "Error: Gemini API Timeout");
        } else {
          offlineReason = "api_error";
          console.log("[Lookup Gemini Error] Failed to fetch lookup via Gemini. Falling back to offline dictionaries for word:", trimmedWord, geminiErr);
        }
      }
    }

    // 2. Offline dictionary fallback if Gemini failed or is not configured
    const { OFFLINE_VOCAB_DICT, OFFLINE_CHAR_DICT } = await import("./server/fallbackData");

    const vocabMatch = OFFLINE_VOCAB_DICT[trimmedWord];
    if (vocabMatch) {
      return res.json({
        text: trimmedWord,
        type: "word",
        ...vocabMatch,
        hskLevel: getHskLevel(trimmedWord),
        isOfflineFallback: true,
        offlineReason
      });
    }

    // 3. Try letter-by-letter matching if length = 1
    if (trimmedWord.length === 1) {
      const charMatch = OFFLINE_CHAR_DICT[trimmedWord];
      if (charMatch) {
        return res.json({
          text: trimmedWord,
          type: "word",
          pinyin: charMatch.pinyin,
          translation: charMatch.translation,
          partOfSpeech: charMatch.partOfSpeech,
          hskLevel: getHskLevel(trimmedWord),
          isOfflineFallback: true,
          offlineReason,
          example: {
            chinese: `${trimmedWord}是常用的字。`,
            pinyin: `${charMatch.pinyin} shì chángyòng de zì.`,
            vietnamese: `"${trimmedWord}" là một chữ Hán rất thông dụng hàng ngày.`
          }
        });
      }
    }

    // 4. Default dynamic construction fallback
    return res.json({
      text: trimmedWord,
      type: "word",
      pinyin: "?",
      translation: "(Chuẩn bị bổ sung nghĩa)",
      partOfSpeech: "Từ vựng",
      hskLevel: getHskLevel(trimmedWord),
      isOfflineFallback: true,
      offlineReason,
      example: {
        chinese: `我正在学习“${trimmedWord}”这个词。`,
        pinyin: `wǒ zhèngzài xuéxí "${trimmedWord}" zhège cí.`,
        vietnamese: `Tôi đang học từ vựng "${trimmedWord}".`
      }
    });

  } catch (err: any) {
    console.warn("Lỗi trong lookup-word API:", err?.message || err);
    return res.status(500).json({ error: "Lỗi máy chủ khi tra cứu từ vựng." });
  }
});

// API endpoint for Assistant Chat
app.post("/api/chat", async (req, res): Promise<any> => {
  try {
    const { history, message } = req.body;
    
    if (!message) {
      return res.status(400).json({ error: "Message is required." });
    }
    
    if (!process.env.GEMINI_API_KEY) {
      res.setHeader("Content-Type", "text/plain");
      res.write("Tính năng chat đang cần được cấu hình API Key. Hãy thêm GEMINI_API_KEY vào biến môi trường.");
      return res.end();
    }
    
    // Format history for Gemini chat
    // Gemini chat expects history in the form of { role: 'user' | 'model', parts: [{ text: '...' }] }
    let chatHistory = (history || []).filter((msg: any) => msg.role === 'user' || msg.role === 'model').map((msg: any) => ({
      role: msg.role,
      parts: [{ text: msg.content || "" }]
    }));
    
    // Gemini API requires the history to start with a 'user' message
    if (chatHistory.length > 0 && chatHistory[0].role === 'model') {
      chatHistory.shift();
    }

    const chatParams = {
      model: PRIMARY_FLASH_MODEL,
      config: {
        systemInstruction: "Bạn là một trợ lý ảo chuyên gia về ngôn ngữ tiếng Trung. Nhiệm vụ của bạn là giúp người dùng học tiếng Trung, dịch thuật, giải nghĩa từ vựng, hướng dẫn phát âm, và luyện giao tiếp. Hãy trả lời thân thiện, ngắn gọn, dễ hiểu và luôn sẵn sàng giải đáp thắc mắc bằng tiếng Việt.",
      },
      history: chatHistory
    };

    const responseStream = await sendMessageStreamWithRetry(chatParams, { message: message });
    
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Transfer-Encoding", "chunked");
    
    for await (const chunk of responseStream) {
      if (res.destroyed || res.writableEnded) break;
      if (chunk.text) {
        res.write(chunk.text);
      }
    }
    
    if (!res.writableEnded) res.end();
    } catch (err: any) {
    console.log("API error:", err?.message || "Unknown error");
    if (!res.headersSent) {
      let errorMessage = "Lỗi máy chủ khi xử lý yêu cầu.";
      const errMsg = (err.message || "").toLowerCase();
      if (err.status === 503 || errMsg.includes('503') || errMsg.includes('unavailable')) {
        errorMessage = "Hệ thống AI hiện đang quá tải. Vui lòng thử lại sau vài phút.";
      } else if (err.status === 429 || errMsg.includes('429') || errMsg.includes('quota') || errMsg.includes('exhausted')) {
        errorMessage = "Hệ thống AI đang nhận quá nhiều yêu cầu hoặc đã hết hạn mức miễn phí. Vui lòng chờ 1-2 phút rồi thử lại.";
      }
      res.status(500).json({ error: errorMessage });
    } else {
      res.end();
    }
  }
});

// API endpoint to translate Chinese text to Vietnamese
// API endpoint to analyze Chinese grammar structure

app.post("/api/notebook-chat", async (req, res): Promise<any> => {
  try {
    const { history, message, documentContext } = req.body;
    
    if (!message) {
      return res.status(400).json({ error: "Message is required." });
    }
    
    if (!documentContext) {
      return res.status(400).json({ error: "Document context is required." });
    }
    
    if (!process.env.GEMINI_API_KEY) {
      res.setHeader("Content-Type", "text/plain");
      res.write("Tính năng chat đang cần được cấu hình API Key. Hãy thêm GEMINI_API_KEY vào biến môi trường.");
      return res.end();
    }
    
    let chatHistory = (history || []).filter((msg: any) => msg.role === 'user' || msg.role === 'model').map((msg: any) => ({
      role: msg.role,
      parts: [{ text: msg.content || "" }]
    }));
    
    if (chatHistory.length > 0 && chatHistory[0].role === 'model') {
      chatHistory.shift();
    }

    const systemInstruction = `Bạn là một trợ lý ảo hỗ trợ học tập dựa trên kho từ vựng cá nhân của người dùng (Notebook Chat).
TÀI LIỆU được cung cấp bên dưới là danh sách các từ vựng mà người dùng đã lưu.
Nhiệm vụ của bạn là trả lời các câu hỏi, yêu cầu của người dùng liên quan đến danh sách từ vựng này.

QUAN TRỌNG: Khi người dùng yêu cầu "tạo câu chuyện", "viết đoạn văn" hoặc "đặt câu", bạn CHỈ ĐƯỢC PHÉP sử dụng các từ vựng CÓ TRONG TÀI LIỆU. 
TUYỆT ĐỐI KHÔNG TỰ Ý THÊM BẤT KỲ TỪ VỰNG TIẾNG TRUNG NÀO BÊN NGOÀI (Ngoại trừ các trợ từ ngữ pháp cơ bản như de (的), le (了), ma (吗)... hoặc đại từ nhân xưng cơ bản cực kỳ cần thiết để nối câu). Mọi danh từ, động từ, tính từ đều phải lấy 100% từ danh sách TÀI LIỆU.

Bạn có thể kết hợp kiến thức ngôn ngữ tiếng Trung chuyên sâu của mình để giải thích thêm ngữ pháp, cách dùng, ví dụ, pinyin, cấp độ HSK hoặc dịch thuật.

TÀI LIỆU CỦA NGƯỜI DÙNG:
${documentContext}`;

    const chatParams = {
      model: PRIMARY_FLASH_MODEL,
      config: {
        systemInstruction: systemInstruction,
        temperature: 0.2
      },
      history: chatHistory
    };

    const responseStream = await sendMessageStreamWithRetry(chatParams, { message: message });
    
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Transfer-Encoding", "chunked");
    
    for await (const chunk of responseStream) {
      if (res.destroyed || res.writableEnded) break;
      if (chunk.text) {
        res.write(chunk.text);
      }
    }
    if (!res.writableEnded) res.end();
    } catch (err: any) {
    console.log("API error:", err?.message || "Unknown error");
    if (!res.headersSent) {
      let errorMessage = "Lỗi máy chủ khi xử lý yêu cầu.";
      const errMsg = (err.message || "").toLowerCase();
      if (err.status === 503 || errMsg.includes('503') || errMsg.includes('unavailable')) {
        errorMessage = "Hệ thống AI hiện đang quá tải. Vui lòng thử lại sau vài phút.";
      } else if (err.status === 429 || errMsg.includes('429') || errMsg.includes('quota') || errMsg.includes('exhausted')) {
        errorMessage = "Hệ thống AI đang nhận quá nhiều yêu cầu hoặc đã hết hạn mức miễn phí. Vui lòng chờ 1-2 phút rồi thử lại.";
      }
      res.status(500).json({ error: errorMessage });
    } else {
      res.end();
    }
  }
});

app.post("/api/grammar", async (req, res): Promise<any> => {
  try {
    const { text } = req.body;
    if (!text || typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ error: "Missing text to analyze." });
    }

    if (!process.env.GEMINI_API_KEY) {
      return res.status(503).json({ error: "Gemini API key not configured." });
    }

    const prompt = `Phân tích cấu trúc ngữ pháp và từ vựng của câu tiếng Trung sau: "${text}".
Vui lòng xuất ra ĐÚNG định dạng Markdown giống như mẫu sau, KHÔNG THÊM BẤT KỲ VĂN BẢN NÀO KHÁC BÊN NGOÀI:

**${text}**

[Phân tích từng từ cách nhau bởi dấu +, ví dụ: 很 + 高兴 + 认识 + 你]

Có thể hiểu:
- [Từ 1] = [Loại từ] (ví dụ: phó từ, tính từ, động từ, tân ngữ...)
- [Từ 2] = [Loại từ]
...

📌 Cấu trúc:
[Cấu trúc công thức chi tiết theo loại từ, ví dụ: Phó từ + Tính từ + Động từ + Tân ngữ (Adv + Adj + V + O)]

> ${text}
> [Ý nghĩa tiếng Việt]

Chỉ trả về nội dung phân tích theo chuẩn Markdown, không thêm lời chào hay giải thích gì thêm ngoài mẫu trên.`;

    try {
      const responseStream = await generateContentStreamWithRetry({
        contents: prompt,
        config: {
          temperature: 0.2
        }
      });

      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Transfer-Encoding", "chunked");

      for await (const chunk of responseStream) {
        if (chunk.text) {
          res.write(chunk.text);
        }
      }
      return res.end();
    } catch (streamErr: any) {
      if (res.headersSent) {
        return res.end();
      }
      console.warn("Stream attempt failed in /api/grammar, falling back to non-streaming...", streamErr?.message || streamErr);
      const fallbackResult = await generateContentWithRetry({
        contents: prompt,
        config: {
          temperature: 0.2
        }
      });
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      return res.send(fallbackResult.text || "");
    }
  } catch (err: any) {
    console.warn("Error in /api/grammar:", err?.message || err);
    if (!res.headersSent) {
      return res.status(500).json({ error: "Lỗi máy chủ khi phân tích ngữ pháp." });
    }
    return res.end();
  }
});

app.post("/api/practice/generate", async (req, res): Promise<any> => {
  try {
    const { words, type, requiredTotal, targetWordForContext, contextWords, knownWords, suspendedWords, sentenceIndex } = req.body;
    
    if ((!words || words.length === 0) && !targetWordForContext) {
      return res.status(400).json({ error: "Không có từ vựng" });
    }

    let wordListStr = "";
    if (words && words.length > 0) {
      wordListStr = words.map((w: any) => `${w.text} (${w.pinyin}): ${w.translation}`).join("\n");
    }
    
    let contextStr = "";
    if (contextWords && contextWords.length > 0) {
       contextStr = contextWords.map((w: any) => `${w.text}`).join(", ");
    }

    const rawHelperWords = Array.isArray(suspendedWords) ? suspendedWords : (Array.isArray(knownWords) ? knownWords : []);
    const suspendedWordsStr = Array.from(
      new Set(
        rawHelperWords
          .map((w: any) => (typeof w === 'string' ? w : w?.text || '').trim())
          .filter(Boolean)
      )
    ).join(", ");

    const strictSuspendedRule = suspendedWordsStr
      ? `ĐIỀU KIỆN NGHIÊM NGẶT CHO CÁC TỪ CÒN LẠI: Ngoài "Từ vựng mục tiêu (từ cần học)" ra, TẤT CẢ các từ vựng còn lại dùng để tạo thành câu TUYỆT ĐỐI CHỈ ĐƯỢC LẤY trong danh sách "Từ vựng tạm hoãn" sau đây của tôi (chỉ được thêm các đại từ hoặc trợ từ ngữ pháp thật sự cơ bản như 的, 了, 吗, 呢 nếu bắt buộc để câu đúng ngữ pháp, không được tự ý dùng từ mới ngoài danh sách):\n${suspendedWordsStr}`
      : `ĐIỀU KIỆN NGHIÊM NGẶT CHO CÁC TỪ CÒN LẠI: Danh sách "Từ vựng tạm hoãn" của tôi hiện đang trống. Hãy dùng càng ít từ vựng bên ngoài càng tốt, chỉ kết hợp "Từ vựng mục tiêu" với các đại từ và trợ từ ngữ pháp thật sự cơ bản.`;

    const count = requiredTotal || (words && words.length === 1 ? 5 : (words ? words.length : 10));
    
    let sentenceLengthPrompt = "";
    if (requiredTotal === 1 && sentenceIndex !== undefined) {
      let requiredWords = 5;
      if (sentenceIndex >= 4 && sentenceIndex <= 6) requiredWords = 6;
      if (sentenceIndex >= 7 && sentenceIndex <= 9) requiredWords = 7;
      
      sentenceLengthPrompt = `CẤU TRÚC VÀ ĐỘ DÀI CÂU:
Bạn phải tạo ra CHÍNH XÁC 1 câu bài tập dài CHÍNH XÁC ${requiredWords} "từ" (tính theo số phần tử trong mảng shuffledWords).`;
    } else {
      sentenceLengthPrompt = `CẤU TRÚC VÀ ĐỘ DÀI CÂU (10 CÂU):
- 4 câu đầu (câu 1-4): Mỗi câu dài CHÍNH XÁC 5 "từ" (tính theo số phần tử trong mảng shuffledWords).
- 3 câu tiếp theo (câu 5-7): Mỗi câu dài CHÍNH XÁC 6 "từ" (tính theo số phần tử trong mảng shuffledWords).
- 3 câu cuối cùng (câu 8-10): Mỗi câu dài CHÍNH XÁC 7 "từ" (tính theo số phần tử trong mảng shuffledWords).`;
    }
    
    let prompt = "";
    if (type === 'cloze') {
      prompt = `Tạo một bài tập đục lỗ (điền từ vào chỗ trống) tiếng Trung sử dụng các TỪ VỰNG MỤC TIÊU sau đây.
Từ vựng mục tiêu (từ cần học):
${wordListStr}

${strictSuspendedRule}

Bạn phải tạo ra CHÍNH XÁC ${count} câu bài tập. Trả về dưới dạng JSON với cấu trúc:
{
  "exercises": [
    {
      "targetWord": "Từ vựng mục tiêu (lấy chính xác từ danh sách trên)",
      "sentence": "Câu tiếng Trung với chỗ trống được biểu diễn bằng ___",
      "pinyin": "Pinyin của câu đó, giữ nguyên ___ cho chỗ trống",
      "translation": "Nghĩa tiếng Việt của câu",
      "answer": "Từ tiếng Trung chính xác điền vào chỗ trống",
      "options": ["Lựa chọn 1", "Lựa chọn 2", "Lựa chọn 3", "Lựa chọn 4"]
    }
  ]
}`;
    } else if (type === 'ordering' || type === 'listening') {
      if (targetWordForContext && contextWords) {
        prompt = `Tạo bài tập gồm ${count} câu tiếng Trung (dạng sắp xếp từ thành câu).
Mục tiêu là luyện tập từ vựng: ${targetWordForContext.text} (${targetWordForContext.pinyin} - ${targetWordForContext.translation}).

YÊU CẦU CHUNG:
1. Bạn phải tạo ra CHÍNH XÁC ${count} câu bài tập. TẤT CẢ các câu đều phải chứa từ "${targetWordForContext.text}".
2. CÁC TỪ VỰNG TRONG CÂU: ${suspendedWordsStr ? strictSuspendedRule : `Ưu tiên sử dụng các từ vựng trong danh sách sau đây để tạo câu dễ hiểu với người học:\nDanh sách từ vựng ưu tiên: ${contextStr}`}
3. LOẠI BÀI TẬP: Tất cả ${count} câu đều là dạng sắp xếp các từ bị xáo trộn thành câu hoàn chỉnh (type: "ordering").
4. KHÔNG sử dụng bất kỳ dấu câu nào (như dấu chấm, phẩy, hỏi chấm, cảm thán...) trong mảng \`shuffledWords\` cũng như trong \`correctSentence\`. Câu chỉ bao gồm các chữ Hán.
5. QUAN TRỌNG VỀ TỪ GHÉP: Tuyệt đối KHÔNG được tách các từ ghép (compound words) thành các chữ Hán riêng lẻ trong mảng \`shuffledWords\`. Mỗi phần tử trong mảng phải là một "từ" (word) có nghĩa độc lập. Ví dụ: từ "总统" phải giữ nguyên là "总统", KHÔNG được tách thành "总" và "统". Từ "喜欢" phải giữ nguyên là "喜欢".

${sentenceLengthPrompt}

Trả về dưới dạng JSON với cấu trúc:
{
  "exercises": [
    {
      "type": "ordering",
      "targetWord": "${targetWordForContext.text}",
      "shuffledWords": ["Từ 1", "Từ 2", "Từ 3", "Từ 4", "Từ 5"],
      "correctSentence": "Câu tiếng Trung hoàn chỉnh (tương ứng với các từ trong shuffledWords ghép lại, KHÔNG có dấu câu)",
      "pinyin": "Pinyin của câu",
      "translation": "Nghĩa tiếng Việt của câu",
      "structureExplanation": "Phân tích cấu trúc câu chi tiết theo đúng format sau (dùng kí tự \n để xuống dòng):\nPhân tích từ vựng:\n[Từ 1] = [Loại từ] ([nghĩa])\n[Từ 2] = [Loại từ] ([nghĩa])\n...\n\n📌 Cấu trúc: [Công thức cấu trúc, vd: S + V + N]\n\n[Câu tiếng Trung] [Nghĩa tiếng Việt] (vd: 你叫什么名字？ Bạn tên là gì?)"
    }
  ]
}`;
      } else {
        prompt = `Tạo bài tập gồm ${count} câu tiếng Trung (dạng sắp xếp từ thành câu) sử dụng các TỪ VỰNG MỤC TIÊU sau đây.
Từ vựng mục tiêu (từ cần học):
${wordListStr}

${suspendedWordsStr ? `Danh sách từ vựng tạm hoãn (dùng cho phần còn lại của câu):\n${suspendedWordsStr}` : ''}

Bạn phải tạo ra CHÍNH XÁC ${count} câu bài tập.
YÊU CẦU CHUNG: 
1. Mỗi câu trong bài tập phải chứa ĐÚNG 1 từ nằm trong "Từ vựng mục tiêu". 
2. ${strictSuspendedRule}
3. LOẠI BÀI TẬP: Tất cả ${count} câu đều là dạng sắp xếp các từ bị xáo trộn thành câu hoàn chỉnh (type: "ordering").
4. KHÔNG sử dụng bất kỳ dấu câu nào (như dấu chấm, phẩy, hỏi chấm, cảm thán...) trong mảng \`shuffledWords\` cũng như trong \`correctSentence\`. Câu chỉ bao gồm các chữ Hán.
5. QUAN TRỌNG VỀ TỪ GHÉP: Tuyệt đối KHÔNG được tách các từ ghép (compound words) thành các chữ Hán riêng lẻ trong mảng \`shuffledWords\`. Mỗi phần tử trong mảng phải là một "từ" (word) có nghĩa độc lập. Ví dụ: từ "总统" phải giữ nguyên là "总统", KHÔNG được tách thành "总" và "统". Từ "喜欢" phải giữ nguyên là "喜欢".

${sentenceLengthPrompt}

Trả về dưới dạng JSON với cấu trúc:
{
  "exercises": [
    {
      "type": "ordering",
      "targetWord": "Từ vựng mục tiêu",
      "shuffledWords": ["Từ 1", "Từ 2", "Từ 3", "Từ 4", "Từ 5"],
      "correctSentence": "Câu tiếng Trung hoàn chỉnh (tương ứng với các từ trong shuffledWords ghép lại, KHÔNG có dấu câu)",
      "pinyin": "Pinyin của câu",
      "translation": "Nghĩa tiếng Việt của câu",
      "structureExplanation": "Phân tích cấu trúc câu chi tiết theo đúng format sau (dùng kí tự \n để xuống dòng):\nPhân tích từ vựng:\n[Từ 1] = [Loại từ] ([nghĩa])\n[Từ 2] = [Loại từ] ([nghĩa])\n...\n\n📌 Cấu trúc: [Công thức cấu trúc, vd: S + V + N]\n\n[Câu tiếng Trung] [Nghĩa tiếng Việt] (vd: 你叫什么名字？ Bạn tên là gì?)"
    }
  ]
}`;
      }
    } else {
      return res.status(400).json({ error: "Loại bài tập không hợp lệ" });
    }

    try {
      const response = await generateContentWithRetry({
        model: PRIMARY_FLASH_MODEL,
        contents: prompt,
        config: {
          responseMimeType: "application/json",
        },
      });

      const resultText = response.text || "{}";
      const parsed = parseGeminiJson(resultText);
      if (parsed && Array.isArray(parsed.exercises) && parsed.exercises.length > 0) {
        return res.json(parsed);
      }
    } catch (geminiError: any) {
      console.warn("Gemini practice generation error, attempting offline fallback:", geminiError?.message || geminiError);
    }

    // Offline exercise builder fallback:
    // If Gemini is unreachable or temporarily overloaded, synthesize high quality exercises from available word examples or dictionary definitions
    const targetWordsList = (words && words.length > 0) 
      ? words 
      : (targetWordForContext ? [targetWordForContext] : []);

    if (targetWordsList.length > 0) {
      const fallbackExercises: any[] = [];
      for (let i = 0; i < count; i++) {
        const wordObj = targetWordsList[i % targetWordsList.length];
        const wordText = wordObj.text || "好";
        const exampleObj = wordObj.example || {};
        let sentence = (exampleObj.chinese || `${wordText}是非常好的词语`).replace(/[\s.,!?。，！？、]/g, '');
        if (!sentence.includes(wordText)) {
          sentence = `${wordText}很有意思`;
        }

        // Split sentence into chunks while keeping target word together
        let chunks: string[] = [];
        let remaining = sentence;
        if (remaining.startsWith(wordText)) {
          chunks.push(wordText);
          remaining = remaining.slice(wordText.length);
        }
        for (const char of Array.from(remaining)) {
          chunks.push(char);
        }
        const shuffledChunks = [...chunks];
        for (let sIdx = shuffledChunks.length - 1; sIdx > 0; sIdx--) {
          const rIdx = Math.floor(Math.random() * (sIdx + 1));
          [shuffledChunks[sIdx], shuffledChunks[rIdx]] = [shuffledChunks[rIdx], shuffledChunks[sIdx]];
        }

        fallbackExercises.push({
          id: `fallback-${Date.now()}-${i}`,
          type: type || "ordering",
          targetWord: wordText,
          shuffledWords: shuffledChunks,
          correctSentence: chunks.join(''),
          pinyin: exampleObj.pinyin || wordObj.pinyin || "",
          translation: exampleObj.vietnamese || wordObj.translation || "Câu luyện tập",
          structureExplanation: `Phân tích từ vựng:\n${wordText} = (${wordObj.translation || "từ vựng"})\n\n📌 Cấu trúc: Câu luyện tập ôn tập`
        });
      }

      return res.json({ exercises: fallbackExercises });
    }

    return res.status(500).json({ error: "Lỗi máy chủ nội bộ khi tạo bài tập" });
  } catch (error) {
    console.warn("Practice generation error:", error?.message || error);
    res.status(500).json({ error: "Lỗi máy chủ nội bộ khi tạo bài tập" });
  }
});

app.post("/api/translate", async (req, res): Promise<any> => {
  try {
    const { text } = req.body;
    if (!text || typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ error: "Missing text to translate." });
    }

    if (process.env.GEMINI_API_KEY) {
      const prompt = `Dịch đoạn văn tiếng Trung sau sang tiếng Việt một cách tự nhiên nhất. Chỉ xuất ra kết quả dịch, tuyệt đối không giải thích thêm:\n"${text}"`;
      
      try {
        const responseStream = await generateContentStreamWithRetry({
          contents: prompt,
          config: {
            temperature: 0.1
          }
        });
        
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.setHeader("Transfer-Encoding", "chunked");

        for await (const chunk of responseStream) {
          if (chunk.text) {
            res.write(chunk.text);
          }
        }
        return res.end();
      } catch (streamErr: any) {
        if (res.headersSent) {
          return res.end();
        }
        console.warn("Stream attempt failed in /api/translate, falling back to non-streaming...", streamErr?.message || streamErr);
        const fallbackResult = await generateContentWithRetry({
          contents: prompt,
          config: {
            temperature: 0.1
          }
        });
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        return res.send(fallbackResult.text || "");
      }
    }

    res.setHeader("Content-Type", "text/plain");
    res.write("(Tính năng dịch cần API Key)");
    return res.end();
  } catch (error: any) {
    console.warn("Lỗi khi dịch:", error?.message || error);
    if (!res.headersSent) {
      return res.status(500).json({ error: "Lỗi máy chủ khi dịch văn bản." });
    }
    return res.end();
  }
});

app.post("/api/translate-sentences", async (req, res): Promise<any> => {
  try {
    const rawSentences = req.body?.sentences;
    if (!Array.isArray(rawSentences) || rawSentences.length === 0) {
      return res.status(400).json({ error: "Missing sentences array." });
    }

    const sentences: string[] = rawSentences
      .slice(0, 60)
      .map((s: any) => (typeof s === "string" ? s.trim() : ""));

    if (!process.env.GEMINI_API_KEY) {
      return res.status(503).json({
        error: "Cần cấu hình GEMINI_API_KEY để dịch nghĩa từng câu.",
        offline: true,
      });
    }

    const numberedList = sentences
      .map((s, idx) => `[${idx}] ${s || ""}`)
      .join("\n");

    const contextHint =
      typeof req.body?.contextSummary === "string" && req.body.contextSummary.trim()
        ? `\nNgữ cảnh đoạn văn:\n${req.body.contextSummary.trim().slice(0, 800)}\n`
        : "";

    const prompt = `Bạn là dịch giả tiếng Trung - tiếng Việt chuyên nghiệp.
Hãy dịch từng câu tiếng Trung trong danh sách sau sang tiếng Việt tự nhiên, mượt mà, sát ngữ cảnh chung (chú ý đại từ xưng hô tự nhiên nếu là hội thoại).${contextHint}
Yêu cầu:
- Trả về đúng JSON hợp lệ khớp schema, chứa đầy đủ mọi index từ 0 đến ${sentences.length - 1}.
- Chỉ ghi bản dịch tiếng Việt vào trường "translation", tuyệt đối không kèm chữ Hán, pinyin hay số thứ tự.

Danh sách câu:
${numberedList}`;

    const result = await generateContentWithRetry({
      model: PRIMARY_FLASH_MODEL,
      contents: prompt,
      config: {
        temperature: 0.1,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            items: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  index: { type: Type.INTEGER },
                  translation: { type: Type.STRING },
                },
                required: ["index", "translation"],
              },
            },
          },
          required: ["items"],
        },
      },
    });

    const parsed = parseGeminiJson(result.text || "{}");
    const translations: string[] = sentences.map(() => "");
    if (parsed && Array.isArray(parsed.items)) {
      for (const item of parsed.items) {
        const idx = typeof item?.index === "number" ? item.index : Number(item?.index);
        if (
          Number.isInteger(idx) &&
          idx >= 0 &&
          idx < sentences.length &&
          typeof item?.translation === "string"
        ) {
          translations[idx] = item.translation.trim();
        }
      }
    }

    return res.json({ translations });
  } catch (error: any) {
    console.warn("Lỗi khi dịch danh sách câu:", error?.message || error);
    return res.status(500).json({ error: "Lỗi máy chủ khi dịch từng câu." });
  }
});

// API endpoint to evaluate pronunciation using Gemini Audio (1-100 score + character-level accuracy)
app.post("/api/evaluate-pronunciation", async (req, res): Promise<any> => {
  try {
    const { audioBase64, mimeType, text, recognizedText, acousticHints } = req.body;
    if (!audioBase64 || !text) {
      return res.status(400).json({ error: "Missing audio or text." });
    }

    const targetChars = Array.from(String(text)).filter(ch => /[\u4e00-\u9fa5]/.test(ch));

    interface NormalizedWordScore {
      index: number;
      char: string;
      pinyin: string;
      score: number;
      status: 'good' | 'fair' | 'poor';
      reason: string;
    }

    const toStatus = (s: number): 'good' | 'fair' | 'poor' =>
      s >= 85 ? 'good' : s >= 65 ? 'fair' : 'poor';

    const getCharPinyinSymbol = (ch: string): string => {
      try {
        return pinyin(ch, { toneType: 'symbol' }) || '';
      } catch {
        return '';
      }
    };

    const buildFinalEvalPayload = (
      rawWordItems: Array<{ char: string; score: number; reason: string }>,
      targetOverallHint: number | null,
      scoringSource: 'gemini-audio' | 'speech-recognition' | 'acoustic-fallback',
      customFeedback?: string,
      customExplanation?: string,
      isOfflineFallback: boolean = false
    ) => {
      const normalizedWords: NormalizedWordScore[] = targetChars.map((ch, idx) => {
        const candidate = rawWordItems[idx];
        const clampedScore = Math.max(
          1,
          Math.min(100, Math.round(typeof candidate?.score === 'number' && !isNaN(candidate.score) ? candidate.score : 85))
        );
        const status = toStatus(clampedScore);
        const defaultReason =
          status === 'good'
            ? 'Phát âm rõ ràng'
            : status === 'fair'
              ? 'Thanh điệu hoặc âm tiết chưa thật sự rõ'
              : 'Phát âm sai âm hoặc bị lướt/sót';
        return {
          index: idx,
          char: ch,
          pinyin: getCharPinyinSymbol(ch),
          score: clampedScore,
          status,
          reason: (candidate?.reason || '').trim() || defaultReason,
        };
      });

      // Ensure overall score NEVER claims low score while every word pretends 85+
      let avgScore =
        normalizedWords.length > 0
          ? Math.round(normalizedWords.reduce((acc, w) => acc + w.score, 0) / normalizedWords.length)
          : Math.max(1, Math.min(100, Math.round(targetOverallHint ?? 80)));

      if (typeof targetOverallHint === 'number' && !isNaN(targetOverallHint) && normalizedWords.length > 0) {
        const hintClamped = Math.max(1, Math.min(100, Math.round(targetOverallHint)));
        if (Math.abs(avgScore - hintClamped) > 10) {
          // Gently pull per-word scores proportionally toward target hint if AI overall differed widely
          const factor = hintClamped / Math.max(1, avgScore);
          normalizedWords.forEach((w) => {
            w.score = Math.max(1, Math.min(100, Math.round(w.score * factor)));
            w.status = toStatus(w.score);
            if (w.status !== 'good' && w.reason === 'Phát âm rõ ràng') {
              w.reason = w.status === 'fair' ? 'Cần đọc rõ thanh điệu & khẩu hình hơn' : 'Phát âm chưa rõ âm tiết';
            }
          });
          avgScore = Math.round(normalizedWords.reduce((acc, w) => acc + w.score, 0) / normalizedWords.length);
        }
      }

      const mispronounced = Array.from(
        new Set(normalizedWords.filter((w) => w.score < 85).map((w) => w.char))
      );
      const correctChars = Array.from(
        new Set(normalizedWords.filter((w) => w.score >= 85).map((w) => w.char))
      );
      const errorReasons: Record<string, string> = {};
      normalizedWords.forEach((w) => {
        if (w.score < 85) {
          errorReasons[w.char] = w.reason;
        }
      });

      const weakList = normalizedWords.filter((w) => w.score < 85);
      const goodCount = normalizedWords.length - weakList.length;

      let scoreExplanation = (customExplanation || '').trim();
      if (!scoreExplanation) {
        if (normalizedWords.length === 0) {
          scoreExplanation = `Tổng ${avgScore}/100.`;
        } else if (weakList.length === 0) {
          scoreExplanation = `Tổng ${avgScore}/100: Cả ${normalizedWords.length}/${normalizedWords.length} chữ đều phát âm rõ ràng (${Math.min(...normalizedWords.map(w => w.score))}–${Math.max(...normalizedWords.map(w => w.score))}đ).`;
        } else {
          const weakPreview = weakList
            .slice(0, 4)
            .map((w) => `「${w.char}」 (${w.score}đ: ${w.reason})`)
            .join('; ');
          const extraCount = weakList.length > 4 ? ` và ${weakList.length - 4} chữ khác` : '';
          scoreExplanation = `Tổng ${avgScore}/100: Đạt chuẩn ${goodCount}/${normalizedWords.length} chữ; bị trừ điểm ở ${weakPreview}${extraCount}.`;
        }
      }

      const feedback =
        (customFeedback || '').trim() ||
        (avgScore >= 85
          ? 'Phát âm rất chuẩn và rõ ràng!'
          : avgScore >= 70
            ? 'Đọc khá trôi chảy, cần chỉnh vài chữ!'
            : avgScore >= 45
              ? 'Cần đọc rõ từng âm tiết và thanh điệu hơn.'
              : 'Chưa thu được giọng đọc rõ ràng, hãy thử đọc lại sát mic.');

      return {
        score: avgScore,
        feedback,
        scoreExplanation,
        scoringSource,
        wordScores: normalizedWords,
        mispronounced,
        correctChars,
        errorReasons,
        ...(isOfflineFallback ? { isOfflineFallback: true } : {}),
      };
    };

    // Guard: reject near-silent or empty recordings honestly instead of giving a fake score
    const syllableHints: Array<{ char: string; rmsRatio: number; activeRatio: number; durationMs: number }> =
      Array.isArray(acousticHints?.syllableMetrics) ? acousticHints.syllableMetrics : [];
    const hasAcousticData = typeof acousticHints?.overallRms === 'number' && typeof acousticHints?.durationMs === 'number';
    if (
      (hasAcousticData && (acousticHints.overallRms < 0.0025 || acousticHints.durationMs < 150)) ||
      String(audioBase64).length < 500
    ) {
      return res.json(
        buildFinalEvalPayload(
          targetChars.map((ch) => ({
            char: ch,
            score: 22,
            reason: 'Chưa thu được âm thanh giọng nói rõ ràng',
          })),
          22,
          'acoustic-fallback',
          'Âm thanh quá nhỏ hoặc ghi âm quá ngắn',
          'Tổng 22/100: Micro chưa thu được giọng đọc rõ ràng (tín hiệu gần như im lặng hoặc thời lượng < 0.15 giây). Vui lòng nói to và rõ hơn sát micro.',
          true
        )
      );
    }

    if (process.env.GEMINI_API_KEY) {
      try {
        const prompt = `Bạn là giáo viên phát âm tiếng Trung bản xứ. Hãy nghe kỹ bản ghi âm và chấm điểm chi tiết cho câu gốc: "${text}"${recognizedText ? ` (nhận diện giọng nói: "${recognizedText}")` : ""}.
Yêu cầu chấm:
1. Chấm điểm TỪNG CHỮ Hán trong danh sách (${targetChars.length} chữ theo đúng thứ tự: ${targetChars.join(" ")}).
2. Với mỗi chữ:
   - Chuẩn cả thanh mẫu, vận mẫu và thanh điệu: 88..100 điểm.
   - Đúng mặt âm nhưng hơi nhẹ thanh điệu / hơi nhanh: 70..84 điểm (PHẢI ghi rõ lý do bằng tiếng Việt).
   - Sai thanh mẫu, sai vận mẫu, sai hẳn thanh điệu hoặc bỏ sót: 25..64 điểm (PHẢI ghi rõ lỗi cụ thể).
3. Điểm tổng (score) phải phản ánh trung bình điểm từng chữ. Không được cho điểm tổng 70 nếu tất cả chữ đều 85+.
4. scoreExplanation: 1-2 câu tiếng Việt giải thích rõ tại sao đạt mức điểm này, chỉ đích danh những chữ nào bị trừ điểm và nguyên nhân.

Trả về JSON:
- score: số nguyên 1..100
- feedback: nhận xét ngắn dưới 10 từ
- scoreExplanation: giải thích chi tiết bằng tiếng Việt vì sao đạt số điểm đó
- wordScores: mảng đúng ${targetChars.length} phần tử theo thứ tự chữ Hán, mỗi phần tử gồm { index, char, score, reason }`;

        const aiCallPromise = ai.models.generateContent({
          model: PRIMARY_FLASH_MODEL,
          contents: [
            {
              role: 'user',
              parts: [
                { text: prompt },
                {
                  inlineData: {
                    data: audioBase64,
                    mimeType: mimeType || 'audio/webm'
                  }
                }
              ]
            }
          ],
          config: {
            temperature: 0.1,
            thinkingConfig: { thinkingBudget: 0 },
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              required: ["score", "feedback", "scoreExplanation", "wordScores"],
              properties: {
                score: { type: Type.NUMBER },
                feedback: { type: Type.STRING },
                scoreExplanation: { type: Type.STRING },
                wordScores: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    required: ["char", "score", "reason"],
                    properties: {
                      index: { type: Type.NUMBER },
                      char: { type: Type.STRING },
                      score: { type: Type.NUMBER },
                      reason: { type: Type.STRING }
                    }
                  }
                }
              }
            }
          }
        });

        let evalTimer: NodeJS.Timeout | null = null;
        const timeoutPromise = new Promise<never>((_, reject) => {
          evalTimer = setTimeout(() => reject(new Error("AI evaluation timeout")), 10000);
        });

        let response: any;
        try {
          response = await Promise.race([aiCallPromise, timeoutPromise]);
        } finally {
          if (evalTimer) clearTimeout(evalTimer);
        }

        const parsed = parseGeminiJson(response.text || "{}");
        const aiWordList: any[] = Array.isArray(parsed.wordScores) ? parsed.wordScores : [];
        const rawScore = typeof parsed.score === "number" && !isNaN(parsed.score) ? parsed.score : null;

        const mappedWords = targetChars.map((ch, idx) => {
          const byIdx = aiWordList[idx];
          const matched =
            byIdx && String(byIdx.char || '').includes(ch)
              ? byIdx
              : aiWordList.find((item) => String(item?.char || '').trim() === ch);
          const wScore =
            typeof matched?.score === 'number' && !isNaN(matched.score)
              ? matched.score
              : rawScore ?? 82;
          return {
            char: ch,
            score: wScore,
            reason: String(matched?.reason || '').trim() || (wScore >= 85 ? 'Phát âm chuẩn' : 'Cần phát âm rõ thanh điệu hơn'),
          };
        });

        return res.json(
          buildFinalEvalPayload(
            mappedWords,
            rawScore,
            'gemini-audio',
            parsed.feedback,
            parsed.scoreExplanation,
            false
          )
        );
      } catch {
        // Fallback smoothly to recognition or acoustic syllable scoring
      }
    }

    // Fallback Tier 2: Detailed Pinyin + Hanzi comparison when speech recognition transcript is available
    if (recognizedText && typeof recognizedText === "string" && recognizedText.trim()) {
      const recChars = Array.from(recognizedText).filter(ch => /[\u4e00-\u9fa5]/.test(ch));
      const recBasePinyins = recChars.map((ch) => {
        try { return pinyin(ch, { toneType: 'none' }).toLowerCase(); } catch { return ''; }
      });
      const recNumPinyins = recChars.map((ch) => {
        try { return pinyin(ch, { toneType: 'num' }).toLowerCase(); } catch { return ''; }
      });

      let cursor = 0;
      const mappedWords = targetChars.map((ch, idx) => {
        let targetBase = '';
        let targetNum = '';
        try {
          targetBase = pinyin(ch, { toneType: 'none' }).toLowerCase();
          targetNum = pinyin(ch, { toneType: 'num' }).toLowerCase();
        } catch {}

        const windowSlice = recChars.slice(cursor, Math.min(recChars.length, cursor + 3));
        const exactPos = windowSlice.indexOf(ch);
        if (exactPos !== -1) {
          cursor += exactPos + 1;
          return { char: ch, score: 94, reason: `Nhận diện khớp chính xác (${targetNum || ch})` };
        }

        const baseWindow = recBasePinyins.slice(cursor, Math.min(recBasePinyins.length, cursor + 3));
        const homophonePos = targetBase ? baseWindow.indexOf(targetBase) : -1;
        if (homophonePos !== -1) {
          const recIndex = cursor + homophonePos;
          const heardChar = recChars[recIndex];
          const heardNum = recNumPinyins[recIndex];
          cursor = recIndex + 1;
          if (targetNum && heardNum && targetNum === heardNum) {
            return {
              char: ch,
              score: 88,
              reason: `Khớp cả âm đọc & thanh điệu (đồng âm 「${heardChar}」)`
            };
          }
          return {
            char: ch,
            score: 72,
            reason: `Đúng âm đọc nhưng lệch thanh điệu (${targetNum || targetBase} → nghe thành ${heardNum || heardChar})`
          };
        }

        const acoustic = syllableHints[idx];
        const isQuiet = acoustic && acoustic.rmsRatio < 0.45;
        const heardNear = recChars[cursor] || recChars.find(Boolean);
        return {
          char: ch,
          score: isQuiet ? 45 : 56,
          reason: isQuiet
            ? 'Đọc quá nhỏ hoặc lướt mất âm tiết'
            : heardNear
              ? `Phát âm chưa khớp (nghe gần giống 「${heardNear}」)`
              : 'Chưa nhận diện rõ âm tiết này'
        };
      });

      return res.json(
        buildFinalEvalPayload(
          mappedWords,
          null,
          'speech-recognition',
          undefined,
          undefined,
          false
        )
      );
    }

    // Fallback Tier 3: Honest syllable acoustic envelope scoring when AI is busy & no SpeechRecognition
    const expectedMinMsPerSyllable = 95;
    const acousticWordItems = targetChars.map((ch, idx) => {
      const hint = syllableHints[idx];
      if (!hint) {
        return {
          char: ch,
          score: 75,
          reason: 'Âm lượng ổn định (cần mạng/AI để kiểm tra thanh điệu)',
        };
      }
      let score = 88;
      let reason = 'Cường độ & trường độ âm tiết ổn định';
      if (hint.rmsRatio < 0.35 || hint.activeRatio < 0.25) {
        score = 48;
        reason = 'Âm tiết rất nhỏ hoặc bị lướt/bỏ sót';
      } else if (hint.rmsRatio < 0.65 || hint.durationMs < expectedMinMsPerSyllable) {
        score = 68;
        reason =
          hint.durationMs < expectedMinMsPerSyllable
            ? 'Đọc hơi nhanh, chưa giữ đủ độ dài âm tiết'
            : 'Âm lượng nhẹ, cần đọc rõ và đầy hơi hơn';
      } else if (hint.rmsRatio >= 0.85 && hint.activeRatio >= 0.5) {
        score = 88;
        reason = 'Phát âm rõ ràng, đủ hơi';
      } else {
        score = 80;
        reason = 'Âm tiết khá rõ (chú ý nhấn đúng thanh điệu)';
      }
      return { char: ch, score, reason };
    });

    const fallbackAvg =
      acousticWordItems.length > 0
        ? Math.round(acousticWordItems.reduce((acc, w) => acc + w.score, 0) / acousticWordItems.length)
        : 76;
    const weakAcoustic = acousticWordItems.filter((w) => w.score < 85);
    const acousticExplanation =
      weakAcoustic.length > 0
        ? `Chấm theo tín hiệu âm thanh (${fallbackAvg}/100, AI chấm sâu đang bận): Đọc rõ ${acousticWordItems.length - weakAcoustic.length}/${acousticWordItems.length} chữ; bị trừ điểm ở ${weakAcoustic.slice(0, 3).map((w) => `「${w.char}」 (${w.score}đ: ${w.reason})`).join('; ')}.`
        : `Chấm theo tín hiệu âm thanh (${fallbackAvg}/100, AI chấm sâu đang bận): Cả ${acousticWordItems.length} âm tiết đều có âm lượng và trường độ đều đặn.`;

    return res.json(
      buildFinalEvalPayload(
        acousticWordItems,
        fallbackAvg,
        'acoustic-fallback',
        weakAcoustic.length > 0 ? 'Có âm tiết đọc nhỏ hoặc hơi nhanh' : 'Âm lượng & nhịp độ ổn định!',
        acousticExplanation,
        true
      )
    );
  } catch (error: any) {
    console.warn("Evaluate pronunciation error:", error?.message || error);
    return res.status(500).json({ error: "Lỗi máy chủ khi đánh giá phát âm." });
  }
});

// Endpoint: Trợ lý AI phân tích chuyên sâu lỗi phát âm và gợi ý luyện tập cho từng lỗi
app.post("/api/analyze-pronunciation-errors", async (req, res) => {
  try {
    const { audioBase64, mimeType, text, recognizedText, score, mispronounced, errorReasons, wordScores } = req.body;
    if (!text) {
      return res.status(400).json({ error: "Missing target text." });
    }

    const targetText = String(text).trim();
    const lowScoredFromWords: string[] = Array.isArray(wordScores)
      ? wordScores
          .filter((w: any) => typeof w?.score === "number" && w.score < 85 && w.char)
          .map((w: any) => String(w.char))
      : [];
    const misList: string[] = Array.from(
      new Set(
        [...(Array.isArray(mispronounced) ? mispronounced : []), ...lowScoredFromWords]
          .flatMap((m: string) => Array.from(String(m || "")))
          .filter((ch: string) => /[\u4e00-\u9fa5]/.test(ch))
      )
    );
    const reasonsMap: Record<string, string> = errorReasons && typeof errorReasons === "object" ? { ...errorReasons } : {};
    if (Array.isArray(wordScores)) {
      wordScores.forEach((w: any) => {
        if (w?.char && typeof w?.score === "number" && w.score < 85 && w.reason && !reasonsMap[w.char]) {
          reasonsMap[w.char] = `${w.score}đ: ${w.reason}`;
        }
      });
    }

    // Helper: xây dựng phân tích ngữ âm học chi tiết cho từng chữ (dùng làm dữ liệu nền & fallback tức thì)
    const buildPhoneticCoachingForChar = (ch: string, hintReason?: string) => {
      let pyMark = "";
      let pyNum = "";
      let pyBase = "";
      try {
        pyMark = pinyin(ch, { toneType: "symbol" });
        pyNum = pinyin(ch, { toneType: "num" });
        pyBase = pinyin(ch, { toneType: "none" });
      } catch {}

      const toneMatch = pyNum.match(/([1-4])/);
      const toneNum = toneMatch ? parseInt(toneMatch[1], 10) : 0;

      const initials = ["zh", "ch", "sh", "b", "p", "m", "f", "d", "t", "n", "l", "g", "k", "h", "j", "q", "x", "r", "z", "c", "s", "y", "w"];
      const cleanBase = pyBase.toLowerCase().replace(/[^a-züv]/g, "");
      let initial = "";
      let final = cleanBase;
      for (const init of initials) {
        if (cleanBase.startsWith(init)) {
          initial = init;
          final = cleanBase.slice(init.length);
          break;
        }
      }

      const toneGuideMap: Record<number, { name: string; issue: string; tip: string }> = {
        1: {
          name: "Thanh 1 (Âm bình - 55)",
          issue: `Âm "${pyMark}" cần giữ cao và đều, dễ bị hạ thấp giọng ở cuối âm tiết.`,
          tip: `Giữ cao độ giọng ở mức cao nhất (55) và kéo ngang đều như đang ngân một nốt nhạc cao cho chữ 「${ch}」 (${pyMark}).`
        },
        2: {
          name: "Thanh 2 (Dương bình - 35)",
          issue: `Âm "${pyMark}" cần vuốt giọng từ trung bình lên cao, dễ bị đọc ngang hoặc lên chưa tới tầm.`,
          tip: `Bắt đầu ở giọng vừa rồi nâng nhanh lên cao (35) giống ngữ điệu khi hỏi "Hả?" bằng tiếng Việt cho chữ 「${ch}」 (${pyMark}).`
        },
        3: {
          name: "Thanh 3 (Thượng thanh - 214)",
          issue: `Âm "${pyMark}" dễ bị đọc thiếu độ trầm ở đáy giọng hoặc chưa biến điệu khi ghép từ.`,
          tip: `Hạ giọng xuống trầm (21) rồi lướt nhẹ lên (hoặc giữ nửa thanh 3 trầm nếu đi trước chữ khác) khi phát âm 「${ch}」 (${pyMark}).`
        },
        4: {
          name: "Thanh 4 (Khứ thanh - 51)",
          issue: `Âm "${pyMark}" cần dứt khoát từ cao xuống thấp, dễ bị đọc nhẹ thành thanh huyền tiếng Việt.`,
          tip: `Đẩy hơi mạnh và dứt khoát từ cao độ 5 xuống 1 (như giọng ra lệnh ngắn gọn) cho chữ 「${ch}」 (${pyMark}).`
        }
      };

      let errorType = "Phát âm thanh điệu & âm vần";
      let issue = hintReason || `Phát âm chữ 「${ch}」 (${pyMark}) chưa rõ khẩu hình hoặc lệch thanh điệu.`;
      const tips: string[] = [];

      if (hintReason) {
        if (/sót|bỏ qua/i.test(hintReason)) {
          errorType = "Đọc sót âm tiết";
        } else if (/bật hơi/i.test(hintReason)) {
          errorType = `Thiếu bật hơi phụ âm đầu (${initial}-)`;
        } else if (/cong lưỡi|thẳng lưỡi/i.test(hintReason)) {
          errorType = `Nhầm phụ âm cong lưỡi / thẳng lưỡi (${initial}-)`;
        } else if (/phụ âm đầu/i.test(hintReason)) {
          errorType = `Sai phụ âm đầu (Thanh mẫu ${initial || pyBase}-)`;
        } else if (/vần/i.test(hintReason)) {
          errorType = `Nhầm lẫn âm vần (Vận mẫu -${final})`;
        } else if (/thanh điệu/i.test(hintReason)) {
          errorType = `Sai thanh điệu (${toneGuideMap[toneNum]?.name || "Thanh điệu"})`;
        }
      }

      if (["zh", "ch", "sh", "r"].includes(initial)) {
        tips.push(`Thanh mẫu "${initial}-": Uốn nhẹ đầu lưỡi chạm vòm cứng phía trên (âm cong lưỡi),${initial === "ch" ? " đồng thời bật luồng hơi mạnh ra ngoài," : ""} tránh để lưỡi thẳng ở răng cửa.`);
      } else if (["z", "c", "s"].includes(initial)) {
        tips.push(`Thanh mẫu "${initial}-": Đặt đầu lưỡi chạm nhẹ mặt sau răng cửa trên (âm thẳng lưỡi)${initial === "c" ? " và bật hơi rõ" : ""}.`);
      } else if (["j", "q", "x"].includes(initial)) {
        tips.push(`Thanh mẫu "${initial}-": Áp mặt lưỡi lên vòm miệng cứng, khóe miệng hơi kéo ngang${initial === "q" ? " và bật hơi mạnh ra từ kẽ mặt lưỡi" : ""}.`);
      } else if (["p", "t", "k"].includes(initial)) {
        tips.push(`Thanh mẫu "${initial}-": Đây là âm bật hơi — tích hơi ở khoang miệng rồi bật mạnh ra khi mở âm (có thể đặt tờ giấy trước miệng để thấy giấy rung).`);
      }

      if (final.includes("ang") || final.includes("eng") || final.includes("ing") || final.includes("ong")) {
        tips.push(`Vận mẫu "-${final}" (âm mũi sau -ng): Mở rộng khoang miệng sau, hạ gốc lưỡi và ngân vang ở mũi, phân biệt rõ với âm mũi trước (-n).`);
      } else if (final.includes("an") || final.includes("en") || final.includes("in") || final.includes("un")) {
        tips.push(`Vận mẫu "-${final}" (âm mũi trước -n): Kết thúc âm bằng cách đưa đầu lưỡi chạm nhẹ chân răng trên.`);
      } else if (final.includes("ü") || final.includes("v") || (["j", "q", "x", "y"].includes(initial) && final.startsWith("u"))) {
        tips.push(`Vận mẫu tròn môi: Giữ môi chúm tròn cố định từ đầu đến cuối âm tiết, không bè miệng.`);
      } else if (final) {
        tips.push(`Vận mẫu "-${final}": Mở rõ khẩu hình nguyên âm chính để âm tiết "${pyMark}" tròn vành rõ chữ.`);
      }

      if (toneGuideMap[toneNum]) {
        tips.push(toneGuideMap[toneNum].tip);
        if (!hintReason) {
          errorType = `${toneGuideMap[toneNum].name} & Vận mẫu "-${final}"`;
          issue = toneGuideMap[toneNum].issue;
        }
      }

      return {
        char: ch,
        pinyin: pyMark,
        errorType,
        issue,
        practiceTip: tips.join(" ")
      };
    };

    if (process.env.GEMINI_API_KEY) {
      try {
        const misContext = misList.length > 0
          ? `Các chữ đang bị tô đỏ (cần tập trung phân tích): ${misList.map(c => `${c} (${reasonsMap[c] || "phát âm chưa chuẩn"})`).join(", ")}.`
          : `Người học đạt ${score || 85}/100 điểm. Hãy phân tích 1-2 chữ quan trọng trong câu để giúp người học hoàn thiện thanh điệu, âm bật hơi và âm vần tự nhiên như người bản xứ.`;

        const prompt = `Huấn luyện viên phát âm tiếng Trung: Phân tích lỗi phát âm khi đọc "${targetText}"${recognizedText ? ` (nhận diện: "${recognizedText}")` : ""}.
${misContext}
Trả về JSON ngắn gọn, súc tích bằng tiếng Việt:
- summary: 1 câu nhận xét khích lệ và tóm tắt điểm cần sửa.
- errors: Mảng { char, pinyin, errorType, issue, practiceTip } cho từng chữ cần sửa (nêu rõ lỗi thanh điệu 1/2/3/4, thanh mẫu hay vận mẫu và cách đặt lưỡi/mở khẩu hình).
- generalTips: 2 mẹo luyện tập ngắn cho câu này.`;

        const parts: any[] = [{ text: prompt }];
        // Chỉ đính kèm audioBase64 nếu dung lượng nhỏ (<100KB) và chưa có dữ liệu chẩn đoán trước để phản hồi siêu tốc (<2s)
        const hasPreDiagnosedErrors = misList.length > 0 || Boolean(recognizedText);
        if (audioBase64 && (!hasPreDiagnosedErrors || String(audioBase64).length < 100000)) {
          parts.push({
            inlineData: {
              data: audioBase64,
              mimeType: mimeType || "audio/webm"
            }
          });
        }

        const aiCallPromise = ai.models.generateContent({
          model: PRIMARY_FLASH_MODEL,
          contents: [{ role: "user", parts }],
          config: {
            thinkingConfig: { thinkingBudget: 0 },
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              required: ["summary", "errors", "generalTips"],
              properties: {
                summary: { type: Type.STRING },
                errors: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    required: ["char", "pinyin", "errorType", "issue", "practiceTip"],
                    properties: {
                      char: { type: Type.STRING },
                      pinyin: { type: Type.STRING },
                      errorType: { type: Type.STRING },
                      issue: { type: Type.STRING },
                      practiceTip: { type: Type.STRING }
                    }
                  }
                },
                generalTips: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING }
                }
              }
            }
          }
        });

        let analyzeTimer: NodeJS.Timeout | null = null;
        const timeoutPromise = new Promise<never>((_, reject) => {
          analyzeTimer = setTimeout(() => reject(new Error("AI error analysis timeout")), 8000);
        });

        let response: any;
        try {
          response = await Promise.race([aiCallPromise, timeoutPromise]);
        } finally {
          if (analyzeTimer) clearTimeout(analyzeTimer);
        }

        const parsed = parseGeminiJson(response.text || "{}");

        if (parsed && Array.isArray(parsed.errors) && parsed.errors.length > 0) {
          return res.json({
            summary: parsed.summary || "Trợ lý AI đã phân tích chi tiết bản ghi âm của bạn.",
            errors: parsed.errors,
            generalTips: Array.isArray(parsed.generalTips) && parsed.generalTips.length > 0
              ? parsed.generalTips
              : [
                  "Nghe lại mẫu chậm (0.75x) và nhại lại từng cụm 2-3 chữ để giữ đúng thanh điệu.",
                  "Chú ý giữ rõ khẩu hình nguyên âm cuối và độ bật hơi của phụ âm đầu."
                ]
          });
        }
      } catch {
        // Silent fallback to built-in phonetic coaching
      }
    }

    // Fallback ngữ âm học tức thì nếu AI quá thời gian hoặc không khả dụng
    const allHanzi = Array.from(targetText).filter(ch => /[\u4e00-\u9fa5]/.test(ch));
    const targetInspectChars = misList.length > 0 ? misList : allHanzi.slice(0, Math.min(3, allHanzi.length));
    const fallbackErrors = targetInspectChars.map(ch => buildPhoneticCoachingForChar(ch, reasonsMap[ch]));

    return res.json({
      summary: misList.length > 0
        ? `Phát hiện ${misList.length} chữ cần chỉnh sửa về âm vần và thanh điệu. Hãy xem hướng dẫn đặt khẩu hình dưới đây cho từng chữ.`
        : `Bạn phát âm mặt chữ khá tốt (${score || 90}/100)! Dưới đây là gợi ý hoàn thiện thanh điệu và khẩu hình để giọng đọc tự nhiên như người bản xứ.`,
      errors: fallbackErrors,
      generalTips: [
        "Bấm vào biểu tượng Loa ở từng chữ bên dưới để nghe mẫu phát âm chuẩn tốc độ chậm (0.85x), sau đó đọc nhại lại 3 lần.",
        "Chú ý phân biệt rõ các thanh điệu (đặc biệt là độ cao của Thanh 1, độ vút lên của Thanh 2 và độ dứt khoát của Thanh 4)."
      ]
    });
  } catch {
    return res.status(500).json({ error: "Không thể phân tích lỗi lúc này." });
  }
});

// In-memory LRU cache for high-fidelity TTS audio
const ttsAudioCache = new LruCache<string, { audioBase64: string; mimeType: string; subtitles?: Array<{ part: string; start: number; end: number }>; engine: string }>(200);

// Circuit breaker for Edge TTS (short backoff on transient errors)
let edgeTtsCooldownUntil = 0;

// Circuit breakers for Gemini TTS rate/daily limits
let geminiTtsQuotaExhaustedUntil = 0;
let geminiFlashTtsQuotaExhaustedUntil = 0;

// Helper to resolve Edge TTS voice, Gemini voice, and metadata
function resolveTtsVoice(voiceInput?: string): { edgeVoice: string; geminiVoice: string; googleLang: string; isMale: boolean; displayName: string } {
  const v = (voiceInput || "").toLowerCase();
  const googleLang = "zh-CN";

  // Only 2 voices allowed in the entire app: Yunxi (Male) and Xiaoxiao (Female)
  if (v.includes("yunxi") || v.includes("nam") || v.includes("male") || v.includes("puck")) {
    return {
      edgeVoice: "zh-CN-YunxiNeural",
      geminiVoice: "Puck",
      googleLang,
      isMale: true,
      displayName: "云希 Online (Natural) - Giọng Nam"
    };
  }
  // Default is female Xiaoxiao / Kore
  return {
    edgeVoice: "zh-CN-XiaoxiaoNeural",
    geminiVoice: "Kore",
    googleLang,
    isMale: false,
    displayName: "晓晓 Online (Natural) - Giọng Nữ"
  };
}

// Synthesize exact Microsoft Edge Neural voice (zh-CN-XiaoxiaoNeural / zh-CN-YunxiNeural) along with WordBoundary subtitles
async function synthesizeEdgeNeuralTTS(text: string, voice: string): Promise<{ buffer: Buffer; subtitles: Array<{ part: string; start: number; end: number }> }> {
  let lastErr: any = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await synthesizeEdgeNeuralV2(text, voice, 12000);
      if (result.buffer && result.buffer.length > 0) {
        return result;
      }
    } catch (err) {
      lastErr = err;
      if (attempt === 0) {
        await new Promise(r => setTimeout(r, 200));
      }
    }
  }
  throw lastErr || new Error("Edge TTS v2 synthesis failed");
}

// Fallback Mandarin MP3 synthesis via Google Translate / Youdao TTS when Edge & Gemini quotas are reached
async function synthesizeFallbackMandarinMp3(text: string): Promise<Buffer> {
  const rawChunks = text
    .split(/(?<=[。！？；，、,!?;.\n\r]+)/)
    .map(s => s.trim())
    .filter(Boolean);
  const chunks: string[] = [];
  for (const rc of (rawChunks.length > 0 ? rawChunks : [text])) {
    if (rc.length <= 120) {
      chunks.push(rc);
    } else {
      for (let i = 0; i < rc.length; i += 100) {
        chunks.push(rc.slice(i, i + 100));
      }
    }
  }

  const buffers: Buffer[] = [];
  for (const chunk of chunks) {
    let chunkBuf: Buffer | null = null;

    // Try Google Translate zh-CN TTS
    try {
      const gUrl = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(chunk)}&tl=zh-CN&client=tw-ob`;
      const gRes = await fetch(gUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
          "Referer": "https://translate.google.com/"
        }
      });
      if (gRes.ok) {
        const ab = await gRes.arrayBuffer();
        if (ab.byteLength > 100) {
          chunkBuf = Buffer.from(ab);
        }
      }
    } catch {}

    // Fallback to Youdao Mandarin TTS
    if (!chunkBuf) {
      try {
        const yUrl = `https://dict.youdao.com/dictvoice?audio=${encodeURIComponent(chunk)}&le=zh`;
        const yRes = await fetch(yUrl, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
          }
        });
        if (yRes.ok) {
          const ab = await yRes.arrayBuffer();
          if (ab.byteLength > 100) {
            chunkBuf = Buffer.from(ab);
          }
        }
      } catch {}
    }

    if (chunkBuf) {
      buffers.push(chunkBuf);
    }
  }

  return buffers.length > 0 ? Buffer.concat(buffers) : Buffer.alloc(0);
}

// API endpoint for Text-to-Speech using high-fidelity Edge Neural & Gemini TTS
// CHỈ SỬ DỤNG 2 GIỌNG CHUẨN: 晓晓 (Xiaoxiao - Nữ) và 云希 (Yunxi - Nam)
app.post("/api/tts", async (req, res): Promise<any> => {
  try {
    const { text, voice } = req.body;
    if (!text || typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ error: "Vui lòng cung cấp văn bản cần đọc." });
    }
    const cleanText = text.trim();
    const { edgeVoice, geminiVoice, displayName } = resolveTtsVoice(voice);
    const edgeCacheKey = `v5_edge_neural:${edgeVoice}:${cleanText}`;
    const backupCacheKey = `v5_backup_tts:${edgeVoice}:${cleanText}`;

    // 1. Return cached primary Edge Neural audio if already synthesized
    const cachedEdge = ttsAudioCache.get(edgeCacheKey);
    if (cachedEdge) {
      return res.json({
        success: true,
        audioBase64: cachedEdge.audioBase64,
        mimeType: cachedEdge.mimeType,
        subtitles: cachedEdge.subtitles || [],
        voiceUsed: edgeVoice,
        engine: cachedEdge.engine,
        displayName,
        cached: true
      });
    }

    // 2. PRIMARY TIER: True Microsoft Edge Neural TTS
    if (Date.now() > edgeTtsCooldownUntil) {
      try {
        const { buffer: audioBuffer, subtitles } = await synthesizeEdgeNeuralTTS(cleanText, edgeVoice);
        if (audioBuffer && audioBuffer.length > 0) {
          const base64Audio = audioBuffer.toString("base64");
          ttsAudioCache.set(edgeCacheKey, {
            audioBase64: base64Audio,
            mimeType: "audio/mp3",
            subtitles,
            engine: "edge-neural-tts"
          });

          return res.json({
            success: true,
            audioBase64: base64Audio,
            mimeType: "audio/mp3",
            subtitles,
            voiceUsed: edgeVoice,
            engine: "edge-neural-tts",
            displayName,
            cached: false
          });
        }
      } catch {
        // Short 4s cooldown on transient failure so Edge TTS recovers immediately
        edgeTtsCooldownUntil = Date.now() + 4 * 1000;
        console.log("[TTS] Edge TTS temporarily unavailable, switching to backup TTS tier");
      }
    }

    // 2b. While Edge is unavailable / cooling down, reuse cached backup TTS if present
    const cachedBackup = ttsAudioCache.get(backupCacheKey);
    if (cachedBackup) {
      return res.json({
        success: true,
        audioBase64: cachedBackup.audioBase64,
        mimeType: cachedBackup.mimeType,
        subtitles: cachedBackup.subtitles || [],
        voiceUsed: edgeVoice,
        engine: cachedBackup.engine,
        displayName,
        cached: true
      });
    }

    // 3. SECONDARY TIER: Gemini Flash TTS (Native Mandarin, distinct Female Kore & Male Puck)
    if (process.env.GEMINI_API_KEY && Date.now() > geminiTtsQuotaExhaustedUntil) {
      try {
        const ttsResponse = await ai.models.generateContent({
          model: "gemini-2.5-flash-preview-tts",
          contents: [
            {
              role: "user",
              parts: [{ text: cleanText }]
            }
          ],
          config: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: geminiVoice }
              }
            }
          }
        });

        const base64Audio = ttsResponse.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
        if (base64Audio) {
          ttsAudioCache.set(backupCacheKey, {
            audioBase64: base64Audio,
            mimeType: "audio/wav",
            engine: "gemini-tts"
          });

          return res.json({
            success: true,
            audioBase64: base64Audio,
            mimeType: "audio/wav",
            voiceUsed: edgeVoice,
            engine: "gemini-tts",
            displayName,
            cached: false
          });
        }
      } catch (geminiError: any) {
        const errMsg = String(geminiError?.message || geminiError || "");
        const isDailyQuota = errMsg.includes("PerDay") || errMsg.includes("per day");
        const isQuota = isDailyQuota || errMsg.includes("429") || errMsg.includes("RESOURCE_EXHAUSTED") || errMsg.includes("Quota exceeded");
        if (isQuota) {
          geminiTtsQuotaExhaustedUntil = Date.now() + (isDailyQuota ? 12 * 60 * 60 * 1000 : 10 * 60 * 1000);
          console.log("[TTS] Gemini Flash TTS quota reached, switching to next TTS tier.");
        } else {
          console.log("[TTS] Gemini Flash TTS unavailable, switching to next TTS tier.");
        }
      }
    }

    // 4. TERTIARY TIER: Gemini Pro Preview TTS
    if (process.env.GEMINI_API_KEY && Date.now() > geminiFlashTtsQuotaExhaustedUntil) {
      try {
        const ttsResponse2 = await ai.models.generateContent({
          model: "gemini-2.5-pro-preview-tts",
          contents: [
            {
              role: "user",
              parts: [{ text: cleanText }]
            }
          ],
          config: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: geminiVoice }
              }
            }
          }
        });

        const base64Audio2 = ttsResponse2.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
        if (base64Audio2) {
          ttsAudioCache.set(backupCacheKey, {
            audioBase64: base64Audio2,
            mimeType: "audio/wav",
            engine: "gemini-pro-tts"
          });

          return res.json({
            success: true,
            audioBase64: base64Audio2,
            mimeType: "audio/wav",
            voiceUsed: edgeVoice,
            engine: "gemini-pro-tts",
            displayName,
            cached: false
          });
        }
      } catch (gemini2Error: any) {
        const errMsg2 = String(gemini2Error?.message || gemini2Error || "");
        const isDailyQuota2 = errMsg2.includes("PerDay") || errMsg2.includes("per day");
        const isQuota2 = isDailyQuota2 || errMsg2.includes("429") || errMsg2.includes("RESOURCE_EXHAUSTED") || errMsg2.includes("Quota exceeded");
        if (isQuota2) {
          geminiFlashTtsQuotaExhaustedUntil = Date.now() + (isDailyQuota2 ? 12 * 60 * 60 * 1000 : 10 * 60 * 1000);
          console.log("[TTS] Gemini Pro TTS quota reached, switching to Mandarin MP3 fallback.");
        } else {
          console.log("[TTS] Gemini Pro TTS unavailable, switching to Mandarin MP3 fallback.");
        }
      }
    }

    // 5. QUATERNARY TIER: Direct Mandarin MP3 synthesis (Google Translate / Youdao TTS)
    try {
      const fallbackBuffer = await synthesizeFallbackMandarinMp3(cleanText);
      if (fallbackBuffer && fallbackBuffer.length > 0) {
        const base64Fallback = fallbackBuffer.toString("base64");
        ttsAudioCache.set(backupCacheKey, {
          audioBase64: base64Fallback,
          mimeType: "audio/mp3",
          subtitles: [],
          engine: "mandarin-mp3-fallback"
        });

        return res.json({
          success: true,
          audioBase64: base64Fallback,
          mimeType: "audio/mp3",
          subtitles: [],
          voiceUsed: edgeVoice,
          engine: "mandarin-mp3-fallback",
          displayName,
          cached: false
        });
      }
    } catch {}

    return res.status(502).json({ error: "Không thể tạo âm thanh cho giọng đọc được chọn." });
  } catch (error: any) {
    console.warn("TTS generation warning:", error?.message || "Unknown error");
    return res.status(500).json({ error: "Lỗi khi tổng hợp giọng đọc." });
  }
});

// Memory cache for hanzi writer character data
const hanziDataCache = new LruCache<string, any>(1000);

app.get("/api/hanzi-data/:char", async (req, res): Promise<any> => {
  try {
    const rawChar = (req.params.char || "").trim();
    const char = Array.from(rawChar)[0] || "";
    if (!char || !/[\u3400-\u9fff]/u.test(char)) {
      return res.status(400).json({ error: "Invalid Chinese character" });
    }
    const cachedHanzi = hanziDataCache.get(char);
    if (cachedHanzi) {
      res.setHeader("Cache-Control", "public, max-age=86400");
      return res.json(cachedHanzi);
    }
    const response = await fetch(`https://cdn.jsdelivr.net/npm/hanzi-writer-data@2.0/${encodeURIComponent(char)}.json`);
    if (!response.ok) {
      return res.status(response.status).json({ error: "Failed to fetch character stroke data" });
    }
    const data = await response.json();
    hanziDataCache.set(char, data);
    res.setHeader("Cache-Control", "public, max-age=86400");
    return res.json(data);
  } catch (err: any) {
    console.warn("Hanzi data fetch warning:", err?.message || err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// In-memory cache for decomposed words
const decomposeWordCache = new LruCache<string, any>(1000);

// Endpoint to decompose word into radicals and components with colors
app.post("/api/decompose-word", async (req, res): Promise<any> => {
  try {
    const { word } = req.body;
    if (!word || typeof word !== "string" || !word.trim()) {
      return res.status(400).json({ error: "Missing word" });
    }
    const trimmedWord = word.trim();

    const cachedDecomp = decomposeWordCache.get(trimmedWord);
    if (cachedDecomp) {
      return res.json(cachedDecomp);
    }

    const instantData = decomposeWordInstantly(trimmedWord);
    const chineseChars = Array.from(trimmedWord).filter(c => /[\u4e00-\u9fa5]/.test(c));
    const hasAllPrecomputed = chineseChars.length > 0 && chineseChars.every(c => Boolean(PRECOMPUTED_CHARACTERS[c]));
    if (hasAllPrecomputed && instantData && instantData.characters && instantData.characters.length > 0) {
      decomposeWordCache.set(trimmedWord, instantData);
      return res.json(instantData);
    }

    ensureHanziStarted();
    const wordSyllables = chineseChars.length > 0
      ? pinyin(chineseChars.join(""), { type: "array", toneType: "symbol" })
      : [];

    const buildFallbackCharDecomposition = (ch: string, idx: number) => {
      if (PRECOMPUTED_CHARACTERS[ch]) {
        return PRECOMPUTED_CHARACTERS[ch];
      }
      const chPinyin = wordSyllables[idx] || pinyin(ch, { toneType: "symbol" }) || "";
      const decomp = hanzi.decompose(ch);
      const rawParts: string[] = Array.isArray(decomp?.components1)
        ? decomp.components1.filter((p: string) => p && p !== "No glyph available")
        : [];
      const parts = rawParts.length > 0 ? rawParts : [ch];
      // Prefer Kangxi main radical (or rightmost/second part if both exist cleanly when appropriate)
      const mainRad = parts.find((p: string) => Boolean(KANGXI_RADICALS[p])) || parts[0] || ch;
      const mainRadInfo = KANGXI_RADICALS[mainRad];

      const components = parts.map((part: string, pIdx: number) => {
        const kInfo = KANGXI_RADICALS[part];
        const isMain = part === mainRad && pIdx === parts.indexOf(mainRad);
        const partPinyin = kInfo?.pinyin || (/[\u4e00-\u9fa5]/.test(part) ? pinyin(part, { toneType: "symbol" }) : "");
        return {
          component: part,
          name: kInfo ? `${kInfo.name} (${part})` : `Thành phần ${part}`,
          hanviet: kInfo?.hanviet || "",
          pinyin: partPinyin,
          color: isMain ? "#dc2626" : "#1e3a8a",
          meaning: kInfo?.meaning || `Bộ phận cấu tạo nên chữ ${ch}`,
          role: isMain ? "Bộ thủ chính biểu ý" : "Thành phần kết hợp",
          strokes: kInfo?.strokes || undefined
        };
      });

      const cachedStrokeData = hanziDataCache.get(ch);
      const exactStrokeCount = Array.isArray(cachedStrokeData?.strokes) ? cachedStrokeData.strokes.length : 0;
      const knownPartsStrokes = components.reduce((sum, c) => sum + (typeof c.strokes === "number" ? c.strokes : 0), 0);
      const estimatedStrokeCount = exactStrokeCount || (knownPartsStrokes > 0 ? knownPartsStrokes : (mainRadInfo?.strokes || 4));

      const compSummary = components.map(c => c.name).join(" + ");
      return {
        char: ch,
        pinyin: chPinyin,
        hanviet: mainRadInfo?.hanviet || chPinyin.toUpperCase(),
        meaning: mainRadInfo?.meaning || `Chữ ${ch} (${chPinyin})`,
        structure: parts.length > 1 ? "Kết cấu Hợp thể (合体字)" : "Kết cấu Đơn thể (独体字)",
        strokeCount: estimatedStrokeCount,
        mainRadical: mainRad,
        radicalName: mainRadInfo?.name || `Bộ ${mainRad}`,
        radicalMeaning: mainRadInfo?.meaning || "",
        radicalPosition: "Thành phần chính",
        breakdownTip: `Chữ ${ch} được cấu tạo từ: ${compSummary}.`,
        story: `Chữ ${ch} (${chPinyin}) kết hợp từ ${compSummary}, gắn liền với ý nghĩa ${mainRadInfo?.meaning?.toLowerCase() || "của các bộ phận cấu thành"}.`,
        mnemonic: `Ghi nhớ chữ ${ch} qua các thành phần: ${compSummary}.`,
        components
      };
    };

    const isInvalidCharItem = (item: any) =>
      !item ||
      !Array.isArray(item.components) ||
      item.components.length === 0 ||
      item.components.some((comp: any) => !comp?.component || comp.component === "..." || comp.name === "Phần còn lại");

    if (process.env.GEMINI_API_KEY) {
      try {
        const prompt = `Phân tích chiết tự và chia các bộ thủ của từ/chữ tiếng Trung sau cho người Việt học tiếng Trung: "${trimmedWord}".
Yêu cầu phân tích từng chữ Hán trong từ (nếu có nhiều chữ thì phân tích từng chữ theo thứ tự xuất hiện).
Với mỗi chữ Hán, cung cấp:
- char: Chữ Hán
- pinyin: Phiên âm Pinyin kèm dấu thanh
- hanviet: Âm Hán Việt (viết hoa, ví dụ THỊ, HỌC, TÂM, NỮ, HẢO, TƯỞNG, MINH...)
- meaning: Nghĩa tiếng Việt của chữ
- structure: Kết cấu chữ (ví dụ "Trên - Dưới (上下结构)", "Trái - Phải (左右结构)", "Bao bọc (包围结构)", "Đơn thể (独体字)")
- strokeCount: Tổng số nét (số nguyên)
- mainRadical: Ký tự bộ thủ chính (ví dụ "日", "女", "亻", "心")
- radicalName: Tên bộ thủ bằng tiếng Việt (ví dụ "Bộ Nhật (Mặt trời)", "Bộ Nữ (Phụ nữ)")
- radicalMeaning: Ý nghĩa nguồn gốc của bộ thủ chính
- radicalPosition: Vị trí của bộ thủ chính (ví dụ "Phần trên", "Bên trái", "Bên dưới")
- breakdownTip: Mẹo chiết tự phân tích cấu tạo kết hợp các bộ thủ (ngắn gọn, chính xác: cấu tạo từ bộ nào, vị trí trên/dưới/trái/phải)
- story: Câu chuyện dễ nhớ, hình ảnh liên tưởng giàu cảm xúc để ghi nhớ chữ lâu dài theo đúng mẫu sau:
  Ví dụ chữ 好: "Mẹ (女) âu yếm ôm đứa con (子) vào lòng là một hình ảnh vô cùng tốt đẹp (好)."
  Ví dụ chữ 想: "Đôi mắt nhìn chăm chú lên cây (相) rồi khắc sâu hình bóng vào tận đáy lòng (心) tạo thành nỗi nhớ nhung, suy nghĩ (想)."
  Ví dụ chữ 休: "Người đi đường (亻) mỏi gối dừng chân tựa lưng vào gốc cây (木) để nghỉ ngơi (休)."
  Ví dụ chữ 岁: "Đêm trăng (夕) dần lặn khuất sau đỉnh núi (山) cao, mỗi năm trôi qua lại thêm một tuổi (岁)."
  Yêu cầu bắt buộc: Mỗi câu chuyện phải kết nối các bộ thủ (đặt ký tự bộ thủ trong ngoặc đơn) thành một hành động, bức tranh sinh động dẫn đến ý nghĩa của chữ Hán, không được viết chung chung sáo rỗng.
- mnemonic: Tóm tắt chiết tự và câu chuyện ghi nhớ
- components: Mảng các bộ phận cấu tạo nên chữ (gồm bộ thủ chính và các thành phần còn lại):
  - component: Ký tự thành phần (ví dụ "日", "疋")
  - name: Tên thành phần/bộ thủ
  - hanviet: Âm Hán Việt thành phần (nếu có)
  - pinyin: Pinyin thành phần (nếu có)
  - color: Màu sắc đại diện (chú ý: dùng "#dc2626" ĐỎ cho bộ thủ chính giống như hình mẫu, "#1e3a8a" XANH NAVY cho các thành phần còn lại)
  - meaning: Ý nghĩa thành phần
  - role: Vai trò (ví dụ "Bộ thủ chính biểu ý", "Thành phần biểu âm", "Thành phần kết hợp")
  - strokes: Số nét của thành phần`;

        // Cap Gemini latency strictly below the client's timeout so local hanzi fallback responds reliably
        const aiBudgetPromise = new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Decompose AI deadline exceeded")), 9000)
        );
        const response = await Promise.race([
          generateContentWithRetry({
            model: PRIMARY_FLASH_MODEL,
            contents: prompt,
            config: {
              temperature: 0.2,
              responseMimeType: "application/json",
              responseSchema: {
                type: Type.OBJECT,
                required: ["word", "pinyin", "hanviet", "translation", "characters"],
                properties: {
                  word: { type: Type.STRING },
                  pinyin: { type: Type.STRING },
                  hanviet: { type: Type.STRING },
                  translation: { type: Type.STRING },
                  characters: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      required: ["char", "pinyin", "hanviet", "meaning", "structure", "strokeCount", "mainRadical", "radicalName", "radicalMeaning", "radicalPosition", "mnemonic", "components"],
                      properties: {
                        char: { type: Type.STRING },
                        pinyin: { type: Type.STRING },
                        hanviet: { type: Type.STRING },
                        meaning: { type: Type.STRING },
                        structure: { type: Type.STRING },
                        strokeCount: { type: Type.INTEGER },
                        mainRadical: { type: Type.STRING },
                        radicalName: { type: Type.STRING },
                        radicalMeaning: { type: Type.STRING },
                        radicalPosition: { type: Type.STRING },
                        mnemonic: { type: Type.STRING },
                        breakdownTip: { type: Type.STRING, description: "Mẹo chiết tự cấu tạo bộ thủ" },
                        story: { type: Type.STRING, description: "Câu chuyện dễ nhớ liên tưởng sinh động" },
                        components: {
                          type: Type.ARRAY,
                          items: {
                            type: Type.OBJECT,
                            required: ["component", "name", "color", "meaning", "role"],
                            properties: {
                              component: { type: Type.STRING },
                              name: { type: Type.STRING },
                              hanviet: { type: Type.STRING },
                              pinyin: { type: Type.STRING },
                              color: { type: Type.STRING },
                              meaning: { type: Type.STRING },
                              role: { type: Type.STRING },
                              strokes: { type: Type.INTEGER }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }, 8000, 1),
          aiBudgetPromise
        ]);
        const parsed = parseGeminiJson(response.text || "{}");
        if (parsed && Array.isArray(parsed.characters) && parsed.characters.length > 0) {
          const normalizedCharacters = chineseChars.map((ch, idx) => {
            const matched =
              parsed.characters.find((item: any) => item?.char === ch) ||
              (parsed.characters[idx] && !isInvalidCharItem(parsed.characters[idx])
                ? { ...parsed.characters[idx], char: ch }
                : null);
            if (!matched || isInvalidCharItem(matched)) {
              return buildFallbackCharDecomposition(ch, idx);
            }
            return matched;
          });
          const normalizedResult = {
            ...parsed,
            word: trimmedWord,
            pinyin: parsed.pinyin || normalizedCharacters.map((c: any) => c.pinyin).filter(Boolean).join(" "),
            hanviet: parsed.hanviet || normalizedCharacters.map((c: any) => c.hanviet).filter(Boolean).join(" "),
            translation: parsed.translation || normalizedCharacters.map((c: any) => c.meaning).filter(Boolean).join("; "),
            characters: normalizedCharacters,
          };
          decomposeWordCache.set(trimmedWord, normalizedResult);
          return res.json(normalizedResult);
        }
      } catch (geminiErr: any) {
        console.log("Decompose word using local synthesis fallback for:", trimmedWord, geminiErr?.message || "");
      }
    }

    // Fallback: use real structural decomposition from hanzi library + KANGXI_RADICALS (never return fake "..." components)
    const realCharacters = chineseChars.map((ch, idx) => buildFallbackCharDecomposition(ch, idx));

    const fallbackData = {
      word: trimmedWord,
      pinyin: realCharacters.map(c => c.pinyin).filter(Boolean).join(" "),
      hanviet: realCharacters.map(c => c.hanviet).filter(Boolean).join(" "),
      translation: realCharacters.map(c => c.meaning).filter(Boolean).join("; "),
      characters: realCharacters
    };
    return res.json(fallbackData);
  } catch (error: any) {
    console.warn("Decompose word server error:", error?.message || error);
    return res.status(500).json({ error: "Lỗi máy chủ khi phân tích bộ thủ." });
  }
});

let activeHttpServer: http.Server | null = null;

process.on("unhandledRejection", (reason) => {
  console.error("[Server] Unhandled promise rejection:", reason);
});

process.on("uncaughtException", (err: any) => {
  console.error("[Server] Uncaught exception:", err);
  if (!activeHttpServer?.listening) {
    process.exit(1);
  }
});

// Setup Vite & static serving
async function start() {
  const httpServer = http.createServer(app);
  activeHttpServer = httpServer;

  httpServer.on("error", (err: any) => {
    if (err?.code === "EADDRINUSE") {
      console.error(`[Server] Port ${PORT} is already in use. Close the existing process before restarting.`);
      if (!httpServer.listening) {
        process.exitCode = 1;
      }
    } else {
      console.error("[Server] HTTP server error:", err);
    }
  });

  const isRunningCompiledBundle = path.basename(process.argv[1] || "") === "server.cjs";
  if (process.env.NODE_ENV !== "production" && !isRunningCompiledBundle) {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR === "true" ? false : { server: httpServer },
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`Server is running at http://localhost:${PORT}`);
  });
}

start().catch((err: any) => {
  console.error("[Server] Failed to start server:", err?.message || err);
  process.exitCode = 1;
});
