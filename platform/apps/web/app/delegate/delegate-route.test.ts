import { test } from 'node:test';
import assert from 'node:assert/strict';
// Node 24's type-stripping runner needs the explicit TypeScript extension.
// @ts-ignore -- standalone node --test import
import { buildGoogleMapsSegments, orderScheduledStops, orderStopsNearestNeighbour, riyadhShift, saudiWhatsAppNumber, validPoint } from './delegate-route.ts';
// @ts-ignore -- standalone node --test import
import { initialDelegateLocale } from './delegate-copy.ts';

test('uses the preferred supported device language, then remembers an explicit choice', () => {
  assert.equal(initialDelegateLocale(null, ['ur-PK', 'en-US']), 'ur');
  assert.equal(initialDelegateLocale(null, ['zh-CN', 'en-GB']), 'en');
  assert.equal(initialDelegateLocale('ar', ['en-GB']), 'ar');
  assert.equal(initialDelegateLocale(null, ['de-DE']), 'ar');
});

test('delegate route orders deterministically by nearest neighbour', () => {
    const stops = [{ id: 'c', latitude: 24.9, longitude: 46.7 }, { id: 'a', latitude: 24.71, longitude: 46.7 }, { id: 'b', latitude: 24.72, longitude: 46.7 }];
    assert.deepEqual(orderStopsNearestNeighbour(stops, { latitude: 24.7, longitude: 46.7 }).map((item) => item.id), ['a', 'b', 'c']);
});

test('delegate route splits long directions without dropping a stop', () => {
    const stops = Array.from({ length: 23 }, (_, index) => ({ id: String(index), latitude: 24 + index / 100, longitude: 46 }));
    const segments = buildGoogleMapsSegments(stops, { latitude: 23.9, longitude: 46 }, 10);
    assert.equal(segments.length, 3);
    assert.equal(segments.every((url) => url.startsWith('https://www.google.com/maps/dir/?')), true);
});


test('keeps appointment order and selects the closest flexible stop', () => {
  const start = { latitude: 24.7, longitude: 46.7 };
  const stops = [
    { id: 'later', latitude: 24.71, longitude: 46.70, scheduledFor: '2026-12-12T13:00:00Z' },
    { id: 'first', latitude: 24.85, longitude: 46.70, scheduledFor: '2026-12-12T06:00:00Z' },
    { id: 'flexible', latitude: 24.72, longitude: 46.70, scheduledFor: null },
  ];
  assert.deepEqual(orderScheduledStops(stops, start).map((item) => item.id), ['first', 'later', 'flexible']);
});

test('uses three intermediate Google Maps stops on mobile and chains every destination', () => {
  const points = Array.from({ length: 11 }, (_, i) => ({ id: String(i), latitude: 24 + i / 100, longitude: 46 }));
  const segments = buildGoogleMapsSegments(points).map((url) => new URL(url).searchParams);
  assert.equal(segments[0].has('origin'), false);
  assert.equal(segments[1].get('origin'), segments[0].get('destination'));
  assert(segments.every((segment) => (segment.get('waypoints')?.split('|').length ?? 0) <= 3));
  const stops = segments.flatMap((segment) => [...(segment.get('waypoints')?.split('|') ?? []), segment.get('destination')]);
  assert.deepEqual(stops, points.map(({ latitude, longitude }) => `${latitude},${longitude}`));
});

test('validates coordinates, Riyadh noon, and Saudi phone formats', () => {
  assert.deepEqual(validPoint('24.7', '46.7'), { latitude: 24.7, longitude: 46.7 });
  assert.equal(validPoint('', '46.7'), null);
  assert.equal(validPoint(100, 46), null);
  assert.equal(riyadhShift('2026-12-12T08:59:00Z'), 'morning');
  assert.equal(riyadhShift('2026-12-12T09:00:00Z'), 'evening');
  assert.equal(riyadhShift(null), 'unscheduled');
  assert.equal(saudiWhatsAppNumber('050 111 2222'), '966501112222');
  assert.equal(saudiWhatsAppNumber('٠٥٠ ١١١ ٢٢٢٢'), '966501112222');
  assert.equal(saudiWhatsAppNumber('+966 50 111 2222'), '966501112222');
  assert.equal(saudiWhatsAppNumber('00966501112222'), '966501112222');
  assert.equal(saudiWhatsAppNumber(''), null);
});
