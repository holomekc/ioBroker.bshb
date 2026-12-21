import { Bshb } from '../../main';
import { BoschSmartHomeBridge } from 'bosch-smart-home-bridge';
import {
  catchError,
  concatMap,
  defer,
  EMPTY,
  from,
  map,
  Observable,
  Observer,
  of,
  Subject,
  switchMap,
  tap,
} from 'rxjs';
import { Utils } from '../../utils';

/**
 * Abstract handler which can be used to handle the following things:<br/>
 * 1. detecting devices etc.<br/>
 * 2. handle updates from bshc controller.<br/>
 * 3. send messages to bshc controller.<br/>
 *
 * @author Christopher Holomek
 * @since 18.01.2020
 */
export abstract class BshbHandler {
  protected long_timeout = 20000;

  private enumChain = new Subject<{
    type: string;
    name: string;
    deviceId: string;
    deviceServiceId: string;
    itemId?: string;
  }>();

  /**
   * Create a new handler
   *
   * @param bshb
   *        adapter main class
   * @param boschSmartHomeBridge
   *        bshb
   */
  constructor(
    protected bshb: Bshb,
    protected boschSmartHomeBridge: BoschSmartHomeBridge
  ) {
    this.enumChain
      .pipe(
        concatMap(enumObj => {
          const target = [enumObj.deviceId, enumObj.deviceServiceId, enumObj.itemId].filter(Boolean).join('.');
          // defer, so that a synchronous throw is caught per item as well
          return defer(() =>
            enumObj.itemId
              ? this.bshb.addStateToEnumAsync(
                  enumObj.type,
                  enumObj.name,
                  enumObj.deviceId,
                  enumObj.deviceServiceId,
                  enumObj.itemId
                )
              : this.bshb.addChannelToEnumAsync(enumObj.type, enumObj.name, enumObj.deviceId, enumObj.deviceServiceId)
          ).pipe(
            // one failing assignment must not stop all following ones
            catchError(err => {
              this.logWarn(`Could not add "${target}" to enum ${enumObj.type} "${enumObj.name}"`, err);
              return EMPTY;
            })
          );
        })
      )
      .subscribe({
        next: () => {},
        error: err => this.bshb.log.warn(Utils.handleError('Could not add enum', err)),
      });
  }

  abstract name(): string;

  /**
   * detect devices or something else of bshc
   */
  abstract handleDetection(): Observable<void>;

  /**
   * handle updates from bshc
   *
   * @param resultEntry
   *        entry of result list
   */
  abstract handleBshcUpdate(resultEntry: any): boolean;

  /**
   * Send a message to bshc to inform about a change
   * @param id
   *        id of state which was changed
   * @param state
   *        state itself
   */
  abstract sendUpdateToBshc(id: string, state: ioBroker.State): Observable<boolean>;

  /**
   * Get bshb client
   */
  public getBshcClient() {
    return this.boschSmartHomeBridge.getBshcClient();
  }

  public addRoomEnum(name: string, deviceId: string, deviceServiceId: string, itemId?: string) {
    if (name) {
      name = name.trim();

      if (name && name.length > 0) {
        this.addEnum('rooms', name, deviceId, deviceServiceId, itemId);
      }
    }
  }

  public addFunctionEnum(name: string, deviceId: string, deviceServiceId: string, itemId?: string) {
    if (name) {
      name = name.trim();

      if (name && name.length > 0) {
        this.addEnum('functions', name, deviceId, deviceServiceId, itemId);
      }
    }
  }

  public addEnum(type: string, name: string, deviceId: string, deviceServiceId: string, itemId?: string) {
    this.enumChain.next({
      type: type,
      name: name,
      deviceId: deviceId,
      deviceServiceId: deviceServiceId,
      itemId: itemId,
    });
  }

  public mapValueToStorage(value: any): any {
    // arrays are objects as well. null is a valid state value and must not become the string "null"
    if (value !== null && typeof value === 'object') {
      return JSON.stringify(value);
    }
    return value;
  }

  public mapValueFromStorage(id: string, value: any): Observable<any> {
    return new Observable<any>(subscriber => {
      if (typeof value === 'string') {
        // in case we see a string we check object.common.type for array or object.
        const handleObject = (object: ioBroker.Object | null | undefined) => {
          if (
            object &&
            object.common &&
            (object.common.type === 'array' || object.common.type === 'object' || object.common.type === 'json')
          ) {
            try {
              subscriber.next(JSON.parse(value));
              subscriber.complete();
              return;
            } catch (e: unknown) {
              if (e instanceof Error) {
                this.bshb.log.info(
                  `Could not parse value "${value}" for id "${id}". Continue with actual value: ${e.message}`
                );
              } else {
                this.bshb.log.info(
                  `Could not parse value "${value}" for id "${id}". Continue with actual value: ${e as string}`
                );
              }
            }
          }
          // If condition does not apply or something went wrong we continue with untouched value.
          subscriber.next(value);
          subscriber.complete();
        };

        const cached = this.bshb.objectCache.loaded ? this.bshb.objectCache.get(id) : undefined;
        if (cached) {
          handleObject(cached);
        } else {
          this.bshb.getObject(id, (_error, object) => handleObject(object));
        }
      } else {
        // No string so no mapping
        subscriber.next(value);
        subscriber.complete();
      }
    });
  }

  /**
   * A custom implementation of setObjectNotExistsAsync object is always provided, and it does not
   * matter if object was created or not. At the moment there is no way to distinguish between creation
   * and no creation. We will see if this is sufficient.
   * @param id id to set
   * @param object object ot create if not exists
   * @param options optional options
   */
  public setObjectNotExistsAsync(
    id: string,
    object: ioBroker.SettableObject,
    options?: unknown
  ): Observable<{ id: string; _bshbCreated: boolean }> {
    const cache = this.bshb.objectCache;
    // with a loaded cache all objects of this instance are known: no database read needed
    const existing: Observable<ioBroker.Object | null | undefined> = cache.loaded
      ? of(cache.get(id))
      : from(this.bshb.getObjectAsync(id, options));

    return existing.pipe(
      switchMap(obj => {
        if (!obj) {
          return from(this.bshb.setObject(id, object)).pipe(
            tap(o => {
              if (cache.loaded) {
                cache.set(id, object);
              }
              if (o) {
                (o as any)._bshbCreated = true;
              }
            }),
            map(o => o as unknown as { id: string; _bshbCreated: boolean })
          );
        } else {
          const result = { ...(obj as any), id, _bshbCreated: false } as { id: string; _bshbCreated: boolean };
          const states = (object.common as any)?.states;
          if (!states || JSON.stringify((obj.common as any)?.states) === JSON.stringify(states)) {
            // copy, so that the marker does not end up in the cached object
            return of(result);
          }
          // value lists are generated: existing installations get updated lists, everything else stays untouched
          return from(this.bshb.extendObject(id, { common: { states } } as any)).pipe(
            tap(() => {
              if (cache.loaded) {
                cache.set(id, { ...obj, common: { ...obj.common, states } } as ioBroker.Object);
              }
            }),
            map(() => result)
          );
        }
      })
    );
  }

  public setInitialStateValueIfNotSet(
    id: string,
    state: ioBroker.State | null | undefined,
    value: any
  ): Observable<undefined> {
    const val = this.mapValueToStorage(value);
    // only set again if a change is detected (or the value was never acknowledged).
    if (!state || state.val !== val || !state.ack) {
      // we do not wait, but a failed write must not end up as unhandled rejection
      Promise.resolve(this.bshb.setState(id, { val: val, ack: true })).catch(err =>
        this.logWarn(`Could not set state "${id}"`, err)
      );
    }
    return of(undefined);
  }

  /**
   * Write the value (mapped to storage, ack true) only if it differs from the current state.
   * No prior getStateAsync needed. Errors are logged, the observable always completes.
   *
   * @param id id of the state
   * @param value value as received from the controller
   */
  protected updateState(id: string, value: any): Observable<void> {
    return from(this.bshb.setStateChangedAsync(id, { val: this.mapValueToStorage(value), ack: true })).pipe(
      map(() => undefined),
      catchError(err => {
        this.logWarn(`Could not update state "${id}"`, err);
        return of(undefined);
      })
    );
  }

  /**
   * Ask the controller for a new detection run, e.g. when an update refers to something unknown.
   *
   * @param reason why a resync is needed (for logging)
   */
  protected requestResync(reason: string): void {
    this.bshb.log.debug(`Request new detection: ${reason}`);
    this.bshb.resyncRequests.next(reason);
  }

  public handleBshcUpdateError(...params: any[]): Partial<Observer<any>> {
    return {
      next: () => this.bshb.log.debug(`Handled update for "${this.name()}" successfully.`),
      error: err => this.logWarn(`Could not handle update for "${this.name()}" with ${params}.`, err),
    };
  }

  public handleBshcSendError(...params: any[]): Partial<Observer<any>> {
    return {
      next: () => this.bshb.log.debug(`Send message for "${this.name()}" successfully.`),
      error: err => this.logWarn(`Could not send update for "${this.name()}" with ${params}.`, err),
    };
  }

  public logWarn(message?: string, cause?: Error) {
    this.bshb.log.warn(Utils.handleError(message, cause));
  }
}
