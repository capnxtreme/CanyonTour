/**
 * Leaflet treats string tooltip/popup content as HTML (innerHTML).
 * Always pass a text node / element so route names, OSM labels, and
 * shared #route= payloads cannot inject markup into the map.
 */
export function plainTextContent(text: string): HTMLElement {
  const el = document.createElement('span');
  el.textContent = text;
  return el;
}

/** Escape untrusted text before interpolating into Leaflet DivIcon `html`. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
