import { concatMap, delay, MonoTypeOperatorFunction, of, tap } from 'rxjs';
import { Bshb } from './main';

export const DEFAULT_RATE_LIMIT = 1000;

/**
 * Emit values in order with at least `interval` ms between two emissions. Bursts are spread out, not only delayed.
 *
 * @param interval
 *        minimal time between two emissions in ms. 0 disables the limit.
 * @param bshb
 *        adapter (logging)
 */
export const rateLimit = <T>(interval: number, bshb: Pick<Bshb, 'log'>): MonoTypeOperatorFunction<T> => {
  let last = -Infinity;

  return concatMap((v: T) => {
    if (interval <= 0) {
      return of(v);
    }
    const wait = Math.max(0, last + interval - Date.now());
    if (wait > 0) {
      bshb.log.silly(`delay request due to rate limit for ${wait} ms.`);
    }
    return (wait > 0 ? of(v).pipe(delay(wait)) : of(v)).pipe(tap(() => (last = Date.now())));
  });
};

/**
 * Rate limit from configuration: numbers or numeric strings (old configurations) greater than 0, otherwise the
 * default.
 *
 * @param value
 *        configured value
 */
export const normalizeRateLimit = (value: unknown): number => {
  const parsed = typeof value === 'string' ? parseInt(value, 10) : typeof value === 'number' ? value : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_RATE_LIMIT;
};
