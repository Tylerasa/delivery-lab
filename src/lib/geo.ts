export type Point = { lat: number; lng: number };

/** Straight-line distance in km. Fine for pre-filtering, wrong for Lagos traffic. */
export function haversineKm(a: Point, b: Point): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** A random point within `radiusKm` of `center`. */
export function randomPointNear(center: Point, radiusKm: number): Point {
  const r = (radiusKm / 111) * Math.sqrt(Math.random());
  const t = Math.random() * 2 * Math.PI;
  return { lat: center.lat + r * Math.cos(t), lng: center.lng + (r * Math.sin(t)) / Math.cos((center.lat * Math.PI) / 180) };
}
