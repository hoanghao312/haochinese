import React, { useState, useEffect, useRef, useMemo } from "react";
import { X, ExternalLink, Video, Search, RefreshCw, Volume2, RotateCcw, RotateCw, SkipBack, SkipForward, Play, Pause, Repeat, Eye, EyeOff, Gauge, Languages, Loader2, BookOpen, Layers, Image as ImageIcon } from "lucide-react";
import { pinyin as getPinyinPro } from "pinyin-pro";
import { speakMandarin } from "../utils/speech";

declare global {
  interface Window {
    YT: any;
    onYouTubeIframeAPIReady: () => void;
    YG: any;
    onYouglishAPIReady?: () => void;
  }
}

const CLIENT_NON_MANDARIN_CJK_REGEX = /[嘅啲咗喺唔佢乜嘢咁嗰冇睇嚟係啩㗎嘞咩]/;
const CLIENT_OTHER_SCRIPT_REGEX = /[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF\u0600-\u06FF\u0E00-\u0E7F\u3040-\u30FF\uAC00-\uD7AF\u1100-\u11FF]/;

function isPureMandarinResult(item: YouglishResult): boolean {
  if (!item || !item.vid) return false;
  const display = String(item.display || "").trim();
  const seg = String(item.seg || "").trim();
  const combined = `${display} ${seg}`.trim();
  if (!/[\u4e00-\u9fa5]/.test(display)) return false;
  if (CLIENT_NON_MANDARIN_CJK_REGEX.test(combined)) return false;
  if (CLIENT_OTHER_SCRIPT_REGEX.test(combined)) return false;
  return true;
}

function decodeYouglishEscapedCaption(raw: string): string {
  if (!raw) return "";
  const unicodeDecoded = raw.replace(/%u([0-9a-fA-F]{4})/g, (_, hex) =>
    String.fromCharCode(parseInt(hex, 16))
  );
  try {
    return decodeURIComponent(unicodeDecoded).trim();
  } catch {
    return unicodeDecoded.replace(/%([0-9a-fA-F]{2})/g, (_, hex) =>
      String.fromCharCode(parseInt(hex, 16))
    ).trim();
  }
}

let youglishScriptPromise: Promise<any> | null = null;

function ensureYouglishWidgetReady(): Promise<any> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("No window context"));
  }
  if (window.YG && typeof window.YG.Widget === "function") {
    return Promise.resolve(window.YG);
  }
  if (youglishScriptPromise) {
    return youglishScriptPromise;
  }

  youglishScriptPromise = new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = () => {
      if (settled) return;
      if (window.YG && typeof window.YG.Widget === "function") {
        settled = true;
        clearInterval(pollTimer);
        clearTimeout(timeoutTimer);
        resolve(window.YG);
      }
    };
    const finishReject = (reason: string) => {
      if (settled) return;
      settled = true;
      clearInterval(pollTimer);
      clearTimeout(timeoutTimer);
      youglishScriptPromise = null;
      reject(new Error(reason));
    };

    const prevReady = window.onYouglishAPIReady;
    window.onYouglishAPIReady = () => {
      try {
        prevReady?.();
      } catch {}
      finishResolve();
    };

    const pollTimer = window.setInterval(finishResolve, 120);
    const timeoutTimer = window.setTimeout(() => {
      finishReject("Timeout loading YouGlish widget SDK");
    }, 9000);

    const existing = document.querySelector<HTMLScriptElement>(
      'script[src*="youglish.com/public/emb/widget.js"]'
    );
    if (!existing) {
      const script = document.createElement("script");
      script.id = "youglish-widget-sdk";
      script.async = true;
      script.charset = "utf-8";
      script.src = "https://youglish.com/public/emb/widget.js";
      script.onerror = () => finishReject("Failed to load YouGlish widget SDK");
      document.body.appendChild(script);
    } else {
      existing.addEventListener("error", () => finishReject("Failed to load YouGlish widget SDK"), { once: true });
    }
  });

  return youglishScriptPromise;
}

interface YouglishResult {
  display: string;
  seg?: string;
  pinyin?: string;
  vid: string;
  start: number;
  end: number;
  exactStart?: number;
  exactEnd?: number;
  speaker?: string;
  id?: string;
}

interface YouglishModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialWord: string;
  pinyin?: string;
  translation?: string;
}

export default function YouglishModal({
  isOpen,
  onClose,
  initialWord,
  pinyin,
  translation,
}: YouglishModalProps) {
  const [query, setQuery] = useState(initialWord);
  const [searchInput, setSearchInput] = useState(initialWord);
  const [isLoading, setIsLoading] = useState(true);
  const [results, setResults] = useState<YouglishResult[]>([]);
  const [totalResults, setTotalResults] = useState(0);
  const [widgetStatus, setWidgetStatus] = useState<"idle" | "loading" | "ready" | "empty" | "error">("idle");
  const [currentIndex, setCurrentIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(true);
  const [isLooping, setIsLooping] = useState(false);
  const [showPinyin, setShowPinyin] = useState(false); // Hidden by default until user clicks Pinyin toggle icon
  const [touchedWordIndex, setTouchedWordIndex] = useState<number | null>(null);
  const [widgetCaption, setWidgetCaption] = useState<string>("");
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [showSpeedMenu, setShowSpeedMenu] = useState<boolean>(false);
  const [showTranslation, setShowTranslation] = useState<boolean>(false);
  const [translationText, setTranslationText] = useState<string>("");
  const [isTranslating, setIsTranslating] = useState<boolean>(false);
  const [translationError, setTranslationError] = useState<string>("");
  
  // Real-time playback synchronization from YouTube Player API
  const [currentTime, setCurrentTime] = useState<number>(0);
  const playerRef = useRef<any>(null);
  const ygWidgetRef = useRef<any>(null);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const retryTimerRef = useRef<number | null>(null);
  const speedMenuRef = useRef<HTMLDivElement | null>(null);
  const translationCacheRef = useRef<Record<string, string>>({});
  const translationAbortRef = useRef<AbortController | null>(null);
  const lastAutoLoopAtRef = useRef<number>(0);
  const lastLoopSeekAtRef = useRef<number>(0);
  const loadedVideoIdRef = useRef<string | null>(null);
  const startSeekPendingRef = useRef<boolean>(false);
  const sentenceAutoStoppedRef = useRef<boolean>(false);
  const allowContinuousPlayRef = useRef<boolean>(false);
  const isLoopingRef = useRef<boolean>(false);
  const playbackRateRef = useRef<number>(1);
  const activeClipBoundsRef = useRef<{ start: number; end: number }>({ start: 0, end: 4 });

  useEffect(() => {
    isLoopingRef.current = isLooping;
  }, [isLooping]);

  useEffect(() => {
    playbackRateRef.current = playbackRate;
  }, [playbackRate]);

  /** Reset Pinyin, Vietnamese translation, and word highlight so each modal/clip defaults to Hanzi-only. */
  const resetSubtitleAnnotations = () => {
    setShowPinyin(false);
    setShowTranslation(false);
    setTranslationText("");
    setTranslationError("");
    setTouchedWordIndex(null);
  };

  useEffect(() => {
    if (!isOpen) {
      setShowSpeedMenu(false);
      resetSubtitleAnnotations();
    }
  }, [isOpen]);

  useEffect(() => {
    if (!showSpeedMenu) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (speedMenuRef.current && !speedMenuRef.current.contains(e.target as Node)) {
        setShowSpeedMenu(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowSpeedMenu(false);
    };
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleEsc);
    };
  }, [showSpeedMenu]);

  // Fetch YouGlish data when query or modal opens
  useEffect(() => {
    if (!isOpen) {
      fetchAbortRef.current?.abort();
      fetchAbortRef.current = null;
      return;
    }
    const cleanWord = (initialWord || "").trim();
    if (cleanWord) {
      setQuery(cleanWord);
      setSearchInput(cleanWord);
      fetchYouglishVideos(cleanWord);
    } else {
      setQuery("");
      setSearchInput("");
      setResults([]);
      setTotalResults(0);
      setWidgetStatus("idle");
      setIsLoading(false);
    }
    return () => {
      fetchAbortRef.current?.abort();
      fetchAbortRef.current = null;
    };
  }, [isOpen, initialWord]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

  const fetchYouglishVideos = async (searchWord: string) => {
    const clean = (searchWord || "").trim();
    if (!clean) {
      setResults([]);
      setTotalResults(0);
      setWidgetStatus("idle");
      setIsLoading(false);
      return;
    }

    fetchAbortRef.current?.abort();
    const controller = new AbortController();
    fetchAbortRef.current = controller;

    setIsLoading(true);
    setWidgetStatus("idle");
    setWidgetCaption("");
    setCurrentIndex(0);
    setIsPlaying(true);
    resetSubtitleAnnotations();

    try {
      const resp = await fetch(`/api/youglish?query=${encodeURIComponent(clean)}`, {
        signal: controller.signal
      });
      if (!resp.ok) {
        throw new Error("Không thể tải video từ máy chủ.");
      }
      const data = await resp.json();
      if (!controller.signal.aborted) {
        const rawList: YouglishResult[] = Array.isArray(data?.results) ? data.results : [];
        const mandarinOnly = rawList.filter(isPureMandarinResult);
        if (mandarinOnly.length > 0) {
          setResults(mandarinOnly);
          setTotalResults(
            data?.accent === "cn" || data?.accent === "tw"
              ? data.totalResults || mandarinOnly.length
              : mandarinOnly.length
          );
          setWidgetStatus("idle");
          const first = mandarinOnly[0];
          const initialStart = Math.max(0, Number(first.exactStart ?? first.start) || 0);
          setCurrentTime(initialStart);
        } else {
          setResults([]);
          setTotalResults(0);
          setWidgetStatus("loading");
        }
      }
    } catch (err: any) {
      if (err?.name === "AbortError") return;
      console.warn("[YouGlish fetch error]:", err);
      if (!controller.signal.aborted) {
        setResults([]);
        setTotalResults(0);
        setWidgetStatus("loading");
      }
    } finally {
      if (fetchAbortRef.current === controller) {
        setIsLoading(false);
      }
    }
  };

  // Fallback to official YouGlish embedded widget when server proxy returns no direct JSON segments
  useEffect(() => {
    if (!isOpen || isLoading || results.length > 0 || !query) {
      return;
    }
    if (widgetStatus === "empty" || widgetStatus === "error") {
      return;
    }

    let cancelled = false;
    let fetchTimeoutId: number | null = null;
    setWidgetStatus("loading");

    ensureYouglishWidgetReady()
      .then((YG) => {
        if (cancelled) return;
        const slot = document.getElementById("youglish-official-widget-slot");
        if (!slot) {
          setWidgetStatus("error");
          return;
        }
        slot.innerHTML = "";
        const heightBoundWidth = typeof window !== "undefined"
          ? Math.round(window.innerHeight * 0.34 * (16 / 9))
          : 430;
        const containerWidth = Math.max(280, (slot.parentElement?.clientWidth || 430) - 8);
        const slotWidth = Math.min(430, heightBoundWidth, containerWidth);

        fetchTimeoutId = window.setTimeout(() => {
          if (!cancelled) {
            setWidgetStatus((prev) => (prev === "loading" ? "error" : prev));
          }
        }, 10000);

        const widget = new YG.Widget("youglish-official-widget-slot", {
          width: slotWidth,
          // 8 (Chinese caption) | 64 (playback controls) — strip Search(1), Accent(2), Title(4), Speed(16)
          // so the video and Chinese characters stay visible together in one frame without scrolling
          components: 72,
          events: {
            onFetchDone: (event: any) => {
              if (cancelled) return;
              if (fetchTimeoutId !== null) {
                clearTimeout(fetchTimeoutId);
                fetchTimeoutId = null;
              }
              const total = Number(event?.totalResult ?? event?.totalResults ?? 0);
              setTotalResults(total);
              setWidgetStatus(total > 0 ? "ready" : "empty");
            },
            onVideoChange: () => {
              if (cancelled) return;
              setWidgetCaption("");
            },
            onCaptionChange: (event: any) => {
              if (cancelled) return;
              const decoded = decodeYouglishEscapedCaption(String(event?.caption || ""));
              if (decoded) {
                setWidgetCaption(decoded);
              }
            },
            onError: () => {
              if (cancelled) return;
              if (fetchTimeoutId !== null) {
                clearTimeout(fetchTimeoutId);
                fetchTimeoutId = null;
              }
              setWidgetStatus("error");
            }
          }
        });
        ygWidgetRef.current = widget;
        widget.fetch(query, "chinese", "cn");
      })
      .catch((err) => {
        if (cancelled) return;
        console.warn("[YouGlish Widget Init Error]:", err);
        setWidgetStatus("error");
      });

    return () => {
      cancelled = true;
      if (fetchTimeoutId !== null) {
        clearTimeout(fetchTimeoutId);
      }
      try {
        ygWidgetRef.current?.pause?.();
      } catch {}
      ygWidgetRef.current = null;
    };
  }, [isOpen, isLoading, results.length, query]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = searchInput.trim();
    if (clean && clean !== query) {
      setQuery(clean);
      fetchYouglishVideos(clean);
    }
  };

  const currentResult: YouglishResult | undefined = results[currentIndex];

  // Lazily fetch exact fractional sentence timing for clips beyond initial server pre-enrichment
  useEffect(() => {
    if (!isOpen || !currentResult || currentResult.exactStart !== undefined) return;
    let cancelled = false;
    const targetIdx = currentIndex;
    const targetVid = currentResult.vid;
    fetch(
      `/api/youglish-timing?vid=${encodeURIComponent(currentResult.vid)}&start=${currentResult.start}&end=${currentResult.end}&text=${encodeURIComponent(currentResult.display || "")}`
    )
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled || !data?.resolved) return;
        const { exactStart, exactEnd, sentenceText } = data.resolved;
        setResults((prev) =>
          prev.map((item, idx) =>
            idx === targetIdx && item.vid === targetVid
              ? {
                  ...item,
                  exactStart,
                  exactEnd,
                  ...(sentenceText && sentenceText.includes(query)
                    ? { display: sentenceText, seg: "" }
                    : {})
                }
              : item
          )
        );
        // Gently nudge forward only if player is currently before the resolved exact start of sentence
        try {
          if (playerRef.current && typeof playerRef.current.getCurrentTime === "function") {
            const live = playerRef.current.getCurrentTime();
            if (typeof live === "number" && live < exactStart - 0.35) {
              playerRef.current.seekTo?.(exactStart, true);
              setCurrentTime(exactStart);
            }
          }
        } catch {}
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [isOpen, currentIndex, currentResult?.vid, currentResult?.exactStart, query]);

  // Exact start time of the sentence containing the target vocabulary word
  const sentenceStartTime = useMemo(() => {
    if (!currentResult) return 0;
    return Math.max(0, Number(currentResult.exactStart ?? currentResult.start) || 0);
  }, [currentResult]);

  // Fallback sentence duration when exact YouTube timedtext cue end wasn't resolved
  const totalChars = useMemo(() => {
    if (!currentResult) return 10;
    return (currentResult.display || "").replace(/\s+/g, "").length || 10;
  }, [currentResult]);

  const sentenceEndTime = useMemo(() => {
    if (!currentResult) return 4.0;
    if (
      typeof currentResult.exactEnd === "number" &&
      currentResult.exactEnd > sentenceStartTime + 0.5
    ) {
      return currentResult.exactEnd;
    }
    const rawDiff = currentResult.end > currentResult.start ? currentResult.end - currentResult.start : 2.0;
    return sentenceStartTime + Math.max(rawDiff + 0.6, totalChars * 0.28 + 0.5, 2.5);
  }, [currentResult, sentenceStartTime, totalChars]);

  const realisticSentenceDuration = Math.max(1.0, sentenceEndTime - sentenceStartTime);

  // Keep latest active clip bounds in ref so long-lived YT callbacks never read stale closures
  activeClipBoundsRef.current = { start: sentenceStartTime, end: sentenceEndTime };

  // Destroy player ONLY when modal closes or unmounts
  useEffect(() => {
    if (isOpen) return;
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    if (playerRef.current && typeof playerRef.current.destroy === "function") {
      try {
        playerRef.current.destroy();
      } catch (e) {}
      playerRef.current = null;
    }
    loadedVideoIdRef.current = null;
  }, [isOpen]);

  useEffect(() => {
    return () => {
      if (retryTimerRef.current !== null) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      if (playerRef.current && typeof playerRef.current.destroy === "function") {
        try {
          playerRef.current.destroy();
        } catch (e) {}
        playerRef.current = null;
      }
      loadedVideoIdRef.current = null;
    };
  }, []);

  // Initialize or update YouTube Player strictly within [sentenceStartTime, sentenceEndTime]
  useEffect(() => {
    if (!isOpen || !currentResult || isLoading) return;

    const startSec = sentenceStartTime;
    const playerStartInt = Math.floor(startSec);
    lastAutoLoopAtRef.current = 0;
    startSeekPendingRef.current = true;
    sentenceAutoStoppedRef.current = false;
    allowContinuousPlayRef.current = false;

    // If player instance already exists and is active, reuse or switch video cleanly
    if (playerRef.current && typeof playerRef.current.seekTo === "function") {
      try {
        if (loadedVideoIdRef.current === currentResult.vid) {
          playerRef.current.seekTo(startSec, true);
          playerRef.current.playVideo?.();
          startSeekPendingRef.current = false;
        } else if (typeof playerRef.current.loadVideoById === "function") {
          playerRef.current.loadVideoById({
            videoId: currentResult.vid,
            startSeconds: startSec,
          });
          loadedVideoIdRef.current = currentResult.vid;
        }
        if (typeof playerRef.current.setPlaybackRate === "function") {
          playerRef.current.setPlaybackRate(playbackRateRef.current);
        }
        setCurrentTime(startSec);
        setIsPlaying(true);
        return;
      } catch (e) {
        // Fallback to recreation if existing player instance throws
        try { playerRef.current.destroy?.(); } catch {}
        playerRef.current = null;
        loadedVideoIdRef.current = null;
      }
    }

    let isDisposed = false;
    let attempts = 0;

    const createPlayer = () => {
      if (isDisposed) return;
      if (!window.YT || !window.YT.Player) {
        if (attempts < 50) {
          attempts += 1;
          retryTimerRef.current = window.setTimeout(createPlayer, 100);
        }
        return;
      }

      const container = document.getElementById("youglish-yt-player-slot");
      if (!container || isDisposed) return;

      container.innerHTML = '<div id="yt-player-target-element"></div>';

      try {
        const player = new window.YT.Player("yt-player-target-element", {
          width: "100%",
          height: "100%",
          videoId: currentResult.vid,
          playerVars: {
            start: playerStartInt, // Integer required by YouTube playerVars; onReady seeks to exact float startSec
            autoplay: 1,
            rel: 0,
            modestbranding: 1,
            cc_load_policy: 0,
            iv_load_policy: 3,
            hl: "zh-CN",
            enablejsapi: 1,
            origin: window.location.origin,
          },
          events: {
            onReady: (event: any) => {
              if (isDisposed) return;
              playerRef.current = event.target;
              loadedVideoIdRef.current = currentResult.vid;
              const bounds = activeClipBoundsRef.current;
              event.target.seekTo(bounds.start, true);
              event.target.playVideo();
              if (playbackRateRef.current !== 1 && typeof event.target.setPlaybackRate === "function") {
                event.target.setPlaybackRate(playbackRateRef.current);
              }
              setCurrentTime(bounds.start);
              setIsPlaying(true);
            },
            onStateChange: (event: any) => {
              if (isDisposed) return;
              const bounds = activeClipBoundsRef.current;
              // 1 = PLAYING, 2 = PAUSED, 0 = ENDED
              if (event.data === 1) {
                try {
                  const liveTime = event.target.getCurrentTime();
                  if (isLoopingRef.current) {
                    // When Loop is active, never enter continuous play; replay default sentence if outside or at end
                    sentenceAutoStoppedRef.current = false;
                    allowContinuousPlayRef.current = false;
                    if (liveTime >= bounds.start - 0.6) {
                      startSeekPendingRef.current = false;
                    }
                    const isOutsideOrAtEnd =
                      liveTime < bounds.start - 0.5 || liveTime >= bounds.end - 0.25;
                    if (isOutsideOrAtEnd && Date.now() - lastLoopSeekAtRef.current > 500) {
                      startSeekPendingRef.current = false;
                      lastLoopSeekAtRef.current = Date.now();
                      event.target.seekTo(bounds.start, true);
                      setCurrentTime(bounds.start);
                    }
                  } else if (sentenceAutoStoppedRef.current && !startSeekPendingRef.current) {
                    // User pressed Play on the video iframe after sentence pause -> continue playing next segments
                    sentenceAutoStoppedRef.current = false;
                    allowContinuousPlayRef.current = true;
                  } else if (
                    startSeekPendingRef.current &&
                    ((bounds.start > 0 && liveTime < bounds.start - 0.6) || liveTime > bounds.end + 0.3)
                  ) {
                    startSeekPendingRef.current = false;
                    event.target.seekTo(bounds.start, true);
                  } else if (liveTime >= bounds.start - 0.6) {
                    startSeekPendingRef.current = false;
                    if (!allowContinuousPlayRef.current && liveTime >= bounds.end - 0.2) {
                      allowContinuousPlayRef.current = true;
                    }
                  }
                } catch {}
                setIsPlaying(true);
              } else if (event.data === 2) {
                setIsPlaying(false);
              } else if (event.data === 0) {
                setIsPlaying(false);
                setCurrentTime(bounds.end);
              }
            },
          },
        });
        playerRef.current = player;
        loadedVideoIdRef.current = currentResult.vid;
      } catch (err) {
        console.warn("[YT Player Init Error]", err);
      }
    };

    createPlayer();

    return () => {
      isDisposed = true;
      if (retryTimerRef.current !== null) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, [isOpen, currentResult?.vid, currentIndex, isLoading, query]);

  useEffect(() => {
    if (playerRef.current && typeof playerRef.current.setPlaybackRate === "function") {
      try {
        playerRef.current.setPlaybackRate(playbackRate);
      } catch {}
    }
  }, [playbackRate]);

  // High-precision live polling (40ms): sync subtitles & pause/loop cleanly at end of sentence
  useEffect(() => {
    if (!isOpen || !currentResult) return;

    const timer = setInterval(() => {
      if (playerRef.current && typeof playerRef.current.getCurrentTime === "function") {
        try {
          const liveTime = playerRef.current.getCurrentTime();
          const playerState =
            typeof playerRef.current.getPlayerState === "function"
              ? playerRef.current.getPlayerState()
              : 1;

          if (typeof liveTime === "number" && !isNaN(liveTime) && liveTime >= 0) {
            if (
              playerState === 1 &&
              startSeekPendingRef.current &&
              sentenceStartTime > 0 &&
              liveTime < sentenceStartTime - 0.6
            ) {
              startSeekPendingRef.current = false;
              playerRef.current.seekTo?.(sentenceStartTime, true);
              setCurrentTime(sentenceStartTime);
              return;
            }
            if (liveTime >= sentenceStartTime - 0.6) {
              startSeekPendingRef.current = false;
            }

            setCurrentTime(liveTime);

            // Enforce end-of-sentence boundary once per sentence playback unless looping or continuing manually
            if (
              playerState === 1 &&
              !allowContinuousPlayRef.current &&
              !sentenceAutoStoppedRef.current &&
              sentenceEndTime > 0 &&
              liveTime >= sentenceEndTime
            ) {
              const now = Date.now();
              if (now - lastAutoLoopAtRef.current > 700) {
                lastAutoLoopAtRef.current = now;
                if (isLooping) {
                  handleReplay();
                } else {
                  sentenceAutoStoppedRef.current = true;
                  playerRef.current.pauseVideo?.();
                  setIsPlaying(false);
                  setCurrentTime(sentenceEndTime);
                }
              }
            }
          }
        } catch (err) {}
      }
    }, 40);

    return () => clearInterval(timer);
  }, [isOpen, currentResult, isLooping, sentenceStartTime, sentenceEndTime]);

  const handlePlayPause = () => {
    if (!playerRef.current) return;
    if (isPlaying) {
      if (typeof playerRef.current.pauseVideo === "function") {
        playerRef.current.pauseVideo();
      }
      setIsPlaying(false);
    } else {
      let liveTime = currentTime;
      try {
        if (typeof playerRef.current.getCurrentTime === "function") {
          liveTime = playerRef.current.getCurrentTime();
        }
      } catch {}
      // If Loop is enabled, keep repeating the default sentence instead of continuing into next paragraphs
      if (isLoopingRef.current) {
        sentenceAutoStoppedRef.current = false;
        allowContinuousPlayRef.current = false;
        if (liveTime < sentenceStartTime - 0.5 || liveTime >= sentenceEndTime - 0.25) {
          handleReplay();
          return;
        }
      } else {
        // If paused strictly before this sentence starts, jump to sentence start;
        // if paused at/after sentence end, unlock continuous playback so user hears the next segments!
        if (liveTime < sentenceStartTime - 0.5) {
          handleReplay();
          return;
        }
        if (sentenceAutoStoppedRef.current || liveTime >= sentenceEndTime - 0.2) {
          sentenceAutoStoppedRef.current = false;
          allowContinuousPlayRef.current = true;
        }
      }
      if (typeof playerRef.current.playVideo === "function") {
        playerRef.current.playVideo();
      }
      setIsPlaying(true);
    }
  };

  const handleReplay = () => {
    if (!currentResult || !playerRef.current) return;
    if (typeof playerRef.current.seekTo === "function") {
      startSeekPendingRef.current = false;
      sentenceAutoStoppedRef.current = false;
      allowContinuousPlayRef.current = false;
      lastLoopSeekAtRef.current = Date.now();
      playerRef.current.seekTo(sentenceStartTime, true);
      playerRef.current.playVideo();
      setCurrentTime(sentenceStartTime);
      setIsPlaying(true);
    }
  };

  const handleRewind5s = () => {
    if (!currentResult || !playerRef.current) return;
    if (typeof playerRef.current.seekTo === "function") {
      const minTime = allowContinuousPlayRef.current ? 0 : sentenceStartTime;
      const newTime = Math.max(minTime, currentTime - 5);
      playerRef.current.seekTo(newTime, true);
      playerRef.current.playVideo();
      setCurrentTime(newTime);
      setIsPlaying(true);
    }
  };

  const handleForward5s = () => {
    if (!currentResult || !playerRef.current) return;
    if (typeof playerRef.current.seekTo === "function") {
      const newTime = allowContinuousPlayRef.current
        ? currentTime + 5
        : Math.min(Math.max(sentenceStartTime, sentenceEndTime - 0.4), currentTime + 5);
      playerRef.current.seekTo(newTime, true);
      playerRef.current.playVideo();
      setCurrentTime(newTime);
      setIsPlaying(true);
    }
  };

  const handleSetSpeed = (rate: number) => {
    playbackRateRef.current = rate;
    setPlaybackRate(rate);
    setShowSpeedMenu(false);
    if (playerRef.current && typeof playerRef.current.setPlaybackRate === "function") {
      try {
        playerRef.current.setPlaybackRate(rate);
      } catch {}
    }
  };

  const handlePrev = () => {
    if (currentIndex > 0) {
      setCurrentIndex((prev) => prev - 1);
      setIsPlaying(true);
      resetSubtitleAnnotations();
    }
  };

  const handleNext = () => {
    if (currentIndex < results.length - 1) {
      setCurrentIndex((prev) => prev + 1);
      setIsPlaying(true);
      resetSubtitleAnnotations();
    }
  };

  // Jump to specific word in video on click
  const handleJumpToWord = (wordStartTime: number, segIdx?: number) => {
    if (segIdx !== undefined) {
      setTouchedWordIndex(segIdx);
    }
    if (!playerRef.current || typeof playerRef.current.seekTo !== "function") return;
    sentenceAutoStoppedRef.current = false;
    allowContinuousPlayRef.current = false;
    const targetTime = Math.max(sentenceStartTime, wordStartTime);
    playerRef.current.seekTo(targetTime, true);
    playerRef.current.playVideo();
    setCurrentTime(targetTime);
    setIsPlaying(true);
  };

  // Calculate synchronized word segments ending cleanly at a period (。) with per-character Pinyin above Hanzi
  const segments = useMemo(() => {
    if (!currentResult) return [];

    const rawTokens: string[] =
      currentResult.seg && currentResult.seg.trim()
        ? currentResult.seg.trim().split(/\s+/).filter(Boolean)
        : Array.from(currentResult.display || "").filter((ch) => !/\s/.test(ch));

    // Split tokens containing `query` so ONLY the exact target vocabulary word highlights in orange
    const splitTokens: string[] = [];
    for (const token of rawTokens) {
      if (query && token.length > query.length && token.includes(query)) {
        let cursor = 0;
        while (cursor < token.length) {
          const hit = token.indexOf(query, cursor);
          if (hit === -1) {
            if (cursor < token.length) splitTokens.push(token.slice(cursor));
            break;
          }
          if (hit > cursor) splitTokens.push(token.slice(cursor, hit));
          splitTokens.push(query);
          cursor = hit + query.length;
        }
      } else {
        splitTokens.push(token);
      }
    }

    // Ensure the displayed Chinese sentence ends with a terminal period (。)
    while (splitTokens.length > 0 && /^[，,、\s]+$/.test(splitTokens[splitTokens.length - 1])) {
      splitTokens.pop();
    }
    if (splitTokens.length > 0) {
      const last = splitTokens[splitTokens.length - 1];
      if (!/[。！？.!?]$/.test(last)) {
        if (/[，,、]$/.test(last)) {
          splitTokens[splitTokens.length - 1] = last.slice(0, -1) + "。";
        } else {
          splitTokens.push("。");
        }
      }
    }

    const punctRegex = /^[\p{P}\p{S}]+$/u;
    const charPunctRegex = /[\p{P}\p{S}\s]/u;

    const start = sentenceStartTime;
    const duration = realisticSentenceDuration;
    const totalSpeakableChars =
      splitTokens.reduce((sum, w) => {
        if (punctRegex.test(w)) return sum;
        const nonPunct = Array.from(w).filter((c) => !charPunctRegex.test(c)).length;
        return sum + Math.max(1, nonPunct);
      }, 0) || 1;

    let elapsedChars = 0;
    return splitTokens.map((word, idx) => {
      const isPunctOnly = punctRegex.test(word);
      const speakLen = isPunctOnly
        ? 0
        : Math.max(1, Array.from(word).filter((c) => !charPunctRegex.test(c)).length);

      const wordStart = start + (elapsedChars / totalSpeakableChars) * duration;
      elapsedChars += speakLen;
      const wordEnd = isPunctOnly
        ? wordStart
        : start + (elapsedChars / totalSpeakableChars) * duration;

      const isTargetWord = Boolean(query && (word === query || word.includes(query)));
      const chars = Array.from(word);
      let charPinyins: string[] = [];
      try {
        charPinyins = getPinyinPro(word, { type: "array", toneType: "symbol" });
      } catch {
        charPinyins = chars.map(() => "");
      }

      return {
        word,
        chars: chars.map((char, cIdx) => ({
          char,
          pinyin: !/[\u4e00-\u9fa5]/.test(char) ? "" : charPinyins[cIdx] || ""
        })),
        index: idx,
        start: wordStart,
        end: wordEnd,
        isTargetWord,
        isPunctOnly
      };
    });
  }, [currentResult, query, sentenceStartTime, realisticSentenceDuration]);

  const displayedSentenceText = useMemo(() => {
    if (segments.length > 0) {
      return segments.map((s) => s.word).join("").trim();
    }
    return (currentResult?.display || "").trim();
  }, [segments, currentResult?.display]);

  // Fetch and cache Vietnamese translation for the active Chinese sentence when toggled ON
  useEffect(() => {
    if (!isOpen || !showTranslation || !displayedSentenceText) {
      translationAbortRef.current?.abort();
      translationAbortRef.current = null;
      setIsTranslating(false);
      return;
    }

    const cached = translationCacheRef.current[displayedSentenceText];
    if (cached) {
      setTranslationText(cached);
      setTranslationError("");
      setIsTranslating(false);
      return;
    }

    translationAbortRef.current?.abort();
    const controller = new AbortController();
    translationAbortRef.current = controller;
    setIsTranslating(true);
    setTranslationError("");
    setTranslationText("");

    (async () => {
      try {
        const res = await fetch("/api/translate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: displayedSentenceText }),
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        let accumulated = "";
        const reader = res.body?.getReader();
        if (reader) {
          const decoder = new TextDecoder();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (controller.signal.aborted) {
              reader.cancel().catch(() => {});
              return;
            }
            accumulated += decoder.decode(value, { stream: true });
            setTranslationText(accumulated);
          }
        } else {
          accumulated = await res.text();
          if (!controller.signal.aborted) {
            setTranslationText(accumulated);
          }
        }

        const cleaned = accumulated.trim();
        if (cleaned && !controller.signal.aborted) {
          setTranslationText(cleaned);
          if (!cleaned.startsWith("(")) {
            translationCacheRef.current[displayedSentenceText] = cleaned;
          }
        }
      } catch (err: any) {
        if (err?.name === "AbortError") return;
        console.warn("[YouglishModal Translate Error]", err);
        setTranslationError("Không thể dịch nghĩa câu này lúc này.");
      } finally {
        if (!controller.signal.aborted) {
          setIsTranslating(false);
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [isOpen, showTranslation, displayedSentenceText]);

  if (!isOpen) return null;

  const externalUrl = `https://youglish.com/pronounce/${encodeURIComponent(query)}/chinese/cn`;
  const progressRatio = Math.min(1, Math.max(0, (currentTime - sentenceStartTime) / Math.max(1, realisticSentenceDuration)));

  const isSentenceCompleted = currentTime >= sentenceEndTime;

  return (
    <div 
      className="fixed inset-0 z-[100020] flex items-center justify-center p-2 sm:p-4 md:p-6 bg-slate-900/60 backdrop-blur-sm animate-in fade-in duration-200"
      onClick={onClose}
    >
      <div 
        className="relative w-full max-w-5xl h-[96dvh] sm:h-[95vh] bg-white dark:bg-slate-900 rounded-[28px] shadow-2xl border border-slate-100 dark:border-slate-800 overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-1 px-3 sm:px-5 py-3 border-b border-slate-100 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-800/60 overflow-x-auto shrink-0">
          {[
            { id: 'vocab', label: 'Từ vựng', icon: BookOpen },
            { id: 'hanzi', label: 'Hán tự', icon: Layers },
            { id: 'images', label: 'Hình ảnh', icon: ImageIcon },
            { id: 'video', label: 'Video', icon: Video },
          ].map((tab) => {
            const Icon = tab.icon;
            const active = tab.id === 'video';
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  if (active) return;
                  onClose();
                  window.dispatchEvent(new CustomEvent('haochinese-word-detail-tab', {
                    detail: { tab: tab.id }
                  }));
                }}
                className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs sm:text-sm font-semibold whitespace-nowrap transition-colors ${
                  active
                    ? 'bg-white dark:bg-slate-700 text-indigo-600 dark:text-indigo-300 shadow-sm ring-1 ring-slate-200 dark:ring-slate-600'
                    : 'text-slate-500 hover:text-slate-800 hover:bg-white/70 dark:hover:bg-slate-700/60 dark:hover:text-slate-200'
                }`}
              >
                <Icon className="w-4 h-4" />
                {tab.label}
              </button>
            );
          })}
        </div>
        {/* Header matching user reference */}
        <div className="px-4 py-2 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between bg-gradient-to-r from-red-50/70 via-white to-orange-50/70 dark:from-slate-800 dark:via-slate-900 dark:to-slate-800 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-red-600 text-white flex items-center justify-center shadow-xs shrink-0">
              <Video className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h3 className="text-base font-bold text-slate-900 dark:text-white truncate">
                  Video: <span className="text-red-600 dark:text-red-400 font-extrabold">{query}</span>
                </h3>
                {pinyin && (
                  <span className="text-xs font-mono font-semibold text-slate-500 dark:text-slate-400 hidden sm:inline">
                    [{pinyin}]
                  </span>
                )}
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                {results.length > 0
                  ? `Tìm thấy ${totalResults} video tiếng Trung Quan thoại (Bắt đầu đúng câu có từ)`
                  : widgetStatus === "ready" && totalResults > 0
                    ? `Tìm thấy ${totalResults} video tiếng Trung Quan thoại trực tiếp từ YouGlish`
                    : "Nguồn phát âm tiếng Trung Quan thoại từ YouGlish.com"}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              onClick={() => speakMandarin(query)}
              className="p-1.5 rounded-xl text-slate-500 hover:text-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800 dark:text-slate-400 transition cursor-pointer"
              title="Phát âm chuẩn"
            >
              <Volume2 className="w-4 h-4" />
            </button>
            <a
              href={externalUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="p-1.5 rounded-xl text-slate-500 hover:text-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800 dark:text-slate-400 transition"
              title="Mở trên YouGlish.com"
            >
              <ExternalLink className="w-4 h-4" />
            </a>
            <button
              onClick={onClose}
              className="p-1.5 rounded-xl text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer"
              title="Đóng"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Quick search input */}
        <form onSubmit={handleSearchSubmit} className="px-4 py-1.5 bg-slate-50/80 dark:bg-slate-800/60 border-b border-slate-100 dark:border-slate-800 flex items-center gap-2 shrink-0">
          <div className="relative flex-1">
            <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Nhập từ hoặc chữ Hán khác..."
              className="w-full pl-8.5 pr-3 py-1 text-xs bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl focus:outline-hidden focus:ring-2 focus:ring-red-500/30 text-slate-800 dark:text-slate-100"
            />
          </div>
          <button
            type="submit"
            className="px-3 py-1 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold shadow-2xs transition cursor-pointer"
          >
            Tìm
          </button>
        </form>

        {/* Modal Main Body */}
        <div className="flex-1 overflow-y-auto p-2 sm:p-3 flex flex-col items-center bg-slate-50/50 dark:bg-slate-950/40 custom-scrollbar">
          {isLoading ? (
            <div className="flex flex-col items-center justify-center min-h-[320px] text-center">
              <RefreshCw className="w-8 h-8 animate-spin text-red-500 mb-3" />
              <p className="text-sm font-semibold text-slate-700 dark:text-slate-200">
                Đang tìm video chứa từ "{query}"...
              </p>
              <p className="text-xs text-slate-400 mt-1">Đang trích xuất video và phụ đề đồng bộ từ YouGlish</p>
            </div>
          ) : results.length > 0 && currentResult ? (
            <div className="w-full flex flex-col items-center max-w-xl">
              {/* 1. Compact 16:9 Video Frame so video + full Hanzi + optional Pinyin stay visible in one screen */}
              <div className="relative w-full max-w-[min(420px,calc(32vh*16/9))] aspect-video mx-auto rounded-2xl overflow-hidden shadow-md bg-black border border-slate-200 dark:border-slate-800">
                <div id="youglish-yt-player-slot" className="w-full h-full" />
              </div>

              {/* 2. Control Bar underneath Video */}
              <div className="flex flex-wrap items-center justify-center gap-1.5 sm:gap-2 py-2 w-full">
                {/* Previous Video */}
                <button
                  onClick={handlePrev}
                  disabled={currentIndex === 0}
                  className={`w-8 h-8 rounded-full flex items-center justify-center border transition-all active:scale-95 cursor-pointer ${
                    currentIndex === 0
                      ? "opacity-40 cursor-not-allowed border-slate-200 dark:border-slate-700 text-slate-400"
                      : "bg-sky-50 hover:bg-sky-100 dark:bg-sky-950/40 dark:hover:bg-sky-900/60 text-[#0094d8] border-sky-200/80 dark:border-sky-800/80 shadow-2xs"
                  }`}
                  title="Video trước"
                >
                  <SkipBack className="w-3.5 h-3.5 fill-current" />
                </button>

                {/* Rewind -5s (Keeps within sentence context) */}
                <button
                  onClick={handleRewind5s}
                  className="px-2 h-8 rounded-full flex items-center justify-center gap-0.5 bg-sky-50 hover:bg-sky-100 dark:bg-sky-950/40 dark:hover:bg-sky-900/60 text-[#0094d8] border border-sky-200/80 dark:border-sky-800/80 shadow-2xs text-xs font-bold transition-all active:scale-95 cursor-pointer"
                  title="Tua lùi 5 giây"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>-5</span>
                </button>

                {/* Replay full sentence strictly from sentence start */}
                <button
                  onClick={handleReplay}
                  className="w-8 h-8 rounded-full flex items-center justify-center bg-sky-50 hover:bg-sky-100 dark:bg-sky-950/40 dark:hover:bg-sky-900/60 text-[#0094d8] border border-sky-200/80 dark:border-sky-800/80 shadow-2xs transition-all active:scale-95 cursor-pointer"
                  title="Phát lại từ đầu câu này"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                </button>

                {/* Play / Pause */}
                <button
                  onClick={handlePlayPause}
                  className="w-9 h-9 rounded-full flex items-center justify-center bg-sky-500 hover:bg-sky-600 text-white shadow-sm transition-all active:scale-95 cursor-pointer"
                  title={isPlaying ? "Tạm dừng" : "Tiếp tục phát"}
                >
                  {isPlaying ? (
                    <Pause className="w-4 h-4 fill-current" />
                  ) : (
                    <Play className="w-4 h-4 fill-current ml-0.5" />
                  )}
                </button>

                {/* Forward +5s */}
                <button
                  onClick={handleForward5s}
                  className="px-2 h-8 rounded-full flex items-center justify-center gap-0.5 bg-sky-50 hover:bg-sky-100 dark:bg-sky-950/40 dark:hover:bg-sky-900/60 text-[#0094d8] border border-sky-200/80 dark:border-sky-800/80 shadow-2xs text-xs font-bold transition-all active:scale-95 cursor-pointer"
                  title="Tua tới 5 giây"
                >
                  <span>+5</span>
                  <RotateCw className="w-3 h-3" />
                </button>

                {/* Next Video */}
                <button
                  onClick={handleNext}
                  disabled={currentIndex >= results.length - 1}
                  className={`w-8 h-8 rounded-full flex items-center justify-center border transition-all active:scale-95 cursor-pointer ${
                    currentIndex >= results.length - 1
                      ? "opacity-40 cursor-not-allowed border-slate-200 dark:border-slate-700 text-slate-400"
                      : "bg-sky-50 hover:bg-sky-100 dark:bg-sky-950/40 dark:hover:bg-sky-900/60 text-[#0094d8] border-sky-200/80 dark:border-sky-800/80 shadow-2xs"
                  }`}
                  title="Video tiếp theo"
                >
                  <SkipForward className="w-3.5 h-3.5 fill-current" />
                </button>

                {/* Auto Loop Toggle */}
                <button
                  onClick={() => {
                    const next = !isLooping;
                    isLoopingRef.current = next;
                    if (next) {
                      allowContinuousPlayRef.current = false;
                      sentenceAutoStoppedRef.current = false;
                    }
                    setIsLooping(next);
                  }}
                  className={`px-2.5 h-8 rounded-full flex items-center justify-center gap-1 border text-xs font-semibold transition-all active:scale-95 cursor-pointer ${
                    isLooping
                      ? "bg-amber-500 text-white border-amber-600 shadow-xs"
                      : "bg-slate-50 dark:bg-slate-800 text-slate-500 border-slate-200 dark:border-slate-700 hover:bg-slate-100"
                  }`}
                  title={isLooping ? "Đang bật lặp lại câu này" : "Bật lặp lại câu này"}
                >
                  <Repeat className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Lặp</span>
                </button>

                {/* Speed Selector (0.5x, 0.75x, 1.0x, 1.25x, 1.5x) */}
                <div ref={speedMenuRef} className="relative">
                  <button
                    type="button"
                    onClick={() => setShowSpeedMenu((prev) => !prev)}
                    className={`px-2.5 h-8 rounded-full flex items-center justify-center gap-1 border text-xs font-semibold transition-all active:scale-95 cursor-pointer ${
                      playbackRate !== 1
                        ? "bg-indigo-600 text-white border-indigo-700 shadow-xs"
                        : "bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-100"
                    }`}
                    title="Chọn tốc độ phát (0.5x, 0.75x, 1.0x, 1.25x, 1.5x)"
                  >
                    <Gauge className="w-3.5 h-3.5" />
                    <span>{playbackRate === 1 ? "1.0x" : `${playbackRate}x`}</span>
                  </button>

                  {showSpeedMenu && (
                    <div className="absolute bottom-full right-0 mb-1.5 z-30 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl shadow-lg p-1 flex flex-col gap-0.5 min-w-[78px] animate-in fade-in zoom-in-95 duration-100">
                      {[0.5, 0.75, 1, 1.25, 1.5].map((rate) => {
                        const label = rate === 1 ? "1.0x" : `${rate}x`;
                        const isSelected = playbackRate === rate;
                        return (
                          <button
                            key={rate}
                            type="button"
                            onClick={() => handleSetSpeed(rate)}
                            className={`w-full px-2.5 py-1 rounded-lg text-xs font-semibold text-center transition cursor-pointer ${
                              isSelected
                                ? "bg-indigo-600 text-white shadow-2xs"
                                : "text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700"
                            }`}
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Vietnamese Translation Toggle (Icon only) */}
                <button
                  type="button"
                  onClick={() => setShowTranslation((prev) => !prev)}
                  className={`w-8 h-8 rounded-full flex items-center justify-center border transition-all active:scale-95 cursor-pointer ${
                    showTranslation
                      ? "bg-blue-600 text-white border-blue-700 shadow-xs"
                      : "bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-100"
                  }`}
                  title={showTranslation ? "Ẩn nghĩa tiếng Việt" : "Dịch nghĩa tiếng Việt"}
                  aria-label={showTranslation ? "Ẩn nghĩa tiếng Việt" : "Dịch nghĩa tiếng Việt"}
                >
                  {isTranslating ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Languages className="w-3.5 h-3.5" />
                  )}
                </button>

                {/* Pinyin Toggle (Icon only) */}
                <button
                  type="button"
                  onClick={() => setShowPinyin((prev) => !prev)}
                  className={`w-8 h-8 rounded-full flex items-center justify-center border transition-all active:scale-95 cursor-pointer ${
                    showPinyin
                      ? "bg-emerald-500 text-white border-emerald-600 shadow-xs"
                      : "bg-slate-50 dark:bg-slate-800 text-slate-500 border-slate-200 dark:border-slate-700 hover:bg-slate-100"
                  }`}
                  title={showPinyin ? "Ẩn Pinyin" : "Hiện Pinyin"}
                  aria-label={showPinyin ? "Ẩn Pinyin" : "Hiện Pinyin"}
                >
                  {showPinyin ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
                </button>
              </div>

              {/* 3. Subtitle Box: Chinese sentence + optional Pinyin + Vietnamese translation below */}
              <div className="relative w-full bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-700/90 rounded-2xl px-3 sm:px-4 pt-2.5 pb-2.5 text-center shadow-xs transition-all">
                {/* Chinese sentence: black default, orange target word, green karaoke active (matching TextReader) */}
                <div 
                  className="text-xl sm:text-2xl font-bold tracking-wide leading-snug min-h-[36px] flex flex-wrap items-end justify-center gap-x-1 gap-y-1.5"
                  style={{ fontFamily: '"Microsoft YaHei", "微软雅黑", sans-serif' }}
                >
                  {segments.map((seg) => {
                    const isCurrentlySpeaking =
                      !seg.isPunctOnly &&
                      currentTime >= seg.start &&
                      currentTime <= seg.end &&
                      !isSentenceCompleted;

                    const isTouched = touchedWordIndex === seg.index;
                    const isActiveWord = isCurrentlySpeaking || isTouched;

                    const tokenWrapperClass = isActiveWord
                      ? seg.isTargetWord
                        ? "inline-flex items-end justify-center px-1 py-0.5 rounded-lg border border-orange-400 bg-orange-100/85 dark:bg-orange-900/70 dark:border-orange-500 shadow-xs scale-[1.08] -translate-y-0.5 z-10 transition-all duration-150 select-none cursor-pointer"
                        : "inline-flex items-end justify-center px-1 py-0.5 rounded-lg border border-emerald-400 bg-emerald-100/85 dark:bg-emerald-900/70 dark:border-emerald-500 shadow-xs scale-[1.08] -translate-y-0.5 z-10 transition-all duration-150 select-none cursor-pointer"
                      : seg.isTargetWord
                        ? "inline-flex items-end justify-center px-0.5 py-0.5 rounded-lg border border-transparent hover:bg-orange-50/60 dark:hover:bg-orange-950/40 transition-all duration-150 select-none cursor-pointer"
                        : "inline-flex items-end justify-center px-0.5 py-0.5 rounded-lg border border-transparent hover:bg-emerald-50/60 dark:hover:bg-slate-800/70 transition-all duration-150 select-none cursor-pointer";

                    return (
                      <span
                        key={seg.index}
                        onClick={() => handleJumpToWord(seg.start, seg.index)}
                        className={tokenWrapperClass}
                        title={`Bấm để tua đúng đoạn: "${seg.word}"`}
                      >
                        {seg.chars.map((c, cIdx) => {
                          const hanziColorClass = isActiveWord
                            ? seg.isTargetWord
                              ? "text-orange-500 dark:text-orange-400 underline decoration-orange-500 decoration-2 underline-offset-4"
                              : "text-[#32CD32]"
                            : seg.isTargetWord
                              ? "text-orange-500 dark:text-orange-400 font-extrabold"
                              : "text-slate-900 dark:text-slate-100";

                          const pinyinColorClass = isActiveWord
                            ? seg.isTargetWord
                              ? "text-orange-500 dark:text-orange-400 font-bold"
                              : "text-[#32CD32] font-bold"
                            : seg.isTargetWord
                              ? "text-orange-500 dark:text-orange-400 font-semibold"
                              : "text-slate-500 dark:text-slate-400";

                          return (
                            <span key={cIdx} className="inline-flex flex-col items-center justify-end">
                              <span
                                className={`select-none text-[11px] sm:text-xs font-mono font-medium tracking-wide leading-none transition-all duration-200 px-0.5 ${pinyinColorClass} ${
                                  showPinyin && c.pinyin
                                    ? "opacity-100 scale-100 max-h-5 mb-1"
                                    : "opacity-0 scale-75 max-h-0 mb-0 overflow-hidden"
                                }`}
                                style={{ transformOrigin: "bottom center" }}
                              >
                                {c.pinyin}
                              </span>
                              <span className={`font-bold leading-none transition-colors duration-150 ${hanziColorClass}`}>
                                {c.char}
                              </span>
                            </span>
                          );
                        })}
                      </span>
                    );
                  })}
                </div>

                {/* Translated Vietnamese meaning below the Chinese sentence */}
                {showTranslation && (
                  <div className="mt-2 w-full px-3 py-1.5 rounded-xl bg-blue-50/75 dark:bg-blue-950/40 border border-blue-100 dark:border-blue-800/60 text-xs sm:text-sm font-medium text-blue-800 dark:text-blue-200 leading-relaxed text-center animate-in fade-in duration-150">
                    {translationError ? (
                      <span className="text-red-500 dark:text-red-400">{translationError}</span>
                    ) : translationText ? (
                      translationText
                    ) : (
                      <span className="text-blue-600/80 dark:text-blue-300/80 italic">Đang dịch nghĩa tiếng Việt...</span>
                    )}
                  </div>
                )}

                {/* Progress bar of current sentence */}
                <div className="w-full bg-slate-100 dark:bg-slate-800 h-1.5 rounded-full overflow-hidden mt-2">
                  <div 
                    className="h-full bg-gradient-to-r from-emerald-400 via-teal-500 to-sky-500 transition-all duration-75"
                    style={{ width: `${progressRatio * 100}%` }}
                  />
                </div>
              </div>

              {/* 4. Footer info */}
              <div className="w-full flex items-center justify-between pt-1 px-1 text-xs text-slate-400">
                <span className="font-semibold text-slate-500 dark:text-slate-400">
                  Video {currentIndex + 1} / {totalResults}
                </span>
                <span className="italic">
                  powered by{" "}
                  <a
                    href={externalUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-slate-500 hover:text-blue-600 underline"
                  >
                    YouGlish.com
                  </a>
                </span>
              </div>
            </div>
          ) : widgetStatus === "empty" || widgetStatus === "error" ? (
            /* Fallback when neither proxy nor embedded YouGlish widget returned videos */
            <div className="w-full flex flex-col items-center justify-center p-6 text-center min-h-[300px]">
              <div className="w-14 h-14 rounded-2xl bg-slate-100 dark:bg-slate-800 flex items-center justify-center text-slate-400 mb-3">
                <Video className="w-7 h-7" />
              </div>
              <h4 className="text-base font-bold text-slate-800 dark:text-slate-100 mb-1">
                {widgetStatus === "error"
                  ? `Không thể kết nối trình phát YouGlish cho "${query}"`
                  : `Không tìm thấy video phát âm cho "${query}"`}
              </h4>
              <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mb-4">
                {widgetStatus === "error"
                  ? "Trình duyệt hoặc mạng hiện tại đang chặn trình phát nhúng từ YouGlish. Bạn có thể thử tải lại hoặc mở trực tiếp trên YouGlish.com."
                  : "YouGlish chưa có đoạn cắt cụ thể cho cụm từ này, bạn có thể thử tìm từng chữ đơn hoặc mở trực tiếp trên YouGlish."}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => fetchYouglishVideos(query)}
                  className="px-4 py-2 rounded-xl bg-slate-200 hover:bg-slate-300 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Thử lại trong ứng dụng
                </button>
                <a
                  href={externalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold flex items-center gap-1.5 shadow-sm transition"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  Mở trên YouGlish.com
                </a>
              </div>
            </div>
          ) : (
            /* Official interactive YouGlish embedded widget (compact single-frame: video + controls + Hanzi) */
            <div className="w-full max-w-lg flex flex-col items-center">
              {widgetStatus === "loading" && (
                <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 mb-1.5">
                  <RefreshCw className="w-3.5 h-3.5 animate-spin text-red-500" />
                  <span>Đang tải trình phát YouGlish cho "{query}"...</span>
                </div>
              )}
              <div className="w-full rounded-2xl overflow-hidden shadow-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex justify-center p-1">
                <div id="youglish-official-widget-slot" className="w-full flex justify-center min-h-[250px]" />
              </div>

              {/* Pinyin Show/Hide toggle (hidden by default) synced with live widget caption or queried word */}
              {widgetStatus === "ready" && (
                <div className="w-full flex flex-col items-center mt-1.5 px-1">
                  <div className="w-full flex items-center justify-between gap-2 text-xs text-slate-400">
                    <span className="font-semibold text-slate-500 dark:text-slate-400 truncate">
                      {totalResults > 0 ? `Tìm thấy ${totalResults} video ngữ cảnh` : "Trình phát trực tiếp YouGlish"}
                    </span>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => setShowPinyin((prev) => !prev)}
                        className={`px-2.5 h-7 rounded-full flex items-center justify-center gap-1 border text-[11px] font-semibold transition-all active:scale-95 cursor-pointer ${
                          showPinyin
                            ? "bg-sky-500 text-white border-sky-600 shadow-xs"
                            : "bg-white dark:bg-slate-800 text-slate-500 border-slate-200 dark:border-slate-700 hover:bg-slate-100"
                        }`}
                        title={showPinyin ? "Ẩn Pinyin" : "Hiện Pinyin"}
                        aria-label={showPinyin ? "Ẩn Pinyin" : "Hiện Pinyin"}
                      >
                        {showPinyin ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
                        <span>Pinyin</span>
                      </button>
                      <span className="italic hidden sm:inline">
                        powered by{" "}
                        <a
                          href={externalUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-slate-500 hover:text-blue-600 underline"
                        >
                          YouGlish.com
                        </a>
                      </span>
                    </div>
                  </div>
                  {showPinyin && (
                    <div className="w-full mt-1.5 bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-700/90 rounded-xl px-3 py-1.5 text-center shadow-2xs">
                      <span className="text-xs sm:text-sm font-mono text-slate-600 dark:text-slate-300 font-medium tracking-wide">
                        {widgetCaption
                          ? getPinyinPro(widgetCaption, { toneType: "symbol" })
                          : pinyin || getPinyinPro(query, { toneType: "symbol" })}
                      </span>
                    </div>
                  )}
                </div>
              )}
              {widgetStatus !== "ready" && (
                <div className="w-full flex items-center justify-between pt-1.5 px-1 text-xs text-slate-400">
                  <span className="font-semibold text-slate-500 dark:text-slate-400">
                    Trình phát trực tiếp YouGlish
                  </span>
                  <span className="italic">
                    powered by{" "}
                    <a
                      href={externalUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-slate-500 hover:text-blue-600 underline"
                    >
                      YouGlish.com
                    </a>
                  </span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
