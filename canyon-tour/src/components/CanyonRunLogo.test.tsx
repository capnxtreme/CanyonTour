import React from 'react';
import { render, screen } from '@testing-library/react';
import CanyonRunLogo from './CanyonRunLogo';

test('renders CanyonRun wordmark and optional tagline', () => {
  render(<CanyonRunLogo />);
  expect(screen.getByText('CanyonRun')).toBeInTheDocument();
  expect(screen.getByText('Twisty Drive Planner')).toBeInTheDocument();
});

test('can hide the tagline for compact lockups', () => {
  render(<CanyonRunLogo showTagline={false} />);
  expect(screen.getByText('CanyonRun')).toBeInTheDocument();
  expect(screen.queryByText('Twisty Drive Planner')).not.toBeInTheDocument();
});

test('uses an open two-shape mark without a dark badge tile', () => {
  const { container } = render(<CanyonRunLogo />);
  const svg = container.querySelector('svg.canyonrun-badge');
  expect(svg).toBeTruthy();
  expect(svg?.getAttribute('viewBox')).toBe('0 0 64 56');
  expect(container.querySelector('svg.canyonrun-badge rect')).toBeNull();
  expect(container.querySelectorAll('svg.canyonrun-badge path')).toHaveLength(2);
});
