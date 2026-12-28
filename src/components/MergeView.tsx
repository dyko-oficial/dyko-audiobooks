import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Layers,
  Loader2,
  Plus,
  X,
} from 'lucide-react';
import type { AudiobookRecord } from '../types/audiobook';
import {
  flattenBooksToParts,
  isMergedAudiobook,
  suggestMergedTitle,
} from '../library/mergeAudiobooks';
import { formatDurationHuman, formatFileSize } from '../utils/format';

interface MergeViewProps {
  books: AudiobookRecord[];
  initialSelectedIds: string[];
  onClose: () => void;
  onConfirmMerge: (orderedBooks: AudiobookRecord[], customName: string) => Promise<void>;
}

export const MergeView: React.FC<MergeViewProps> = ({
  books,
  initialSelectedIds,
  onClose,
  onConfirmMerge,
}) => {
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    initialSelectedIds.filter((id) => books.some((b) => b.id === id))
  );
  const [titleEdited, setTitleEdited] = useState(false);
  const [customTitle, setCustomTitle] = useState(() => {
    const firstBook = books.find((b) => b.id === initialSelectedIds[0]);
    return firstBook ? suggestMergedTitle(firstBook.customName) : '';
  });
  const [isMerging, setIsMerging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedBooks = useMemo(
    () =>
      selectedIds
        .map((id) => books.find((b) => b.id === id))
        .filter((b): b is AudiobookRecord => Boolean(b)),
    [books, selectedIds]
  );

  const availableBooks = useMemo(
    () => books.filter((b) => !selectedIds.includes(b.id)),
    [books, selectedIds]
  );

  const previewStats = useMemo(() => flattenBooksToParts(selectedBooks), [selectedBooks]);

  const handleAddBook = (book: AudiobookRecord) => {
    setError(null);
    setSelectedIds((prev) => {
      if (prev.includes(book.id)) return prev;
      const next = [...prev, book.id];
      if (next.length === 1 && !titleEdited) {
        setCustomTitle(suggestMergedTitle(book.customName));
      }
      return next;
    });
  };

  const handleRemoveBook = (bookId: string) => {
    setError(null);
    setSelectedIds((prev) => {
      const next = prev.filter((id) => id !== bookId);
      if (!titleEdited) {
        const first = books.find((b) => b.id === next[0]);
        setCustomTitle(first ? suggestMergedTitle(first.customName) : '');
      }
      return next;
    });
  };

  const handleMove = (index: number, direction: -1 | 1) => {
    const targetIdx = index + direction;
    if (targetIdx < 0 || targetIdx >= selectedIds.length) return;
    setSelectedIds((prev) => {
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(targetIdx, 0, moved);
      if (!titleEdited) {
        const first = books.find((b) => b.id === next[0]);
        setCustomTitle(first ? suggestMergedTitle(first.customName) : '');
      }
      return next;
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedBooks.length < 2 || isMerging) return;

    const finalTitle = customTitle.trim() || suggestMergedTitle(selectedBooks[0].customName);
    setIsMerging(true);
    setError(null);
    try {
      await onConfirmMerge(selectedBooks, finalTitle);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Não foi possível juntar os audiolivros selecionados.'
      );
      setIsMerging(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/82 backdrop-blur-xs p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="merge-dialog-title"
    >
      <div className="w-full sm:max-w-xl rounded-t-3xl sm:rounded-2xl surface-modal border-t sm:border border-[#262626] flex flex-col max-h-[92dvh] overflow-hidden">
        <div className="w-10 h-1 rounded-full bg-[#333333] mx-auto mt-3 sm:hidden shrink-0" aria-hidden="true" />

        {/* Header */}
        <div className="px-5 sm:px-6 pt-4 pb-4 border-b border-[#222222] flex items-start justify-between gap-4 shrink-0">
          <div>
            <h2 id="merge-dialog-title" className="font-display text-xl font-medium text-[#F5F5F5]">
              Juntar audiolivros
            </h2>
            <p className="mt-1 text-xs sm:text-sm text-[#8F8F8F] leading-relaxed">
              Escolha os arquivos na ordem certa. Eles tocarão em sequência contínua como um único
              livro, sem cópias extras.
            </p>
          </div>
          {!isMerging && (
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] min-w-[44px] -mr-2 -mt-1 flex items-center justify-center rounded-xl text-[#8F8F8F] hover:text-white hover:bg-[#1C1C1C] transition-colors shrink-0"
              aria-label="Fechar"
            >
              <X className="w-5 h-5" />
            </button>
          )}
        </div>

        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="flex flex-col flex-1 min-h-0"
        >
          {/* Scrollable Body */}
          <div className="flex-1 overflow-y-auto px-5 sm:px-6 py-4 space-y-6">
            {/* Final Title */}
            <div>
              <label htmlFor="merge-title-input" className="block text-xs text-[#8F8F8F] mb-2">
                Nome do audiolivro unido
              </label>
              <input
                id="merge-title-input"
                type="text"
                value={customTitle}
                onChange={(e) => {
                  setTitleEdited(true);
                  setCustomTitle(e.target.value);
                }}
                maxLength={180}
                placeholder="Ex.: Nome do livro"
                className="w-full min-h-[48px] px-3.5 rounded-xl bg-[#050505] border border-[#2A2A2A] text-sm text-[#F5F5F5] placeholder:text-[#666666] focus:border-white focus:outline-none transition-colors"
              />
            </div>

            {/* Selected Order Section */}
            <div>
              <div className="flex items-baseline justify-between gap-2 mb-2.5">
                <h3 className="text-sm font-medium text-[#F5F5F5]">
                  Ordem de reprodução
                </h3>
                <span className="text-xs text-[#8F8F8F] tabular-nums">
                  {previewStats.parts.length}{' '}
                  {previewStats.parts.length === 1 ? 'parte' : 'partes'}
                  {previewStats.totalDuration > 0
                    ? ` · ${formatDurationHuman(previewStats.totalDuration)}`
                    : ''}
                </span>
              </div>

              {selectedBooks.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[#2C2C2C] px-4 py-6 text-center text-xs text-[#8F8F8F]">
                  Toque nos arquivos abaixo para montar a sequência.
                </div>
              ) : (
                <ol className="divide-y divide-[#1F1F1F] rounded-xl bg-[#090909] border border-[#262626]">
                  {selectedBooks.map((book, idx) => (
                    <li
                      key={book.id}
                      className="flex items-center gap-2.5 px-3 py-2.5"
                    >
                      <span className="w-7 h-7 rounded-full bg-[#F5F5F5] text-[#050505] text-xs font-semibold tabular-nums flex items-center justify-center shrink-0 glow-cta-subtle">
                        {idx + 1}
                      </span>

                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-[#F5F5F5] truncate">
                          {book.customName}
                        </p>
                        <p className="text-xs text-[#8F8F8F] tabular-nums truncate mt-0.5">
                          {book.duration > 0
                            ? formatDurationHuman(book.duration)
                            : 'Duração desconhecida'}
                          {isMergedAudiobook(book) && book.parts
                            ? ` · já reúne ${book.parts.length} partes`
                            : ''}
                        </p>
                      </div>

                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          disabled={idx === 0 || isMerging}
                          onClick={() => handleMove(idx, -1)}
                          className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg text-[#B5B5B5] hover:text-white hover:bg-[#1C1C1C] disabled:opacity-25 transition-colors"
                          aria-label={`Mover ${book.customName} para cima`}
                        >
                          <ArrowUp className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === selectedBooks.length - 1 || isMerging}
                          onClick={() => handleMove(idx, 1)}
                          className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg text-[#B5B5B5] hover:text-white hover:bg-[#1C1C1C] disabled:opacity-25 transition-colors"
                          aria-label={`Mover ${book.customName} para baixo`}
                        >
                          <ArrowDown className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          disabled={isMerging}
                          onClick={() => handleRemoveBook(book.id)}
                          className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg text-[#8F8F8F] hover:text-white hover:bg-[#1C1C1C] disabled:opacity-25 transition-colors"
                          aria-label={`Remover ${book.customName} da seleção`}
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </div>
                    </li>
                  ))}
                </ol>
              )}
            </div>

            {/* Available Files to Append */}
            <div>
              <h3 className="text-sm font-medium text-[#F5F5F5] mb-2.5">
                Adicionar da biblioteca
              </h3>

              {availableBooks.length === 0 ? (
                <p className="text-xs text-[#8F8F8F] py-2">
                  Todos os audiolivros da biblioteca já estão na lista acima.
                </p>
              ) : (
                <ul className="divide-y divide-[#1F1F1F] border-t border-b border-[#222222]">
                  {availableBooks.map((book) => (
                    <li key={book.id}>
                      <button
                        type="button"
                        disabled={isMerging}
                        onClick={() => handleAddBook(book)}
                        className="w-full min-h-[52px] py-2.5 px-1 flex items-center justify-between gap-3 text-left hover:bg-white/[0.03] active:bg-white/[0.06] disabled:opacity-50 transition-colors rounded-lg"
                      >
                        <div className="min-w-0 flex-1">
                          <p className="text-sm text-[#E5E5E5] truncate">{book.customName}</p>
                          <p className="text-xs text-[#8F8F8F] tabular-nums mt-0.5">
                            {book.duration > 0
                              ? formatDurationHuman(book.duration)
                              : 'Duração desconhecida'}
                            {isMergedAudiobook(book) && book.parts
                              ? ` · ${book.parts.length} partes`
                              : ''}
                          </p>
                        </div>
                        <span className="min-h-[36px] min-w-[36px] rounded-full border border-[#303030] flex items-center justify-center text-[#D4D4D4] shrink-0">
                          <Plus className="w-4 h-4" aria-hidden="true" />
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {error && (
              <div
                role="alert"
                className="rounded-xl bg-[#161616] border border-white/30 p-3.5 flex items-start gap-2.5 text-xs text-[#F5F5F5]"
              >
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                <p className="leading-relaxed">{error}</p>
              </div>
            )}
          </div>

          {/* Sticky Footer Actions */}
          <div className="px-5 sm:px-6 pt-3.5 pb-5 pb-safe border-t border-[#222222] bg-[#0B0B0B] shrink-0 space-y-2.5">
            {selectedBooks.length >= 2 && (
              <p className="text-xs text-[#8F8F8F] text-center tabular-nums">
                Total: {previewStats.parts.length} partes ·{' '}
                {previewStats.totalDuration > 0
                  ? formatDurationHuman(previewStats.totalDuration)
                  : 'duração calculada ao juntar'}{' '}
                · {formatFileSize(previewStats.totalSize)}
              </p>
            )}

            <div className="grid grid-cols-2 sm:flex sm:items-center sm:justify-end gap-3">
              <button
                type="button"
                disabled={isMerging}
                onClick={onClose}
                className="min-h-[46px] px-4 rounded-xl bg-[#161616] border border-[#2A2A2A] text-sm font-medium text-[#F5F5F5] hover:bg-[#202020] disabled:opacity-50 transition-colors"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={selectedBooks.length < 2 || isMerging}
                className="min-h-[46px] px-5 rounded-xl bg-[#F5F5F5] text-[#050505] text-sm font-semibold hover:bg-white disabled:opacity-35 disabled:shadow-none transition flex items-center justify-center gap-2 glow-cta-subtle"
              >
                {isMerging ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    <span>Juntando...</span>
                  </>
                ) : (
                  <>
                    <Layers className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>
                      {selectedBooks.length >= 2
                        ? `Juntar ${selectedBooks.length} áudios`
                        : 'Juntar áudios'}
                    </span>
                  </>
                )}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
