import React from "react";

export function BrandLogo({ className = "h-10 w-10" }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 512 512"
      className={`${className} shrink-0 rounded-xl shadow-md ring-1 ring-emerald-500/20`}
      aria-label="Spotify Library Curator logo"
    >
      <defs>
        <linearGradient id="brandBg" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#0d1715" />
          <stop offset="55%" stopColor="#090c0c" />
          <stop offset="100%" stopColor="#06080a" />
        </linearGradient>
        <radialGradient id="brandGlow" cx="52%" cy="46%" r="52%">
          <stop offset="0%" stopColor="#10b981" stopOpacity="0.34" />
          <stop offset="55%" stopColor="#10b981" stopOpacity="0.08" />
          <stop offset="100%" stopColor="#10b981" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="brandEmerald" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#6ee7b7" />
          <stop offset="48%" stopColor="#10b981" />
          <stop offset="100%" stopColor="#059669" />
        </linearGradient>
        <linearGradient id="brandSpark" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#ecfdf5" />
          <stop offset="100%" stopColor="#34d399" />
        </linearGradient>
      </defs>
      <rect width="512" height="512" fill="url(#brandBg)" />
      <rect width="512" height="512" fill="url(#brandGlow)" />
      <circle cx="244" cy="264" r="164" fill="none" stroke="#10b981" strokeOpacity="0.16" strokeWidth="4" />
      <path
        d="M 382 214 A 148 148 0 1 1 294 126"
        fill="none"
        stroke="url(#brandEmerald)"
        strokeWidth="22"
        strokeLinecap="round"
      />
      <path
        d="M 340 242 A 100 100 0 1 1 266 168"
        fill="none"
        stroke="url(#brandEmerald)"
        strokeOpacity="0.72"
        strokeWidth="16"
        strokeLinecap="round"
      />
      <rect x="200" y="242" width="18" height="44" rx="9" fill="#34d399" />
      <rect x="235" y="218" width="18" height="92" rx="9" fill="#ecfdf5" />
      <rect x="270" y="236" width="18" height="56" rx="9" fill="#10b981" />
      <path
        d="M 366 90 C 370 132, 380 142, 422 146 C 380 150, 370 160, 366 202 C 362 160, 352 150, 310 146 C 352 142, 362 132, 366 90 Z"
        fill="url(#brandSpark)"
      />
    </svg>
  );
}
