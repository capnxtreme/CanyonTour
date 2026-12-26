/// <reference types="vitest/config" />
import { execSync } from 'node:child_process';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

function resolveGitSha(): string {
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim() || 'dev';
  } catch {
    return 'dev';
  }
}

const appGitSha = process.env.VITE_GIT_SHA || resolveGitSha();

export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: {
    __APP_GIT_SHA__: JSON.stringify(appGitSha),
  },
  server: {
    port: 3000,
  },
  test: {
    // Default to node for routing/OSM unit tests. DOM suites opt into jsdom
    // via `// @vitest-environment jsdom` (Vitest 4 dropped environmentMatchGlobs).
    environment: 'node',
    globals: true,
    setupFiles: ['./src/setupTests.ts'],
    css: false,
  },
});
