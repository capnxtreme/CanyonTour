/** @vitest-environment jsdom */
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import RouteOptionsPanel from './RouteOptionsPanel';
import { RouteOption } from '../types';

const discoveryOptions: RouteOption[] = [
  {
    name: 'via Lyons Valley Rd',
    destinationBadge: '☕ Farmhouse 78 · Santa Ysabel',
    destinationName: 'Farmhouse 78, Santa Ysabel, CA',
    finishKind: 'breakfast',
    description: 'Scenic canyon drive',
    distance: 90,
    duration: 110,
    totalTwistiness: 2.4,
    waypoints: [],
    pathGeometry: [
      { lat: 32.7, lon: -116.9 },
      { lat: 33.1, lon: -116.6 },
    ],
  },
  {
    name: 'via Sunrise Highway',
    destinationBadge: '☕ Julian Pie Company · Julian',
    destinationName: 'Julian Pie Company, Julian, CA',
    finishKind: 'breakfast',
    distance: 95,
    duration: 120,
    totalTwistiness: 2.1,
    waypoints: [],
    pathGeometry: [
      { lat: 32.7, lon: -116.9 },
      { lat: 33.07, lon: -116.6 },
    ],
  },
  {
    name: 'via CA-79',
    destinationBadge: '🏔 Overlook · Descanso',
    destinationName: 'Scenic overlook near Descanso',
    finishKind: 'overlook',
    distance: 80,
    duration: 100,
    totalTwistiness: 2.0,
    waypoints: [],
    pathGeometry: [
      { lat: 32.7, lon: -116.9 },
      { lat: 32.85, lon: -116.6 },
    ],
  },
];

describe('RouteOptionsPanel discovery display', () => {
  test('shows destination badges, twistiness, and Show 3 more', () => {
    const onShowMoreDiscovery = vi.fn();

    render(
      <RouteOptionsPanel
        routeOptions={discoveryOptions}
        selectedRouteIndex={0}
        isLoading={false}
        routeUrls={['https://maps.example/a', 'https://maps.example/b', 'https://maps.example/c']}
        discoveryRemaining={3}
        onSelectRoute={vi.fn()}
        onShowMoreDiscovery={onShowMoreDiscovery}
      />
    );

    expect(screen.getByText('☕ Farmhouse 78 · Santa Ysabel')).toBeInTheDocument();
    expect(screen.getByText('☕ Julian Pie Company · Julian')).toBeInTheDocument();
    expect(screen.getByText(/twist 2\.4/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show 3 more' }));
    expect(onShowMoreDiscovery).toHaveBeenCalled();
  });

  test('hides Show 3 more when no remaining discovery options', () => {
    render(
      <RouteOptionsPanel
        routeOptions={discoveryOptions}
        selectedRouteIndex={0}
        isLoading={false}
        routeUrls={['https://maps.example/a', 'https://maps.example/b', 'https://maps.example/c']}
        discoveryRemaining={0}
        onSelectRoute={vi.fn()}
      />
    );

    expect(screen.queryByRole('button', { name: 'Show 3 more' })).not.toBeInTheDocument();
  });
});
