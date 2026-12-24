import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import LocationAutocomplete from './LocationAutocomplete';

beforeEach(() => {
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
});

describe('LocationAutocomplete', () => {
  test('fetches US-scoped Nominatim suggestions after debounce', async () => {
    const onChange = vi.fn();

    const { rerender } = render(
      <LocationAutocomplete id="start" label="Start" value="" onChange={onChange} />
    );

    // Controlled input: parent would update value from onChange.
    rerender(
      <LocationAutocomplete id="start" label="Start" value="Jamul" onChange={onChange} />
    );
    fireEvent.focus(screen.getByRole('combobox'));

    await waitFor(
      () => {
        expect(fetch).toHaveBeenCalled();
        expect(screen.getByRole('listbox')).toBeInTheDocument();
      },
      { timeout: 2000 }
    );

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
    fireEvent.focus(screen.getByRole('combobox'));

    await waitFor(() => {
      expect(screen.getByRole('listbox')).toBeInTheDocument();
    }, { timeout: 2000 });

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

    render(
      <LocationAutocomplete
        id="end"
        label="End"
        value="Wynola"
        biasPoint={bias}
        onChange={onChange}
      />
    );

    await waitFor(
      () => {
        expect(fetch).toHaveBeenCalled();
      },
      { timeout: 2000 }
    );

    const requestedUrl = (fetch as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(requestedUrl).toContain('countrycodes=us');
    expect(requestedUrl).toContain('viewbox=');
    expect(requestedUrl).toContain('bounded=0');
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

    render(
      <LocationAutocomplete
        id="start"
        label="Start"
        value="Hooley's"
        biasPoint={{ lat: 32.79, lon: -116.96 }}
        onChange={vi.fn()}
      />
    );
    fireEvent.focus(screen.getByRole('combobox'));

    await waitFor(
      () => {
        expect(screen.getByRole('listbox')).toBeInTheDocument();
      },
      { timeout: 2000 }
    );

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

    render(
      <LocationAutocomplete id="start" label="Start" value="Julian" onChange={vi.fn()} />
    );

    await waitFor(
      () => {
        expect(getCurrentPosition).toHaveBeenCalled();
        const urls = (fetch as ReturnType<typeof vi.fn>).mock.calls.map(
          (call) => call[0] as string
        );
        // Geolocation may resolve after the first keystroke search; a later
        // request should include the soft proximity viewbox.
        expect(urls.some((url) => url.includes('viewbox=') && url.includes('bounded=0'))).toBe(
          true
        );
      },
      { timeout: 2000 }
    );
  });

  test('does not reopen suggestions after the field has blurred', async () => {
    const { rerender } = render(
      <LocationAutocomplete id="start" label="Start" value="Jamul" onChange={vi.fn()} />
    );
    fireEvent.focus(screen.getByRole('combobox'));

    await waitFor(() => {
      expect(screen.getByRole('listbox')).toBeInTheDocument();
    }, { timeout: 2000 });

    fireEvent.blur(screen.getByRole('combobox'));

    await waitFor(() => {
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    }, { timeout: 500 });

    // A late search completion (or parent re-render) must not pop the list back open.
    rerender(
      <LocationAutocomplete id="start" label="Start" value="Jamul " onChange={vi.fn()} />
    );

    await waitFor(() => {
      expect(fetch).toHaveBeenCalled();
    }, { timeout: 2000 });

    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  test('does not show Searching again after the field is re-enabled with the same value', async () => {
    const { rerender } = render(
      <LocationAutocomplete id="start" label="Start" value="Jamul" onChange={vi.fn()} />
    );
    fireEvent.focus(screen.getByRole('combobox'));

    await waitFor(() => {
      expect(screen.getByRole('listbox')).toBeInTheDocument();
    }, { timeout: 2000 });

    const callsAfterFirstSearch = (fetch as ReturnType<typeof vi.fn>).mock.calls.length;

    rerender(
      <LocationAutocomplete id="start" label="Start" value="Jamul" disabled onChange={vi.fn()} />
    );
    rerender(
      <LocationAutocomplete id="start" label="Start" value="Jamul" onChange={vi.fn()} />
    );

    await new Promise((resolve) => setTimeout(resolve, 500));
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsAfterFirstSearch);
    expect(screen.queryByText('Searching…')).not.toBeInTheDocument();
  });

  test('selecting a suggestion calls onSelect with coords', async () => {
    const onChange = vi.fn();
    const onSelect = vi.fn();

    const { rerender } = render(
      <LocationAutocomplete
        id="start"
        label="Start"
        value="Jamul"
        onChange={onChange}
        onSelect={onSelect}
      />
    );

    // Re-render to ensure effect sees value (same as mount with value).
    rerender(
      <LocationAutocomplete
        id="start"
        label="Start"
        value="Jamul"
        onChange={onChange}
        onSelect={onSelect}
      />
    );
    fireEvent.focus(screen.getByRole('combobox'));

    await waitFor(
      () => {
        expect(screen.getByRole('listbox')).toBeInTheDocument();
      },
      { timeout: 2000 }
    );

    fireEvent.mouseDown(screen.getByText('Jamul, CA'));

    expect(onSelect).toHaveBeenCalledWith({
      label: 'Jamul, CA',
      lat: 32.717,
      lon: -116.876,
    });
    expect(onChange).toHaveBeenCalledWith('Jamul, CA');
  });
});
