import React from 'react';

export interface CanyonRunLogoProps {
  /** Icon height in CSS pixels (default 32). */
  iconSize?: number;
  /** Show the secondary tagline under the wordmark. */
  showTagline?: boolean;
  /** Wordmark color context: light app chrome vs dark share/marketing. */
  tone?: 'onLight' | 'onDark';
  className?: string;
}

/**
 * CanyonRun lockup: dark canyon-road badge + italic geometric wordmark.
 * Badge artwork matches `public/favicon.svg` (inline so CSS can size it crisply).
 */
const CanyonRunLogo: React.FC<CanyonRunLogoProps> = ({
  iconSize = 32,
  showTagline = true,
  tone = 'onLight',
  className,
}) => {
  const wordmarkClass =
    tone === 'onDark' ? 'canyonrun-wordmark canyonrun-wordmark-dark' : 'canyonrun-wordmark';

  return (
    <div className={['canyonrun-logo', className].filter(Boolean).join(' ')}>
      <svg
        className="canyonrun-badge"
        width={iconSize}
        height={iconSize}
        viewBox="0 0 100 100"
        role="img"
        aria-hidden="true"
        focusable="false"
      >
        <defs>
          <linearGradient id="cr-logo-bg" x1="18" y1="8" x2="86" y2="94" gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor="#111620" />
            <stop offset="1" stopColor="#171d29" />
          </linearGradient>
          <linearGradient id="cr-logo-amber" x1="50" y1="96" x2="68" y2="14" gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor="#d9822b" />
            <stop offset="1" stopColor="#e59524" />
          </linearGradient>
        </defs>
        <rect width="100" height="100" rx="22" fill="url(#cr-logo-bg)" />
        <path
          fill="#1e2636"
          d="M0 70 L16 44 L27 56 L42 26 L58 54 L71 34 L90 60 L100 50 L100 100 L0 100 Z"
        />
        <path
          fill="none"
          stroke="#273247"
          strokeWidth="2"
          strokeLinejoin="round"
          d="M16 44 L27 56 L42 26 L58 54 L71 34 L90 60"
        />
        <path
          fill="#ffffff"
          d="M34 100
             C32 86 30 74 38 64
             C48 48 66 46 70 34
             C74 22 66 16 64 10
             C63 6 66 3 74 2
             L80 3.5
             C70 6 68 10 70 16
             C74 28 80 32 74 44
             C66 60 46 60 40 72
             C36 80 38 90 40 100
             Z"
        />
        <path
          fill="none"
          stroke="url(#cr-logo-amber)"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeDasharray="4 3.2"
          d="M37 97
             C35 86 33 74 41 64
             C51 48 69 46 72 34
             C76 22 68 16 66 11
             C65 7 68 4 75 3"
        />
      </svg>

      <div className="canyonrun-logo-text">
        <span className={wordmarkClass}>CanyonRun</span>
        {showTagline ? (
          <span className="canyonrun-tagline">Twisty Drive Planner</span>
        ) : null}
      </div>
    </div>
  );
};

export default CanyonRunLogo;
