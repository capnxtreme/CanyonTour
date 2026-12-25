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
  },
  {
    name: 'via Sunrise Highway',
    description: '62.0 mi of selected roads along Sunrise Highway',
    distance: 99.8,
    duration: 110,
    waypoints: [],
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
