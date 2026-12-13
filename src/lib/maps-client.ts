import { config } from './config.js';
import type { Point } from './geo.js';

/**
 * Road ETAs (in seconds) from each origin to each destination, via the fake maps API.
 *
 * Deliberately naive. This is Milestone 4.
 * - No timeout: a slow API holds this call (and your dispatch worker) for seconds.
 * - No circuit breaker: when the API is failing, we keep hammering it.
 * - No fallback: if it throws, dispatch stops.
 * - No cache: the same cell-to-cell ETA is fetched again and again (watch the bill).
 *
 * TODO(you, Milestone 4): AbortSignal.timeout(500), a breaker (`npm i opossum`),
 * a fallback ETA, honouring Retry-After on 429, and an ETA cache keyed by geohash cells.
 */
export async function getEtaMatrix(origins: Point[], destinations: Point[]): Promise<number[][]> {
  const res = await fetch(`${config.mapsUrl}/matrix`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ origins, destinations }),
  });
  if (!res.ok) throw new Error(`maps API returned ${res.status}`);
  const body = (await res.json()) as { durations: number[][] };
  return body.durations;
}
