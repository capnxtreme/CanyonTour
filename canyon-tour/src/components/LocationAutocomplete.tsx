import React, { useEffect, useId, useRef, useState } from 'react';
import {
  LocationBias,
  LocationSuggestion,
  searchLocations,
} from '../services/locationSearch';

export type { LocationSuggestion };

interface LocationAutocompleteProps {
  id: string;
  label: string;
  value: string;
  placeholder?: string;
  disabled?: boolean;
  /** Prefer results near this point (e.g. already-chosen start for the end field). */
  biasPoint?: LocationBias | null;
  onChange: (value: string) => void;
  onSelect?: (suggestion: LocationSuggestion) => void;
  /** Optional one-tap clear (×). Defaults to clearing via onChange(''). */
  onClear?: () => void;
}

/**
 * Debounced US-biased place search (Nominatim + Photon) for start/end.
 * Works without a Google API key. Soft-biases toward browser geolocation
 * or an explicit biasPoint when available.
 */
const LocationAutocomplete: React.FC<LocationAutocompleteProps> = ({
  id,
  label,
  value,
  placeholder,
  disabled,
  biasPoint = null,
  onChange,
  onSelect,
  onClear,
}) => {
  const listId = useId();
  const [suggestions, setSuggestions] = useState<LocationSuggestion[]>([]);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [isSearching, setIsSearching] = useState(false);
  const [geoBias, setGeoBias] = useState<LocationBias | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const blurTimeoutRef = useRef<number | null>(null);
  const debounceTimerRef = useRef<number | null>(null);
  /**
   * Last label chosen from the dropdown; skips search while value matches.
   * Seed with the current value so remounts (e.g. expanding a collapsed
   * Start/End summary chip) do not re-open the suggestion list.
   */
  const lastSelectedValueRef = useRef<string | null>(value.trim() ? value : null);

  // Non-blocking geolocation for proximity bias; ignore denial / unavailability.
  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) return;
    let cancelled = false;
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (!cancelled) {
          setGeoBias({ lat: pos.coords.latitude, lon: pos.coords.longitude });
        }
      },
      () => {
        /* permission denied or unavailable — search still works US-wide */
      },
      { enableHighAccuracy: false, maximumAge: 600_000, timeout: 8_000 }
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const effectiveBias = biasPoint ?? geoBias;

  useEffect(() => {
    const query = value.trim();

    // Keep the dropdown closed after a selection until the user edits the text.
    if (lastSelectedValueRef.current !== null && query === lastSelectedValueRef.current) {
      return;
    }
    if (lastSelectedValueRef.current !== null && query !== lastSelectedValueRef.current) {
      lastSelectedValueRef.current = null;
    }

    if (debounceTimerRef.current != null) {
      window.clearTimeout(debounceTimerRef.current);
    }

    const timer = window.setTimeout(async () => {
      debounceTimerRef.current = null;
      if (query.length < 3 || disabled) {
        setSuggestions([]);
        setOpen(false);
        return;
      }

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setIsSearching(true);

      try {
        const unique = await searchLocations(query, {
          bias: effectiveBias,
          limit: 5,
          signal: controller.signal,
        });
        // Selection may have landed while this request was in flight.
        if (lastSelectedValueRef.current !== null) {
          return;
        }
        setSuggestions(unique);
        setOpen(unique.length > 0);
        setActiveIndex(-1);
      } catch (error: unknown) {
        if (!(error instanceof DOMException && error.name === 'AbortError')) {
          setSuggestions([]);
        }
      } finally {
        setIsSearching(false);
      }
    }, 350);
    debounceTimerRef.current = timer;

    return () => {
      window.clearTimeout(timer);
      if (debounceTimerRef.current === timer) {
        debounceTimerRef.current = null;
      }
      abortRef.current?.abort();
    };
  }, [value, disabled, effectiveBias]);

  const choose = (suggestion: LocationSuggestion) => {
    lastSelectedValueRef.current = suggestion.label;
    if (debounceTimerRef.current != null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    abortRef.current?.abort();
    abortRef.current = null;
    setIsSearching(false);
    onChange(suggestion.label);
    onSelect?.(suggestion);
    setSuggestions([]);
    setOpen(false);
    setActiveIndex(-1);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!open || suggestions.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex(i => (i + 1) % suggestions.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex(i => (i <= 0 ? suggestions.length - 1 : i - 1));
    } else if (e.key === 'Enter' && activeIndex >= 0) {
      e.preventDefault();
      choose(suggestions[activeIndex]);
    } else if (e.key === 'Escape') {
      setOpen(false);
    }
  };

  const handleClear = () => {
    lastSelectedValueRef.current = null;
    if (debounceTimerRef.current != null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    abortRef.current?.abort();
    abortRef.current = null;
    setIsSearching(false);
    setSuggestions([]);
    setOpen(false);
    setActiveIndex(-1);
    if (onClear) {
      onClear();
    } else {
      onChange('');
    }
  };

  const showClear = Boolean(value) && !disabled;

  return (
    <div className="location-input-group">
      <label htmlFor={id}>{label}</label>
      {/* relative wrapper owns only the input + dropdown so the list anchors under the field */}
      <div className="relative">
        <input
          id={id}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={activeIndex >= 0 ? `${listId}-opt-${activeIndex}` : undefined}
          value={value}
          disabled={disabled}
          autoComplete="off"
          onChange={(e) => onChange(e.target.value)}
          onFocus={() => {
            if (suggestions.length > 0) setOpen(true);
          }}
          onBlur={() => {
            // Delay so a mousedown on a suggestion still registers.
            blurTimeoutRef.current = window.setTimeout(() => setOpen(false), 150);
          }}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          className={showClear || isSearching ? 'location-input-with-trailing' : undefined}
        />
        {showClear && !isSearching && (
          <button
            type="button"
            className="location-clear-btn"
            aria-label={`Clear ${label}`}
            title={`Clear ${label}`}
            onMouseDown={e => {
              // Prevent input blur before click registers.
              e.preventDefault();
            }}
            onClick={handleClear}
          >
            ×
          </button>
        )}
        {isSearching && (
          <div className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-gray-400">
            Searching…
          </div>
        )}
        {open && suggestions.length > 0 && (
          <ul
            id={listId}
            role="listbox"
            data-testid={`${id}-suggestions`}
            className="absolute z-20 left-0 right-0 top-full mt-1 max-h-56 overflow-y-auto bg-white border border-gray-200 rounded-md shadow-lg"
          >
            {suggestions.map((suggestion, index) => (
              <li
                key={`${suggestion.lat},${suggestion.lon},${index}`}
                id={`${listId}-opt-${index}`}
                role="option"
                aria-selected={index === activeIndex}
                className={`px-3 py-2 text-sm cursor-pointer ${
                  index === activeIndex ? 'bg-blue-50 text-blue-900' : 'text-gray-800 hover:bg-gray-50'
                }`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  if (blurTimeoutRef.current) window.clearTimeout(blurTimeoutRef.current);
                  choose(suggestion);
                }}
                onMouseEnter={() => setActiveIndex(index)}
              >
                {suggestion.label}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
};

export default LocationAutocomplete;
