"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.BshbRoomHandler = void 0;
const bshb_handler_1 = require("./bshb-handler");
const rxjs_1 = require("rxjs");
const bshb_definition_1 = require("../../bshb-definition");
class BshbRoomHandler extends bshb_handler_1.BshbHandler {
    cachedStates = new Map();
    handleDetection() {
        return this.detectRooms().pipe((0, rxjs_1.tap)({
            subscribe: () => this.bshb.log.info('Start detecting rooms...'),
            finalize: () => this.bshb.log.info('Detecting rooms finished'),
        }));
    }
    handleBshcUpdate(resultEntry) {
        // {"iconId":"icon_room_living_room","extProperties":{"humidity":"81.5"},"@type":"room","name":"Wohnzimmer","id":"hz_2"}
        if (resultEntry['@type'] === 'room') {
            this.updateRoom(resultEntry).subscribe(this.handleBshcUpdateError(`id=rooms.${resultEntry.id}`));
            return true;
        }
        return false;
    }
    updateRoom(room) {
        const roomId = `rooms.${room.id}`;
        return (0, rxjs_1.from)(this.bshb.getObjectAsync(roomId)).pipe((0, rxjs_1.switchMap)(obj => {
            if (!obj) {
                // new room: names and enums of devices in this room have to follow
                return this.addRoom(room).pipe((0, rxjs_1.last)(undefined, undefined), (0, rxjs_1.tap)(() => this.bshb.resyncRequests.next(`new room ${room.id}`)));
            }
            return this.renameIfNeeded(room, obj).pipe((0, rxjs_1.switchMap)(() => this.updateRoomStates(room)));
        }));
    }
    /**
     * Room renamed in the Bosch app: rename the folder and move the members of this adapter from the room enum with
     * the old name to the one with the new name (room enums are keyed by name). Members of other adapters stay.
     */
    renameIfNeeded(room, obj) {
        const oldName = typeof obj.common?.name === 'string' ? obj.common.name.trim() : '';
        const newName = typeof room.name === 'string' ? room.name.trim() : '';
        if (!newName || obj.common?.name === room.name) {
            return (0, rxjs_1.of)(undefined);
        }
        this.bshb.log.info(`Room ${room.id} renamed from "${oldName}" to "${newName}"`);
        return (0, rxjs_1.from)(this.bshb.extendObject(`rooms.${room.id}`, { common: { name: room.name } })).pipe((0, rxjs_1.switchMap)(() => (oldName && oldName !== newName ? this.moveRoomEnumMembers(oldName, newName) : (0, rxjs_1.of)(undefined))), (0, rxjs_1.tap)(() => this.requestResync(`room ${room.id} renamed`)));
    }
    moveRoomEnumMembers(oldName, newName) {
        const prefix = `${this.bshb.namespace}.`;
        return (0, rxjs_1.defer)(async () => {
            const oldEnum = await this.bshb.getForeignObjectAsync(`enum.rooms.${oldName}`);
            const members = oldEnum?.common?.members ?? [];
            const own = members.filter(member => member.startsWith(prefix));
            if (!oldEnum || own.length === 0) {
                return;
            }
            const newId = `enum.rooms.${newName}`;
            const newEnum = await this.bshb.getForeignObjectAsync(newId);
            const newMembers = newEnum?.common?.members ?? [];
            await this.bshb.setForeignObjectAsync(newId, newEnum
                ? { ...newEnum, common: { ...newEnum.common, members: [...new Set([...newMembers, ...own])] } }
                : { type: 'enum', common: { name: newName, members: own }, native: {} });
            await this.bshb.setForeignObjectAsync(`enum.rooms.${oldName}`, {
                ...oldEnum,
                common: { ...oldEnum.common, members: members.filter(member => !member.startsWith(prefix)) },
            });
        }).pipe((0, rxjs_1.catchError)(err => {
            this.logWarn(`Could not move room enum members from "${oldName}" to "${newName}"`, err);
            return (0, rxjs_1.of)(undefined);
        }));
    }
    updateRoomStates(room) {
        const ext = room.extProperties ?? {};
        const updates = [
            ...Object.keys(room)
                .filter(key => key !== '@type' && key !== 'id' && key !== 'extProperties')
                .map(key => this.updateOrCreateState(`rooms.${room.id}.${key}`, room[key], () => this.importState(key, room))),
            ...Object.keys(ext).map(key => this.updateOrCreateState(`rooms.${room.id}.${key}`, ext[key], () => this.addExtProperties(key, room))),
        ];
        return updates.length ? (0, rxjs_1.forkJoin)(updates) : (0, rxjs_1.of)(undefined);
    }
    updateOrCreateState(id, value, create) {
        return (0, rxjs_1.from)(this.bshb.getObjectAsync(id)).pipe((0, rxjs_1.switchMap)(obj => {
            if (obj) {
                return (0, rxjs_1.from)(this.bshb.setStateChangedAsync(id, { val: this.mapValueToStorage(value), ack: true }));
            }
            return create().pipe((0, rxjs_1.last)(undefined, undefined));
        }));
    }
    sendUpdateToBshc(_id, _state) {
        return (0, rxjs_1.of)(false);
    }
    detectRooms() {
        return this.setObjectNotExistsAsync('rooms', {
            type: 'folder',
            common: {
                name: 'Rooms',
                read: true,
            },
            native: {},
        }).pipe((0, rxjs_1.switchMap)(() => this.getBshcClient().getRooms({ timeout: this.long_timeout })), (0, rxjs_1.mergeMap)(response => (0, rxjs_1.from)(response.parsedResponse)), (0, rxjs_1.mergeMap)(room => this.addRoom(room)), (0, rxjs_1.switchMap)(() => (0, rxjs_1.of)(undefined)));
    }
    addRoom(room) {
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
        (0, rxjs_1.switchMap)(result => (result._bshbCreated ? (0, rxjs_1.of)(undefined) : this.renameIfNeeded(room, result))), (0, rxjs_1.tap)(() => this.addRoomEnum(room.name, 'rooms', room.id)), (0, rxjs_1.mergeMap)(() => (0, rxjs_1.from)(Object.keys(room))), (0, rxjs_1.mergeMap)(key => this.importState(key, room)));
    }
    importState(key, room) {
        if (key === '@type' || key === 'id') {
            return (0, rxjs_1.of)(undefined);
        }
        const id = `rooms.${room.id}.${key}`;
        const value = room[key];
        this.cachedStates.set(`${this.bshb.namespace}.${id}`, {
            id: room.id,
            key: key,
        });
        if (key === 'extProperties') {
            return (0, rxjs_1.from)(Object.keys(room[key])).pipe((0, rxjs_1.mergeMap)(key => this.addExtProperties(key, room)));
        }
        else {
            return this.setObjectNotExistsAsync(id, {
                type: 'state',
                common: {
                    name: key,
                    type: bshb_definition_1.BshbDefinition.determineType(value),
                    role: bshb_definition_1.BshbDefinition.determineRole('room', key, value),
                    unit: bshb_definition_1.BshbDefinition.determineUnit('room', key),
                    read: true,
                    // TODO: Not sure yet how to write room values.
                    write: false,
                    // write: BshbDefinition.determineWrite('room', key)
                },
                native: {},
            }).pipe((0, rxjs_1.switchMap)(() => (0, rxjs_1.from)(this.bshb.getStateAsync(id))), (0, rxjs_1.switchMap)(state => this.setInitialStateValueIfNotSet(id, state, value)));
        }
    }
    addExtProperties(key, room) {
        const id = `rooms.${room.id}.${key}`;
        const value = room.extProperties[key];
        return this.setObjectNotExistsAsync(id, {
            type: 'state',
            common: {
                name: key,
                type: bshb_definition_1.BshbDefinition.determineType(value),
                role: bshb_definition_1.BshbDefinition.determineRole('roomExtProperties', key, value),
                unit: bshb_definition_1.BshbDefinition.determineUnit('roomExtProperties', key),
                read: true,
                // TODO: Not sure yet how to write room values.
                write: false,
                // write: BshbDefinition.determineWrite('roomExtProperties', key)
            },
            native: {},
        }).pipe((0, rxjs_1.switchMap)(() => (0, rxjs_1.from)(this.bshb.getStateAsync(id))), (0, rxjs_1.switchMap)(state => this.setInitialStateValueIfNotSet(id, state, value)));
    }
    name() {
        return 'roomHandler';
    }
}
exports.BshbRoomHandler = BshbRoomHandler;
//# sourceMappingURL=bshb-room-handler.js.map