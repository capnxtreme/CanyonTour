/** @vitest-environment jsdom */
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import RouteOptionsPanel from './RouteOptionsPanel';
import { RouteOption } from '../types';

const sampleOptions: RouteOption[] = [
  {
    name: 'via Lyons Valley Rd & CA-79',
    description: '57.1 mi of selected roads along Lyons Valley Rd, CA-79',
    distance: 91.9,
    duration: 96,
    waypoints: [
      {
        id: '1',
        location: 'Pin 1',
        description: 'Scenic pin',
        checked: true,
        type: 'waypoint',
        coordinates: { lat: 32.8, lon: -116.8 },
      },
    ],
    pathGeometry: [
      { lat: 32.7, lon: -116.9 },
      { lat: 32.8, lon: -116.8 },
      { lat: 32.9, lon: -116.7 },
    ],
  },
  {
    name: 'via Sunrise Highway',
    description: '62.0 mi of selected roads along Sunrise Highway',
    distance: 99.8,
    duration: 110,
    waypoints: [],
    pathGeometry: [
      { lat: 32.7, lon: -116.9 },
      { lat: 32.85, lon: -116.55 },
    ],
  },
];

describe('RouteOptionsPanel', () => {
  test('shows miles, duration, and singular waypoint copy', () => {
    render(
      <RouteOptionsPanel
        routeOptions={sampleOptions}
        selectedRouteIndex={0}
        isLoading={false}
        routeUrls={['https://maps.example/a', 'https://maps.example/b']}
        onSelectRoute={vi.fn()}
      />
    );

    expect(screen.getByText(/1 waypoint · 57\.1 mi · 1h 36m/)).toBeInTheDocument();
    expect(screen.getByText(/0 waypoints · 62\.0 mi · 1h 50m/)).toBeInTheDocument();
  });

  test('exposes Open / Copy / QR actions on each card', async () => {
    render(
      <RouteOptionsPanel
        routeOptions={sampleOptions}
        selectedRouteIndex={0}
        isLoading={false}
        routeUrls={['https://maps.example/a', 'https://maps.example/b']}
        onSelectRoute={vi.fn()}
      />
    );

    const openLinks = screen.getAllByRole('link', { name: 'Open in Google Maps' });
    expect(openLinks).toHaveLength(2);
    expect(openLinks[0]).toHaveAttribute('href', 'https://maps.example/a');

    // Prefer exact name so parent role="button" cards are not counted.
    expect(screen.getAllByRole('button', { name: 'Copy Link' })).toHaveLength(2);

    fireEvent.click(screen.getAllByRole('button', { name: 'QR Code' })[0]);
    expect(screen.getByText(/Scan to open this corridor/i)).toBeInTheDocument();
  });

  test('exposes Copy Debug and shows debug replay banner', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    render(
      <RouteOptionsPanel
        routeOptions={sampleOptions}
        selectedRouteIndex={0}
        isLoading={false}
        routeUrls={['https://maps.example/a', 'https://maps.example/b']}
        debugUrls={['https://example.com/#route=CT1.abc', 'https://example.com/#route=CT1.def']}
        debugReplayBanner={{ sha: 'abc1234' }}
        onSelectRoute={vi.fn()}
        onRecalculateLive={vi.fn()}
      />
    );

    expect(screen.getByText(/Viewing shared debug route \(build abc1234\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Recalculate live' })).toBeInTheDocument();

    const debugButtons = screen.getAllByRole('button', { name: 'Copy Debug' });
    expect(debugButtons).toHaveLength(2);
    fireEvent.click(debugButtons[0]);
    expect(writeText).toHaveBeenCalledWith('https://example.com/#route=CT1.abc');
  });

  test('renders a GPX button on every route card', () => {
    const downloadSpy = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(downloadSpy as any);
    Object.defineProperty(URL, 'createObjectURL', {
      value: vi.fn(() => 'blob:gpx'),
      configurable: true,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      value: vi.fn(),
      configurable: true,
    });

    render(
      <RouteOptionsPanel
        routeOptions={sampleOptions}
        selectedRouteIndex={0}
        isLoading={false}
        routeUrls={['https://maps.example/a', 'https://maps.example/b']}
        startName="Bird Rock"
        endName="Palomar"
        onSelectRoute={vi.fn()}
      />
    );

    const gpxButtons = screen.getAllByRole('button', { name: 'GPX' });
    expect(gpxButtons).toHaveLength(2);
    fireEvent.click(gpxButtons[0]);
    expect(downloadSpy).toHaveBeenCalled();
  });

  test('renders Leg 1 / Leg 2 handoff when googleMapsLegs is present', () => {
    const options: RouteOption[] = [
      {
        ...sampleOptions[0],
        googleMapsLegs: [
          {
            legIndex: 1,
            label: 'Leg 1',
            distanceKm: 80,
            distanceMiles: 49.7,
            midpointName: 'Couser Canyon Rd',
            midpoint: { lat: 33.2, lon: -117.1 },
            waypoints: [],
            avoidHighways: true,
            googleMapsUrl: 'https://maps.example/leg1',
          },
          {
            legIndex: 2,
            label: 'Leg 2',
            distanceKm: 90,
            distanceMiles: 55.9,
            midpointName: 'Couser Canyon Rd',
            midpoint: { lat: 33.2, lon: -117.1 },
            waypoints: [],
            avoidHighways: true,
            googleMapsUrl: 'https://maps.example/leg2',
          },
        ],
      },
    ];

    render(
      <RouteOptionsPanel
        routeOptions={options}
        selectedRouteIndex={0}
        isLoading={false}
        routeUrls={['https://maps.example/full']}
        onSelectRoute={vi.fn()}
      />
    );

    expect(
      screen.getByText(/Long route — split into 2 legs for exact Google Maps routing/)
    ).toBeInTheDocument();
    expect(screen.getByText(/midpoint: Couser Canyon Rd/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Leg 1/ })).toHaveAttribute(
      'href',
      'https://maps.example/leg1'
    );
    expect(screen.getByRole('link', { name: /Leg 2/ })).toHaveAttribute(
      'href',
      'https://maps.example/leg2'
    );
    expect(screen.getByRole('link', { name: /Full route \(single link\)/ })).toHaveAttribute(
      'href',
      'https://maps.example/full'
    );
    expect(screen.queryByRole('link', { name: 'Open in Google Maps' })).not.toBeInTheDocument();
  });

  test('stays clean when googleMapsLegs is absent', () => {
    render(
      <RouteOptionsPanel
        routeOptions={sampleOptions}
        selectedRouteIndex={0}
        isLoading={false}
        routeUrls={['https://maps.example/a', 'https://maps.example/b']}
        onSelectRoute={vi.fn()}
      />
    );

    expect(screen.queryByText(/split into 2 legs/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Leg 1/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Open in Google Maps' })).toHaveLength(2);
  });

  test('omits waypoint selector/remover while keeping Avoid road chips and Copy Debug', () => {
    const onAvoidRoad = vi.fn();
    const options: RouteOption[] = [
      {
        ...sampleOptions[0],
        prominentRoads: ['Lyons Valley Rd', 'CA-79'],
        waypoints: [
          {
            id: '1',
            location: 'Lyons Valley Rd',
            description: 'Scenic pin',
            checked: true,
            type: 'waypoint',
            pinReason: 'divergence',
            coordinates: { lat: 32.8, lon: -116.8 },
          },
          {
            id: '2',
            location: 'CA-79',
            description: 'Canyon lock',
            checked: true,
            type: 'waypoint',
            pinReason: 'canyon-lock',
            coordinates: { lat: 32.9, lon: -116.7 },
          },
        ],
      },
    ];

    render(
      <RouteOptionsPanel
        routeOptions={options}
        selectedRouteIndex={0}
        isLoading={false}
        routeUrls={['https://maps.example/a']}
        debugUrls={['https://example.com/#route=CT1.abc']}
        onSelectRoute={vi.fn()}
        onAvoidRoad={onAvoidRoad}
      />
    );

    expect(screen.queryByText(/Waypoints for/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Include waypoint/i)).not.toBeInTheDocument();

    expect(screen.getByText(/Tap to avoid/i)).toBeInTheDocument();
    expect(screen.getByTitle('Avoid Lyons Valley Rd')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy Debug' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open in Google Maps' })).toBeInTheDocument();
  });
});
