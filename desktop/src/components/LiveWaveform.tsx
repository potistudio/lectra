import React, { useEffect, useRef } from "react";

interface LiveWaveformProps {
  levels: number[];
  active: boolean;
  paused?: boolean;
  className?: string;
}

/**
 * Dense, centered canvas live audio waveform for active recording.
 * Reads Serendie CSS tokens from the DOM so light/dark themes stay consistent without hardcoded hex.
 */
export const LiveWaveform: React.FC<LiveWaveformProps> = ({
  levels,
  active,
  paused = false,
  className,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sizeRef = useRef({ width: 0, height: 0, dpr: 1 });
  const colorsRef = useRef({ activeColor: "", pausedColor: "", baselineColor: "" });
  const redraw = useRef(() => {});

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const syncColors = () => {
      const styles = getComputedStyle(container);
      const activeColor =
        styles.getPropertyValue("--colors-sd-system-color-impression-negative").trim() ||
        styles.getPropertyValue("--colors-sd-system-color-impression-primary").trim();
      const pausedColor =
        styles.getPropertyValue("--colors-sd-system-color-component-outline").trim();
      const baselineColor =
        styles.getPropertyValue("--colors-sd-system-color-component-outline-bright").trim() ||
        pausedColor;
      colorsRef.current = { activeColor, pausedColor, baselineColor };
    };

    const syncSize = () => {
      const rect = container.getBoundingClientRect();
      sizeRef.current = {
        width: rect.width,
        height: rect.height,
        dpr: window.devicePixelRatio || 1,
      };
    };

    syncColors();
    syncSize();
    redraw.current();

    const sizeObserver = new ResizeObserver(() => {
      syncSize();
      redraw.current();
    });
    const themeObserver = new MutationObserver(() => {
      syncColors();
      redraw.current();
    });
    sizeObserver.observe(container);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-panda-theme"],
    });
    return () => {
      sizeObserver.disconnect();
      themeObserver.disconnect();
    };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const draw = () => {
      const { width: cssWidth, height: cssHeight, dpr } = sizeRef.current;
      if (cssWidth <= 0 || cssHeight <= 0) return;

      const width = Math.max(1, Math.round(cssWidth * dpr));
      const height = Math.max(1, Math.round(cssHeight * dpr));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }

      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const { activeColor, pausedColor, baselineColor } = colorsRef.current;

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, cssWidth, cssHeight);

      const midY = cssHeight / 2;
      const maxHalfH = Math.max(2, cssHeight / 2 - 2);

      // Subtle center baseline so silence is cleanly readable.
      ctx.fillStyle = baselineColor;
      ctx.fillRect(0, Math.round(midY - 0.5), cssWidth, 1);

      const count = levels.length;
      if (count > 0) {
        const step = cssWidth / count;
        const barWidth = Math.max(1.2, Math.min(3, step * 0.62));
        ctx.fillStyle = active ? activeColor : pausedColor;
        if (paused && !active) {
          ctx.globalAlpha = 0.6;
        }

        // Batch plain fillRect calls (barWidth <= 3px) instead of 128 path allocations per 80ms frame.
        for (let i = 0; i < count; i++) {
          const raw = Math.max(0, Math.min(1, levels[i] ?? 0));
          const shaped = raw < 0.015 ? 0 : Math.pow((raw - 0.015) / 0.985, 0.72);
          const halfH = shaped > 0 ? Math.max(1.5, shaped * maxHalfH) : 0.75;
          const x = i * step + (step - barWidth) / 2;
          ctx.fillRect(x, midY - halfH, barWidth, halfH * 2);
        }
      }

      ctx.restore();
    };

    redraw.current = draw;
    draw();
  }, [levels, active, paused]);

  return (
    <div
      ref={containerRef}
      className={`live-waveform-canvas-wrap${className ? ` ${className}` : ""}`}
      aria-hidden="true"
    >
      <canvas ref={canvasRef} className="live-waveform-canvas" />
    </div>
  );
};
