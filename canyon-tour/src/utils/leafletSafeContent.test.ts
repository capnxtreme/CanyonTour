/** @vitest-environment jsdom */
import { escapeHtml, plainTextContent } from './leafletSafeContent';

describe('plainTextContent', () => {
  test('puts the string in textContent so markup is not interpreted', () => {
    const el = plainTextContent('<img src=x onerror=alert(1)> via Lyons');
    expect(el.textContent).toBe('<img src=x onerror=alert(1)> via Lyons');
    expect(el.innerHTML).toBe('&lt;img src=x onerror=alert(1)&gt; via Lyons');
  });

  test('preserves ordinary route labels', () => {
    const el = plainTextContent('via Lyons Valley Rd & CA-79');
    expect(el.textContent).toBe('via Lyons Valley Rd & CA-79');
  });
});

describe('escapeHtml', () => {
  test('escapes angle brackets, quotes, and ampersands', () => {
    expect(escapeHtml(`<script>"xss"&'y'`)).toBe(
      '&lt;script&gt;&quot;xss&quot;&amp;&#39;y&#39;'
    );
  });
});
