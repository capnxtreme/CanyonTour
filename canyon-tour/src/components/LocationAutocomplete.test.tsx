/** @vitest-environment jsdom */
import React from 'react';
import { act, render, screen, fireEvent } from '@testing-library/react';
import LocationAutocomplete from './LocationAutocomplete';

/** Debounce in LocationAutocomplete is 350ms — advance past it under fake timers. */
const DEBOUNCE_MS = 400;

async function flushDebounce(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [
        {
          display_name: 'Jamul, San Diego County, California, USA',
          lat: '32.717',
          lon: '-116.876',
        },
        {
          display_name: 'Jamul Indian Village, California, USA',
          lat: '32.700',
          lon: '-116.850',
        },
      ],
    })
  );
  vi.stubGlobal('navigator', {
    ...navigator,
    geolocation: undefined,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('LocationAutocomplete', () => {
  test('shows a clear × button that empties the field', () => {
    const onChange = vi.fn();
    const onClear = vi.fn();

    render(
      <LocationAutocomplete
        id="end"
        label="End"
        value="Farmhouse 78, Santa Ysabel, CA"
        onChange={onChange}
        onClear={onClear}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Clear End' }));
    expect(onClear).toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  test('fetches US-scoped Nominatim suggestions after debounce', async () => {
    const onChange = vi.fn();

    const { rerender } = render(
      <LocationAutocomplete id="start" label="Start" value="" onChange={onChange} />
    );

    // Controlled input: parent would update value from onChange.
    rerender(
      <LocationAutocomplete id="start" label="Start" value="Jamul" onChange={onChange} />
    );
    await flushDebounce();

    expect(fetch).toHaveBeenCalled();
    expect(screen.getByRole('listbox')).toBeInTheDocument();

    const requestedUrl = (fetch as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(requestedUrl).toContain('nominatim.openstreetmap.org');
    expect(requestedUrl).toContain('countrycodes=us');

    expect(screen.getByText('Jamul, CA')).toBeInTheDocument();
    expect(screen.getByText(/Jamul Indian Village/)).toBeInTheDocument();
  });

  test('anchors the suggestions list under the input, not the label', async () => {
    const { rerender, container } = render(
      <LocationAutocomplete id="start" label="Start" value="" onChange={vi.fn()} />
    );
    rerender(
      <LocationAutocomplete id="start" label="Start" value="Jamul" onChange={vi.fn()} />
    );
    await flushDebounce();

    const listbox = screen.getByRole('listbox');
    const input = screen.getByRole('combobox');
    // Dropdown and input share a relative wrapper; label is outside that wrapper.
    expect(listbox.parentElement).toBe(input.parentElement);
    expect(listbox.parentElement?.className).toMatch(/\brelative\b/);
    expect(container.querySelector('.location-input-group')?.className).not.toMatch(/\brelative\b/);
  });

  test('passes soft viewbox bias when biasPoint is provided', async () => {
    const onChange = vi.fn();
    const bias = { lat: 32.79, lon: -116.96 };

    const { rerender } = render(
      <LocationAutocomplete
        id="end"
        label="End"
        value=""
        biasPoint={bias}
        onChange={onChange}
      />
    );
    // Typing (empty → text) triggers search; pre-filled remounts stay closed.
    rerender(
      <LocationAutocomplete
        id="end"
        label="End"
        value="Wynola"
        biasPoint={bias}
        onChange={onChange}
      />
    );
    await flushDebounce();

    expect(fetch).toHaveBeenCalled();
    const requestedUrl = (fetch as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(requestedUrl).toContain('countrycodes=us');
    expect(requestedUrl).toContain('viewbox=');
    expect(requestedUrl).toContain('bounded=0');
  });

  test('does not reopen suggestions when remounted with an existing value', async () => {
    const { unmount } = render(
      <LocationAutocomplete
        id="start"
        label="Start"
        value="Hooleys, El Cajon, CA"
        onChange={vi.fn()}
      />
    );

    await flushDebounce();
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    unmount();

    render(
      <LocationAutocomplete
        id="start"
        label="Start"
        value="Hooleys, El Cajon, CA"
        onChange={vi.fn()}
      />
    );
    await flushDebounce();
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  test('falls back to Photon US results when Nominatim returns nothing', async () => {
    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [],
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          features: [
            {
              geometry: { coordinates: [-116.9355, 32.7435], type: 'Point' },
              properties: {
                name: "Hooley's Public House",
                city: 'El Cajon',
                state: 'California',
                country: 'United States',
                countrycode: 'US',
              },
            },
          ],
        }),
      });

    const { rerender } = render(
      <LocationAutocomplete
        id="start"
        label="Start"
        value=""
        biasPoint={{ lat: 32.79, lon: -116.96 }}
        onChange={vi.fn()}
      />
    );
    rerender(
      <LocationAutocomplete
        id="start"
        label="Start"
        value="Hooley's"
        biasPoint={{ lat: 32.79, lon: -116.96 }}
        onChange={vi.fn()}
      />
    );
    await flushDebounce();

    expect(screen.getByRole('listbox')).toBeInTheDocument();
    expect(screen.getByText(/Hooley's Public House/)).toBeInTheDocument();
    const photonUrl = (fetch as ReturnType<typeof vi.fn>).mock.calls[1][0] as string;
    expect(photonUrl).toContain('photon.komoot.io');
    expect(photonUrl).toContain('lat=32.79');
    expect(photonUrl).toContain('lon=-116.96');
  });

  test('uses browser geolocation as bias when biasPoint is absent', async () => {
    const getCurrentPosition = vi.fn((success: PositionCallback) => {
      success({
        coords: {
          latitude: 32.7157,
          longitude: -117.1611,
          accuracy: 100,
          altitude: null,
          altitudeAccuracy: null,
          heading: null,
          speed: null,
          toJSON() {
            return this;
          },
        },
        timestamp: Date.now(),
        toJSON() {
          return this;
        },
      } as GeolocationPosition);
    });

    vi.stubGlobal('navigator', {
      ...navigator,
      geolocation: { getCurrentPosition, watchPosition: vi.fn(), clearWatch: vi.fn() },
    });

    const { rerender } = render(
      <LocationAutocomplete id="start" label="Start" value="" onChange={vi.fn()} />
    );
    // Let the geolocation effect run, then type.
    await act(async () => {
      await Promise.resolve();
    });
    rerender(
      <LocationAutocomplete id="start" label="Start" value="Julian" onChange={vi.fn()} />
    );
    await flushDebounce();

    expect(getCurrentPosition).toHaveBeenCalled();
    const urls = (fetch as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => call[0] as string
    );
    // Geolocation may resolve after the first keystroke search; a later
    // request should include the soft proximity viewbox.
    expect(urls.some((url) => url.includes('viewbox=') && url.includes('bounded=0'))).toBe(
      true
    );
  });

  test('selecting a suggestion calls onSelect with coords', async () => {
    const onChange = vi.fn();
    const onSelect = vi.fn();

    const { rerender } = render(
      <LocationAutocomplete
        id="start"
        label="Start"
        value=""
        onChange={onChange}
        onSelect={onSelect}
      />
    );

    rerender(
      <LocationAutocomplete
        id="start"
        label="Start"
        value="Jamul"
        onChange={onChange}
        onSelect={onSelect}
      />
    );
    await flushDebounce();

    fireEvent.mouseDown(screen.getByText('Jamul, CA'));

    expect(onSelect).toHaveBeenCalledWith({
      label: 'Jamul, CA',
      lat: 32.717,
      lon: -116.876,
    });
    expect(onChange).toHaveBeenCalledWith('Jamul, CA');
  });

  test('selecting a suggestion closes the dropdown and does not reopen on value update', async () => {
    const selectedLabel = 'Jamul, CA';
    const onChange = vi.fn();

    const { rerender } = render(
      <LocationAutocomplete
        id="start"
        label="Start"
        value=""
        onChange={onChange}
      />
    );
    rerender(
      <LocationAutocomplete
        id="start"
        label="Start"
        value="Jamul"
        onChange={onChange}
      />
    );
    await flushDebounce();

    const fetchCallsBeforeSelect = (fetch as ReturnType<typeof vi.fn>).mock.calls.length;
    fireEvent.mouseDown(screen.getByText(selectedLabel));

    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(onChange).toHaveBeenCalledWith(selectedLabel);

    // Parent updates value to the selected label (controlled input) — must not re-search.
    rerender(
      <LocationAutocomplete
        id="start"
        label="Start"
        value={selectedLabel}
        onChange={onChange}
      />
    );

    // StrictMode-style remount/re-effect with the same selected value.
    rerender(
      <LocationAutocomplete
        id="start"
        label="Start"
        value={selectedLabel}
        onChange={onChange}
      />
    );

    await flushDebounce();

    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(fetchCallsBeforeSelect);
  });
});
