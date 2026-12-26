/** @vitest-environment jsdom */
import { afterEach, describe, expect, it } from 'vitest';
import { loadGoogleMapsApi, resetGoogleMapsLoaderForTests } from './googleMapsLoader';

describe('loadGoogleMapsApi', () => {
  afterEach(() => {
    resetGoogleMapsLoaderForTests();
    document.getElementById('canyon-tour-google-maps')?.remove();
    // @ts-expect-error test cleanup
    delete window.google;
  });

  it('resolves immediately when google.maps.Map is already available', async () => {
    window.google = {
      maps: { Map: function Map() {} },
    } as unknown as typeof google;

    const maps = await loadGoogleMapsApi('test-key');
    expect(maps.Map).toBeTypeOf('function');
    expect(document.getElementById('canyon-tour-google-maps')).toBeNull();
  });

  it('injects a Maps JS script tag when the API is not loaded', async () => {
    const pending = loadGoogleMapsApi('abc123');
    const script = document.getElementById('canyon-tour-google-maps') as HTMLScriptElement;
    expect(script).toBeTruthy();
    expect(script.src).toContain('maps.googleapis.com/maps/api/js');
    expect(script.src).toContain('key=abc123');

    window.google = {
      maps: { Map: function Map() {} },
    } as unknown as typeof google;
    script.dispatchEvent(new Event('load'));

    const maps = await pending;
    expect(maps.Map).toBeTypeOf('function');
  });

  it('rejects when the script fails to load', async () => {
    const pending = loadGoogleMapsApi('bad-key');
    const script = document.getElementById('canyon-tour-google-maps') as HTMLScriptElement;
    script.dispatchEvent(new Event('error'));
    await expect(pending).rejects.toThrow(/Failed to load Google Maps/);
  });
});
