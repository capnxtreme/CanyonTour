/**
 * Minimal Google Maps JS API loader.
 * Replaces `@react-google-maps/api` so the Maps script stays on Google's CDN
 * and we do not ship the React wrapper / js-api-loader in our bundle.
 */

const SCRIPT_ID = 'canyon-tour-google-maps';

let loadPromise: Promise<typeof google.maps> | null = null;

function mapsAlreadyAvailable(): boolean {
  return typeof window !== 'undefined' && !!window.google?.maps?.Map;
}

/**
 * Load the Google Maps JavaScript API (idempotent). Resolves with `google.maps`
 * once the script is ready. Call only when an API key is configured.
 */
export function loadGoogleMapsApi(apiKey: string): Promise<typeof google.maps> {
  if (mapsAlreadyAvailable()) {
    return Promise.resolve(window.google.maps);
  }

  if (loadPromise) return loadPromise;

  loadPromise = new Promise((resolve, reject) => {
    if (typeof document === 'undefined') {
      reject(new Error('Google Maps can only load in a browser'));
      return;
    }

    const existing = document.getElementById(SCRIPT_ID) as HTMLScriptElement | null;
    if (existing) {
      existing.addEventListener('load', () => {
        if (mapsAlreadyAvailable()) resolve(window.google.maps);
        else reject(new Error('Google Maps script loaded but API unavailable'));
      });
      existing.addEventListener('error', () =>
        reject(new Error('Failed to load Google Maps script'))
      );
      return;
    }

    const script = document.createElement('script');
    script.id = SCRIPT_ID;
    script.async = true;
    script.defer = true;
    script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(apiKey)}`;
    script.onload = () => {
      if (mapsAlreadyAvailable()) resolve(window.google.maps);
      else reject(new Error('Google Maps script loaded but API unavailable'));
    };
    script.onerror = () => {
      loadPromise = null;
      reject(new Error('Failed to load Google Maps script'));
    };
    document.head.appendChild(script);
  });

  return loadPromise;
}

/** Test helper: clear the in-flight loader so suites can re-stub. */
export function resetGoogleMapsLoaderForTests(): void {
  loadPromise = null;
}
