import React from 'react';
import LocationAutocomplete, { LocationSuggestion } from './LocationAutocomplete';
import type { LocationBias } from '../services/locationSearch';

export interface ViaStopInput {
  id: string;
  label: string;
}

interface RouteFormProps {
  start: string;
  end: string;
  isLoading: boolean;
  loadingStatus?: string | null;
  /** When start is already resolved, bias end-location search toward it. */
  endBiasPoint?: LocationBias | null;
  viaStops?: ViaStopInput[];
  showViaForm?: boolean;
  viaDraft?: string;
  onStartChange: (value: string) => void;
  onEndChange: (value: string) => void;
  onStartSelect?: (suggestion: LocationSuggestion) => void;
  onEndSelect?: (suggestion: LocationSuggestion) => void;
  onSwap?: () => void;
  onSearch: () => void;
  onToggleViaForm?: () => void;
  onViaDraftChange?: (value: string) => void;
  onViaSelect?: (suggestion: LocationSuggestion) => void;
  onRemoveVia?: (id: string) => void;
}

const RouteForm: React.FC<RouteFormProps> = ({
  start,
  end,
  isLoading,
  loadingStatus,
  endBiasPoint = null,
  viaStops = [],
  showViaForm = false,
  viaDraft = '',
  onStartChange,
  onEndChange,
  onStartSelect,
  onEndSelect,
  onSwap,
  onSearch,
  onToggleViaForm,
  onViaDraftChange,
  onViaSelect,
  onRemoveVia,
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

    {viaStops.length > 0 && (
      <ul className="via-stop-list" aria-label="Via stops">
        {viaStops.map((stop, index) => (
          <li key={stop.id} className="via-stop-chip">
            <span className="via-stop-label">
              Via {index + 1}: {stop.label.split(',')[0]}
            </span>
            <button
              type="button"
              className="via-stop-remove"
              onClick={() => onRemoveVia?.(stop.id)}
              disabled={isLoading}
              aria-label={`Remove via ${stop.label}`}
            >
              ×
            </button>
          </li>
        ))}
      </ul>
    )}

    {showViaForm ? (
      <div className="via-form">
        <LocationAutocomplete
          id="via-location"
          label="Add stop / via"
          value={viaDraft}
          disabled={isLoading}
          biasPoint={endBiasPoint}
          onChange={value => onViaDraftChange?.(value)}
          onSelect={onViaSelect}
          placeholder="Town, pass, or place to force through"
        />
        <button
          type="button"
          className="via-cancel"
          onClick={onToggleViaForm}
          disabled={isLoading}
        >
          Cancel
        </button>
      </div>
    ) : (
      <button
        type="button"
        className="via-add-toggle"
        onClick={onToggleViaForm}
        disabled={isLoading}
      >
        + Add stop / via
      </button>
    )}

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
