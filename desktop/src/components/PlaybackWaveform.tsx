import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatMsShort } from "@lectra/schema";
import { IconButton } from "@serendie/ui";
import { Locale, getMessages } from "../i18n";
import { SymIcon } from "./SerendieControls";

const MAX_WAVEFORM_PEAKS = 32_768;
const ZOOM_STEPS = [1, 4, 16, 64] as const;

/**
 * Decode compressed audio (MP3/M4A/FLAC/etc.) into dense real amplitude peaks up to 32768 points.
 */
export async function decodeWaveformPeaks(src: string): Promise<number[]> {
  const response = await fetch(src);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const buffer = await response.arrayBuffer();
  const decoder = new OfflineAudioContext(1, 1, 16_000);
  const audio = await decoder.decodeAudioData(buffer);
  const count = Math.min(MAX_WAVEFORM_PEAKS, Math.max(1, audio.length));
  const peaks = new Array<number>(count).fill(0);
  for (let channel = 0; channel < audio.numberOfChannels; channel++) {
    const samples = audio.getChannelData(channel);
    for (let i = 0; i < count; i++) {
      const start = Math.floor((i * samples.length) / count);
      const end = Math.max(start + 1, Math.floor(((i + 1) * samples.length) / count));
      let peak = peaks[i];
      for (let j = start; j < end && j < samples.length; j++) {
        const abs = Math.abs(samples[j]);
        if (abs > peak) peak = abs;
      }
      peaks[i] = Math.min(1, peak);
    }
  }
  return peaks;
}

/**
 * Compute an adaptive normalization ceiling (98th percentile of active peaks) so quiet
 * lecture recordings still show crisp speech envelopes while true silence stays flat.
 */
function computeReferencePeak(peaks: number[] | null | undefined): number {
  if (!peaks || peaks.length === 0) return 1;
  const stride = Math.max(1, Math.floor(peaks.length / 2048));
  const sample: number[] = [];
  for (let i = 0; i < peaks.length; i += stride) {
    const v = peaks[i];
    if (v > 0.005) sample.push(v);
  }
  if (sample.length === 0) return 1;
  sample.sort((a, b) => a - b);
  const p98 = sample[Math.min(sample.length - 1, Math.floor(sample.length * 0.98))];
  return Math.max(0.12, Math.min(1, p98));
}

function shapeSpeechAmplitude(peak: number, refPeak: number): number {
  const norm = Math.min(1, peak / refPeak);
  // Noise floor separates room-tone silence from actual speech clearly.
  const floor = 0.022;
  if (norm <= floor) return 0;
  return Math.pow((norm - floor) / (1 - floor), 0.72);
}

interface PlaybackWaveformProps {
  locale: Locale;
  peaks: number[] | null | undefined;
  durationMs: number;
  positionMs: number;
  audioRef: React.RefObject<HTMLAudioElement | null>;
  playing: boolean;
  disabled: boolean;
  ariaLabel: string;
  onSeek: (ms: number, autoplay?: boolean) => void;
}

export const PlaybackWaveform: React.FC<PlaybackWaveformProps> = React.memo(({
  locale,
  peaks,
  durationMs,
  positionMs: reportedPositionMs,
  audioRef,
  playing,
  disabled,
  ariaLabel,
  onSeek,
}) => {
  const t = getMessages(locale);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overviewRef = useRef<HTMLDivElement | null>(null);
  const overviewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const dragStart = useRef<{ viewStart: number; x: number } | null>(null);
  const cachedThemeRef = useRef<{
    played: string;
    unplayed: string;
    silenceUnplayed: string;
    hover: string;
    width: number;
    height: number;
  } | null>(null);

  const [zoom, setZoom] = useState<number>(1);
  const [hoverRatio, setHoverRatio] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const [layoutTick, setLayoutTick] = useState(0);
  const [livePositionMs, setLivePositionMs] = useState<number | null>(null);

  // The playhead animates independently of the potentially long transcript.
  useEffect(() => {
    if (!playing) {
      setLivePositionMs(null);
      return;
    }
    let frame: number;
    const tick = () => {
      const audio = audioRef.current;
      if (!audio || audio.paused) return;
      setLivePositionMs(Math.round(audio.currentTime * 1000));
      frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, [audioRef, playing]);

  // Only offer zoom levels that make sense for the recording's duration.
  const availableZooms = useMemo(() => {
    const mins = durationMs / 60_000;
    return ZOOM_STEPS.filter((z) => z === 1 || mins * 60 >= z * 12);
  }, [durationMs]);

  const effectiveZoom = availableZooms.includes(zoom as (typeof ZOOM_STEPS)[number]) ? zoom : 1;

  const refPeak = useMemo(() => computeReferencePeak(peaks), [peaks]);
  const safeDuration = Math.max(durationMs, 1);
  const positionMs = Math.min(safeDuration, (playing ? livePositionMs : null) ?? reportedPositionMs);
  const progressRatio = Math.max(0, Math.min(1, positionMs / safeDuration));

  // Rolling viewport centered around playhead when zoomed in.
  const viewSpan = 1 / effectiveZoom;
  const viewStart = dragStart.current?.viewStart ?? Math.max(0, Math.min(1 - viewSpan, progressRatio - viewSpan * 0.5));
  const viewEnd = viewStart + viewSpan;

  // Observe container resizes and theme changes to invalidate cached styles & dimensions.
  useEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    const invalidate = () => {
      cachedThemeRef.current = null;
      setLayoutTick((n) => n + 1);
    };
    const observer = new ResizeObserver(invalidate);
    const themeObserver = new MutationObserver(invalidate);
    observer.observe(el);
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-panda-theme"] });
    return () => {
      observer.disconnect();
      themeObserver.disconnect();
    };
  }, []);

  // Draw main detail waveform canvas (uses cached geometry/colors and fast fillRect).
  useEffect(() => {
    const container = trackRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    let cached = cachedThemeRef.current;
    if (!cached) {
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const styles = getComputedStyle(container);
      const played = styles.getPropertyValue("--colors-sd-system-color-impression-primary").trim();
      const unplayed = styles.getPropertyValue("--colors-sd-system-color-component-outline").trim();
      const silenceUnplayed =
        styles.getPropertyValue("--colors-sd-system-color-component-outline-bright").trim() || unplayed;
      const hover =
        styles.getPropertyValue("--colors-sd-system-color-component-on-surface-variant").trim() || unplayed;
      cached = {
        played,
        unplayed,
        silenceUnplayed,
        hover,
        width: rect.width,
        height: rect.height,
      };
      cachedThemeRef.current = cached;
    }

    const { width: cssW, height: cssH, played: playedColor, unplayed: unplayedColor, silenceUnplayed: silenceUnplayedColor, hover: hoverColor } = cached;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(cssW * dpr));
    const h = Math.max(1, Math.round(cssH * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cssW, cssH);

    const midY = cssH / 2;
    const maxHalfH = Math.max(4, cssH / 2 - 4);
    const localProgress = Math.max(0, Math.min(1, (progressRatio - viewStart) / viewSpan));
    const playheadX = localProgress * cssW;

    // 1. Center progress track — guarantees unmistakable progress even in total silence.
    const trackH = 2;
    const trackY = Math.round(midY - trackH / 2);
    ctx.fillStyle = silenceUnplayedColor;
    ctx.fillRect(0, trackY, cssW, trackH);
    if (!disabled && playheadX > 0) {
      ctx.fillStyle = playedColor;
      ctx.fillRect(0, trackY, playheadX, trackH);
    }

    // 2. Dense speech-vs-silence waveform bars aggregated from up to 32768 real peaks.
    if (peaks && peaks.length > 0) {
      const barCount = Math.max(1, Math.ceil(cssW / 2));
      const barPitch = cssW / barCount;
      const barW = barPitch * 0.72;
      const peakLen = peaks.length;

      // Batch played and unplayed bars to minimize fillStyle / globalAlpha state switches.
      for (let pass = 0; pass < 2; pass++) {
        const drawPlayed = pass === 0;
        if (drawPlayed && disabled) continue;
        ctx.fillStyle = drawPlayed ? playedColor : unplayedColor;
        ctx.globalAlpha = drawPlayed ? 0.95 : 0.65;

        for (let i = 0; i < barCount; i++) {
          const barCenterFrac = (i + 0.5) / barCount;
          const isPlayed = !disabled && barCenterFrac <= localProgress;
          if (isPlayed !== drawPlayed) continue;

          const globalStart = viewStart + (i / barCount) * viewSpan;
          const globalEnd = viewStart + ((i + 1) / barCount) * viewSpan;

          const idxStart = Math.max(0, Math.min(peakLen - 1, Math.floor(globalStart * peakLen)));
          const idxEnd = Math.max(idxStart + 1, Math.min(peakLen, Math.ceil(globalEnd * peakLen)));

          let maxP = 0;
          for (let j = idxStart; j < idxEnd; j++) {
            const p = peaks[j];
            if (p > maxP) maxP = p;
          }

          const shaped = shapeSpeechAmplitude(maxP, refPeak);
          if (shaped <= 0) continue;

          const halfH = Math.max(2, shaped * maxHalfH);
          const x = i * barPitch + (barPitch - barW) / 2;
          ctx.fillRect(x, midY - halfH, barW, halfH * 2);
        }
      }
      ctx.globalAlpha = 1;
    }

    // 3. Hover hairline
    if (!disabled && hoverRatio !== null) {
      const hx = Math.round(hoverRatio * cssW);
      ctx.fillStyle = hoverColor;
      ctx.globalAlpha = 0.45;
      ctx.fillRect(hx, 2, 1, cssH - 4);
      ctx.globalAlpha = 1;
    }

    // 4. Crisp playhead line + caps
    if (!disabled) {
      const px = Math.max(1, Math.min(cssW - 1, playheadX));
      ctx.fillStyle = playedColor;
      ctx.fillRect(px - 1, 2, 2, cssH - 4);
      ctx.beginPath();
      ctx.arc(px, 3, 3, 0, Math.PI * 2);
      ctx.arc(px, cssH - 3, 3, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }, [peaks, refPeak, progressRatio, viewStart, viewSpan, hoverRatio, disabled, layoutTick]);

  // Draw slim full-session overview minimap when zoomed in.
  useEffect(() => {
    if (effectiveZoom <= 1) return;
    const container = overviewRef.current;
    const canvas = overviewCanvasRef.current;
    if (!container || !canvas) return;

    const rect = container.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const styles = getComputedStyle(container);
    const playedColor = styles.getPropertyValue("--colors-sd-system-color-impression-primary").trim();
    const unplayedColor = styles.getPropertyValue("--colors-sd-system-color-component-outline").trim();

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, rect.width, rect.height);

    const midY = rect.height / 2;
    const maxHalfH = Math.max(2, rect.height / 2 - 1);

    if (peaks && peaks.length > 0) {
      const barCount = Math.max(1, Math.floor(rect.width / 2));
      const peakLen = peaks.length;
      for (let i = 0; i < barCount; i++) {
        const idxStart = Math.floor((i * peakLen) / barCount);
        const idxEnd = Math.max(idxStart + 1, Math.floor(((i + 1) * peakLen) / barCount));
        let maxP = 0;
        for (let j = idxStart; j < idxEnd && j < peakLen; j++) {
          if (peaks[j] > maxP) maxP = peaks[j];
        }
        const shaped = shapeSpeechAmplitude(maxP, refPeak);
        if (shaped <= 0) continue;
        const halfH = Math.max(1, shaped * maxHalfH);
        const frac = (i + 0.5) / barCount;
        ctx.fillStyle = frac <= progressRatio ? playedColor : unplayedColor;
        ctx.globalAlpha = frac <= progressRatio ? 0.85 : 0.45;
        ctx.fillRect(i * 2, midY - halfH, 1.5, halfH * 2);
      }
      ctx.globalAlpha = 1;
    }

    // Viewport highlight box
    const vx = viewStart * rect.width;
    const vw = Math.max(6, viewSpan * rect.width);
    ctx.fillStyle = playedColor;
    ctx.globalAlpha = 0.14;
    ctx.fillRect(vx, 0, vw, rect.height);
    ctx.globalAlpha = 0.8;
    ctx.strokeStyle = playedColor;
    ctx.lineWidth = 1;
    ctx.strokeRect(vx + 0.5, 0.5, vw - 1, rect.height - 1);

    ctx.restore();
  }, [effectiveZoom, peaks, refPeak, progressRatio, viewStart, viewSpan, layoutTick]);

  const ratioFromClientX = useCallback((el: HTMLDivElement, clientX: number): number => {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  }, []);

  const seekFromDetailClientX = useCallback(
    (clientX: number, autoplay: boolean) => {
      const el = trackRef.current;
      if (!el || disabled) return;
      const localRatio = ratioFromClientX(el, clientX);
      const start = dragStart.current?.viewStart ?? viewStart;
      const globalRatio = Math.max(0, Math.min(1, start + localRatio * viewSpan));
      onSeek(Math.round(globalRatio * safeDuration), autoplay);
    },
    [disabled, onSeek, ratioFromClientX, safeDuration, viewSpan, viewStart]
  );

  const hoverMs =
    hoverRatio !== null
      ? Math.round(Math.max(0, Math.min(1, viewStart + hoverRatio * viewSpan)) * safeDuration)
      : null;

  const zoomIndex = availableZooms.indexOf(effectiveZoom as (typeof ZOOM_STEPS)[number]);
  const canZoomOut = zoomIndex > 0;
  const canZoomIn = zoomIndex >= 0 && zoomIndex < availableZooms.length - 1;

  return (
    <div className="waveform-shell">
      <div className="waveform-main-row">
        <div
          ref={trackRef}
          className={`waveform-track${dragging ? " is-dragging" : ""}`}
          role="slider"
          aria-label={ariaLabel}
          aria-disabled={disabled}
          aria-valuemin={0}
          aria-valuemax={safeDuration}
          aria-valuenow={positionMs}
          aria-valuetext={formatMsShort(positionMs)}
          tabIndex={disabled ? -1 : 0}
          onPointerDown={(e) => {
            if (disabled || e.button !== 0) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            dragStart.current = { viewStart, x: e.clientX };
            setDragging(true);
            seekFromDetailClientX(e.clientX, false);
          }}
          onPointerMove={(e) => {
            if (disabled) return;
            const el = trackRef.current;
            if (!el) return;
            const r = ratioFromClientX(el, e.clientX);
            setHoverRatio(r);
            if (dragging) {
              seekFromDetailClientX(e.clientX, false);
            }
          }}
          onPointerUp={(e) => {
            if (!dragging) return;
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
            const clicked = dragStart.current && Math.abs(e.clientX - dragStart.current.x) < 3;
            seekFromDetailClientX(e.clientX, Boolean(clicked));
            dragStart.current = null;
            setDragging(false);
          }}
          onPointerCancel={() => {
            dragStart.current = null;
            setDragging(false);
          }}
          onPointerLeave={() => {
            if (!dragging) setHoverRatio(null);
          }}
          onKeyDown={(e) => {
            if (disabled) return;
            const step = e.shiftKey ? 15_000 : 5_000;
            let next: number;
            switch (e.key) {
              case "ArrowLeft":
              case "ArrowDown":
                next = Math.max(0, positionMs - step);
                break;
              case "ArrowRight":
              case "ArrowUp":
                next = Math.min(safeDuration, positionMs + step);
                break;
              case "Home":
                next = 0;
                break;
              case "End":
                next = safeDuration;
                break;
              default:
                return;
            }
            e.preventDefault();
            onSeek(next, false);
          }}
        >
          <canvas ref={canvasRef} className="waveform-canvas" />
          {!disabled && hoverMs !== null && hoverRatio !== null && (
            <div
              className="waveform-hover-tip mono tabular-nums"
              style={{ left: `${Math.max(8, Math.min(92, hoverRatio * 100))}%` }}
            >
              {formatMsShort(hoverMs)}
            </div>
          )}
        </div>

        {availableZooms.length > 1 && !disabled && (
          <div className="waveform-zoom-controls" aria-label={t.detail.waveformZoom}>
            <IconButton
              shape="rectangle"
              styleType="ghost"
              size="small"
              className="sd-icon-btn-compact"
              disabled={!canZoomOut}
              icon={<SymIcon name="zoom-out" size="xs" />}
              onClick={() => {
                if (canZoomOut) setZoom(availableZooms[zoomIndex - 1]);
              }}
              aria-label={t.detail.waveformZoomOut}
              title={t.detail.waveformZoomOut}
            />
            <button
              type="button"
              className="waveform-zoom-pill mono tabular-nums"
              onClick={() => {
                const nextIdx = (zoomIndex + 1) % availableZooms.length;
                setZoom(availableZooms[nextIdx]);
              }}
              title={t.detail.waveformZoom}
            >
              {effectiveZoom}x
            </button>
            <IconButton
              shape="rectangle"
              styleType="ghost"
              size="small"
              className="sd-icon-btn-compact"
              disabled={!canZoomIn}
              icon={<SymIcon name="zoom-in" size="xs" />}
              onClick={() => {
                if (canZoomIn) setZoom(availableZooms[zoomIndex + 1]);
              }}
              aria-label={t.detail.waveformZoomIn}
              title={t.detail.waveformZoomIn}
            />
          </div>
        )}
      </div>

      {effectiveZoom > 1 && !disabled && (
        <div className="waveform-overview-row">
          <span className="waveform-window-range mono tabular-nums muted">
            {formatMsShort(Math.round(viewStart * safeDuration))}–
            {formatMsShort(Math.round(viewEnd * safeDuration))}
          </span>
          <div
            ref={overviewRef}
            className="waveform-overview-track"
            onClick={(e) => {
              const r = ratioFromClientX(e.currentTarget, e.clientX);
              onSeek(Math.round(r * safeDuration), false);
            }}
            title={t.detail.waveformOverviewHint}
          >
            <canvas ref={overviewCanvasRef} className="waveform-canvas" />
          </div>
        </div>
      )}
    </div>
  );
});
