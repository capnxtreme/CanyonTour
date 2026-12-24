import React from 'react';
import LocationAutocomplete, { LocationSuggestion } from './LocationAutocomplete';
import type { LocationBias } from '../services/locationSearch';

interface RouteFormProps {
  start: string;
  end: string;
  isLoading: boolean;
  loadingStatus?: string | null;
  /** When start is already resolved, bias end-location search toward it. */
  endBiasPoint?: LocationBias | null;
  onStartChange: (value: string) => void;
  onEndChange: (value: string) => void;
  onStartSelect?: (suggestion: LocationSuggestion) => void;
  onEndSelect?: (suggestion: LocationSuggestion) => void;
  onSwap?: () => void;
  onSearch: () => void;
}

const RouteForm: React.FC<RouteFormProps> = ({
  start,
  end,
  isLoading,
  loadingStatus,
  endBiasPoint = null,
  onStartChange,
  onEndChange,
  onStartSelect,
  onEndSelect,
  onSwap,
  onSearch,
}) => (
  <div className="location-controls">
    <LocationAutocomplete
      id="start-location"
      label="Start"
      value={start}
      disabled={isLoading}
      onChange={onStartChange}
      onSelect={onStartSelect}
      placeholder="Starting place or address"
    />

    <div className="flex justify-center -my-1">
      <button
        type="button"
        onClick={onSwap}
        disabled={isLoading || (!start && !end)}
        className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-600 shadow-sm hover:bg-slate-50 hover:text-slate-900 disabled:opacity-40"
        aria-label="Swap start and end"
        title="Swap start and end"
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M4 3v8M4 3l-2 2M4 3l2 2M12 13V5M12 13l-2-2M12 13l2-2"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
    </div>

    <LocationAutocomplete
      id="end-location"
      label="End"
      value={end}
      disabled={isLoading}
      biasPoint={endBiasPoint}
      onChange={onEndChange}
      onSelect={onEndSelect}
      placeholder="Destination"
    />

    <button
      type="button"
      onClick={onSearch}
      className="w-full px-4 py-3 bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 transition-colors font-semibold shadow-sm disabled:opacity-50"
      disabled={!start || !end || isLoading}
    >
      {isLoading ? (loadingStatus || 'Finding routes…') : 'Find Scenic Routes'}
    </button>
  </div>
);

export default RouteForm;
