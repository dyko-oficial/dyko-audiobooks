import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  Loader2,
  MoreVertical,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  RotateCw,
  Unlink2,
} from 'lucide-react';
import { PLAYBACK_RATES, type AudiobookRecord } from '../types/audiobook';
import { useAudioController } from '../playback/audioController';
import { getNormalizedParts, isMergedAudiobook } from '../library/mergeAudiobooks';
import {
  calculateProgressPercent,
  formatRate,
  formatTime,
  getStatusLabel,
} from '../utils/format';

interface PlayerViewProps {
  onBackToLibrary: () => void;
  onRequestRename: (book: AudiobookRecord) => void;
  onMarkCompleted: (book: AudiobookRecord) => void;
  onRequestUnmerge: (book: AudiobookRecord) => void;
}

function getBookMonogram(title: string): string {
  const words = title
    .trim()
    .split(/[\s\-–—_.:/]+/)
    .filter((w) => /[A-Za-zÀ-ÿ0-9]/.test(w));
  if (words.length === 0) return 'DA';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return `${words[0][0]}${words[1][0]}`.toUpperCase();
}

const DIAL_TICKS = Array.from({ length: 60 }, (_, idx) => {
  const angleDeg = idx * 6 - 90;
  const rad = (angleDeg * Math.PI) / 180;
  const isMajor = idx % 5 === 0;
  const rOuter = 104;
  const rInner = isMajor ? 95 : 99;
  return {
    key: idx,
    isMajor,
    x1: 120 + rInner * Math.cos(rad),
    y1: 120 + rInner * Math.sin(rad),
    x2: 120 + rOuter * Math.cos(rad),
    y2: 120 + rOuter * Math.sin(rad),
  };
});

export const PlayerView: React.FC<PlayerViewProps> = ({
  onBackToLibrary,
  onRequestRename,
  onMarkCompleted,
  onRequestUnmerge,
}) => {
  const {
    activeBook,
    isPlaying,
    isLoading,
    currentTime,
    duration,
    playbackRate,
    error,
    currentPartIndex,
    partCount,
    togglePlayPause,
    seekTo,
    seekBy,
    setPlaybackRate,
    restartCurrentBook,
    saveCurrentPosition,
    openAudiobook,
  } = useAudioController();

  const [isDragging, setIsDragging] = useState(false);
  const [dragValue, setDragValue] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const handlePointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  const monogram = useMemo(
    () => (activeBook ? getBookMonogram(activeBook.customName) : ''),
    [activeBook]
  );

  const partBoundaryPercents = useMemo(() => {
    if (!activeBook || !isMergedAudiobook(activeBook)) return [];
    const parts = getNormalizedParts(activeBook);
    const total = duration > 0 ? duration : activeBook.duration;
    if (total <= 0) return [];
    return parts
      .slice(1)
      .map((p) => (p.startOffset / total) * 100)
      .filter((pct) => pct > 1 && pct < 99);
  }, [activeBook, duration]);

  if (!activeBook) {
    return null;
  }

  const effectiveDuration = duration > 0 ? duration : activeBook.duration;
  const displayTime = isDragging ? dragValue : currentTime;
  const remaining = effectiveDuration > 0 ? Math.max(0, effectiveDuration - displayTime) : 0;
  const progressPercent =
    effectiveDuration > 0
      ? Math.min(100, Math.max(0, (displayTime / effectiveDuration) * 100))
      : 0;
  const roundedPercent = calculateProgressPercent(displayTime, effectiveDuration, activeBook.status);

  // SVG progress arc math (r = 84)
  const arcRadius = 84;
  const arcCircumference = 2 * Math.PI * arcRadius;
  const arcDashOffset = arcCircumference * (1 - progressPercent / 100);

  const handleBack = () => {
    void saveCurrentPosition();
    onBackToLibrary();
  };

  const handleRangeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = Number(e.target.value);
    setDragValue(val);
    if (!isDragging) {
      seekTo(val);
    }
  };

  const handleRangeStart = () => {
    setDragValue(currentTime);
    setIsDragging(true);
  };

  const handleRangeCommit = () => {
    if (isDragging) {
      setIsDragging(false);
      seekTo(dragValue);
    }
  };

  const scrubberTrackStyle: React.CSSProperties = {
    background: `linear-gradient(to right, #FFFFFF 0%, #FFFFFF ${progressPercent}%, #262626 ${progressPercent}%, #262626 100%)`,
  };

  return (
    <div className="min-h-[100dvh] flex flex-col bg-[#050505]">
      {/* Compact 56px Top Bar */}
      <header className="sticky top-0 z-20 bg-[#050505]/92 backdrop-blur-md border-b border-[#1E1E1E] pt-safe">
        <div className="max-w-5xl mx-auto h-14 px-4 sm:px-6 flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={handleBack}
            className="inline-flex items-center gap-2 min-h-[44px] px-2 -ml-2 rounded-xl text-sm font-medium text-[#F5F5F5] hover:bg-[#141414] transition-colors whitespace-nowrap shrink-0"
            aria-label="Voltar à biblioteca"
          >
            <ArrowLeft className="w-4 h-4 text-[#FFFFFF]" aria-hidden="true" />
            <span>Biblioteca</span>
          </button>

          <div ref={menuRef} className="relative">
            <button
              type="button"
              onClick={() => setMenuOpen((prev) => !prev)}
              className="min-h-[44px] min-w-[44px] -mr-2 flex items-center justify-center rounded-xl text-[#8F8F8F] hover:text-white hover:bg-[#141414] transition-colors"
              aria-label="Opções do audiolivro"
              aria-expanded={menuOpen}
              aria-haspopup="menu"
            >
              <MoreVertical className="w-5 h-5" />
            </button>

            {menuOpen && (
              <div
                role="menu"
                className="absolute right-0 mt-1.5 w-56 rounded-xl surface-modal border border-[#2A2A2A] py-1.5 z-40"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onRequestRename(activeBook);
                  }}
                  className="w-full min-h-[44px] px-4 flex items-center gap-3 text-left text-sm text-[#F5F5F5] hover:bg-[#222222] transition-colors"
                >
                  <Pencil className="w-4 h-4 text-[#A3A3A3] shrink-0" aria-hidden="true" />
                  <span>Renomear</span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    void restartCurrentBook();
                  }}
                  className="w-full min-h-[44px] px-4 flex items-center gap-3 text-left text-sm text-[#F5F5F5] hover:bg-[#222222] transition-colors"
                >
                  <RotateCcw className="w-4 h-4 text-[#A3A3A3] shrink-0" aria-hidden="true" />
                  <span>Ouvir do início</span>
                </button>

                {activeBook.status !== 'completed' && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      onMarkCompleted(activeBook);
                    }}
                    className="w-full min-h-[44px] px-4 flex items-center gap-3 text-left text-sm text-[#F5F5F5] hover:bg-[#222222] transition-colors"
                  >
                    <Check className="w-4 h-4 text-[#A3A3A3] shrink-0" aria-hidden="true" />
                    <span>Marcar como concluído</span>
                  </button>
                )}

                {isMergedAudiobook(activeBook) && (
                  <>
                    <div className="my-1 border-t border-[#262626]" />
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        onRequestUnmerge(activeBook);
                      }}
                      className="w-full min-h-[44px] px-4 flex items-center gap-3 text-left text-sm text-[#D4D4D4] hover:bg-[#222222] transition-colors"
                    >
                      <Unlink2 className="w-4 h-4 text-[#A3A3A3] shrink-0" aria-hidden="true" />
                      <span>Separar partes</span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Main Listening Room Surface */}
      <main className="flex-1 w-full max-w-5xl mx-auto px-5 sm:px-8 py-6 sm:py-10 flex flex-col lg:grid lg:grid-cols-12 lg:items-center lg:gap-12 justify-between gap-8 pb-safe">
        {/* Focal Anchor: Monochrome Acoustic Progress Dial with Restrained Specular Halo */}
        <section className="flex-1 lg:col-span-6 flex flex-col items-center justify-center text-center py-1">
          <div className="relative w-52 h-52 sm:w-60 sm:h-60 mb-7 select-none">
            <svg
              viewBox="0 0 240 240"
              className="w-full h-full"
              role="img"
              aria-label={`Progresso de leitura: ${roundedPercent}%`}
            >
              <defs>
                <radialGradient id="dyko-dial-halo" cx="50%" cy="50%" r="50%">
                  <stop
                    offset="0%"
                    stopColor="#FFFFFF"
                    stopOpacity={isPlaying ? '0.13' : '0.07'}
                  />
                  <stop offset="68%" stopColor="#FFFFFF" stopOpacity="0.02" />
                  <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
                </radialGradient>
                <filter id="dyko-arc-glow" x="-20%" y="-20%" width="140%" height="140%">
                  <feGaussianBlur stdDeviation="2.6" result="blur" />
                  <feMerge>
                    <feMergeNode in="blur" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
              </defs>

              {/* Soft ambient e-reader backlight glow */}
              <circle cx="120" cy="120" r="118" fill="url(#dyko-dial-halo)" />

              {/* Matte obsidian dial plate */}
              <circle
                cx="120"
                cy="120"
                r="110"
                fill="#0B0B0B"
                stroke="#262626"
                strokeWidth="1"
              />

              {/* 60 engraved acoustic ticks */}
              {DIAL_TICKS.map((tick) => (
                <line
                  key={tick.key}
                  x1={tick.x1}
                  y1={tick.y1}
                  x2={tick.x2}
                  y2={tick.y2}
                  stroke={tick.isMajor ? '#4A4A4A' : '#242424'}
                  strokeWidth={tick.isMajor ? 1.4 : 1}
                  strokeLinecap="round"
                />
              ))}

              {/* Background progress track */}
              <circle
                cx="120"
                cy="120"
                r={arcRadius}
                fill="none"
                stroke="#1F1F1F"
                strokeWidth="3.5"
              />

              {/* Crisp luminous white progress arc */}
              <circle
                cx="120"
                cy="120"
                r={arcRadius}
                fill="none"
                stroke="#FFFFFF"
                strokeWidth="3.5"
                strokeLinecap="round"
                strokeDasharray={arcCircumference}
                strokeDashoffset={arcDashOffset}
                transform="rotate(-90 120 120)"
                filter="url(#dyko-arc-glow)"
                className="transition-[stroke-dashoffset] duration-200"
              />

              {/* Inner quiet ring with subtle orbital cue while playing */}
              <circle
                cx="120"
                cy="120"
                r="66"
                fill="none"
                stroke="#222222"
                strokeWidth="1"
              />

              {isPlaying && (
                <g
                  className="origin-center animate-dial-orbit"
                  style={{ transformOrigin: '120px 120px' }}
                >
                  <circle cx="120" cy="54" r="3" fill="#FFFFFF" filter="url(#dyko-arc-glow)" />
                </g>
              )}
            </svg>

            {/* Centered Book Monogram & Percentage */}
            <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
              <span
                className={`font-display text-4xl sm:text-[42px] font-medium tracking-tight leading-none transition-colors duration-200 ${
                  isPlaying ? 'text-white' : 'text-[#E5E5E5]'
                }`}
              >
                {monogram}
              </span>
              {effectiveDuration > 0 && (
                <span className="mt-2 text-xs font-medium text-[#A3A3A3] tabular-nums">
                  {roundedPercent}%
                </span>
              )}
            </div>
          </div>

          <h1 className="font-display text-2xl sm:text-[28px] font-medium text-[#F5F5F5] leading-snug max-w-md text-balance">
            {activeBook.customName}
          </h1>

          <p className="mt-2 text-sm text-[#8F8F8F] tabular-nums">
            {isPlaying ? 'Ouvindo agora' : getStatusLabel(activeBook.status)}
            {partCount >= 2 ? ` · Parte ${currentPartIndex + 1} de ${partCount}` : ''}
          </p>

          {/* Completed state direct action */}
          {activeBook.status === 'completed' && !isPlaying && (
            <div className="mt-5">
              <button
                type="button"
                onClick={() => void restartCurrentBook()}
                className="inline-flex items-center justify-center gap-2 min-h-[44px] px-5 rounded-xl surface-sheen border border-[#2A2A2A] text-sm font-medium text-[#F5F5F5] hover:bg-[#1B1B1B] active:scale-[0.98] transition"
              >
                <RotateCcw className="w-4 h-4 text-white" aria-hidden="true" />
                <span>Ouvir novamente do início</span>
              </button>
            </div>
          )}

          {/* Error Recovery Panel */}
          {error && (
            <div
              role="alert"
              className="mt-6 w-full max-w-md rounded-2xl surface-sheen border border-white/30 p-4 text-left space-y-3"
            >
              <div className="flex items-start gap-2.5 text-sm text-[#F5F5F5]">
                <AlertCircle className="w-5 h-5 text-white shrink-0 mt-0.5" aria-hidden="true" />
                <p className="leading-relaxed">{error}</p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void openAudiobook(activeBook, { autoPlay: true })}
                  className="min-h-[44px] px-4 rounded-xl bg-[#1A1A1A] border border-[#303030] text-xs font-medium text-[#F5F5F5] hover:bg-[#242424] transition-colors"
                >
                  Tentar novamente
                </button>
                <button
                  type="button"
                  onClick={handleBack}
                  className="min-h-[44px] px-4 rounded-xl text-xs font-medium text-[#8F8F8F] hover:text-white transition-colors"
                >
                  Voltar à biblioteca
                </button>
              </div>
            </div>
          )}
        </section>

        {/* Bottom Thumb-Zone Controls (Right Column on Desktop) */}
        <section
          className="lg:col-span-6 w-full max-w-md mx-auto lg:max-w-none space-y-7 pb-2"
          aria-label="Controles de reprodução"
        >
          {/* Interactive Timeline Scrubber with subtle part-boundary ticks */}
          <div className="space-y-1">
            <div className="relative flex items-center">
              <div
                className="pointer-events-none absolute left-0 right-0 h-[4px] rounded-full"
                style={scrubberTrackStyle}
                aria-hidden="true"
              >
                {partBoundaryPercents.map((pct, idx) => (
                  <span
                    key={idx}
                    className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-[2px] h-[10px] rounded-full bg-[#050505] ring-1 ring-white/40"
                    style={{ left: `${pct}%` }}
                  />
                ))}
              </div>
              <input
                type="range"
                min={0}
                max={effectiveDuration > 0 ? effectiveDuration : 100}
                step={1}
                value={effectiveDuration > 0 ? Math.min(displayTime, effectiveDuration) : 0}
                disabled={effectiveDuration <= 0}
                onPointerDown={handleRangeStart}
                onPointerUp={handleRangeCommit}
                onPointerCancel={handleRangeCommit}
                onTouchEnd={handleRangeCommit}
                onKeyUp={handleRangeCommit}
                onChange={handleRangeChange}
                aria-label="Posição de reprodução"
                aria-valuemin={0}
                aria-valuemax={Math.floor(effectiveDuration)}
                aria-valuenow={Math.floor(displayTime)}
                aria-valuetext={`${formatTime(displayTime)} de ${formatTime(effectiveDuration)}`}
                className="audio-scrubber relative z-10 disabled:opacity-40"
              />
            </div>

            <div className="flex items-center justify-between text-xs text-[#8F8F8F] tabular-nums">
              <span>{formatTime(displayTime)}</span>
              <span>{effectiveDuration > 0 ? `-${formatTime(remaining)}` : '--:--'}</span>
            </div>
          </div>

          {/* Primary Transport Buttons: -15s | Play/Pause | +30s */}
          <div className="flex items-center justify-center gap-8 sm:gap-11">
            <button
              type="button"
              onClick={() => seekBy(-15)}
              disabled={effectiveDuration <= 0}
              className="w-14 h-14 rounded-full surface-sheen border border-[#2A2A2A] flex flex-col items-center justify-center text-[#F5F5F5] hover:bg-[#1A1A1A] active:scale-95 disabled:opacity-40 transition"
              aria-label="Retroceder 15 segundos"
            >
              <RotateCcw className="w-4 h-4 text-[#A3A3A3]" strokeWidth={1.9} aria-hidden="true" />
              <span className="text-[11px] font-medium tabular-nums leading-none mt-1 text-[#F5F5F5]">
                15s
              </span>
            </button>

            <button
              type="button"
              onClick={() => void togglePlayPause()}
              disabled={isLoading}
              className="w-[74px] h-[74px] rounded-full bg-[#F5F5F5] text-[#050505] flex items-center justify-center hover:bg-white active:scale-95 disabled:opacity-60 transition glow-primary"
              aria-label={isPlaying ? 'Pausar' : 'Reproduzir'}
            >
              {isLoading ? (
                <Loader2 className="w-8 h-8 animate-spin" aria-hidden="true" />
              ) : isPlaying ? (
                <Pause className="w-8 h-8 fill-current" aria-hidden="true" />
              ) : (
                <Play className="w-8 h-8 fill-current ml-1" aria-hidden="true" />
              )}
            </button>

            <button
              type="button"
              onClick={() => seekBy(30)}
              disabled={effectiveDuration <= 0}
              className="w-14 h-14 rounded-full surface-sheen border border-[#2A2A2A] flex flex-col items-center justify-center text-[#F5F5F5] hover:bg-[#1A1A1A] active:scale-95 disabled:opacity-40 transition"
              aria-label="Avançar 30 segundos"
            >
              <RotateCw className="w-4 h-4 text-[#A3A3A3]" strokeWidth={1.9} aria-hidden="true" />
              <span className="text-[11px] font-medium tabular-nums leading-none mt-1 text-[#F5F5F5]">
                30s
              </span>
            </button>
          </div>

          {/* Clean 6-Stop Playback Speed Strip */}
          <div className="pt-2 border-t border-[#1F1F1F]">
            <div
              role="radiogroup"
              aria-label="Velocidade de reprodução"
              className="grid grid-cols-6 gap-1 pt-2"
            >
              {PLAYBACK_RATES.map((rate) => {
                const isSelected = playbackRate === rate;
                return (
                  <button
                    key={rate}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    onClick={() => setPlaybackRate(rate)}
                    className={`min-h-[44px] rounded-lg text-xs sm:text-sm tabular-nums transition-colors whitespace-nowrap ${
                      isSelected
                        ? 'bg-[#181818] text-white font-semibold border border-white/35 glow-cta-subtle'
                        : 'text-[#8F8F8F] hover:text-white hover:bg-[#121212]'
                    }`}
                  >
                    {formatRate(rate)}
                  </button>
                );
              })}
            </div>
          </div>
        </section>
      </main>
    </div>
  );
};
