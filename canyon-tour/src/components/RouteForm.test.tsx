/** @vitest-environment jsdom */
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import RouteForm from './RouteForm';

vi.mock('../services/locationSearch', () => ({
  searchLocations: vi.fn(async () => []),
}));

describe('RouteForm via stops', () => {
  test('toggles Add stop / via and lists removable via chips', () => {
    const onToggleViaForm = vi.fn();
    const onRemoveVia = vi.fn();

    const { rerender } = render(
      <RouteForm
        start="Hooleys, El Cajon, CA"
        end="Farmhouse 78, Santa Ysabel, CA"
        isLoading={false}
        showViaForm={false}
        viaStops={[]}
        onStartChange={vi.fn()}
        onEndChange={vi.fn()}
        onSearch={vi.fn()}
        onToggleViaForm={onToggleViaForm}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: '+ Add stop / via' }));
    expect(onToggleViaForm).toHaveBeenCalled();

    rerender(
      <RouteForm
        start="Hooleys, El Cajon, CA"
        end="Farmhouse 78, Santa Ysabel, CA"
        isLoading={false}
        showViaForm={false}
        viaStops={[{ id: 'v1', label: 'Descanso, CA' }]}
        onStartChange={vi.fn()}
        onEndChange={vi.fn()}
        onSearch={vi.fn()}
        onToggleViaForm={onToggleViaForm}
        onRemoveVia={onRemoveVia}
      />
    );

    expect(screen.getByText(/Via 1: Descanso/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Remove via Descanso/i }));
    expect(onRemoveVia).toHaveBeenCalledWith('v1');
  });
});
