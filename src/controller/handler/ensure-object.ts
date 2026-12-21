import { map, Observable, of, tap } from 'rxjs';
import type { BshbHandler } from './bshb-handler';
import type { ObjectCache } from '../../object-cache';

/**
 * Creates the object if it does not exist yet, asking the object cache first so that known objects cost no database
 * read. Emits true if the object was created.
 *
 * @param handler handler which creates the object
 * @param cache shared object cache of the adapter
 * @param id object id without namespace
 * @param obj object to create
 */
export const ensureObject = (
  handler: BshbHandler,
  cache: ObjectCache,
  id: string,
  obj: ioBroker.SettableObject
): Observable<boolean> => {
  if (cache.loaded && cache.has(id)) {
    return of(false);
  }
  return handler.setObjectNotExistsAsync(id, obj).pipe(
    tap(() => cache.set(id, obj)),
    map(result => !!result?._bshbCreated)
  );
};
