import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import RoadOverridesBar from './RoadOverridesBar';
import RouteOptionsPanel from './RouteOptionsPanel';
import { RouteOption } from '../types';

describe('road override UI', () => {
  test('shows avoiding chips and clear-all', () => {
    const onRemove = vi.fn();
    const onClear = vi.fn();
    render(
      <RoadOverridesBar
        avoidRoads={['Old Highway 80', 'Sunrise Highway']}
        onRemove={onRemove}
        onClear={onClear}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /Old Highway 80/i }));
    expect(onRemove).toHaveBeenCalledWith('Old Highway 80');

    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(onClear).toHaveBeenCalled();
  });

  test('selected route card exposes avoid-road chips', () => {
    const onAvoidRoad = vi.fn();
    const options: RouteOption[] = [
      {
        name: 'via Lyons Valley Rd',
        description: 'Scenic',
        distance: 90,
        duration: 100,
        prominentRoads: ['Lyons Valley Rd', 'Old Highway 80', 'Sunrise Highway'],
        waypoints: [],
      },
    ];

    render(
      <RouteOptionsPanel
        routeOptions={options}
        selectedRouteIndex={0}
        isLoading={false}
        routeUrls={['https://maps.example/a']}
        avoidRoads={[]}
        onSelectRoute={vi.fn()}
        onToggleWaypoint={vi.fn()}
        onAvoidRoad={onAvoidRoad}
      />
    );

    expect(screen.getByText(/Tap to avoid/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Old Highway 80/i }));
    expect(onAvoidRoad).toHaveBeenCalledWith('Old Highway 80');
  });
});
