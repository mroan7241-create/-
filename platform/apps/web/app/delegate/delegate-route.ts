export interface RoutePoint { latitude: number; longitude: number }
export interface RouteStop extends RoutePoint { id: string }
export type Shift = 'all' | 'morning' | 'evening' | 'unscheduled';

export function validPoint(latitude: unknown, longitude: unknown): RoutePoint | null {
  if ((typeof latitude !== 'number' && typeof latitude !== 'string') || (typeof longitude !== 'number' && typeof longitude !== 'string')) return null;
  if (typeof latitude === 'string' && !latitude.trim() || typeof longitude === 'string' && !longitude.trim()) return null;
  const lat = Number(latitude);
  const lng = Number(longitude);
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { latitude: lat, longitude: lng } : null;
}

export function haversineKm(a: RoutePoint, b: RoutePoint) {
  const radians = (value: number) => value * Math.PI / 180;
  const dLat = radians(b.latitude - a.latitude);
  const dLon = radians(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(radians(a.latitude)) * Math.cos(radians(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(Math.min(1, h)));
}

export function orderStopsNearestNeighbour<T extends RouteStop>(stops: T[], start?: RoutePoint): T[] {
  const ordered: T[] = [];
  const remaining = [...stops].sort((a, b) => a.id.localeCompare(b.id));
  let cursor = start ?? remaining[0];
  while (remaining.length) {
    let nearest = 0;
    let best = Number.POSITIVE_INFINITY;
    remaining.forEach((stop, index) => {
      const distance = haversineKm(cursor, stop);
      if (distance < best) { nearest = index; best = distance; }
    });
    const [next] = remaining.splice(nearest, 1);
    ordered.push(next);
    cursor = next;
  }
  return ordered;
}

export function orderScheduledStops<T extends RouteStop & { scheduledFor: string | null }>(stops: T[], start?: RoutePoint) {
  const byTime = new Map<number, T[]>();
  for (const stop of stops) {
    const parsed = stop.scheduledFor ? Date.parse(stop.scheduledFor) : Number.NaN;
    const time = Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
    const group = byTime.get(time) ?? [];
    group.push(stop);
    byTime.set(time, group);
  }
  const result: T[] = [];
  let cursor = start;
  for (const time of [...byTime.keys()].sort((a, b) => a - b)) {
    const ordered = orderStopsNearestNeighbour(byTime.get(time)!, cursor);
    result.push(...ordered);
    cursor = ordered.at(-1);
  }
  return result;
}

const coordinate = (point: RoutePoint) => `${point.latitude},${point.longitude}`;

export function mapsPin(point: RoutePoint) {
  return `https://www.google.com/maps/search/?${new URLSearchParams({ api: '1', query: coordinate(point) })}`;
}

export function mapsDirections(destination: RoutePoint, waypoints: RoutePoint[] = [], origin?: RoutePoint, navigate = false) {
  const params = new URLSearchParams({ api: '1', destination: coordinate(destination), travelmode: 'driving' });
  if (origin) params.set('origin', coordinate(origin));
  if (waypoints.length) params.set('waypoints', waypoints.map(coordinate).join('|'));
  if (navigate) params.set('dir_action', 'navigate');
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}

export function buildGoogleMapsSegments<T extends RouteStop>(ordered: T[], start?: RoutePoint, maxStops = 5) {
  const segments: string[] = [];
  let origin = start;
  // Mobile browsers support up to three intermediate waypoints. Count origin separately.
  const destinationsPerSegment = Math.max(1, maxStops - 1);
  for (let index = 0; index < ordered.length; index += destinationsPerSegment) {
    const chunk = ordered.slice(index, index + destinationsPerSegment);
    const destination = chunk[chunk.length - 1];
    segments.push(mapsDirections(destination, chunk.slice(0, -1), origin));
    origin = destination;
  }
  return segments;
}

export function riyadhShift(value: string | null): Exclude<Shift, 'all'> {
  if (!value) return 'unscheduled';
  const timestamp = new Date(value).getTime();
  if (!Number.isFinite(timestamp)) return 'unscheduled';
  return new Date(timestamp + 3 * 3_600_000).getUTCHours() < 12 ? 'morning' : 'evening';
}

export function saudiWhatsAppNumber(phone: string) {
  const digits = phone.replace(/[٠-٩]/g, digit => String(digit.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, digit => String(digit.charCodeAt(0) - 0x6f0))
    .replace(/\D/g, '');
  if (/^009665\d{8}$/.test(digits)) return digits.slice(2);
  if (/^9665\d{8}$/.test(digits)) return digits;
  if (/^05\d{8}$/.test(digits)) return `966${digits.slice(1)}`;
  if (/^5\d{8}$/.test(digits)) return `966${digits}`;
  return null;
}
