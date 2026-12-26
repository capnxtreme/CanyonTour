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

/** Shared open mark paths (viewBox 0 0 64 56) — charcoal ridge + burnt-orange road. */
export const CANYONRUN_RIDGE_PATH =
  'M3 32 L14 18 L22 26 L30 4 L39 24 L47 12 L61 29 L47 20 L39 30.5 L30 13 L22 33 L14 26 Z';

export const CANYONRUN_ROAD_PATH =
  'M7 54 L39 54 C46 54 51.5 49.5 49.5 43.5 C47.5 37.5 32 37.5 21 34 C15.5 32.2 16.5 28.8 25.5 27.8 C33 27 40 27.2 42.5 27 C38.5 28.8 31.5 30 25.5 31.5 C19 33.2 22.5 36.2 30 38 C38.5 40 46.5 39.5 47.5 43.8 C48.3 47.2 42.5 50.5 36.5 50.8 L9.5 50.8 C7.8 50.8 7 52 7 54 Z';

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
        <path fill="#ea580c" d={CANYONRUN_ROAD_PATH} />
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
