import React, { useId } from "react";

/**
 * Lectra Server emblem sharing the desktop BrandMark geometry (squircle,
 * architectural "L", and recessed status indicator) in a TSUTSUJI color variant.
 */
export const ServerBrandMark: React.FC = () => {
  const uid = useId().replace(/:/g, "");
  const bgId = `lectra-server-bg-${uid}`;
  const rimId = `lectra-server-rim-${uid}`;

  return (
    <span className="brand-mark" aria-hidden="true">
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="64 64 896 896"
        width="100%"
        height="100%"
      >
        <defs>
          <linearGradient id={bgId} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="var(--colors-sd-system-color-impression-primary)" />
            <stop offset="100%" stopColor="var(--colors-sd-system-color-impression-tertiary)" />
          </linearGradient>
          <linearGradient id={rimId} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="var(--colors-sd-system-color-impression-on-primary)" stopOpacity="0.22" />
            <stop offset="50%" stopColor="var(--colors-sd-system-color-impression-on-primary)" stopOpacity="0.05" />
            <stop offset="100%" stopColor="var(--colors-sd-reference-color-scale-black-1000)" stopOpacity="0.22" />
          </linearGradient>
        </defs>
        <rect x="64" y="64" width="896" height="896" rx="204" ry="204" fill={`url(#${bgId})`} />
        <rect
          x="66"
          y="66"
          width="892"
          height="892"
          rx="202"
          ry="202"
          fill="none"
          stroke={`url(#${rimId})`}
          strokeWidth="4"
        />
        <path
          d="M 284 244 L 356 244 A 20 20 0 0 1 376 264 L 376 654 A 14 14 0 0 0 390 668 L 740 668 A 20 20 0 0 1 760 688 L 760 760 A 20 20 0 0 1 740 780 L 304 780 A 40 40 0 0 1 264 740 L 264 264 A 20 20 0 0 1 284 244 Z"
          fill="var(--colors-sd-system-color-impression-on-primary)"
        />
        <circle
          cx="626"
          cy="378"
          r="125"
          fill="none"
          stroke="var(--colors-sd-system-color-impression-on-primary)"
          strokeOpacity="0.28"
          strokeWidth="18"
        />
        <circle
          cx="626"
          cy="378"
          r="72"
          fill="var(--colors-sd-system-color-impression-positive)"
        />
      </svg>
    </span>
  );
};
