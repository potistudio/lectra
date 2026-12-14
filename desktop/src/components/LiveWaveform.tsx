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
  const redraw = useRef(() => {});

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const sizeObserver = new ResizeObserver(() => redraw.current());
    const themeObserver = new MutationObserver(() => redraw.current());
    sizeObserver.observe(container);
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-panda-theme"] });
    return () => {
      sizeObserver.disconnect();
      themeObserver.disconnect();
    };
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    const draw = () => {
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const dpr = window.devicePixelRatio || 1;
      const width = Math.max(1, Math.round(rect.width * dpr));
      const height = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }

      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const styles = getComputedStyle(container);
      const activeColor =
        styles.getPropertyValue("--colors-sd-system-color-impression-negative").trim() ||
        styles.getPropertyValue("--colors-sd-system-color-impression-primary").trim();
      const pausedColor =
        styles.getPropertyValue("--colors-sd-system-color-component-outline").trim();
      const baselineColor =
        styles.getPropertyValue("--colors-sd-system-color-component-outline-bright").trim() ||
        pausedColor;

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, rect.width, rect.height);

      const midY = rect.height / 2;
      const maxHalfH = Math.max(2, rect.height / 2 - 2);

      // Subtle center baseline so silence is cleanly readable.
      ctx.fillStyle = baselineColor;
      ctx.fillRect(0, Math.round(midY - 0.5), rect.width, 1);

      const count = levels.length;
      if (count > 0) {
        const step = rect.width / count;
        const barWidth = Math.max(1.2, Math.min(3, step * 0.62));
        ctx.fillStyle = active ? activeColor : pausedColor;
        if (paused && !active) {
          ctx.globalAlpha = 0.6;
        }

        for (let i = 0; i < count; i++) {
          const raw = Math.max(0, Math.min(1, levels[i] ?? 0));
          // Keep true silence flat on the center line; lift speech gently for readability.
          const shaped = raw < 0.015 ? 0 : Math.pow((raw - 0.015) / 0.985, 0.72);
          const halfH = shaped > 0 ? Math.max(1.5, shaped * maxHalfH) : 0.75;
          const x = i * step + (step - barWidth) / 2;
          const y = midY - halfH;
          const h = halfH * 2;
          const radius = Math.min(barWidth / 2, halfH);

          if (ctx.roundRect) {
            ctx.beginPath();
            ctx.roundRect(x, y, barWidth, h, radius);
            ctx.fill();
          } else {
            ctx.fillRect(x, y, barWidth, h);
          }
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
