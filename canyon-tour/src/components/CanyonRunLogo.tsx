import React from 'react';

export interface CanyonRunLogoProps {
  /** Icon height in CSS pixels (default 40). Width scales from the 64×56 mark. */
  iconSize?: number;
  /** Show the secondary tagline under the wordmark. */
  showTagline?: boolean;
  /** Wordmark color context: light app chrome vs dark share/marketing. */
  tone?: 'onLight' | 'onDark';
  className?: string;
}

/** Charcoal 3-peak ridge (viewBox 0 0 64 56) — keep as-is. */
export const CANYONRUN_RIDGE_PATH =
  'M3 32 L14 18 L22 26 L30 4 L39 24 L47 12 L61 29 L47 20 L39 30.5 L30 13 L22 33 L14 26 Z';

/**
 * CanyonRun lockup: open light-native canyon-road mark + italic geometric wordmark.
 * Mark artwork matches `public/favicon.svg` (without the favicon's off-white tile).
 */
const CanyonRunLogo: React.FC<CanyonRunLogoProps> = ({
  iconSize = 40,
  showTagline = true,
  tone = 'onLight',
  className,
}) => {
  const wordmarkClass =
    tone === 'onDark' ? 'canyonrun-wordmark canyonrun-wordmark-dark' : 'canyonrun-wordmark';
  const iconWidth = Math.round((iconSize * 64) / 56);

  return (
    <div className={['canyonrun-logo', className].filter(Boolean).join(' ')}>
      <svg
        className="canyonrun-badge"
        width={iconWidth}
        height={iconSize}
        viewBox="0 0 64 56"
        role="img"
        aria-hidden="true"
        focusable="false"
      >
        <path fill="#1e293b" d={CANYONRUN_RIDGE_PATH} />

        {/* Wide flat base (~30u ≈ 47% of icon width) */}
        <path fill="#ea580c" d="M5 49.5 H35.5 V54 H5 Z" />

        {/* Bold tapering S: muscular right belly → medium left → fine tip */}
        <g fill="none" stroke="#ea580c" strokeLinejoin="round">
          <path
            d="M18 51.7 C40 51.7 54.5 49.2 53.5 41.2"
            strokeWidth={14.5}
            strokeLinecap="round"
          />
          <path
            d="M53.5 41.2 C52.5 35 36 34.2 23.5 31.2"
            strokeWidth={11.5}
            strokeLinecap="round"
          />
          <path
            d="M23.5 31.2 C17 29.2 19.5 26.6 33 26"
            strokeWidth={7.5}
            strokeLinecap="round"
          />
          <path
            d="M33 26 C37.5 25.6 40.5 25.6 42.2 25.7"
            strokeWidth={2.2}
            strokeLinecap="round"
          />
        </g>
        {/* Sharp tip under valley between center + right peaks */}
        <path fill="#ea580c" d="M40.6 27 L42.4 25.6 L41.4 27.7 Z" />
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
