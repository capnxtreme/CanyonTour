import {
  dedupeRoadLabels,
  normalizeRoadLabel,
  roadLabelDedupeKey,
} from './roadNameNormalize';

describe('normalizeRoadLabel', () => {
  test('normalizes equivalent CA-79 designations', () => {
    const forms = ['Route 79', 'CA 79', 'CA-79', 'State Route 79', 'California State Route 79'];
    for (const form of forms) {
      expect(normalizeRoadLabel(form)).toBe('CA-79');
    }
    expect(roadLabelDedupeKey('Route 79')).toBe(roadLabelDedupeKey('CA-79'));
  });

  test('normalizes interstate and US highway refs', () => {
    expect(normalizeRoadLabel('I 8')).toBe('I-8');
    expect(normalizeRoadLabel('I-8')).toBe('I-8');
    expect(normalizeRoadLabel('US 395')).toBe('US-395');
    expect(normalizeRoadLabel('SR-94')).toBe('SR-94');
  });

  test('leaves ordinary street names alone', () => {
    expect(normalizeRoadLabel('Lyons Valley Road')).toBe('Lyons Valley Road');
    expect(normalizeRoadLabel('Sunrise Highway')).toBe('Sunrise Highway');
  });
});

describe('dedupeRoadLabels', () => {
  test('collapses Route 79 / CA 79 style duplicates', () => {
    expect(dedupeRoadLabels(['Route 79', 'CA 79', 'Lyons Valley Road', 'State Route 94'])).toEqual([
      'CA-79',
      'Lyons Valley Road',
      'CA-94',
    ]);
  });

  test('avoids redundant title pairs like Route 79 & CA 79', () => {
    const deduped = dedupeRoadLabels(['Route 79', 'CA 79']);
    expect(deduped).toEqual(['CA-79']);
    expect(deduped.join(' & ')).not.toMatch(/Route 79.*CA 79|CA 79.*Route 79/);
  });
});
