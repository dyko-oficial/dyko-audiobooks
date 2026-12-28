import type { AudiobookPart, AudiobookRecord, PlaybackRate } from '../types/audiobook';
import {
  clearSyncCheckpoint,
  deleteAudiobookRecord,
  putAudiobook,
  readSyncCheckpoint,
} from '../storage/db';
import { getAudioFile } from '../storage/fileStorage';
import { extractAudioDuration } from '../import/importManager';

function generateMergeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `ab_merged_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function isMergedAudiobook(book: AudiobookRecord): boolean {
  return Array.isArray(book.parts) && book.parts.length >= 2;
}

/**
 * Recomputes cumulative `startOffset` values and returns total duration.
 */
export function recomputePartOffsets(parts: AudiobookPart[]): {
  parts: AudiobookPart[];
  totalDuration: number;
} {
  let cursor = 0;
  const updated = parts.map((part) => {
    const safeDuration = Number.isFinite(part.duration) && part.duration > 0 ? part.duration : 0;
    const nextPart: AudiobookPart = {
      ...part,
      duration: safeDuration,
      startOffset: cursor,
    };
    cursor += safeDuration;
    return nextPart;
  });
  return { parts: updated, totalDuration: cursor };
}

/**
 * Returns a normalized ordered part list for any audiobook (standalone or merged).
 */
export function getNormalizedParts(book: AudiobookRecord): AudiobookPart[] {
  if (isMergedAudiobook(book) && book.parts) {
    return recomputePartOffsets(book.parts).parts;
  }

  return [
    {
      id: book.id,
      fingerprint: book.fingerprint,
      originalName: book.originalName,
      customName: book.customName,
      storageType: book.storageType,
      storageKey: book.storageKey,
      fileSize: book.fileSize,
      originalFileSize: book.originalFileSize,
      contentHash: book.contentHash,
      mimeType: book.mimeType,
      lastModified: book.lastModified,
      duration: Number.isFinite(book.duration) && book.duration > 0 ? book.duration : 0,
      audioOptimized: book.audioOptimized,
      startOffset: 0,
    },
  ];
}

/**
 * Expands one or more AudiobookRecords (flattening already-merged books) into
 * an ordered array of AudiobookParts with recomputed startOffsets.
 */
export function flattenBooksToParts(sourceBooks: AudiobookRecord[]): {
  parts: AudiobookPart[];
  totalDuration: number;
  totalSize: number;
} {
  const flat: AudiobookPart[] = [];
  for (const book of sourceBooks) {
    const bookParts = getNormalizedParts(book);
    for (const part of bookParts) {
      flat.push(part);
    }
  }
  const { parts, totalDuration } = recomputePartOffsets(flat);
  const totalSize = parts.reduce((acc, p) => acc + (p.fileSize || 0), 0);
  return { parts, totalDuration, totalSize };
}

/**
 * Maps a global unified timeline timestamp (in seconds) onto the exact part index
 * and local timestamp within that part.
 */
export function resolveGlobalPosition(
  parts: AudiobookPart[],
  globalSeconds: number
): { partIndex: number; localTime: number } {
  if (parts.length <= 1) {
    const maxDur = parts[0]?.duration ?? 0;
    const clamped = Math.max(0, globalSeconds);
    return {
      partIndex: 0,
      localTime: maxDur > 0 ? Math.min(clamped, maxDur) : clamped,
    };
  }

  const target = Math.max(0, globalSeconds);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const partEnd = part.startOffset + part.duration;
    const isLast = i === parts.length - 1;
    if (isLast || target < partEnd) {
      const local = Math.max(0, target - part.startOffset);
      return {
        partIndex: i,
        localTime: part.duration > 0 ? Math.min(local, part.duration) : local,
      };
    }
  }

  const lastIndex = parts.length - 1;
  return { partIndex: lastIndex, localTime: parts[lastIndex].duration };
}

/**
 * Generates a clean default title for a merged audiobook by stripping common
 * trailing part suffixes ("Parte 1", "Pt. 01", "CD 1", "Vol 1", "- 01", etc.).
 */
export function suggestMergedTitle(firstTitle: string): string {
  const trimmed = firstTitle.trim();
  if (!trimmed) return 'Audiolivro unido';

  const stripped = trimmed
    .replace(
      /[\s\-–—_.,(]*(?:parte|part|pt\.?|cap[ií]tulo|cap\.?|cd|disco|disc|vol(?:ume)?\.?|epis[oó]dio|ep\.?|faixa|track|livro)\s*\d+\s*\)?$/i,
      ''
    )
    .replace(/[\s\-–—_.,]+0*\d+$/i, '')
    .replace(/[\s\-–—_.,]+$/g, '')
    .trim();

  return stripped.length >= 2 ? stripped : trimmed;
}

/**
 * Combines 2 or more ordered parts (from selected library books) into a single
 * unified AudiobookRecord without duplicating or re-encoding the underlying audio files.
 */
export async function mergeAudiobooks(
  sourceBooks: AudiobookRecord[],
  customName: string
): Promise<{
  mergedBook: AudiobookRecord;
  removedBookIds: string[];
}> {
  if (sourceBooks.length < 2) {
    throw new Error('Selecione pelo menos dois audiolivros para juntar.');
  }

  const finalName = customName.trim() || suggestMergedTitle(sourceBooks[0].customName);
  const { parts: rawParts } = flattenBooksToParts(sourceBooks);

  // Ensure every part has a valid duration so unified timeline seeking is accurate
  const hydratedParts: AudiobookPart[] = [];
  for (const part of rawParts) {
    let dur = part.duration;
    if (!Number.isFinite(dur) || dur <= 0) {
      try {
        const blob = await getAudioFile(part.storageType, part.storageKey);
        if (blob) {
          dur = await extractAudioDuration(blob, part.originalName);
        }
      } catch {
        dur = 0;
      }
    }
    hydratedParts.push({ ...part, duration: dur });
  }

  const { parts, totalDuration } = recomputePartOffsets(hydratedParts);
  const totalSize = parts.reduce((acc, p) => acc + (p.fileSize || 0), 0);
  const allOptimized = parts.every((p) => p.audioOptimized === true);
  const firstPart = parts[0];
  const mergedId = generateMergeId();
  const mergedRate = (sourceBooks[0].playbackRate || 1.0) as PlaybackRate;
  const now = Date.now();

  const mergedBook: AudiobookRecord = {
    id: mergedId,
    fingerprint: `merged::${parts.map((p) => p.fingerprint).join('||')}`,
    originalName: firstPart.originalName,
    customName: finalName,
    storageType: firstPart.storageType,
    storageKey: firstPart.storageKey,
    fileSize: totalSize,
    mimeType: firstPart.mimeType,
    lastModified: now,
    duration: totalDuration,
    importedAt: now,
    lastPlayedAt: null,
    currentTime: 0,
    playbackRate: mergedRate,
    status: 'not_started',
    audioOptimized: allOptimized,
    parts,
  };

  // Persist the unified record first so nothing can ever be lost mid-operation
  await putAudiobook(mergedBook);

  const removedBookIds = sourceBooks.map((b) => b.id);
  const checkpoint = readSyncCheckpoint();
  if (checkpoint && removedBookIds.includes(checkpoint.id)) {
    clearSyncCheckpoint();
  }

  for (const oldId of removedBookIds) {
    await deleteAudiobookRecord(oldId);
  }

  return { mergedBook, removedBookIds };
}

/**
 * Splits a merged multi-part audiobook back into its individual library entries.
 * All underlying OPFS/IndexedDB audio files remain completely untouched.
 */
export async function unmergeAudiobook(book: AudiobookRecord): Promise<AudiobookRecord[]> {
  if (!isMergedAudiobook(book) || !book.parts) {
    return [book];
  }

  const now = Date.now();
  const restoredBooks: AudiobookRecord[] = book.parts.map((part, idx) => ({
    id: part.id || `${book.id}_part_${idx + 1}`,
    fingerprint: part.fingerprint,
    originalName: part.originalName,
    customName: part.customName || part.originalName,
    storageType: part.storageType,
    storageKey: part.storageKey,
    fileSize: part.fileSize,
    originalFileSize: part.originalFileSize,
    contentHash: part.contentHash,
    mimeType: part.mimeType,
    lastModified: part.lastModified || now,
    duration: part.duration,
    importedAt: now + idx,
    lastPlayedAt: null,
    currentTime: 0,
    playbackRate: book.playbackRate || 1.0,
    status: 'not_started',
    audioOptimized: part.audioOptimized,
  }));

  for (const restored of restoredBooks) {
    await putAudiobook(restored);
  }

  await deleteAudiobookRecord(book.id);
  return restoredBooks;
}
