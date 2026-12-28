import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type {
  AudiobookPart,
  AudiobookRecord,
  AudiobookStatus,
  PlaybackRate,
} from '../types/audiobook';
import { updateAudiobookFields, writeSyncCheckpoint } from '../storage/db';
import { getAudioFile } from '../storage/fileStorage';
import {
  getNormalizedParts,
  isMergedAudiobook,
  recomputePartOffsets,
  resolveGlobalPosition,
} from '../library/mergeAudiobooks';

const AUTO_SAVE_INTERVAL_MS = 5000;
const REWIND_SECONDS = 15;
const FORWARD_SECONDS = 30;

interface OpenAudiobookOptions {
  autoPlay?: boolean;
  restart?: boolean;
}

interface AudioControllerValue {
  activeBook: AudiobookRecord | null;
  isPlaying: boolean;
  isLoading: boolean;
  currentTime: number;
  duration: number;
  playbackRate: PlaybackRate;
  error: string | null;
  currentPartIndex: number;
  partCount: number;
  openAudiobook: (book: AudiobookRecord, options?: OpenAudiobookOptions) => Promise<void>;
  play: () => Promise<void>;
  pause: () => void;
  togglePlayPause: () => Promise<void>;
  seekTo: (seconds: number) => void;
  seekBy: (deltaSeconds: number) => void;
  setPlaybackRate: (rate: PlaybackRate) => void;
  restartCurrentBook: () => Promise<void>;
  saveCurrentPosition: (forceStatus?: AudiobookStatus) => Promise<void>;
  syncActiveBookMeta: (updated: AudiobookRecord) => void;
  stopAndClearIfActive: (bookId: string | 'ALL') => void;
  clearError: () => void;
}

const AudioControllerContext = createContext<AudioControllerValue | null>(null);

interface AudioControllerProviderProps {
  children: React.ReactNode;
  onBookUpdated: (updated: AudiobookRecord) => void;
}

function clampPosition(pos: number, dur: number): number {
  if (!Number.isFinite(pos) || pos < 0) return 0;
  if (Number.isFinite(dur) && dur > 0) {
    return Math.min(pos, dur);
  }
  return pos;
}

function buildPlaybackBlobForPart(
  part: AudiobookPart,
  fileBlob: File | Blob
): { playbackBlob: Blob; fallbackBlob: Blob | null } {
  const isOptimizedAudioMp4 =
    part.audioOptimized === true &&
    (part.storageKey.toLowerCase().endsWith('.m4a') ||
      part.mimeType.toLowerCase() === 'audio/mp4');
  const isLegacyMp4 =
    !isOptimizedAudioMp4 &&
    (part.originalName.toLowerCase().endsWith('.mp4') ||
      part.mimeType.toLowerCase().includes('mp4') ||
      fileBlob.type.toLowerCase().includes('mp4'));

  const playbackBlob = isOptimizedAudioMp4
    ? fileBlob.type === 'audio/mp4'
      ? fileBlob
      : fileBlob.slice(0, fileBlob.size, 'audio/mp4')
    : isLegacyMp4
      ? fileBlob.slice(0, fileBlob.size, 'audio/mp4')
      : fileBlob;

  return {
    playbackBlob,
    fallbackBlob: isLegacyMp4 ? fileBlob : null,
  };
}

export const AudioControllerProvider: React.FC<AudioControllerProviderProps> = ({
  children,
  onBookUpdated,
}) => {
  // Dual-element ping-pong pool for gapless transitions between sequential parts
  const poolRef = useRef<[HTMLAudioElement, HTMLAudioElement] | null>(null);
  const slotUrlsRef = useRef<[string | null, string | null]>([null, null]);
  const slotFallbacksRef = useRef<[Blob | null, Blob | null]>([null, null]);
  const slotPartIndexRef = useRef<[number, number]>([-1, -1]);
  const activeSlotRef = useRef<0 | 1>(0);

  const activeBookRef = useRef<AudiobookRecord | null>(null);
  const partsRef = useRef<AudiobookPart[]>([]);
  const totalDurationRef = useRef<number>(0);
  const activePartIndexRef = useRef<number>(0);
  const playbackRateRef = useRef<PlaybackRate>(1.0);
  const onBookUpdatedRef = useRef(onBookUpdated);
  const lastSavedAtRef = useRef<number>(0);
  const pendingSeekRef = useRef<number | null>(null);
  const pendingAutoPlayRef = useRef<boolean>(false);
  const loadTokenRef = useRef<number>(0);
  const transitioningRef = useRef<boolean>(false);

  const [activeBook, setActiveBook] = useState<AudiobookRecord | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playbackRate, setPlaybackRateState] = useState<PlaybackRate>(1.0);
  const [error, setError] = useState<string | null>(null);
  const [currentPartIndex, setCurrentPartIndex] = useState(0);
  const [partCount, setPartCount] = useState(1);

  useEffect(() => {
    onBookUpdatedRef.current = onBookUpdated;
  }, [onBookUpdated]);

  const ensurePool = useCallback((): [HTMLAudioElement, HTMLAudioElement] => {
    if (!poolRef.current) {
      const makeEl = () => {
        const el = document.createElement('audio');
        el.preload = 'metadata';
        el.setAttribute('playsinline', 'true');
        return el;
      };
      poolRef.current = [makeEl(), makeEl()];
    }
    return poolRef.current;
  }, []);

  const getActiveEl = useCallback((): HTMLAudioElement => {
    const pool = ensurePool();
    return pool[activeSlotRef.current];
  }, [ensurePool]);

  const releaseSlot = useCallback(
    (slot: 0 | 1) => {
      const pool = poolRef.current;
      if (pool) {
        const el = pool[slot];
        el.pause();
        el.removeAttribute('src');
        el.load();
      }
      const prevUrl = slotUrlsRef.current[slot];
      if (prevUrl) {
        URL.revokeObjectURL(prevUrl);
        slotUrlsRef.current[slot] = null;
      }
      slotFallbacksRef.current[slot] = null;
      slotPartIndexRef.current[slot] = -1;
    },
    []
  );

  const getGlobalPosition = useCallback((): number => {
    const parts = partsRef.current;
    const idx = activePartIndexRef.current;
    const part = parts[idx];
    const el = poolRef.current?.[activeSlotRef.current];
    if (!part || !el) return 0;

    const local = Number.isFinite(el.currentTime) && el.currentTime > 0 ? el.currentTime : 0;
    const total = totalDurationRef.current || activeBookRef.current?.duration || 0;
    return clampPosition(part.startOffset + local, total);
  }, []);

  const getEffectiveTotalDuration = useCallback((): number => {
    const parts = partsRef.current;
    if (parts.length <= 1) {
      const el = poolRef.current?.[activeSlotRef.current];
      if (el && Number.isFinite(el.duration) && el.duration > 0) return el.duration;
      return totalDurationRef.current || activeBookRef.current?.duration || 0;
    }
    return totalDurationRef.current || activeBookRef.current?.duration || 0;
  }, []);

  const updateMediaSessionPosition = useCallback(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    if (typeof navigator.mediaSession.setPositionState !== 'function') return;

    const dur = getEffectiveTotalDuration();
    if (!Number.isFinite(dur) || dur <= 0) return;

    const pos = clampPosition(getGlobalPosition(), dur);
    const rate =
      Number.isFinite(playbackRateRef.current) && playbackRateRef.current > 0
        ? playbackRateRef.current
        : 1;

    try {
      navigator.mediaSession.setPositionState({
        duration: dur,
        playbackRate: rate,
        position: pos,
      });
    } catch {
      // Ignore unsupported position state edge cases
    }
  }, [getEffectiveTotalDuration, getGlobalPosition]);

  const updateMediaSessionMetadata = useCallback((book: AudiobookRecord | null) => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;

    if (!book) {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = 'none';
      return;
    }

    if (typeof MediaMetadata !== 'undefined') {
      const base = import.meta.env.BASE_URL || '/';
      navigator.mediaSession.metadata = new MediaMetadata({
        title: book.customName,
        artist: 'Dyko Audiobooks',
        album: 'Biblioteca Local',
        artwork: [
          { src: `${base}pwa-192x192.png`, sizes: '192x192', type: 'image/png' },
          { src: `${base}pwa-512x512.png`, sizes: '512x512', type: 'image/png' },
        ],
      });
    }
  }, []);

  const computeStatusForPosition = useCallback(
    (
      pos: number,
      dur: number,
      currentStatus: AudiobookStatus,
      forceStatus?: AudiobookStatus
    ): AudiobookStatus => {
      if (forceStatus) return forceStatus;
      if (dur > 0 && pos >= dur - 2) return 'completed';
      if (pos > 0.5) return 'in_progress';
      if (currentStatus === 'completed') return 'completed';
      return currentStatus;
    },
    []
  );

  const writeCheckpointNow = useCallback(
    (forceStatus?: AudiobookStatus) => {
      const book = activeBookRef.current;
      if (!book || !poolRef.current) return;

      const dur = getEffectiveTotalDuration();
      const pos = clampPosition(getGlobalPosition(), dur);
      const status = computeStatusForPosition(pos, dur, book.status, forceStatus);

      writeSyncCheckpoint({
        id: book.id,
        currentTime: Math.round(pos * 10) / 10,
        duration: dur,
        status,
        playbackRate: playbackRateRef.current,
        updatedAt: Date.now(),
      });
    },
    [computeStatusForPosition, getEffectiveTotalDuration, getGlobalPosition]
  );

  const saveCurrentPosition = useCallback(
    async (forceStatus?: AudiobookStatus, overridePos?: number) => {
      const book = activeBookRef.current;
      if (!book || !poolRef.current) return;

      const dur = getEffectiveTotalDuration();
      const rawPos =
        overridePos !== undefined
          ? overridePos
          : forceStatus === 'completed' && dur > 0
            ? dur
            : getGlobalPosition();
      const pos = Math.round(clampPosition(rawPos, dur) * 10) / 10;
      const status = computeStatusForPosition(pos, dur, book.status, forceStatus);
      const rate = playbackRateRef.current;
      const now = Date.now();

      writeSyncCheckpoint({
        id: book.id,
        currentTime: pos,
        duration: dur,
        status,
        playbackRate: rate,
        updatedAt: now,
      });

      lastSavedAtRef.current = now;

      try {
        const patch: Partial<Omit<AudiobookRecord, 'id'>> = {
          currentTime: pos,
          duration: dur,
          status,
          playbackRate: rate,
          lastPlayedAt: now,
        };
        if (isMergedAudiobook(book) && partsRef.current.length >= 2) {
          patch.parts = partsRef.current;
        }
        const updated = await updateAudiobookFields(book.id, patch);
        if (updated && activeBookRef.current?.id === updated.id) {
          activeBookRef.current = updated;
          setActiveBook(updated);
          onBookUpdatedRef.current(updated);
        }
      } catch {
        // Keep sync checkpoint as safety net if IndexedDB write fails
      }
    },
    [computeStatusForPosition, getEffectiveTotalDuration, getGlobalPosition]
  );

  const preloadPartIntoSlot = useCallback(
    async (slot: 0 | 1, partIndex: number, token: number, preloadMode: 'auto' | 'metadata') => {
      const parts = partsRef.current;
      if (partIndex < 0 || partIndex >= parts.length) {
        releaseSlot(slot);
        return false;
      }

      if (slotPartIndexRef.current[slot] === partIndex && slotUrlsRef.current[slot]) {
        const existingEl = ensurePool()[slot];
        existingEl.preload = preloadMode;
        existingEl.playbackRate = playbackRateRef.current;
        return true;
      }

      const part = parts[partIndex];
      const fileBlob = await getAudioFile(part.storageType, part.storageKey);
      if (token !== loadTokenRef.current || !fileBlob) {
        return false;
      }

      const pool = ensurePool();
      const el = pool[slot];
      const prevUrl = slotUrlsRef.current[slot];
      if (prevUrl) {
        URL.revokeObjectURL(prevUrl);
      }

      const { playbackBlob, fallbackBlob } = buildPlaybackBlobForPart(part, fileBlob);
      const url = URL.createObjectURL(playbackBlob);

      slotUrlsRef.current[slot] = url;
      slotFallbacksRef.current[slot] = fallbackBlob;
      slotPartIndexRef.current[slot] = partIndex;

      el.preload = preloadMode;
      el.src = url;
      el.playbackRate = playbackRateRef.current;
      el.load();
      return true;
    },
    [ensurePool, releaseSlot]
  );

  const preloadStandbyForNextPart = useCallback(
    (currentIdx: number) => {
      const standbySlot: 0 | 1 = activeSlotRef.current === 0 ? 1 : 0;
      const nextIdx = currentIdx + 1;
      const token = loadTokenRef.current;
      if (nextIdx >= partsRef.current.length) {
        releaseSlot(standbySlot);
        return;
      }
      void preloadPartIntoSlot(standbySlot, nextIdx, token, 'auto');
    },
    [preloadPartIntoSlot, releaseSlot]
  );

  const switchToPartIndex = useCallback(
    async (
      targetIdx: number,
      localSeek: number,
      shouldPlay: boolean,
      isSeamlessBoundary = false
    ) => {
      const parts = partsRef.current;
      if (targetIdx < 0 || targetIdx >= parts.length) return;

      const pool = ensurePool();
      const currentSlot = activeSlotRef.current;
      const standbySlot: 0 | 1 = currentSlot === 0 ? 1 : 0;
      const targetPart = parts[targetIdx];
      const clampedLocal = clampPosition(localSeek, targetPart.duration);
      const token = loadTokenRef.current;

      transitioningRef.current = true;
      setError(null);

      try {
        // Fast path: target part is already preloaded in standby slot (gapless ping-pong swap!)
        if (slotPartIndexRef.current[standbySlot] === targetIdx && slotUrlsRef.current[standbySlot]) {
          const nextEl = pool[standbySlot];
          const oldEl = pool[currentSlot];

          activeSlotRef.current = standbySlot;
          activePartIndexRef.current = targetIdx;
          setCurrentPartIndex(targetIdx);
          setCurrentTime(targetPart.startOffset + clampedLocal);

          nextEl.playbackRate = playbackRateRef.current;
          try {
            if (Math.abs(nextEl.currentTime - clampedLocal) > 0.08) {
              nextEl.currentTime = clampedLocal;
            }
          } catch {
            pendingSeekRef.current = clampedLocal;
          }

          oldEl.pause();

          if (shouldPlay) {
            try {
              await nextEl.play();
              setIsPlaying(true);
              setIsLoading(false);
              if ('mediaSession' in navigator) {
                navigator.mediaSession.playbackState = 'playing';
              }
              updateMediaSessionPosition();
              preloadStandbyForNextPart(targetIdx);
              void saveCurrentPosition('in_progress', targetPart.startOffset + clampedLocal);
              return;
            } catch {
              // Fallback: if browser blocks autoplay on the swapped element in background,
              // reuse the already-unlocked oldEl slot directly.
              activeSlotRef.current = currentSlot;
              activePartIndexRef.current = targetIdx;
              const ok = await preloadPartIntoSlot(currentSlot, targetIdx, token, 'auto');
              if (!ok || token !== loadTokenRef.current) return;
              pendingSeekRef.current = clampedLocal;
              pendingAutoPlayRef.current = true;
              setIsLoading(true);
              return;
            }
          } else {
            setIsPlaying(false);
            setIsLoading(false);
            updateMediaSessionPosition();
            preloadStandbyForNextPart(targetIdx);
            void saveCurrentPosition(undefined, targetPart.startOffset + clampedLocal);
            return;
          }
        }

        // Standard path: load target part into active slot
        if (!isSeamlessBoundary) {
          setIsLoading(true);
        }
        pool[currentSlot].pause();
        activePartIndexRef.current = targetIdx;
        setCurrentPartIndex(targetIdx);
        setCurrentTime(targetPart.startOffset + clampedLocal);

        const ok = await preloadPartIntoSlot(currentSlot, targetIdx, token, 'auto');
        if (!ok || token !== loadTokenRef.current) {
          setIsLoading(false);
          setError('Parte de áudio indisponível no armazenamento local.');
          return;
        }

        pendingSeekRef.current = clampedLocal;
        pendingAutoPlayRef.current = shouldPlay;
        preloadStandbyForNextPart(targetIdx);
      } finally {
        transitioningRef.current = false;
      }
    },
    [
      ensurePool,
      preloadPartIntoSlot,
      preloadStandbyForNextPart,
      saveCurrentPosition,
      updateMediaSessionPosition,
    ]
  );

  const play = useCallback(async () => {
    const el = getActiveEl();
    const book = activeBookRef.current;
    if (!book || !el.src) return;

    setError(null);
    const dur = getEffectiveTotalDuration();
    const globalPos = getGlobalPosition();

    // If book was completed and sits at the end, restart smoothly from Part 1 at 0:00
    if ((book.status === 'completed' || (dur > 0 && globalPos >= dur - 2)) && dur > 0) {
      if (activePartIndexRef.current !== 0) {
        await switchToPartIndex(0, 0, true);
        return;
      }
      el.currentTime = 0;
      setCurrentTime(0);
    }

    try {
      el.playbackRate = playbackRateRef.current;
      await el.play();
      updateMediaSessionPosition();
      preloadStandbyForNextPart(activePartIndexRef.current);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'NotAllowedError') {
        setError('Toque no botão reproduzir para iniciar o áudio.');
      } else {
        setError('Não foi possível iniciar a reprodução deste arquivo de áudio.');
      }
    }
  }, [
    getActiveEl,
    getEffectiveTotalDuration,
    getGlobalPosition,
    preloadStandbyForNextPart,
    switchToPartIndex,
    updateMediaSessionPosition,
  ]);

  const pause = useCallback(() => {
    const el = getActiveEl();
    el.pause();
    void saveCurrentPosition();
  }, [getActiveEl, saveCurrentPosition]);

  const togglePlayPause = useCallback(async () => {
    const el = getActiveEl();
    if (!activeBookRef.current) return;
    if (el.paused) {
      await play();
    } else {
      pause();
    }
  }, [getActiveEl, play, pause]);

  const seekTo = useCallback(
    (seconds: number) => {
      const book = activeBookRef.current;
      const parts = partsRef.current;
      if (!book || parts.length === 0) return;

      const dur = getEffectiveTotalDuration();
      const clamped = clampPosition(seconds, dur);
      const { partIndex, localTime } = resolveGlobalPosition(parts, clamped);

      if (partIndex === activePartIndexRef.current) {
        const el = getActiveEl();
        el.currentTime = localTime;
        setCurrentTime(clamped);
        updateMediaSessionPosition();
        const nextStatus: AudiobookStatus =
          dur > 0 && clamped >= dur - 1 ? 'completed' : clamped > 0 ? 'in_progress' : 'not_started';
        void saveCurrentPosition(nextStatus, clamped);
        return;
      }

      const wasPlaying = !getActiveEl().paused;
      void switchToPartIndex(partIndex, localTime, wasPlaying);
    },
    [
      getActiveEl,
      getEffectiveTotalDuration,
      saveCurrentPosition,
      switchToPartIndex,
      updateMediaSessionPosition,
    ]
  );

  const seekBy = useCallback(
    (deltaSeconds: number) => {
      if (!activeBookRef.current) return;
      seekTo(getGlobalPosition() + deltaSeconds);
    },
    [getGlobalPosition, seekTo]
  );

  const setPlaybackRate = useCallback(
    (rate: PlaybackRate) => {
      const pool = poolRef.current;
      const book = activeBookRef.current;
      playbackRateRef.current = rate;
      setPlaybackRateState(rate);
      if (pool) {
        pool[0].playbackRate = rate;
        pool[1].playbackRate = rate;
        updateMediaSessionPosition();
      }
      if (book) {
        const updatedBook: AudiobookRecord = { ...book, playbackRate: rate };
        activeBookRef.current = updatedBook;
        setActiveBook(updatedBook);
        void updateAudiobookFields(book.id, { playbackRate: rate }).then((saved) => {
          if (saved && activeBookRef.current?.id === saved.id) {
            activeBookRef.current = saved;
            setActiveBook(saved);
            onBookUpdatedRef.current(saved);
          }
        });
      }
    },
    [updateMediaSessionPosition]
  );

  const restartCurrentBook = useCallback(async () => {
    const book = activeBookRef.current;
    if (!book) return;

    setError(null);
    if (activePartIndexRef.current !== 0) {
      await switchToPartIndex(0, 0, true);
      return;
    }
    const el = getActiveEl();
    el.currentTime = 0;
    setCurrentTime(0);
    await saveCurrentPosition('in_progress', 0);
    await play();
  }, [getActiveEl, play, saveCurrentPosition, switchToPartIndex]);

  const openAudiobook = useCallback(
    async (book: AudiobookRecord, options: OpenAudiobookOptions = {}) => {
      ensurePool();
      const { autoPlay = false, restart = false } = options;

      // If same book is already loaded and no restart requested, keep playback uninterrupted
      if (
        activeBookRef.current?.id === book.id &&
        slotUrlsRef.current[activeSlotRef.current] &&
        !restart
      ) {
        if (autoPlay && getActiveEl().paused) {
          await play();
        }
        return;
      }

      // Persist previous audiobook position before switching
      if (activeBookRef.current && activeBookRef.current.id !== book.id) {
        await saveCurrentPosition();
      }

      const token = ++loadTokenRef.current;
      setError(null);
      setIsLoading(true);

      releaseSlot(0);
      releaseSlot(1);
      activeSlotRef.current = 0;

      const normalizedParts = getNormalizedParts(book);
      const { parts, totalDuration } = recomputePartOffsets(normalizedParts);
      partsRef.current = parts;
      totalDurationRef.current = totalDuration > 0 ? totalDuration : book.duration || 0;

      const targetRate = (book.playbackRate || 1.0) as PlaybackRate;
      playbackRateRef.current = targetRate;

      const targetGlobalSeek = restart ? 0 : Math.max(0, book.currentTime || 0);
      const { partIndex, localTime } = resolveGlobalPosition(parts, targetGlobalSeek);

      activeBookRef.current = book;
      activePartIndexRef.current = partIndex;
      setActiveBook(book);
      setCurrentPartIndex(partIndex);
      setPartCount(parts.length);
      setDuration(totalDurationRef.current);
      setCurrentTime(targetGlobalSeek);
      setPlaybackRateState(targetRate);
      setIsPlaying(false);

      updateMediaSessionMetadata(book);

      try {
        const ok = await preloadPartIntoSlot(0, partIndex, token, 'auto');
        if (token !== loadTokenRef.current) return;

        if (!ok) {
          setIsLoading(false);
          setError(
            'Arquivo de áudio indisponível no armazenamento local. Remova e importe novamente.'
          );
          return;
        }

        pendingSeekRef.current = localTime;
        pendingAutoPlayRef.current = autoPlay || restart;

        // Pre-warm next sequential part immediately for gapless transition
        if (partIndex + 1 < parts.length) {
          void preloadPartIntoSlot(1, partIndex + 1, token, 'auto');
        }

        if (restart) {
          const updated = await updateAudiobookFields(book.id, {
            currentTime: 0,
            status: 'in_progress',
            lastPlayedAt: Date.now(),
          });
          if (updated && activeBookRef.current?.id === updated.id) {
            activeBookRef.current = updated;
            setActiveBook(updated);
            onBookUpdatedRef.current(updated);
          }
        }
      } catch {
        setIsLoading(false);
        setError('Erro ao carregar o arquivo de áudio armazenado localmente.');
      }
    },
    [
      ensurePool,
      getActiveEl,
      play,
      preloadPartIntoSlot,
      releaseSlot,
      saveCurrentPosition,
      updateMediaSessionMetadata,
    ]
  );

  const syncActiveBookMeta = useCallback(
    (updated: AudiobookRecord) => {
      if (activeBookRef.current?.id === updated.id) {
        activeBookRef.current = updated;
        setActiveBook(updated);
        updateMediaSessionMetadata(updated);
      }
    },
    [updateMediaSessionMetadata]
  );

  const stopAndClearIfActive = useCallback(
    (bookId: string | 'ALL') => {
      const current = activeBookRef.current;
      if (!current) return;
      if (bookId !== 'ALL' && current.id !== bookId) return;

      loadTokenRef.current += 1;
      releaseSlot(0);
      releaseSlot(1);
      activeSlotRef.current = 0;
      activePartIndexRef.current = 0;
      partsRef.current = [];
      totalDurationRef.current = 0;

      activeBookRef.current = null;
      setActiveBook(null);
      setCurrentPartIndex(0);
      setPartCount(1);
      setIsPlaying(false);
      setIsLoading(false);
      setCurrentTime(0);
      setDuration(0);
      setError(null);
      updateMediaSessionMetadata(null);
    },
    [releaseSlot, updateMediaSessionMetadata]
  );

  const clearError = useCallback(() => setError(null), []);

  // Wire listeners to both elements in the dual ping-pong pool
  useEffect(() => {
    const pool = ensurePool();

    const attachSlotListeners = (slot: 0 | 1) => {
      const el = pool[slot];
      const isActiveSlot = () => activeSlotRef.current === slot;

      const handleLoadedMetadata = () => {
        const realDuration = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
        const partIdx = slotPartIndexRef.current[slot];
        const book = activeBookRef.current;

        // Calibrate real duration for both active and preloaded sequential parts
        if (realDuration > 0 && partIdx >= 0 && partIdx < partsRef.current.length) {
          const existingPart = partsRef.current[partIdx];
          if (!existingPart.duration || Math.abs(existingPart.duration - realDuration) > 0.5) {
            const nextParts = [...partsRef.current];
            nextParts[partIdx] = { ...existingPart, duration: realDuration };
            const recomputed = recomputePartOffsets(nextParts);
            partsRef.current = recomputed.parts;
            totalDurationRef.current = recomputed.totalDuration;
            setDuration(recomputed.totalDuration);

            if (book) {
              const patch: Partial<Omit<AudiobookRecord, 'id'>> = {
                duration: recomputed.totalDuration,
              };
              if (recomputed.parts.length >= 2) {
                patch.parts = recomputed.parts;
              }
              void updateAudiobookFields(book.id, patch).then((updated) => {
                if (updated && activeBookRef.current?.id === updated.id) {
                  activeBookRef.current = updated;
                  setActiveBook(updated);
                  onBookUpdatedRef.current(updated);
                }
              });
            }
          }
        }

        if (!isActiveSlot()) return;

        if (pendingSeekRef.current !== null) {
          const target = clampPosition(pendingSeekRef.current, realDuration);
          pendingSeekRef.current = null;
          if (target > 0) {
            try {
              el.currentTime = target;
            } catch {
              // Retry silently when playable
            }
          }
          const activePart = partsRef.current[activePartIndexRef.current];
          if (activePart) {
            setCurrentTime(activePart.startOffset + target);
          }
        }

        el.playbackRate = playbackRateRef.current;
        setIsLoading(false);
        updateMediaSessionPosition();

        if (pendingAutoPlayRef.current) {
          pendingAutoPlayRef.current = false;
          void el.play().catch(() => {
            // Autoplay blocked; user can tap Play
          });
        }
      };

      const handleTimeUpdate = () => {
        if (!isActiveSlot()) return;
        const globalPos = getGlobalPosition();
        setCurrentTime(globalPos);

        const now = Date.now();
        if (!el.paused && now - lastSavedAtRef.current >= AUTO_SAVE_INTERVAL_MS) {
          lastSavedAtRef.current = now;
          void saveCurrentPosition('in_progress', globalPos);
          updateMediaSessionPosition();
        }
      };

      const handlePlay = () => {
        if (!isActiveSlot()) return;
        setIsPlaying(true);
        setIsLoading(false);
        setError(null);
        if ('mediaSession' in navigator) {
          navigator.mediaSession.playbackState = 'playing';
        }
        updateMediaSessionPosition();
        void saveCurrentPosition('in_progress');
      };

      const handlePause = () => {
        if (!isActiveSlot() || transitioningRef.current) return;
        setIsPlaying(false);
        if ('mediaSession' in navigator) {
          navigator.mediaSession.playbackState = 'paused';
        }
        updateMediaSessionPosition();
        if (!el.ended) {
          void saveCurrentPosition();
        }
      };

      const handleEnded = () => {
        if (!isActiveSlot()) return;
        const currentIdx = activePartIndexRef.current;
        const parts = partsRef.current;

        // If there is a subsequent part, hand off seamlessly via the preloaded element!
        if (currentIdx + 1 < parts.length) {
          void switchToPartIndex(currentIdx + 1, 0, true, true);
          return;
        }

        // Final end of the complete audiobook
        setIsPlaying(false);
        const dur = getEffectiveTotalDuration();
        setCurrentTime(dur);
        if ('mediaSession' in navigator) {
          navigator.mediaSession.playbackState = 'paused';
        }
        updateMediaSessionPosition();
        void saveCurrentPosition('completed', dur);
      };

      const handleWaiting = () => {
        if (!isActiveSlot()) return;
        setIsLoading(true);
      };

      const handleCanPlay = () => {
        if (!isActiveSlot()) return;
        setIsLoading(false);
      };

      const handleAudioError = () => {
        const fallback = slotFallbacksRef.current[slot];
        const mediaErr = el.error;

        if (
          fallback &&
          mediaErr &&
          (mediaErr.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED ||
            mediaErr.code === MediaError.MEDIA_ERR_DECODE)
        ) {
          slotFallbacksRef.current[slot] = null;
          if (slotUrlsRef.current[slot]) {
            URL.revokeObjectURL(slotUrlsRef.current[slot]!);
          }
          const retryUrl = URL.createObjectURL(fallback);
          slotUrlsRef.current[slot] = retryUrl;
          el.src = retryUrl;
          el.load();
          return;
        }

        if (!isActiveSlot()) return;
        setIsLoading(false);
        setIsPlaying(false);
        if (mediaErr) {
          if (
            mediaErr.code === MediaError.MEDIA_ERR_DECODE ||
            mediaErr.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED
          ) {
            setError('Formato de áudio incompatível ou arquivo corrompido.');
          } else {
            setError('Ocorreu um erro durante a reprodução do audiolivro.');
          }
        }
      };

      el.addEventListener('loadedmetadata', handleLoadedMetadata);
      el.addEventListener('timeupdate', handleTimeUpdate);
      el.addEventListener('play', handlePlay);
      el.addEventListener('pause', handlePause);
      el.addEventListener('ended', handleEnded);
      el.addEventListener('waiting', handleWaiting);
      el.addEventListener('canplay', handleCanPlay);
      el.addEventListener('error', handleAudioError);

      return () => {
        el.removeEventListener('loadedmetadata', handleLoadedMetadata);
        el.removeEventListener('timeupdate', handleTimeUpdate);
        el.removeEventListener('play', handlePlay);
        el.removeEventListener('pause', handlePause);
        el.removeEventListener('ended', handleEnded);
        el.removeEventListener('waiting', handleWaiting);
        el.removeEventListener('canplay', handleCanPlay);
        el.removeEventListener('error', handleAudioError);
      };
    };

    const detach0 = attachSlotListeners(0);
    const detach1 = attachSlotListeners(1);

    return () => {
      detach0();
      detach1();
    };
  }, [
    ensurePool,
    getEffectiveTotalDuration,
    getGlobalPosition,
    saveCurrentPosition,
    switchToPartIndex,
    updateMediaSessionPosition,
  ]);

  // Register Android Media Session controls
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;

    const ms = navigator.mediaSession;
    const safeSetHandler = (
      action: MediaSessionAction,
      handler: MediaSessionActionHandler | null
    ) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // Unsupported action
      }
    };

    safeSetHandler('play', () => {
      void play();
    });
    safeSetHandler('pause', () => {
      pause();
    });
    safeSetHandler('seekbackward', (details) => {
      const offset =
        details?.seekOffset && details.seekOffset > 0 ? details.seekOffset : REWIND_SECONDS;
      seekBy(-offset);
    });
    safeSetHandler('seekforward', (details) => {
      const offset =
        details?.seekOffset && details.seekOffset > 0 ? details.seekOffset : FORWARD_SECONDS;
      seekBy(offset);
    });
    safeSetHandler('seekto', (details) => {
      if (details && typeof details.seekTime === 'number') {
        seekTo(details.seekTime);
      }
    });
    safeSetHandler('stop', () => {
      pause();
    });

    return () => {
      safeSetHandler('play', null);
      safeSetHandler('pause', null);
      safeSetHandler('seekbackward', null);
      safeSetHandler('seekforward', null);
      safeSetHandler('seekto', null);
      safeSetHandler('stop', null);
    };
  }, [play, pause, seekBy, seekTo]);

  // Mobile lifecycle persistence
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        writeCheckpointNow();
        void saveCurrentPosition();
      }
    };

    const handlePageHide = () => {
      writeCheckpointNow();
      void saveCurrentPosition();
    };

    const handleBeforeUnload = () => {
      writeCheckpointNow();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('beforeunload', handleBeforeUnload);
    document.addEventListener('freeze', handlePageHide);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('beforeunload', handleBeforeUnload);
      document.removeEventListener('freeze', handlePageHide);
    };
  }, [saveCurrentPosition, writeCheckpointNow]);

  // Cleanup URLs on true provider unmount
  useEffect(() => {
    return () => {
      if (slotUrlsRef.current[0]) URL.revokeObjectURL(slotUrlsRef.current[0]);
      if (slotUrlsRef.current[1]) URL.revokeObjectURL(slotUrlsRef.current[1]);
    };
  }, []);

  return (
    <AudioControllerContext.Provider
      value={{
        activeBook,
        isPlaying,
        isLoading,
        currentTime,
        duration,
        playbackRate,
        error,
        currentPartIndex,
        partCount,
        openAudiobook,
        play,
        pause,
        togglePlayPause,
        seekTo,
        seekBy,
        setPlaybackRate,
        restartCurrentBook,
        saveCurrentPosition,
        syncActiveBookMeta,
        stopAndClearIfActive,
        clearError,
      }}
    >
      {children}
    </AudioControllerContext.Provider>
  );
};

export function useAudioController(): AudioControllerValue {
  const ctx = useContext(AudioControllerContext);
  if (!ctx) {
    throw new Error('useAudioController deve ser usado dentro de AudioControllerProvider.');
  }
  return ctx;
}
