/** @vitest-environment jsdom */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import App from './App';
import {
  buildDebugShareUrl,
  encodePolyline,
  type RouteDebugPayloadV1,
} from './utils/routeDebugEncoding';

vi.mock('./services/osm', () => ({
  fetchOsmRoadData: vi.fn(() => {
    throw new Error('Overpass must not be called during debug replay');
  }),
  fetchOsmRoadDataAround: vi.fn(() => {
    throw new Error('Overpass must not be called during debug replay');
  }),
}));

vi.mock('./utils/routingUtils', () => ({
  runScenicRouting: vi.fn(() => {
    throw new Error('Live routing must not run during debug replay');
  }),
  runDriveDiscovery: vi.fn(() => {
    throw new Error('Discovery must not run during debug replay');
  }),
  DRIVE_LENGTH_SPECS: {
    '1hr': { searchRadiusKm: 45 },
    '2hrs': { searchRadiusKm: 75 },
    '3plus': { searchRadiusKm: 100 },
  },
  DISCOVERY_PAGE_SIZE: 3,
  revealNextDiscoveryBatch: (all: unknown[], visible: number, page = 3) => ({
    visible: all.slice(0, Math.min(all.length, visible + page)),
    remaining: Math.max(0, all.length - Math.min(all.length, visible + page)),
  }),
}));

function samplePayload(): RouteDebugPayloadV1 {
  return {
    v: 1,
    sha: 'testhash',
    o: { n: 'Start Place', lat: 32.74, lng: -116.94 },
    d: { n: 'End Place', lat: 33.1, lng: -116.65 },
    opt: {
      i: 0,
      t: 'via Lyons Valley Rd',
      km: 91.9,
      mi: 57.1,
      tw: 3.2,
      fw: 0,
      ah: true,
    },
    poly: encodePolyline([
      { lat: 32.74, lng: -116.94 },
      { lat: 32.8, lng: -116.8 },
      { lat: 33.1, lng: -116.65 },
    ]),
    pins: [
      { lat: 32.8, lng: -116.8, r: 'divergence', rd: 'Lyons Valley Rd' },
    ],
    rds: ['Lyons Valley Rd'],
    gm: { ah: true, at: true },
  };
}

describe('App debug hash replay', () => {
  afterEach(() => {
    window.location.hash = '';
  });

  test('replays #route=CT1.... without Overpass and shows banner', async () => {
    const url = buildDebugShareUrl(samplePayload(), 'http://localhost/');
    window.location.hash = url.split('#')[1]!;

    render(<App />);

    await waitFor(() => {
      expect(
        screen.getByText(/Viewing shared debug route \(build testhash\)/)
      ).toBeInTheDocument();
    });

    expect(screen.getByText(/Start Place → End Place/)).toBeInTheDocument();
    expect(screen.getAllByText('via Lyons Valley Rd').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('button', { name: 'Copy Debug' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Recalculate live' })).toBeInTheDocument();
    // Numbered pin tooltip content is applied on the Leaflet marker title.
    expect(document.querySelector('[title="#1 · divergence · Lyons Valley Rd"]')).toBeTruthy();
  });

  test('shows a non-crashing notice for malformed #route= hashes', async () => {
    window.location.hash = 'route=CT1.not-valid!!!';

    render(<App />);

    await waitFor(() => {
      expect(
        screen.getByText(/Could not read this shared debug route/i)
      ).toBeInTheDocument();
    });

    expect(screen.getByText(/CanyonRun/i)).toBeInTheDocument();
  });
});
