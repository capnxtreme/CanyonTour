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
