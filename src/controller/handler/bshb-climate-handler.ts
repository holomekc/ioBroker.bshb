import { BshbHandler } from './bshb-handler';
import { BoschSmartHomeBridge } from 'bosch-smart-home-bridge';
import {
  catchError,
  debounce,
  EMPTY,
  filter,
  from,
  groupBy,
  last,
  map,
  mergeMap,
  Observable,
  of,
  Subject,
  switchMap,
  takeUntil,
  tap,
  timer,
} from 'rxjs';
import { BshbDefinition } from '../../bshb-definition';
import { Bshb } from '../../main';
import { ensureObject } from './ensure-object';

export class BshbClimateHandler extends BshbHandler {
  private climateTextActivateRegex = /bshb\.\d+\.(roomClimateControl_hz_\d+)\.ClimateSchedule\.activeScheduleId/;
  private climateSwitchActivateRegex = /bshb\.\d+\.(roomClimateControl_hz_\d+)\.ClimateSchedule\.(.*?)\.active/;

  /** RoomClimateControl changes come in bursts (setpoint, valves, ...); fetch the schedule once per burst */
  protected scheduleDebounceMs = 1000;
  /** last seen schedule relevant part of the RoomClimateControl state per device */
  private scheduleFingerprints = new Map<string, string>();
  /** last seen room control mode per device */
  private roomControlModes = new Map<string, string>();
  private scheduleRequests$ = new Subject<{ deviceId: string; roomControlMode: string }>();

  constructor(bshb: Bshb, boschSmartHomeBridge: BoschSmartHomeBridge) {
    super(bshb, boschSmartHomeBridge);
    this.scheduleRequests$
      .pipe(
        groupBy(request => request.deviceId),
        mergeMap(requests =>
          requests.pipe(
            debounce(() => timer(this.scheduleDebounceMs)),
            switchMap(request =>
              this.getAndProcessDeviceSchedule(request.deviceId, request.roomControlMode).pipe(
                last(undefined, undefined),
                tap(this.handleBshcUpdateError(`deviceId=${request.deviceId}`)),
                catchError(() => {
                  // fetch again with the next event
                  this.scheduleFingerprints.delete(request.deviceId);
                  return EMPTY;
                })
              )
            )
          )
        ),
        takeUntil(this.bshb.alive)
      )
      .subscribe();
  }

  handleDetection(): Observable<void> {
    return this.detectClimateSchedules().pipe(
      tap({
        subscribe: () => this.bshb.log.info('Start detecting climate schedules...'),
        finalize: () => this.bshb.log.info('Detecting climate schedules finished'),
      })
    );
  }

  handleBshcUpdate(resultEntry: any): boolean {
    if (resultEntry.id === 'RoomClimateControl') {
      // Only a changed room control mode or schedule changes the schedule. Fetching it for every setpoint or valve
      // change caused a request and ~25 database operations per event.
      const fingerprint = this.scheduleFingerprint(resultEntry.state);
      if (this.scheduleFingerprints.get(resultEntry.deviceId) !== fingerprint) {
        this.scheduleFingerprints.set(resultEntry.deviceId, fingerprint);
        const roomControlMode = resultEntry.state?.roomControlMode;
        if (roomControlMode !== undefined) {
          this.roomControlModes.set(resultEntry.deviceId, roomControlMode);
        }
        if (roomControlMode === undefined || this.hasSchedule(roomControlMode)) {
          this.requestSchedule(resultEntry.deviceId);
        }
      }

      return true;
    }

    return false;
  }

  sendUpdateToBshc(id: string, state: ioBroker.State): Observable<boolean> {
    const matchTextActivate = this.climateTextActivateRegex.exec(id);
    const matchSwitchActivate = this.climateSwitchActivateRegex.exec(id);

    let result = of(false);

    if (matchTextActivate) {
      this.bshb.log.debug(`Found climate trigger with deviceId=${matchTextActivate[1]}, value=${state.val}`);

      result = this.mapValueFromStorage(id, state.val).pipe(
        switchMap(val => this.getBshcClient().activateClimateSchedules(matchTextActivate[1], val)),
        tap(() => this.requestSchedule(matchTextActivate[1])),
        tap(this.handleBshcSendError(`deviceId=${matchTextActivate[1]}, value=${state.val}`)),
        map(() => true)
      );
    } else if (matchSwitchActivate) {
      if (!state.val) {
        // switching a schedule off is not possible, only another one on. false must not activate it.
        return of(true);
      }
      this.bshb.log.debug(
        `Found climate trigger with deviceId=${matchSwitchActivate[1]}, id=${matchSwitchActivate[2]}, value=${state.val}`
      );

      result = this.getBshcClient()
        .activateClimateSchedules(matchSwitchActivate[1], matchSwitchActivate[2])
        .pipe(
          tap(() => this.requestSchedule(matchSwitchActivate[1])),
          tap(
            this.handleBshcSendError(
              `deviceId=${matchSwitchActivate[1]}, id=${matchSwitchActivate[2]}, value=${state.val}`
            )
          ),
          map(() => true)
        );
    }
    return result;
  }

  private detectClimateSchedules(): Observable<any> {
    return this.getBshcClient()
      .getDevices()
      .pipe(
        switchMap(devices => from(devices.parsedResponse)),
        filter(device => device.deviceServiceIds.includes('RoomClimateControl')),
        mergeMap(device =>
          this.getBshcClient()
            .getDeviceServices(device.id, 'RoomClimateControl')
            .pipe(
              map(d => d.parsedResponse),
              map(data => {
                let rcc: any;
                if (Array.isArray(data)) {
                  rcc = data[0];
                } else {
                  rcc = data;
                }
                return rcc;
              }),
              filter(rcc => rcc !== null && typeof rcc !== 'undefined'),
              tap(rcc => {
                this.scheduleFingerprints.set(device.id, this.scheduleFingerprint(rcc.state));
                this.roomControlModes.set(device.id, rcc?.state?.roomControlMode);
              }),
              filter(rcc => this.hasSchedule(rcc?.state?.roomControlMode)),
              mergeMap(rcc => this.getAndProcessDeviceSchedule(device.id, rcc.state.roomControlMode))
            )
        )
      );
  }

  /** fetch the schedule of the device (debounced), e.g. to show which schedule is active after activating one */
  private requestSchedule(deviceId: string): void {
    this.scheduleRequests$.next({ deviceId, roomControlMode: this.roomControlModes.get(deviceId)! });
  }

  private hasSchedule(roomControlMode: string | undefined): boolean {
    return roomControlMode === 'HEATING' || roomControlMode === 'COOLING';
  }

  private scheduleFingerprint(state: any): string {
    return JSON.stringify([state?.roomControlMode, state?.activeScheduleId, state?.scheduleId, state?.schedule]);
  }

  private ensureObject(id: string, obj: ioBroker.SettableObject): Observable<boolean> {
    return ensureObject(this, this.bshb.objectCache, id, obj);
  }

  private getAndProcessDeviceSchedule(deviceId: string, roomControlModel: string) {
    return this.getBshcClient()
      .getClimateSchedules(deviceId, roomControlModel)
      .pipe(
        map(d => d.parsedResponse),
        switchMap(schedule => this.processDeviceSchedule(deviceId, schedule))
      );
  }

  private processDeviceSchedule(deviceId: string, schedule: any): Observable<any> {
    // The device object itself belongs to device detection. Creating it here without controller data left it
    // incomplete forever (#1137).
    return this.ensureObject(`${deviceId}.ClimateSchedule`, {
      type: 'channel',
      common: {
        name: 'ClimateSchedule',
      },
      native: {},
    }).pipe(
      switchMap(() => {
        const id = `${deviceId}.ClimateSchedule.activeScheduleId`;
        return this.ensureObject(id, {
          type: 'state',
          common: {
            name: 'activeScheduleId',
            type: 'string',
            role: 'text',
            read: true,
            write: true,
          },
          native: {},
        }).pipe(
          tap(() =>
            this.bshb.setState(id, {
              val: this.mapValueToStorage(schedule.activeScheduleId),
              ack: true,
            })
          )
        );
      }),
      switchMap(() => from(schedule.scheduleData as any[])),
      mergeMap(data =>
        this.ensureObject(`${deviceId}.ClimateSchedule.${data.id}`, {
          type: 'folder',
          common: {
            name: data.name || data.id,
          },
          native: {},
        }).pipe(
          switchMap(() => {
            const id = `${deviceId}.ClimateSchedule.${data.id}.profiles`;
            return this.ensureObject(id, {
              type: 'state',
              common: {
                name: 'profiles',
                type: 'object',
                role: 'state',
                read: true,
                write: false,
              },
              native: {},
            }).pipe(
              tap(() =>
                this.bshb.setState(id, {
                  val: this.mapValueToStorage(data.profiles),
                  ack: true,
                })
              )
            );
          }),
          switchMap(() => {
            const id = `${deviceId}.ClimateSchedule.${data.id}.ScheduleType`;
            return this.ensureObject(id, {
              type: 'state',
              common: {
                name: 'ScheduleType',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
                states: BshbDefinition.determineStates('ClimateSchedule', 'ScheduleType'),
              },
              native: {},
            }).pipe(
              tap(() =>
                this.bshb.setState(id, {
                  val: this.mapValueToStorage(data.attributeExtensionMap?.ScheduleType),
                  ack: true,
                })
              )
            );
          }),
          switchMap(() => {
            const id = `${deviceId}.ClimateSchedule.${data.id}.ClimateRoomControlMode`;
            return this.ensureObject(id, {
              type: 'state',
              common: {
                name: 'ClimateRoomControlMode',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
                states: BshbDefinition.determineStates('climateControlState', 'roomControlMode'),
              },
              native: {},
            }).pipe(
              tap(() =>
                this.bshb.setState(id, {
                  val: this.mapValueToStorage(data.attributeExtensionMap?.ClimateRoomControlMode),
                  ack: true,
                })
              )
            );
          }),
          switchMap(() => {
            const id = `${deviceId}.ClimateSchedule.${data.id}.active`;
            return this.ensureObject(id, {
              type: 'state',
              common: {
                name: 'active',
                type: 'boolean',
                role: 'switch',
                read: false,
                write: true,
              },
              native: {},
            }).pipe(
              tap(() =>
                this.bshb.setState(id, {
                  val: this.mapValueToStorage(data.id === schedule.activeScheduleId),
                  ack: true,
                })
              )
            );
          })
        )
      )
    );
  }

  name(): string {
    return 'climateHandler';
  }
}
