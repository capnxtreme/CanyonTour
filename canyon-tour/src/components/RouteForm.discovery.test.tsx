/** @vitest-environment jsdom */
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import RouteForm from './RouteForm';

vi.mock('../services/locationSearch', () => ({
  searchLocations: vi.fn(async () => []),
}));

describe('RouteForm meetup-only discovery controls', () => {
  test('blank destination activates discovery pills, finish toggle, and Find Canyon Drives', () => {
    const onDriveLengthChange = vi.fn();
    const onFinishModeChange = vi.fn();
    const onSearch = vi.fn();

    render(
      <RouteForm
        start="Hooleys, Rancho San Diego"
        end=""
        isLoading={false}
        driveLength="2hrs"
        finishMode="breakfast"
        onStartChange={vi.fn()}
        onEndChange={vi.fn()}
        onSearch={onSearch}
        onDriveLengthChange={onDriveLengthChange}
        onFinishModeChange={onFinishModeChange}
      />
    );

    expect(
      screen.getByPlaceholderText(/Destination \(optional — leave blank to discover drives\)/i)
    ).toBeInTheDocument();

    expect(screen.getByRole('radio', { name: '~1 hr' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '~2 hrs' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: '3+ hrs' })).toBeInTheDocument();

    expect(screen.getByRole('radio', { name: 'Breakfast / Coffee' })).toHaveAttribute(
      'aria-checked',
      'true'
    );
    expect(screen.getByRole('radio', { name: 'Scenic loop' })).toHaveAttribute(
      'aria-checked',
      'false'
    );

    fireEvent.click(screen.getByRole('radio', { name: '~1 hr' }));
    expect(onDriveLengthChange).toHaveBeenCalledWith('1hr');

    fireEvent.click(screen.getByRole('radio', { name: 'Scenic loop' }));
    expect(onFinishModeChange).toHaveBeenCalledWith('scenic_loop');

    const searchBtn = screen.getByRole('button', { name: 'Find Canyon Drives' });
    expect(searchBtn).not.toBeDisabled();
    fireEvent.click(searchBtn);
    expect(onSearch).toHaveBeenCalled();
  });

  test('filled destination hides discovery bar and uses Generate Scenic Routes', () => {
    render(
      <RouteForm
        start="Hooleys, Rancho San Diego"
        end="Farmhouse 78, Santa Ysabel, CA"
        isLoading={false}
        onStartChange={vi.fn()}
        onEndChange={vi.fn()}
        onSearch={vi.fn()}
      />
    );

    expect(screen.queryByRole('radio', { name: '~2 hrs' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Generate Scenic Routes' })).not.toBeDisabled();
  });

  test('empty start disables search even in discovery mode', () => {
    render(
      <RouteForm
        start=""
        end=""
        isLoading={false}
        onStartChange={vi.fn()}
        onEndChange={vi.fn()}
        onSearch={vi.fn()}
      />
    );

    expect(screen.queryByRole('radio', { name: '~2 hrs' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Generate Scenic Routes' })).toBeDisabled();
  });
});
