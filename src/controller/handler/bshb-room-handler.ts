import { BshbHandler } from './bshb-handler';
import { forkJoin, from, last, mergeMap, Observable, of, switchMap, tap } from 'rxjs';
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

        const renamed = typeof room.name === 'string' && obj.common?.name !== room.name;
        const rename: Observable<unknown> = renamed
          ? from(this.bshb.extendObject(roomId, { common: { name: room.name } })).pipe(
              tap(() => this.addRoomEnum(room.name, 'rooms', room.id)),
              tap(() => this.bshb.resyncRequests.next(`room ${room.id} renamed`))
            )
          : of(undefined);

        return rename.pipe(switchMap(() => this.updateRoomStates(room)));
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
