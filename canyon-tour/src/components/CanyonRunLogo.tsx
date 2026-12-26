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

        {/*
          Bold tapering S-curve road ribbon (stacked round strokes):
          ~30u-wide base, ~14–15u right belly, ~10–11u left curve, fine tip.
        */}
        <g fill="none" stroke="#ea580c" strokeLinejoin="round">
          <path
            d="M8 51.8 C22 51.8 40 51.5 54.5 49 C56 43 52 39.5 48 37"
            strokeWidth={15}
            strokeLinecap="round"
          />
          <path
            d="M50 39 C48 34.5 34 33.8 22 31"
            strokeWidth={11}
            strokeLinecap="round"
          />
          <path
            d="M22 31 C16 29 18.5 26.4 32 25.8"
            strokeWidth={7}
            strokeLinecap="round"
          />
          <path
            d="M32 25.8 C37 25.4 40.2 25.5 42 25.6"
            strokeWidth={2}
            strokeLinecap="round"
          />
        </g>
        {/* Sharp tip under valley between center + right peaks */}
        <path fill="#ea580c" d="M40.5 26.9 L42.3 25.5 L41.3 27.6 Z" />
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
