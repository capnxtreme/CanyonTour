import {
  abbreviateUsState,
  formatCompactLocationLabel,
  shortenDisplayName,
} from './formatLocationLabel';

describe('formatLocationLabel', () => {
  test('abbreviates US state names', () => {
    expect(abbreviateUsState('California')).toBe('CA');
    expect(abbreviateUsState('ca')).toBe('CA');
    expect(abbreviateUsState('New York')).toBe('NY');
  });

  test('shortens verbose Nominatim display names', () => {
    expect(
      shortenDisplayName(
        'Hooleys, 2955, Jamacha Road, Jamacha Junction, El Cajon, San Diego County, California, 92019, United States'
      )
    ).toBe('Hooleys, El Cajon, CA');

    expect(
      shortenDisplayName(
        'Farmhouse 78, Santa Ysabel, San Diego County, California, 92070, United States'
      )
    ).toBe('Farmhouse 78, Santa Ysabel, CA');

    expect(
      shortenDisplayName('Jamul, San Diego County, California, USA')
    ).toBe('Jamul, CA');

    expect(
      shortenDisplayName('Jamul, Jamul, San Diego County, California, USA')
    ).toBe('Jamul, CA');

    expect(
      shortenDisplayName('Julian, Julian, San Diego County, California, United States')
    ).toBe('Julian, CA');
  });

  test('formats structured Photon-style parts', () => {
    expect(
      formatCompactLocationLabel({
        name: "Hooley's Public House",
        city: 'El Cajon',
        state: 'California',
        country: 'United States',
      })
    ).toBe("Hooley's Public House, El Cajon, CA");

    expect(
      formatCompactLocationLabel({
        name: 'Farmhouse 78',
        city: 'Santa Ysabel',
        state: 'CA',
      })
    ).toBe('Farmhouse 78, Santa Ysabel, CA');
  });

  test('falls back to shortening displayName when structured fields are thin', () => {
    expect(
      formatCompactLocationLabel({
        displayName: 'Wynola, San Diego County, California, United States',
      })
    ).toBe('Wynola, CA');
  });
});
