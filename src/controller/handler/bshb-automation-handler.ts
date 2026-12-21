import { BshbHandler } from './bshb-handler';
import { catchError, concatMap, defer, delay, forkJoin, from, last, map, Observable, of, switchMap, tap } from 'rxjs';

const AUTOMATION_STATES: { key: string; type: ioBroker.CommonType; role: string }[] = [
  { key: 'enabled', type: 'boolean', role: 'switch' },
  { key: 'name', type: 'string', role: 'text' },
  { key: 'trigger', type: 'boolean', role: 'switch' },
  { key: 'automationConditions', type: 'array', role: 'list' },
  { key: 'automationTriggers', type: 'array', role: 'list' },
  { key: 'automationActions', type: 'array', role: 'list' },
  { key: 'conditionLogicalOp', type: 'string', role: 'text' },
];

/**
 * This handler is used to detect automations of bshc
 *
 * @author Christopher Holomek
 * @since 18.01.2020
 */
export class BshbAutomationHandler extends BshbHandler {
  private automationRegex = /bshb\.\d+\.automations\.(.+?)\.(.+)/;

  public handleDetection(): Observable<void> {
    return this.detectAutomations().pipe(
      tap({
        subscribe: () => this.bshb.log.info('Start detecting automations...'),
        finalize: () => this.bshb.log.info('Detecting automations finished'),
      })
    );
  }

  public handleBshcUpdate(resultEntry: any): boolean {
    if (resultEntry['@type'] === 'automationRule') {
      // only the changed automation, a full detection per event rewrote all automations
      const update = resultEntry.deleted ? this.removeAutomation(resultEntry.id) : this.writeAutomation(resultEntry);
      update.subscribe(this.handleBshcUpdateError(`id=${resultEntry.id}`));
      return true;
    }
    return false;
  }

  public sendUpdateToBshc(id: string, state: ioBroker.State): Observable<boolean> {
    const match = this.automationRegex.exec(id);

    let result = of(false);

    if (match) {
      const automationId = match[1];
      const key = match[2];

      this.bshb.log.debug(`Found automation with id=${automationId}, key=${key} and value=${state.val}`);

      if (key === 'trigger') {
        if (!state.val) {
          // resetting the trigger must not run the automation
          return of(true);
        }
        result = this.getBshcClient()
          .triggerAutomation(automationId, { timeout: this.long_timeout })
          .pipe(
            delay(1000),
            switchMap(() =>
              from(
                this.bshb.setState(id, {
                  val: false,
                  ack: true,
                })
              )
            ),
            tap(
              this.handleBshcSendError(
                `id=${automationId}, value=${state.val}, key=${key}, automationId=${automationId}`
              )
            ),
            map(() => true)
          );
      } else {
        const idPrefix = 'automations.' + automationId;
        const data: any = {};
        data['@type'] = 'automationRule';
        data.id = automationId;

        result = from(
          this.addAutomationValue(idPrefix, 'enabled', data)
            .then(() => this.addAutomationValue(idPrefix, 'name', data))
            .then(() => this.addAutomationValue(idPrefix, 'automationConditions', data, val => JSON.parse(val)))
            .then(() => this.addAutomationValue(idPrefix, 'automationTriggers', data, val => JSON.parse(val)))
            .then(() => this.addAutomationValue(idPrefix, 'automationActions', data, val => JSON.parse(val)))
            .then(() => this.addAutomationValue(idPrefix, 'conditionLogicalOp', data))
        ).pipe(
          switchMap(() =>
            this.getBshcClient().setAutomation(automationId, data, {
              timeout: this.long_timeout,
            })
          ),
          tap(this.handleBshcSendError(`id=${automationId}, value=${state.val}, data=${JSON.stringify(data)}`)),
          map(() => true)
        );
      }
    }

    return result;
  }

  private async addAutomationValue(idPrefix: string, key: string, data: any, mapFnc?: (val: any) => any) {
    const state = await this.bshb.getStateAsync(`${idPrefix}.${key}`);
    if (mapFnc) {
      return (data[key] = mapFnc(state!.val));
    } else {
      return (data[key] = state!.val);
    }
  }

  private detectAutomations(): Observable<void> {
    return this.ensureObject('automations', {
      type: 'folder',
      common: {
        name: 'automations',
        read: true,
      },
      native: {
        id: 'automations',
      },
    }).pipe(
      switchMap(() =>
        this.getBshcClient().getAutomations(undefined, {
          timeout: this.long_timeout,
        })
      ),
      switchMap(response => {
        const automations: any[] = response.parsedResponse ?? [];
        return this.deleteMissingAutomations(automations).pipe(
          switchMap(() =>
            automations.length ? forkJoin(automations.map(a => this.writeAutomation(a, true))) : of(undefined)
          )
        );
      }),
      map(() => undefined)
    );
  }

  /**
   * Creates missing objects of one automation and writes the values contained in the given data. Existing objects
   * are not rewritten (only the name follows a rename).
   *
   * @param automation automation data from the controller (complete or only the changed keys)
   * @param resetTrigger set the trigger state back to false even if it already exists (detection)
   */
  private writeAutomation(automation: any, resetTrigger = false): Observable<void> {
    this.bshb.log.debug(`Found automation ${automation.id}, ${automation.name || 'Unknown'}`);
    const id = `automations.${automation.id}`;
    const automationName = automation.name || automation.id || 'Unknown';

    return this.writeAutomationFolder(id, automation.id, automationName).pipe(
      switchMap(() => from(AUTOMATION_STATES)),
      concatMap(def =>
        this.ensureObject(`${id}.${def.key}`, {
          type: 'state',
          common: {
            name: def.key,
            type: def.type,
            role: def.role,
            write: true,
            read: def.key !== 'trigger',
          },
          native: {
            id: `${id}.${def.key}`,
            name: def.key,
          },
        }).pipe(
          tap(created => {
            if (def.key === 'trigger') {
              if (created || resetTrigger) {
                this.bshb.setState(`${id}.trigger`, { val: false, ack: true });
              }
            } else if (def.key in automation) {
              this.bshb.setState(`${id}.${def.key}`, {
                val: this.mapValueToStorage(automation[def.key]),
                ack: true,
              });
            }
          })
        )
      ),
      last(undefined, undefined),
      map(() => undefined)
    );
  }

  private writeAutomationFolder(id: string, automationId: string, name: string): Observable<unknown> {
    return this.getCachedObject(id).pipe(
      switchMap(obj => {
        if (!obj) {
          const folder: ioBroker.SettableObject = {
            type: 'folder',
            common: { name },
            native: { id: automationId, name },
          };
          return from(this.bshb.setObject(id, folder)).pipe(tap(() => this.bshb.objectCache.set(id, folder)));
        }
        if (obj.common?.name !== name) {
          return from(this.bshb.extendObject(id, { common: { name }, native: { name } })).pipe(
            tap(() =>
              this.bshb.objectCache.set(id, {
                ...obj,
                common: { ...obj.common, name },
                native: { ...obj.native, name },
              } as ioBroker.Object)
            )
          );
        }
        return of(undefined);
      })
    );
  }

  private deleteMissingAutomations(automations: any[]): Observable<void> {
    const known = new Set(automations.map(a => a.id));
    return defer(() => this.loadCacheIfNeeded()).pipe(
      map(() => [...new Set(this.bshb.objectCache.idsBelow('automations').map(objectId => objectId.split('.')[1]))]),
      map(ids => ids.filter(automationId => !known.has(automationId))),
      switchMap(ids => (ids.length ? forkJoin(ids.map(automationId => this.removeAutomation(automationId))) : of([]))),
      map(() => undefined)
    );
  }

  private removeAutomation(automationId: string): Observable<void> {
    const id = `automations.${automationId}`;
    return from(this.bshb.delObjectAsync(id, { recursive: true })).pipe(
      tap(() => {
        [id, ...this.bshb.objectCache.idsBelow(id)].forEach(objectId => this.bshb.objectCache.delete(objectId));
        this.bshb.log.info(`automation with id=${automationId} removed because it does not exist anymore.`);
      }),
      catchError(err => {
        this.logWarn(`Could not delete automation with id=${automationId}`, err);
        return of(undefined);
      })
    );
  }

  /** Creates the object if it does not exist yet. Emits true if it was created. */
  private ensureObject(id: string, obj: ioBroker.SettableObject): Observable<boolean> {
    if (this.bshb.objectCache.loaded && this.bshb.objectCache.has(id)) {
      return of(false);
    }
    return this.setObjectNotExistsAsync(id, obj).pipe(
      tap(() => this.bshb.objectCache.set(id, obj)),
      map(result => !!result?._bshbCreated)
    );
  }

  private getCachedObject(id: string): Observable<ioBroker.Object | null | undefined> {
    return this.bshb.objectCache.loaded ? of(this.bshb.objectCache.get(id)) : from(this.bshb.getObjectAsync(id));
  }

  private async loadCacheIfNeeded(): Promise<void> {
    if (!this.bshb.objectCache.loaded) {
      await this.bshb.objectCache.load(this.bshb);
    }
  }

  name(): string {
    return 'automationHandler';
  }
}
