import React, { useId } from "react";

interface BrandMarkProps {
  size?: number;
}

/**
 * Lectra app emblem matching the desktop bundle icon (matte deep-indigo squircle,
 * architectural "L", and recessed vermilion REC indicator).
 * Crops the outer 64px OS-icon margin via viewBox so the squircle fills UI badges cleanly.
 */
export const BrandMark: React.FC<BrandMarkProps> = ({ size = 30 }) => {
  const uid = useId().replace(/:/g, "");
  const bgId = `lectra-bg-${uid}`;
  const rimId = `lectra-rim-${uid}`;

  return (
    <span className="brand-mark" style={{ width: size, height: size }} aria-hidden="true">
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="64 64 896 896"
        width={size}
        height={size}
        style={{ display: "block" }}
      >
        <defs>
          <linearGradient id={bgId} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="#2a2f6e" />
            <stop offset="100%" stopColor="#1f2354" />
          </linearGradient>
          <linearGradient id={rimId} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="0.16" />
            <stop offset="50%" stopColor="#ffffff" stopOpacity="0.04" />
            <stop offset="100%" stopColor="#000000" stopOpacity="0.18" />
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
          fill="#f8fafc"
        />
        <circle cx="626" cy="378" r="125" fill="none" stroke="#f8fafc" strokeOpacity="0.26" strokeWidth="18" />
        <circle cx="626" cy="378" r="72" fill="#ef4444" />
      </svg>
    </span>
  );
};
