import { BshbHandler } from './bshb-handler';
import { catchError, defer, forkJoin, from, last, mergeMap, Observable, of, switchMap, tap } from 'rxjs';
import { BshbDefinition } from '../../bshb-definition';

export class BshbRoomHandler extends BshbHandler {
  private cachedStates = new Map<string, any>();

  handleDetection(): Observable<void> {
    return this.detectRooms().pipe(
      tap({
        subscribe: () => this.bshb.log.info('Start detecting rooms...'),
        finalize: () => this.bshb.log.info('Detecting rooms finished'),
      })
    );
  }

  handleBshcUpdate(resultEntry: any): boolean {
    // {"iconId":"icon_room_living_room","extProperties":{"humidity":"81.5"},"@type":"room","name":"Wohnzimmer","id":"hz_2"}
    if (resultEntry['@type'] === 'room') {
      this.updateRoom(resultEntry).subscribe(this.handleBshcUpdateError(`id=rooms.${resultEntry.id}`));
      return true;
    }
    return false;
  }

  private updateRoom(room: any): Observable<any> {
    const roomId = `rooms.${room.id}`;
    return from(this.bshb.getObjectAsync(roomId)).pipe(
      switchMap(obj => {
        if (!obj) {
          // new room: names and enums of devices in this room have to follow
          return this.addRoom(room).pipe(
            last(undefined, undefined),
            tap(() => this.bshb.resyncRequests.next(`new room ${room.id}`))
          );
        }

        return this.renameIfNeeded(room, obj).pipe(switchMap(() => this.updateRoomStates(room)));
      })
    );
  }

  /**
   * Room renamed in the Bosch app: rename the folder and move the members of this adapter from the room enum with
   * the old name to the one with the new name (room enums are keyed by name). Members of other adapters stay.
   */
  private renameIfNeeded(room: any, obj: { common?: { name?: ioBroker.StringOrTranslated } }): Observable<unknown> {
    const oldName = typeof obj.common?.name === 'string' ? obj.common.name.trim() : '';
    const newName = typeof room.name === 'string' ? room.name.trim() : '';
    if (!newName || obj.common?.name === room.name) {
      return of(undefined);
    }
    this.bshb.log.info(`Room ${room.id} renamed from "${oldName}" to "${newName}"`);
    return from(this.bshb.extendObject(`rooms.${room.id}`, { common: { name: room.name } })).pipe(
      switchMap(() => (oldName && oldName !== newName ? this.moveRoomEnumMembers(oldName, newName) : of(undefined))),
      tap(() => this.requestResync(`room ${room.id} renamed`))
    );
  }

  private moveRoomEnumMembers(oldName: string, newName: string): Observable<void> {
    const prefix = `${this.bshb.namespace}.`;
    return defer(async () => {
      const oldEnum = await this.bshb.getForeignObjectAsync(`enum.rooms.${oldName}`);
      const members: string[] = oldEnum?.common?.members ?? [];
      const own = members.filter(member => member.startsWith(prefix));
      if (!oldEnum || own.length === 0) {
        return;
      }
      const newId = `enum.rooms.${newName}`;
      const newEnum = await this.bshb.getForeignObjectAsync(newId);
      const newMembers: string[] = newEnum?.common?.members ?? [];
      await this.bshb.setForeignObjectAsync(
        newId,
        newEnum
          ? ({ ...newEnum, common: { ...newEnum.common, members: [...new Set([...newMembers, ...own])] } } as any)
          : ({ type: 'enum', common: { name: newName, members: own }, native: {} } as any)
      );
      await this.bshb.setForeignObjectAsync(`enum.rooms.${oldName}`, {
        ...oldEnum,
        common: { ...oldEnum.common, members: members.filter(member => !member.startsWith(prefix)) },
      } as any);
    }).pipe(
      catchError(err => {
        this.logWarn(`Could not move room enum members from "${oldName}" to "${newName}"`, err);
        return of(undefined);
      })
    );
  }

  private updateRoomStates(room: any): Observable<any> {
    const ext = room.extProperties ?? {};
    const updates = [
      ...Object.keys(room)
        .filter(key => key !== '@type' && key !== 'id' && key !== 'extProperties')
        .map(key => this.updateOrCreateState(`rooms.${room.id}.${key}`, room[key], () => this.importState(key, room))),
      ...Object.keys(ext).map(key =>
        this.updateOrCreateState(`rooms.${room.id}.${key}`, ext[key], () => this.addExtProperties(key, room))
      ),
    ];
    return updates.length ? forkJoin(updates) : of(undefined);
  }

  private updateOrCreateState(id: string, value: any, create: () => Observable<any>): Observable<any> {
    return from(this.bshb.getObjectAsync(id)).pipe(
      switchMap(obj => {
        if (obj) {
          return from(this.bshb.setStateChangedAsync(id, { val: this.mapValueToStorage(value), ack: true }));
        }
        return create().pipe(last(undefined, undefined));
      })
    );
  }

  sendUpdateToBshc(_id: string, _state: ioBroker.State): Observable<boolean> {
    return of(false);
  }

  private detectRooms(): Observable<void> {
    return this.setObjectNotExistsAsync('rooms', {
      type: 'folder',
      common: {
        name: 'Rooms',
        read: true,
      },
      native: {},
    }).pipe(
      switchMap(() => this.getBshcClient().getRooms({ timeout: this.long_timeout })),
      mergeMap(response => from(response.parsedResponse)),
      mergeMap(room => this.addRoom(room)),
      switchMap(() => of(undefined))
    );
  }

  private addRoom(room: any): Observable<any> {
    // Cache room: hz_7 with: {"@type":"room","id":"hz_7","iconId":"icon_room_basement","name":"Test2"}
    // Cache room: hz_2 with: {"@type":"room","id":"hz_2","iconId":"icon_room_living_room","name":"Wohnzimmer","extProperties":{"humidity":"56.76"}}
    return this.setObjectNotExistsAsync(`rooms.${room.id}`, {
      type: 'folder',
      common: {
        name: room.name,
        read: true,
      },
      native: {},
    }).pipe(
      // renamed while the adapter was not running
      switchMap(result => (result._bshbCreated ? of(undefined) : this.renameIfNeeded(room, result as any))),
      tap(() => this.addRoomEnum(room.name, 'rooms', room.id)),
      mergeMap(() => from(Object.keys(room))),
      mergeMap(key => this.importState(key, room))
    );
  }

  private importState(key: string, room: any): Observable<any> {
    if (key === '@type' || key === 'id') {
      return of(undefined);
    }

    const id = `rooms.${room.id}.${key}`;
    const value = room[key];
    this.cachedStates.set(`${this.bshb.namespace}.${id}`, {
      id: room.id,
      key: key,
    });

    if (key === 'extProperties') {
      return from(Object.keys(room[key])).pipe(mergeMap(key => this.addExtProperties(key, room)));
    } else {
      return this.setObjectNotExistsAsync(id, {
        type: 'state',
        common: {
          name: key,
          type: BshbDefinition.determineType(value),
          role: BshbDefinition.determineRole('room', key, value),
          unit: BshbDefinition.determineUnit('room', key),
          read: true,
          // TODO: Not sure yet how to write room values.
          write: false,
          // write: BshbDefinition.determineWrite('room', key)
        },
        native: {},
      }).pipe(
        switchMap(() => from(this.bshb.getStateAsync(id))),
        switchMap(state => this.setInitialStateValueIfNotSet(id, state, value))
      );
    }
  }

  private addExtProperties(key: string, room: any): Observable<any> {
    const id = `rooms.${room.id}.${key}`;
    const value = room.extProperties[key];

    return this.setObjectNotExistsAsync(id, {
      type: 'state',
      common: {
        name: key,
        type: BshbDefinition.determineType(value),
        role: BshbDefinition.determineRole('roomExtProperties', key, value),
        unit: BshbDefinition.determineUnit('roomExtProperties', key),
        read: true,
        // TODO: Not sure yet how to write room values.
        write: false,
        // write: BshbDefinition.determineWrite('roomExtProperties', key)
      },
      native: {},
    }).pipe(
      switchMap(() => from(this.bshb.getStateAsync(id))),
      switchMap(state => this.setInitialStateValueIfNotSet(id, state, value))
    );
  }

  name(): string {
    return 'roomHandler';
  }
}
