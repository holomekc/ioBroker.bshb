import { BshbHandler } from './bshb-handler';
import {
  catchError,
  concat,
  defer,
  EMPTY,
  filter,
  from,
  last,
  map,
  mergeMap,
  Observable,
  of,
  switchMap,
  tap,
  toArray,
} from 'rxjs';
import { BshbDefinition } from '../../bshb-definition';
import { Utils } from '../../utils';
import { LogLevel } from '../../log-level';

/** What the controller returned during one detection run. */
interface DetectionRun {
  /** ids of all devices returned by the controller */
  returnedDeviceIds: Set<string>;
  rootDeviceIds: Set<string>;
  /** root device objects already written in this run */
  rootObjects: Set<string>;
  /** devices whose objects were imported successfully, by id */
  imported: Map<string, any>;
  /** ioBroker ids (deviceId.serviceId) of all device services returned by the controller */
  deviceServiceIds: Set<string>;
}

/** Result of creating/refreshing a device object */
interface DeviceObjectResult {
  /** object did not exist or had no controller data */
  created: boolean;
  /** controller moved the device to another room */
  roomChanged: boolean;
}

/**
 * This handler is used to detect devices of bshc
 *
 * @author Christopher Holomek
 * @since 18.01.2020
 */
export class BshbDeviceHandler extends BshbHandler {
  /** max. parallel object/state operations, so large installations do not flood the database */
  private static readonly CONCURRENCY = 10;
  /** fault types of service BatteryLevel which mean a low battery */
  private static readonly LOW_BATTERY_FAULTS = ['LOW_BATTERY', 'CRITICALLY_LOW_BATTERY'];

  private cachedRooms = new Map<string, any>();
  private cachedDevices = new Map<string, any>();
  private cachedStates = new Map<string, any>();
  private cachedDeviceServices = new Map<string, any>();
  /** lowBattery state ids known to exist */
  private lowBatteryIds = new Set<string>();
  /** paths of unknown device services a resync was already requested for */
  private resyncRequestedPaths = new Set<string>();

  public handleDetection(): Observable<void> {
    const cache = this.restoreCache();
    const devices = this.detectDevices().pipe(
      catchError(err => {
        // skip errors here
        this.bshb.log.warn(
          'Failure during detection in BshbDeviceHandler. Continue with cached data. This only works if the adapter has been started successfully at least once. New devices may not be recognized. ' +
            err
        );
        return of(undefined);
      })
    );

    return concat(cache, devices);
  }

  public handleBshcUpdate(resultEntry: any): boolean {
    if (resultEntry.path) {
      const cachedDeviceService = this.cachedDeviceServices.get(resultEntry.path);

      if (cachedDeviceService) {
        this.updateDeviceService(cachedDeviceService.device, cachedDeviceService.deviceService, resultEntry);
      } else if (BshbDeviceHandler.isDeviceServicePath(resultEntry.path)) {
        if (!this.resyncRequestedPaths.has(resultEntry.path)) {
          this.resyncRequestedPaths.add(resultEntry.path);
          this.requestResync(`unknown device service ${resultEntry.path}`);
        }
      }
      return true;
    }

    if (resultEntry['@type'] === 'device' && resultEntry.id) {
      this.checkDeviceUpdate(resultEntry);
    } else if (resultEntry['@type'] === 'room' && resultEntry.id && !this.cachedRooms.has(resultEntry.id)) {
      this.requestResync(`unknown room ${resultEntry.id}`);
    }
    return false;
  }

  public sendUpdateToBshc(id: string, state: ioBroker.State): Observable<boolean> {
    const cachedState = this.cachedStates.get(id);

    let result = of(false);

    if (cachedState && Utils.isLevelActive(this.bshb.log.level, LogLevel.debug)) {
      this.bshb.log.debug(`Send update to BSHC for id: ${id}. Cached state: ${JSON.stringify(cachedState)}`);
    }

    if (
      cachedState &&
      cachedState.deviceService &&
      cachedState.deviceService.state &&
      cachedState.deviceService.state['@type']
    ) {
      const data: any = {
        '@type': cachedState.deviceService.state['@type'],
      };

      result = this.mapValueFromStorage(id, state.val).pipe(
        switchMap(value => {
          data[cachedState.stateKey] = value;

          if (Utils.isLevelActive(this.bshb.log.level, LogLevel.debug)) {
            this.bshb.log.debug('Data which will be send: ' + JSON.stringify(data));
          }

          return this.getBshcClient().putState(cachedState.deviceService.path, data, { timeout: this.long_timeout });
        }),
        tap(this.handleBshcSendError(`path=${cachedState.deviceService.path}`)),
        map(() => true)
      );
    }
    return result;
  }

  /** Event of a known device service: write states and faults. */
  private updateDeviceService(device: any, deviceService: any, resultEntry: any): void {
    const prefix = BshbDeviceHandler.getId(device, deviceService);

    if (resultEntry.state) {
      Object.keys(resultEntry.state).forEach(stateKey => {
        if (stateKey === '@type') {
          return;
        }
        const id = `${prefix}.${stateKey}`;
        const value = resultEntry.state[stateKey];

        const write = this.isKnownState(id)
          ? defer(() => {
              // events always set the state (also same values, e.g. a button pressed twice)
              this.bshb.setState(id, { val: this.mapValueToStorage(value), ack: true });
              return of(undefined);
            })
          : // dynamically create objects in case it was missing. This might occur when values are not always set.
            this.importSimpleState(prefix, device, deviceService, stateKey, value);

        write
          .pipe(tap(() => this.handleBshcUpdateSpecialCases(id, device, deviceService, value)))
          .subscribe(this.handleBshcUpdateError(`path=${resultEntry.path}`));
      });
    }

    this.writeFaults(prefix, device, deviceService, resultEntry).subscribe(
      this.handleBshcUpdateError(`path=${resultEntry.path}`)
    );
  }

  /** Device event: request a new detection for devices which are new, deleted, moved or renamed. */
  private checkDeviceUpdate(device: any): void {
    const cached = this.cachedDevices.get(`${this.bshb.namespace}.${device.id}`);
    if (device.deleted) {
      if (cached) {
        this.requestResync(`device ${device.id} deleted`);
      }
    } else if (!cached) {
      this.requestResync(`unknown device ${device.id}`);
    } else if (
      ('roomId' in device && cached.roomId !== device.roomId) ||
      ('name' in device && cached.name !== device.name)
    ) {
      this.requestResync(`device ${device.id} changed`);
    }
  }

  /** State object exists, without asking the database. */
  private isKnownState(id: string): boolean {
    return this.cachedStates.has(`${this.bshb.namespace}.${id}`) || this.bshb.objectCache.has(id);
  }

  private static isDeviceServicePath(path: string): boolean {
    return path.startsWith('/devices/') && path.includes('/services/');
  }

  private restoreCache(): Observable<void> {
    const preparation = defer(() => {
      this.bshb.log.info('Restoring cache started...');
      return this.setObjectNotExistsAsync('info.cache', {
        type: 'folder',
        common: {
          name: 'cache',
        },
        native: {},
      });
    }).pipe(
      switchMap(() =>
        this.setObjectNotExistsAsync('info.cache.rooms', {
          type: 'state',
          common: {
            name: 'rooms',
            type: 'object',
            role: 'state',
            read: true,
            write: false,
          },
          native: {},
        })
      )
    );

    return preparation
      .pipe(
        switchMap(() => this.restoreRooms()),
        tap(() => this.bshb.log.info('Restoring cache: devices, device service and states')),
        // Restore devices, services and states
        switchMap(() => from(this.bshb.getDevicesAsync())),
        switchMap(result => from(result)),
        filter(obj => obj.native?.device?.id),
        mergeMap(obj => {
          // We use device.id because it is the ioBroker id but Object does not provide id without namespace.
          const deviceId = obj.native.device.id;
          this.bshb.log.debug('Restore cache device: ' + deviceId);
          this.cachedDevices.set(this.bshb.namespace + '.' + deviceId, obj.native.device);
          return this.childObjectsOf(deviceId);
        }, BshbDeviceHandler.CONCURRENCY),
        tap(children => children.forEach(child => this.restoreChild(child)))
      )
      .pipe(
        last(undefined, undefined),
        tap(() => this.bshb.log.info('Restoring cache finished')),
        map((): void => undefined),
        catchError(err => {
          this.bshb.log.warn('Restoring Cache failed. We continue anyway. ' + err);
          return of<void>(undefined);
        })
      );
  }

  /** Restore rooms cache. Always emits, also without a stored rooms cache. */
  private restoreRooms(): Observable<void> {
    this.bshb.log.info('Restoring cache: rooms');
    return from(this.bshb.getStateAsync('info.cache.rooms')).pipe(
      switchMap(roomState =>
        roomState && roomState.val ? this.mapValueFromStorage('info.cache.rooms', roomState.val) : of({})
      ),
      tap(rooms => {
        if (rooms && typeof rooms === 'object') {
          for (const [key, value] of Object.entries(rooms)) {
            this.bshb.log.debug('Restore cache room: ' + key);
            this.cachedRooms.set(key, value);
          }
        }
      }),
      map((): void => undefined)
    );
  }

  /** Device service channels and their states below a device: from the object cache if loaded, else from the db. */
  private childObjectsOf(deviceId: string): Observable<any[]> {
    if (this.bshb.objectCache.loaded) {
      return of(this.bshb.objectCache.idsBelow(deviceId).map(id => this.bshb.objectCache.get(id)));
    }
    return from(this.bshb.getChannelsOfAsync(deviceId)).pipe(
      switchMap(channels => from(channels)),
      filter(channel => channel.native?.deviceService?.id),
      mergeMap(
        channel =>
          from(this.bshb.getStatesOfAsync(deviceId, channel.native.deviceService.id)).pipe(
            map(states => [channel, ...states])
          ),
        BshbDeviceHandler.CONCURRENCY
      ),
      toArray(),
      map(lists => lists.flat())
    );
  }

  private restoreChild(obj: any): void {
    const native = obj?.native;
    if (!native?.device?.id || !native.deviceService?.id) {
      return;
    }
    if (obj.type === 'channel' && native.deviceService.path) {
      const id = BshbDeviceHandler.getId(native.device, native.deviceService);
      this.bshb.log.silly('Restore cache device service: ' + id);
      this.cachedDeviceServices.set(native.deviceService.path, {
        device: native.device,
        deviceService: native.deviceService,
      });
    } else if (obj.type === 'state' && native.state) {
      const id = BshbDeviceHandler.getId(native.device, native.deviceService, native.state);
      this.bshb.log.silly('Restore cache state: ' + id);
      this.cachedStates.set(this.bshb.namespace + '.' + id, {
        device: native.device,
        deviceService: native.deviceService,
        id: id,
        stateKey: native.state,
      });
    }
  }

  /**
   * detect devices will search for all devices and device states and load them to iobroker.
   */
  private detectDevices(): Observable<void> {
    const run: DetectionRun = {
      returnedDeviceIds: new Set(),
      rootDeviceIds: new Set(),
      rootObjects: new Set(),
      imported: new Map(),
      deviceServiceIds: new Set(),
    };

    const rooms = this.getBshcClient()
      .getRooms({ timeout: this.long_timeout })
      .pipe(
        tap(() => this.bshb.log.info('Start detecting devices...')),
        switchMap(response => {
          this.bshb.log.debug(`Found ${response.parsedResponse.length} rooms.`);
          return from(response.parsedResponse);
        }),
        tap(room => this.cachedRooms.set(room.id, room)),
        last(undefined, undefined),
        switchMap(() => {
          const result: { [key: string]: string } = {};
          this.cachedRooms.forEach((value, key) => {
            result[key] = value;
          });
          // Cache result at the end
          return from(
            this.bshb.setStateChangedAsync('info.cache.rooms', { val: this.mapValueToStorage(result), ack: true })
          );
        }),
        map((): void => undefined)
      );

    const devices = this.getBshcClient()
      .getDevices({ timeout: this.long_timeout })
      .pipe(
        switchMap(response => from(response.parsedResponse ?? [])),
        mergeMap(device => this.importDevice(device, run), BshbDeviceHandler.CONCURRENCY),
        last(undefined, undefined)
      );

    return concat(
      rooms,
      devices,
      this.checkDeviceServices(run),
      defer(() => this.removeVanished(run))
    ).pipe(
      map((): void => undefined),
      tap({
        complete: () => this.bshb.log.info('Detecting devices finished'),
      })
    );
  }

  private importDevice(device: any, run: DetectionRun): Observable<void> {
    run.returnedDeviceIds.add(device.id);
    run.rootDeviceIds.add(device.rootDeviceId);

    const name = this.getDeviceName(device);
    this.bshb.log.debug(`Device ${device.id} detected.`);
    const deviceStatusId = `${device.id}.status`;

    return this.setDeviceObject(device, name).pipe(
      switchMap(result => this.updateDeviceRoom(device, result)),
      switchMap(() =>
        this.setObjectNotExistsAsync(deviceStatusId, {
          type: 'state',
          common: {
            name: 'status',
            type: 'string',
            role: 'state',
            read: true,
            write: false,
            states: {
              AVAILABLE: 'AVAILABLE',
              DISCOVERED: 'DISCOVERED',
              UNAVAILABLE: 'UNAVAILABLE',
              COMMUNICATION_ERROR: 'COMMUNICATION_ERROR',
              UNDEFINED: 'UNDEFINED',
            },
          },
          native: {},
        })
      ),
      switchMap(() =>
        from(this.bshb.setStateChangedAsync(deviceStatusId, { val: this.mapValueToStorage(device.status), ack: true }))
      ),
      switchMap(() => {
        this.cachedDevices.set(this.bshb.namespace + '.' + device.id, device);
        run.imported.set(device.id, device);
        return this.setRootDeviceObject(device, run);
      }),
      catchError(err => {
        this.bshb.log.warn(Utils.handleError(`Could not import device ${device.id}. Skip it`, err));
        return of(undefined);
      })
    );
  }

  /**
   * Root device. This should be the bosch smart home controller only. It does not exist as a separate device, so it is
   * written once per detection run.
   */
  private setRootDeviceObject(device: any, run: DetectionRun): Observable<void> {
    const rootDeviceName = 'BSHC';
    const root = { id: device.rootDeviceId, roomId: device.roomId, name: rootDeviceName };
    this.cachedDevices.set(this.bshb.namespace + '.' + device.rootDeviceId, root);

    if (!device.rootDeviceId || run.rootObjects.has(device.rootDeviceId)) {
      return of(undefined);
    }
    run.rootObjects.add(device.rootDeviceId);
    return this.setObjectNotExistsAsync(device.rootDeviceId, {
      type: 'device',
      common: {
        name: rootDeviceName,
      },
      native: {
        device: root,
      },
    }).pipe(
      // services of the controller itself (SoftwareUpdate, RemoteAccess, ...) belong to the root device
      tap(() => run.imported.set(device.rootDeviceId, root)),
      map(() => undefined)
    );
  }

  /** Add a new device to its room, or move a device the controller moved to another room. */
  private updateDeviceRoom(device: any, result: DeviceObjectResult): Observable<void> {
    if (result.created) {
      this.addRoom(device.id, '', undefined, device.roomId);
      return of(undefined);
    }
    if (!result.roomChanged) {
      return of(undefined);
    }
    this.bshb.log.info(`Device ${device.id} moved to room ${device.roomId}`);
    const channels = ['', ...(device.deviceServiceIds ?? [])];
    return from(channels).pipe(
      mergeMap(
        channel => from(this.bshb.deleteChannelFromEnumAsync('rooms', device.id, channel)),
        BshbDeviceHandler.CONCURRENCY
      ),
      last(undefined, undefined),
      tap(() => channels.forEach(channel => this.addRoom(device.id, channel, undefined, device.roomId))),
      map((): void => undefined),
      catchError(err => {
        this.bshb.log.warn(Utils.handleError(`Could not move device ${device.id} to room ${device.roomId}`, err));
        return of(undefined);
      })
    );
  }

  private checkDeviceServices(run: DetectionRun): Observable<void> {
    return this.getBshcClient()
      .getDevicesServices({ timeout: this.long_timeout })
      .pipe(
        switchMap(response => {
          this.bshb.log.debug(
            `Found ${response.parsedResponse ? response.parsedResponse.length : '0'} device services.`
          );
          return from(response.parsedResponse ?? []);
        }),
        mergeMap(deviceService => {
          this.bshb.log.debug(`Check device service ${deviceService.id}`);
          run.deviceServiceIds.add(`${deviceService.deviceId}.${deviceService.id}`);

          const device = run.imported.get(deviceService.deviceId);
          if (!device) {
            this.bshb.log.warn(
              `Skip device service ${deviceService.id}: device ${deviceService.deviceId} is unknown to the controller or was not imported`
            );
            return of(undefined);
          }
          return this.importChannels(device, deviceService).pipe(
            catchError(err => {
              this.bshb.log.warn(
                Utils.handleError(
                  `Could not import device service ${deviceService.id} of device ${deviceService.deviceId}. Skip it`,
                  err
                )
              );
              return of(undefined);
            })
          );
        }, BshbDeviceHandler.CONCURRENCY),
        last(undefined, undefined),
        map((): void => undefined)
      );
  }

  /**
   * Delete objects of devices and device services the controller no longer returns. Only called when all controller
   * requests of the detection run succeeded.
   */
  private removeVanished(run: DetectionRun): Observable<void> {
    if (run.returnedDeviceIds.size === 0) {
      this.bshb.log.info('Controller returned no devices. Skip removing vanished devices.');
      return EMPTY;
    }
    const prefix = `${this.bshb.namespace}.`;
    return from(this.bshb.getAdapterObjectsAsync()).pipe(
      map(objects => {
        const vanished = Object.entries(objects)
          .map(([id, obj]) => [id.startsWith(prefix) ? id.substring(prefix.length) : id, obj] as [string, any])
          .filter(([id, obj]) => this.isVanished(id, obj, run))
          .map(([id]) => id);
        // children of vanished devices are deleted recursively anyway
        return vanished.filter(id => !vanished.some(other => id.startsWith(other + '.')));
      }),
      switchMap(ids => from(ids)),
      mergeMap(
        id =>
          from(this.bshb.delObjectAsync(id, { recursive: true })).pipe(
            tap(() => {
              this.bshb.log.info(`Removed ${id}: no longer known to the controller`);
              this.forget(id);
            }),
            catchError(err => {
              this.bshb.log.warn(Utils.handleError(`Could not remove ${id}`, err));
              return of(undefined);
            })
          ),
        BshbDeviceHandler.CONCURRENCY
      ),
      map((): void => undefined)
    );
  }

  private isVanished(id: string, obj: any, run: DetectionRun): boolean {
    const device = obj?.native?.device;
    if (!device) {
      return false;
    }
    if (obj.type === 'device') {
      const root = run.rootDeviceIds.has(id) || (device.name === 'BSHC' && !device.deviceModel);
      return !root && !run.returnedDeviceIds.has(id);
    }
    if (obj.type === 'channel' && obj.native.deviceService) {
      return !run.deviceServiceIds.has(id);
    }
    return false;
  }

  /** Drop a deleted object and everything below it from all caches. */
  private forget(id: string): void {
    const ns = this.bshb.namespace;
    const below = (key: string) => key === id || key.startsWith(`${id}.`);

    this.cachedDevices.delete(`${ns}.${id}`);
    for (const [path, cached] of [...this.cachedDeviceServices.entries()]) {
      if (below(BshbDeviceHandler.getId(cached.device, cached.deviceService))) {
        this.cachedDeviceServices.delete(path);
        this.resyncRequestedPaths.delete(path);
      }
    }
    [...this.cachedStates.keys()]
      .filter(key => below(key.substring(ns.length + 1)))
      .forEach(key => this.cachedStates.delete(key));
    [...this.lowBatteryIds].filter(below).forEach(key => this.lowBatteryIds.delete(key));
    [id, ...this.bshb.objectCache.idsBelow(id)].forEach(key => this.bshb.objectCache.delete(key));
  }

  /**
   * Create the device object, or refresh the controller data of an existing one (native.device). Also repairs device
   * objects created without controller data, e.g. by another handler before the device was detected (#1137). Renames in
   * the Bosch app are followed, a name the user changed in ioBroker is kept.
   */
  private setDeviceObject(device: any, name: string): Observable<DeviceObjectResult> {
    return from(this.bshb.getObjectAsync(device.id)).pipe(
      switchMap(obj => {
        if (!obj) {
          const created: ioBroker.SettableObject = {
            type: 'device',
            common: { name: name },
            native: { device: device },
          };
          return from(this.bshb.setObject(device.id, created)).pipe(
            tap(() => this.bshb.objectCache.set(device.id, created)),
            map(() => ({ created: true, roomChanged: false }))
          );
        }
        const repair = !obj.native?.device;
        if (!repair && BshbDeviceHandler.sameDevice(obj.native.device, device)) {
          return of({ created: false, roomChanged: false });
        }
        if (repair) {
          this.bshb.log.info(`Repair device object ${device.id}: controller data was missing`);
        }
        const roomChanged = !repair && obj.native.device.roomId !== device.roomId;
        // follow renames in the Bosch app unless the user gave the object an own name
        const generatedName = repair || obj.common?.name === this.getDeviceName(obj.native.device);
        // setObject replaces native.device completely (extendObject would keep keys the controller dropped)
        const updated = {
          ...obj,
          common: generatedName ? { ...obj.common, name: name } : obj.common,
          native: { ...obj.native, device: device },
        } as ioBroker.SettableObject;
        return from(this.bshb.setObject(device.id, updated)).pipe(
          tap(() => this.bshb.objectCache.set(device.id, updated)),
          // a repaired device was never added to a room
          map(() => ({ created: repair, roomChanged: roomChanged }))
        );
      })
    );
  }

  /** Same controller data, ignoring the frequently changing status (kept up to date by its own state). */
  private static sameDevice(a: any, b: any): boolean {
    return JSON.stringify({ ...a, status: undefined }) === JSON.stringify({ ...b, status: undefined });
  }

  private importChannels(device: any, deviceService: any): Observable<void> {
    const id = BshbDeviceHandler.getId(device, deviceService);
    const name = this.getDeviceName(device) + '.' + deviceService.id;

    return this.setObjectNotExistsAsync(id, {
      type: 'channel',
      common: {
        name: name,
      },
      native: { device: device, deviceService: deviceService },
    }).pipe(
      tap(obj => {
        if (obj && obj._bshbCreated) {
          this.addRoom(device.id, deviceService.id, undefined, device.roomId);
          this.addFunction(device.id, deviceService.id);
        }
      }),
      // add fault holder
      switchMap(() =>
        this.importSimpleState(id, device, deviceService, 'faults', BshbDeviceHandler.getFaults(deviceService), false)
      ),
      switchMap(() =>
        deviceService.id === 'BatteryLevel'
          ? this.importLowBattery(id, device, deviceService, BshbDeviceHandler.getFaults(deviceService))
          : of(undefined)
      ),
      tap(() => {
        this.cachedDeviceServices.set(deviceService.path, {
          device: device,
          deviceService: deviceService,
        });
        this.resyncRequestedPaths.delete(deviceService.path);
      }),
      switchMap(() => this.importStates(id, device, deviceService))
    );
  }

  private importStates(idPrefix: string, device: any, deviceService: any): Observable<void> {
    // device service has a state
    // Only in case we have states
    if (deviceService.state) {
      return from(Object.keys(deviceService.state)).pipe(
        mergeMap(stateKey => {
          if (stateKey === '@type') {
            return of(undefined);
          }
          return this.importSimpleState(idPrefix, device, deviceService, stateKey, deviceService.state[stateKey]);
        }, BshbDeviceHandler.CONCURRENCY)
      );
    } else {
      return of(undefined);
    }
  }

  private importSimpleState(
    idPrefix: string,
    device: any,
    deviceService: any,
    stateKey: string,
    stateValue: any,
    write?: boolean
  ): Observable<void> {
    const id = idPrefix + '.' + stateKey;

    let name;
    if (deviceService) {
      name = this.getDeviceName(device) + '.' + deviceService.id + '.' + stateKey;
    } else {
      name = this.getDeviceName(device) + '.' + stateKey;
    }

    const deviceType = deviceService && deviceService.state ? deviceService.state['@type'] : null;

    const role = BshbDefinition.determineRole(deviceType, stateKey, stateValue);
    const unit = BshbDefinition.determineUnit(deviceType, stateKey);
    const states = BshbDefinition.determineStates(deviceType, stateKey);

    this.cachedStates.set(this.bshb.namespace + '.' + id, {
      device: device,
      deviceService: deviceService,
      id: id,
      stateKey: stateKey,
    });

    return this.setObjectNotExistsAsync(id, {
      type: 'state',
      common: {
        name: name,
        type: BshbDefinition.determineType(stateValue),
        role: role,
        read: true,
        write: typeof write === 'undefined' ? BshbDefinition.determineWrite(deviceType, stateKey) : write,
        unit: unit,
        states: states,
      },
      native: { device: device, deviceService: deviceService, state: stateKey },
    }).pipe(
      switchMap(() => from(this.bshb.setStateChangedAsync(id, { val: this.mapValueToStorage(stateValue), ack: true }))),
      map((): void => undefined)
    );
  }

  /** Write faults (and lowBattery for BatteryLevel) of a device service event, only when changed. */
  private writeFaults(prefix: string, device: any, deviceService: any, resultEntry: any): Observable<void> {
    const faults = BshbDeviceHandler.getFaults(resultEntry);
    const writes: Observable<unknown>[] = [
      from(this.bshb.setStateChangedAsync(`${prefix}.faults`, { val: this.mapValueToStorage(faults), ack: true })),
    ];
    if (deviceService.id === 'BatteryLevel') {
      writes.push(this.importLowBattery(prefix, device, deviceService, faults));
    }
    return concat(...writes).pipe(
      last(undefined, undefined),
      map(() => undefined)
    );
  }

  /**
   * Read-only indicator for a low battery. BatteryLevel has no state, a low battery is only reported as fault.
   */
  private importLowBattery(prefix: string, device: any, deviceService: any, faults: any[]): Observable<void> {
    const id = `${prefix}.lowBattery`;
    const exists = this.lowBatteryIds.has(id) || this.bshb.objectCache.has(id);
    const create: Observable<unknown> = exists
      ? of(undefined)
      : this.setObjectNotExistsAsync(id, {
          type: 'state',
          common: {
            name: `${this.getDeviceName(device)}.${deviceService.id}.lowBattery`,
            type: 'boolean',
            role: 'indicator.lowbat',
            read: true,
            write: false,
          },
          native: { device: device, deviceService: deviceService },
        });
    return create.pipe(
      tap(() => this.lowBatteryIds.add(id)),
      switchMap(() =>
        from(this.bshb.setStateChangedAsync(id, { val: BshbDeviceHandler.isLowBattery(faults), ack: true }))
      ),
      map((): void => undefined)
    );
  }

  private static isLowBattery(faults: any[]): boolean {
    return faults.some(fault => BshbDeviceHandler.LOW_BATTERY_FAULTS.includes(fault?.type));
  }
  private addRoom(deviceId: string, deviceServiceId: string, itemId?: string, roomId?: string): void {
    if (roomId) {
      const room = this.getRoomById(roomId);

      if (room && room.name) {
        this.addRoomEnum(room.name, deviceId, deviceServiceId, itemId);
      }
    }
  }

  private addFunction(deviceId: string, deviceServiceId: string, itemId?: string): void {
    const name = BshbDefinition.determineFunction(deviceServiceId);
    this.addFunctionEnum(name, deviceId, deviceServiceId, itemId);
  }

  private getDeviceName(device: any): string {
    let name = device.name || 'Unknown';
    if (device.deviceModel === 'ROOM_CLIMATE_CONTROL') {
      const room = this.getRoomById(device.roomId);
      name = 'RCC.' + (room?.name || 'Unknown');
    } else if (device.deviceModel === 'INTRUSION_DETECTION_SYSTEM') {
      name = 'IDS';
    } else if (device.deviceModel === 'SMOKE_DETECTION_SYSTEM') {
      name = 'SDS';
    } else if (device.deviceModel === 'VENTILATION_SERVICE') {
      name = 'VS';
    } else if (device.deviceModel === 'PRESENCE_SIMULATION_SERVICE') {
      name = 'PSS';
    }
    return name;
  }

  private getRoomById(roomId: string) {
    return this.cachedRooms.get(roomId);
  }

  private static getFaults(object: any) {
    if (object && object.faults && object.faults.entries && object.faults.entries.length > 0) {
      return object.faults.entries;
    } else {
      return [];
    }
  }

  private static getId(device: any, deviceService: any, stateKey?: string): string {
    let id: string;

    if (device) {
      id = device.id + '.' + deviceService.id;
    } else {
      id = deviceService.id;
    }
    if (stateKey) {
      return id + '.' + stateKey;
    } else {
      return id;
    }
  }

  // This are very special cases where values are not expected/visible/temporary/etc.
  private handleBshcUpdateSpecialCases(id: string, device: any, deviceService: any, value: any) {
    if (id.includes('intrusionDetectionSystem.IntrusionDetectionControl.value')) {
      if (value === 'SYSTEM_DISARMED') {
        this.bshb.setState('intrusionDetectionSystem.IntrusionDetectionControl.remainingTimeUntilArmed', {
          val: -1,
          ack: true,
        });
      } else if (value === 'SYSTEM_ARMED') {
        this.bshb.setState('intrusionDetectionSystem.IntrusionDetectionControl.remainingTimeUntilArmed', {
          val: 0,
          ack: true,
        });
      }
    }
  }

  name(): string {
    return 'deviceHandler';
  }
}
