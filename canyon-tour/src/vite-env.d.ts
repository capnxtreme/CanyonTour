/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_GOOGLE_MAPS_API_KEY?: string;
  readonly VITE_VERBOSE_LOGGING?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

/** Short git commit hash injected by Vite `define` (fallback `'dev'`). */
declare const __APP_GIT_SHA__: string;
