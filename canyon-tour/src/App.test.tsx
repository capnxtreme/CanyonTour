/** @vitest-environment jsdom */
import React from 'react';
import { render, screen } from '@testing-library/react';
import App from './App';

test('renders CanyonRun app', () => {
  render(<App />);
  const titleElement = screen.getByText(/CanyonRun/i);
  expect(titleElement).toBeInTheDocument();
});
