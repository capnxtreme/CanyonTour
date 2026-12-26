import React from 'react';
import LocationAutocomplete, { LocationSuggestion } from './LocationAutocomplete';
import type { LocationBias } from '../services/locationSearch';
import type { DriveLengthPreset, DiscoveryFinishMode } from '../utils/routing/driveDiscovery';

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
  /** Meetup-only discovery: drive length pill (shown when Destination is blank). */
  driveLength?: DriveLengthPreset;
  /** Meetup-only discovery: breakfast vs scenic loop. */
  finishMode?: DiscoveryFinishMode;
  onStartChange: (value: string) => void;
  onEndChange: (value: string) => void;
  onStartSelect?: (suggestion: LocationSuggestion) => void;
  onEndSelect?: (suggestion: LocationSuggestion) => void;
  /** One-tap clear for Start (also clears startCoords in App). */
  onStartClear?: () => void;
  /** One-tap clear for Destination — reveals meetup discovery pills immediately. */
  onEndClear?: () => void;
  onSwap?: () => void;
  onSearch: () => void;
  onToggleViaForm?: () => void;
  onViaDraftChange?: (value: string) => void;
  onViaSelect?: (suggestion: LocationSuggestion) => void;
  onRemoveVia?: (id: string) => void;
  onDriveLengthChange?: (preset: DriveLengthPreset) => void;
  onFinishModeChange?: (mode: DiscoveryFinishMode) => void;
}

const DRIVE_LENGTH_PILLS: Array<{ id: DriveLengthPreset; label: string }> = [
  { id: '1hr', label: '~1 hr' },
  { id: '2hrs', label: '~2 hrs' },
  { id: '3plus', label: '3+ hrs' },
];

const RouteForm: React.FC<RouteFormProps> = ({
  start,
  end,
  isLoading,
  loadingStatus,
  endBiasPoint = null,
  viaStops = [],
  showViaForm = false,
  viaDraft = '',
  driveLength = '2hrs',
  finishMode = 'breakfast',
  onStartChange,
  onEndChange,
  onStartSelect,
  onEndSelect,
  onStartClear,
  onEndClear,
  onSwap,
  onSearch,
  onToggleViaForm,
  onViaDraftChange,
  onViaSelect,
  onRemoveVia,
  onDriveLengthChange,
  onFinishModeChange,
}) => {
  const discoveryMode = Boolean(start.trim()) && !end.trim();
  const canSearch = Boolean(start.trim()) && (discoveryMode || Boolean(end.trim()));
  const searchLabel = discoveryMode ? 'Find Canyon Drives' : 'Generate Scenic Routes';

  return (
    <div className="location-controls">
      <LocationAutocomplete
        id="start-location"
        label="Start"
        value={start}
        disabled={isLoading}
        onChange={onStartChange}
        onSelect={onStartSelect}
        onClear={onStartClear}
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
        onClear={onEndClear}
        placeholder="Destination (optional — leave blank to discover drives)"
      />

      {discoveryMode && (
        <div className="discovery-bar" role="group" aria-label="Drive discovery options">
          <div className="discovery-pills" role="radiogroup" aria-label="Drive length">
            {DRIVE_LENGTH_PILLS.map(pill => {
              const selected = driveLength === pill.id;
              return (
                <button
                  key={pill.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={`discovery-pill${selected ? ' selected' : ''}`}
                  onClick={() => onDriveLengthChange?.(pill.id)}
                  disabled={isLoading}
                >
                  {pill.label}
                </button>
              );
            })}
          </div>
          <div
            className="discovery-finish-toggle"
            role="radiogroup"
            aria-label="Finish style"
          >
            <button
              type="button"
              role="radio"
              aria-checked={finishMode === 'breakfast'}
              className={`discovery-finish-option${finishMode === 'breakfast' ? ' selected' : ''}`}
              onClick={() => onFinishModeChange?.('breakfast')}
              disabled={isLoading}
            >
              Breakfast / Coffee
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={finishMode === 'scenic_loop'}
              className={`discovery-finish-option${finishMode === 'scenic_loop' ? ' selected' : ''}`}
              onClick={() => onFinishModeChange?.('scenic_loop')}
              disabled={isLoading}
            >
              Scenic loop
            </button>
          </div>
        </div>
      )}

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
          disabled={isLoading || discoveryMode}
          title={
            discoveryMode
              ? 'Add a destination to use via stops'
              : undefined
          }
        >
          + Add stop / via
        </button>
      )}

      <button
        type="button"
        onClick={onSearch}
        className="w-full px-4 py-3 bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 transition-colors font-semibold shadow-sm disabled:opacity-50"
        disabled={!canSearch || isLoading}
      >
        {isLoading ? loadingStatus || 'Finding routes…' : searchLabel}
      </button>
    </div>
  );
};

export default RouteForm;
