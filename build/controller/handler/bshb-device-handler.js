"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.BshbDeviceHandler = void 0;
const bshb_handler_1 = require("./bshb-handler");
const rxjs_1 = require("rxjs");
const bshb_definition_1 = require("../../bshb-definition");
const utils_1 = require("../../utils");
const log_level_1 = require("../../log-level");
/**
 * This handler is used to detect devices of bshc
 *
 * @author Christopher Holomek
 * @since 18.01.2020
 */
class BshbDeviceHandler extends bshb_handler_1.BshbHandler {
    /** max. parallel object/state operations, so large installations do not flood the database */
    static CONCURRENCY = 10;
    /** fault types of service BatteryLevel which mean a low battery */
    static LOW_BATTERY_FAULTS = ['LOW_BATTERY', 'CRITICALLY_LOW_BATTERY'];
    cachedRooms = new Map();
    cachedDevices = new Map();
    cachedStates = new Map();
    cachedDeviceServices = new Map();
    /** lowBattery state ids known to exist */
    lowBatteryIds = new Set();
    /** paths of unknown device services a resync was already requested for */
    resyncRequestedPaths = new Set();
    handleDetection() {
        const cache = this.restoreCache();
        const devices = this.detectDevices().pipe((0, rxjs_1.catchError)(err => {
            // skip errors here
            this.bshb.log.warn('Failure during detection in BshbDeviceHandler. Continue with cached data. This only works if the adapter has been started successfully at least once. New devices may not be recognized. ' +
                err);
            return (0, rxjs_1.of)(undefined);
        }));
        return (0, rxjs_1.concat)(cache, devices);
    }
    handleBshcUpdate(resultEntry) {
        if (resultEntry.path) {
            const cachedDeviceService = this.cachedDeviceServices.get(resultEntry.path);
            if (cachedDeviceService) {
                this.updateDeviceService(cachedDeviceService.device, cachedDeviceService.deviceService, resultEntry);
            }
            else if (BshbDeviceHandler.isDeviceServicePath(resultEntry.path)) {
                if (!this.resyncRequestedPaths.has(resultEntry.path)) {
                    this.resyncRequestedPaths.add(resultEntry.path);
                    this.requestResync(`unknown device service ${resultEntry.path}`);
                }
            }
            return true;
        }
        if (resultEntry['@type'] === 'device' && resultEntry.id) {
            this.checkDeviceUpdate(resultEntry);
        }
        else if (resultEntry['@type'] === 'room' && resultEntry.id && !this.cachedRooms.has(resultEntry.id)) {
            this.requestResync(`unknown room ${resultEntry.id}`);
        }
        return false;
    }
    sendUpdateToBshc(id, state) {
        const cachedState = this.cachedStates.get(id);
        let result = (0, rxjs_1.of)(false);
        if (cachedState && utils_1.Utils.isLevelActive(this.bshb.log.level, log_level_1.LogLevel.debug)) {
            this.bshb.log.debug(`Send update to BSHC for id: ${id}. Cached state: ${JSON.stringify(cachedState)}`);
        }
        if (cachedState &&
            cachedState.deviceService &&
            cachedState.deviceService.state &&
            cachedState.deviceService.state['@type']) {
            const data = {
                '@type': cachedState.deviceService.state['@type'],
            };
            result = this.mapValueFromStorage(id, state.val).pipe((0, rxjs_1.switchMap)(value => {
                data[cachedState.stateKey] = value;
                if (utils_1.Utils.isLevelActive(this.bshb.log.level, log_level_1.LogLevel.debug)) {
                    this.bshb.log.debug('Data which will be send: ' + JSON.stringify(data));
                }
                return this.getBshcClient().putState(cachedState.deviceService.path, data, { timeout: this.long_timeout });
            }), (0, rxjs_1.tap)(this.handleBshcSendError(`path=${cachedState.deviceService.path}`)), (0, rxjs_1.map)(() => true));
        }
        return result;
    }
    /** Event of a known device service: write states and faults. */
    updateDeviceService(device, deviceService, resultEntry) {
        const prefix = BshbDeviceHandler.getId(device, deviceService);
        if (resultEntry.state) {
            Object.keys(resultEntry.state).forEach(stateKey => {
                if (stateKey === '@type') {
                    return;
                }
                const id = `${prefix}.${stateKey}`;
                const value = resultEntry.state[stateKey];
                const write = this.isKnownState(id)
                    ? (0, rxjs_1.defer)(() => {
                        // events always set the state (also same values, e.g. a button pressed twice)
                        this.bshb.setState(id, { val: this.mapValueToStorage(value), ack: true });
                        return (0, rxjs_1.of)(undefined);
                    })
                    : // dynamically create objects in case it was missing. This might occur when values are not always set.
                        this.importSimpleState(prefix, device, deviceService, stateKey, value);
                write
                    .pipe((0, rxjs_1.tap)(() => this.handleBshcUpdateSpecialCases(id, device, deviceService, value)))
                    .subscribe(this.handleBshcUpdateError(`path=${resultEntry.path}`));
            });
        }
        this.writeFaults(prefix, device, deviceService, resultEntry).subscribe(this.handleBshcUpdateError(`path=${resultEntry.path}`));
    }
    /** Device event: request a new detection for devices which are new, deleted, moved or renamed. */
    checkDeviceUpdate(device) {
        const cached = this.cachedDevices.get(`${this.bshb.namespace}.${device.id}`);
        if (device.deleted) {
            if (cached) {
                this.requestResync(`device ${device.id} deleted`);
            }
        }
        else if (!cached) {
            this.requestResync(`unknown device ${device.id}`);
        }
        else if (('roomId' in device && cached.roomId !== device.roomId) ||
            ('name' in device && cached.name !== device.name)) {
            this.requestResync(`device ${device.id} changed`);
        }
    }
    /** State object exists, without asking the database. */
    isKnownState(id) {
        return this.cachedStates.has(`${this.bshb.namespace}.${id}`) || this.bshb.objectCache.has(id);
    }
    static isDeviceServicePath(path) {
        return path.startsWith('/devices/') && path.includes('/services/');
    }
    restoreCache() {
        const preparation = (0, rxjs_1.defer)(() => {
            this.bshb.log.info('Restoring cache started...');
            return this.setObjectNotExistsAsync('info.cache', {
                type: 'folder',
                common: {
                    name: 'cache',
                },
                native: {},
            });
        }).pipe((0, rxjs_1.switchMap)(() => this.setObjectNotExistsAsync('info.cache.rooms', {
            type: 'state',
            common: {
                name: 'rooms',
                type: 'object',
                role: 'state',
                read: true,
                write: false,
            },
            native: {},
        })));
        return preparation
            .pipe((0, rxjs_1.switchMap)(() => this.restoreRooms()), (0, rxjs_1.tap)(() => this.bshb.log.info('Restoring cache: devices, device service and states')), 
        // Restore devices, services and states
        (0, rxjs_1.switchMap)(() => (0, rxjs_1.from)(this.bshb.getDevicesAsync())), (0, rxjs_1.switchMap)(result => (0, rxjs_1.from)(result)), (0, rxjs_1.filter)(obj => obj.native?.device?.id), (0, rxjs_1.mergeMap)(obj => {
            // We use device.id because it is the ioBroker id but Object does not provide id without namespace.
            const deviceId = obj.native.device.id;
            this.bshb.log.debug('Restore cache device: ' + deviceId);
            this.cachedDevices.set(this.bshb.namespace + '.' + deviceId, obj.native.device);
            return this.childObjectsOf(deviceId);
        }, BshbDeviceHandler.CONCURRENCY), (0, rxjs_1.tap)(children => children.forEach(child => this.restoreChild(child))))
            .pipe((0, rxjs_1.last)(undefined, undefined), (0, rxjs_1.tap)(() => this.bshb.log.info('Restoring cache finished')), (0, rxjs_1.map)(() => undefined), (0, rxjs_1.catchError)(err => {
            this.bshb.log.warn('Restoring Cache failed. We continue anyway. ' + err);
            return (0, rxjs_1.of)(undefined);
        }));
    }
    /** Restore rooms cache. Always emits, also without a stored rooms cache. */
    restoreRooms() {
        this.bshb.log.info('Restoring cache: rooms');
        return (0, rxjs_1.from)(this.bshb.getStateAsync('info.cache.rooms')).pipe((0, rxjs_1.switchMap)(roomState => roomState && roomState.val ? this.mapValueFromStorage('info.cache.rooms', roomState.val) : (0, rxjs_1.of)({})), (0, rxjs_1.tap)(rooms => {
            if (rooms && typeof rooms === 'object') {
                for (const [key, value] of Object.entries(rooms)) {
                    this.bshb.log.debug('Restore cache room: ' + key);
                    this.cachedRooms.set(key, value);
                }
            }
        }), (0, rxjs_1.map)(() => undefined));
    }
    /** Device service channels and their states below a device: from the object cache if loaded, else from the db. */
    childObjectsOf(deviceId) {
        if (this.bshb.objectCache.loaded) {
            return (0, rxjs_1.of)(this.bshb.objectCache.idsBelow(deviceId).map(id => this.bshb.objectCache.get(id)));
        }
        return (0, rxjs_1.from)(this.bshb.getChannelsOfAsync(deviceId)).pipe((0, rxjs_1.switchMap)(channels => (0, rxjs_1.from)(channels)), (0, rxjs_1.filter)(channel => channel.native?.deviceService?.id), (0, rxjs_1.mergeMap)(channel => (0, rxjs_1.from)(this.bshb.getStatesOfAsync(deviceId, channel.native.deviceService.id)).pipe((0, rxjs_1.map)(states => [channel, ...states])), BshbDeviceHandler.CONCURRENCY), (0, rxjs_1.toArray)(), (0, rxjs_1.map)(lists => lists.flat()));
    }
    restoreChild(obj) {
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
        }
        else if (obj.type === 'state' && native.state) {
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
    detectDevices() {
        const run = {
            returnedDeviceIds: new Set(),
            rootDeviceIds: new Set(),
            rootObjects: new Set(),
            imported: new Map(),
            deviceServiceIds: new Set(),
        };
        const rooms = this.getBshcClient()
            .getRooms({ timeout: this.long_timeout })
            .pipe((0, rxjs_1.tap)(() => this.bshb.log.info('Start detecting devices...')), (0, rxjs_1.switchMap)(response => {
            this.bshb.log.debug(`Found ${response.parsedResponse.length} rooms.`);
            return (0, rxjs_1.from)(response.parsedResponse);
        }), (0, rxjs_1.tap)(room => this.cachedRooms.set(room.id, room)), (0, rxjs_1.last)(undefined, undefined), (0, rxjs_1.switchMap)(() => {
            const result = {};
            this.cachedRooms.forEach((value, key) => {
                result[key] = value;
            });
            // Cache result at the end
            return (0, rxjs_1.from)(this.bshb.setStateChangedAsync('info.cache.rooms', { val: this.mapValueToStorage(result), ack: true }));
        }), (0, rxjs_1.map)(() => undefined));
        const devices = this.getBshcClient()
            .getDevices({ timeout: this.long_timeout })
            .pipe((0, rxjs_1.switchMap)(response => (0, rxjs_1.from)(response.parsedResponse ?? [])), (0, rxjs_1.mergeMap)(device => this.importDevice(device, run), BshbDeviceHandler.CONCURRENCY), (0, rxjs_1.last)(undefined, undefined));
        return (0, rxjs_1.concat)(rooms, devices, this.checkDeviceServices(run), (0, rxjs_1.defer)(() => this.removeVanished(run))).pipe((0, rxjs_1.map)(() => undefined), (0, rxjs_1.tap)({
            complete: () => this.bshb.log.info('Detecting devices finished'),
        }));
    }
    importDevice(device, run) {
        run.returnedDeviceIds.add(device.id);
        run.rootDeviceIds.add(device.rootDeviceId);
        const name = this.getDeviceName(device);
        this.bshb.log.debug(`Device ${device.id} detected.`);
        const deviceStatusId = `${device.id}.status`;
        return this.setDeviceObject(device, name).pipe((0, rxjs_1.switchMap)(result => this.updateDeviceRoom(device, result)), (0, rxjs_1.switchMap)(() => this.setObjectNotExistsAsync(deviceStatusId, {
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
        })), (0, rxjs_1.switchMap)(() => (0, rxjs_1.from)(this.bshb.setStateChangedAsync(deviceStatusId, { val: this.mapValueToStorage(device.status), ack: true }))), (0, rxjs_1.switchMap)(() => {
            this.cachedDevices.set(this.bshb.namespace + '.' + device.id, device);
            run.imported.set(device.id, device);
            return this.setRootDeviceObject(device, run);
        }), (0, rxjs_1.catchError)(err => {
            this.bshb.log.warn(utils_1.Utils.handleError(`Could not import device ${device.id}. Skip it`, err));
            return (0, rxjs_1.of)(undefined);
        }));
    }
    /**
     * Root device. This should be the bosch smart home controller only. It does not exist as a separate device, so it is
     * written once per detection run.
     */
    setRootDeviceObject(device, run) {
        const rootDeviceName = 'BSHC';
        const root = { id: device.rootDeviceId, roomId: device.roomId, name: rootDeviceName };
        this.cachedDevices.set(this.bshb.namespace + '.' + device.rootDeviceId, root);
        if (!device.rootDeviceId || run.rootObjects.has(device.rootDeviceId)) {
            return (0, rxjs_1.of)(undefined);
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
        (0, rxjs_1.tap)(() => run.imported.set(device.rootDeviceId, root)), (0, rxjs_1.map)(() => undefined));
    }
    /** Add a new device to its room, or move a device the controller moved to another room. */
    updateDeviceRoom(device, result) {
        if (result.created) {
            this.addRoom(device.id, '', undefined, device.roomId);
            return (0, rxjs_1.of)(undefined);
        }
        if (!result.roomChanged) {
            return (0, rxjs_1.of)(undefined);
        }
        this.bshb.log.info(`Device ${device.id} moved to room ${device.roomId}`);
        const channels = ['', ...(device.deviceServiceIds ?? [])];
        return (0, rxjs_1.from)(channels).pipe((0, rxjs_1.mergeMap)(channel => (0, rxjs_1.from)(this.bshb.deleteChannelFromEnumAsync('rooms', device.id, channel)), BshbDeviceHandler.CONCURRENCY), (0, rxjs_1.last)(undefined, undefined), (0, rxjs_1.tap)(() => channels.forEach(channel => this.addRoom(device.id, channel, undefined, device.roomId))), (0, rxjs_1.map)(() => undefined), (0, rxjs_1.catchError)(err => {
            this.bshb.log.warn(utils_1.Utils.handleError(`Could not move device ${device.id} to room ${device.roomId}`, err));
            return (0, rxjs_1.of)(undefined);
        }));
    }
    checkDeviceServices(run) {
        return this.getBshcClient()
            .getDevicesServices({ timeout: this.long_timeout })
            .pipe((0, rxjs_1.switchMap)(response => {
            this.bshb.log.debug(`Found ${response.parsedResponse ? response.parsedResponse.length : '0'} device services.`);
            return (0, rxjs_1.from)(response.parsedResponse ?? []);
        }), (0, rxjs_1.mergeMap)(deviceService => {
            this.bshb.log.debug(`Check device service ${deviceService.id}`);
            run.deviceServiceIds.add(`${deviceService.deviceId}.${deviceService.id}`);
            const device = run.imported.get(deviceService.deviceId);
            if (!device) {
                this.bshb.log.warn(`Skip device service ${deviceService.id}: device ${deviceService.deviceId} is unknown to the controller or was not imported`);
                return (0, rxjs_1.of)(undefined);
            }
            return this.importChannels(device, deviceService).pipe((0, rxjs_1.catchError)(err => {
                this.bshb.log.warn(utils_1.Utils.handleError(`Could not import device service ${deviceService.id} of device ${deviceService.deviceId}. Skip it`, err));
                return (0, rxjs_1.of)(undefined);
            }));
        }, BshbDeviceHandler.CONCURRENCY), (0, rxjs_1.last)(undefined, undefined), (0, rxjs_1.map)(() => undefined));
    }
    /**
     * Delete objects of devices and device services the controller no longer returns. Only called when all controller
     * requests of the detection run succeeded.
     */
    removeVanished(run) {
        if (run.returnedDeviceIds.size === 0) {
            this.bshb.log.info('Controller returned no devices. Skip removing vanished devices.');
            return rxjs_1.EMPTY;
        }
        const prefix = `${this.bshb.namespace}.`;
        return (0, rxjs_1.from)(this.bshb.getAdapterObjectsAsync()).pipe((0, rxjs_1.map)(objects => {
            const vanished = Object.entries(objects)
                .map(([id, obj]) => [id.startsWith(prefix) ? id.substring(prefix.length) : id, obj])
                .filter(([id, obj]) => this.isVanished(id, obj, run))
                .map(([id]) => id);
            // children of vanished devices are deleted recursively anyway
            return vanished.filter(id => !vanished.some(other => id.startsWith(other + '.')));
        }), (0, rxjs_1.switchMap)(ids => (0, rxjs_1.from)(ids)), (0, rxjs_1.mergeMap)(id => (0, rxjs_1.from)(this.bshb.delObjectAsync(id, { recursive: true })).pipe((0, rxjs_1.tap)(() => {
            this.bshb.log.info(`Removed ${id}: no longer known to the controller`);
            this.forget(id);
        }), (0, rxjs_1.catchError)(err => {
            this.bshb.log.warn(utils_1.Utils.handleError(`Could not remove ${id}`, err));
            return (0, rxjs_1.of)(undefined);
        })), BshbDeviceHandler.CONCURRENCY), (0, rxjs_1.map)(() => undefined));
    }
    isVanished(id, obj, run) {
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
    forget(id) {
        const ns = this.bshb.namespace;
        const below = (key) => key === id || key.startsWith(`${id}.`);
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
    setDeviceObject(device, name) {
        return (0, rxjs_1.from)(this.bshb.getObjectAsync(device.id)).pipe((0, rxjs_1.switchMap)(obj => {
            if (!obj) {
                const created = {
                    type: 'device',
                    common: { name: name },
                    native: { device: device },
                };
                return (0, rxjs_1.from)(this.bshb.setObject(device.id, created)).pipe((0, rxjs_1.tap)(() => this.bshb.objectCache.set(device.id, created)), (0, rxjs_1.map)(() => ({ created: true, roomChanged: false })));
            }
            const repair = !obj.native?.device;
            if (!repair && BshbDeviceHandler.sameDevice(obj.native.device, device)) {
                return (0, rxjs_1.of)({ created: false, roomChanged: false });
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
            };
            return (0, rxjs_1.from)(this.bshb.setObject(device.id, updated)).pipe((0, rxjs_1.tap)(() => this.bshb.objectCache.set(device.id, updated)), 
            // a repaired device was never added to a room
            (0, rxjs_1.map)(() => ({ created: repair, roomChanged: roomChanged })));
        }));
    }
    /** Same controller data, ignoring the frequently changing status (kept up to date by its own state). */
    static sameDevice(a, b) {
        return JSON.stringify({ ...a, status: undefined }) === JSON.stringify({ ...b, status: undefined });
    }
    importChannels(device, deviceService) {
        const id = BshbDeviceHandler.getId(device, deviceService);
        const name = this.getDeviceName(device) + '.' + deviceService.id;
        return this.setObjectNotExistsAsync(id, {
            type: 'channel',
            common: {
                name: name,
            },
            native: { device: device, deviceService: deviceService },
        }).pipe((0, rxjs_1.tap)(obj => {
            if (obj && obj._bshbCreated) {
                this.addRoom(device.id, deviceService.id, undefined, device.roomId);
                this.addFunction(device.id, deviceService.id);
            }
        }), 
        // add fault holder
        (0, rxjs_1.switchMap)(() => this.importSimpleState(id, device, deviceService, 'faults', BshbDeviceHandler.getFaults(deviceService), false)), (0, rxjs_1.switchMap)(() => deviceService.id === 'BatteryLevel'
            ? this.importLowBattery(id, device, deviceService, BshbDeviceHandler.getFaults(deviceService))
            : (0, rxjs_1.of)(undefined)), (0, rxjs_1.tap)(() => {
            this.cachedDeviceServices.set(deviceService.path, {
                device: device,
                deviceService: deviceService,
            });
            this.resyncRequestedPaths.delete(deviceService.path);
        }), (0, rxjs_1.switchMap)(() => this.importStates(id, device, deviceService)));
    }
    importStates(idPrefix, device, deviceService) {
        // device service has a state
        // Only in case we have states
        if (deviceService.state) {
            return (0, rxjs_1.from)(Object.keys(deviceService.state)).pipe((0, rxjs_1.mergeMap)(stateKey => {
                if (stateKey === '@type') {
                    return (0, rxjs_1.of)(undefined);
                }
                return this.importSimpleState(idPrefix, device, deviceService, stateKey, deviceService.state[stateKey]);
            }, BshbDeviceHandler.CONCURRENCY));
        }
        else {
            return (0, rxjs_1.of)(undefined);
        }
    }
    importSimpleState(idPrefix, device, deviceService, stateKey, stateValue, write) {
        const id = idPrefix + '.' + stateKey;
        let name;
        if (deviceService) {
            name = this.getDeviceName(device) + '.' + deviceService.id + '.' + stateKey;
        }
        else {
            name = this.getDeviceName(device) + '.' + stateKey;
        }
        const deviceType = deviceService && deviceService.state ? deviceService.state['@type'] : null;
        const role = bshb_definition_1.BshbDefinition.determineRole(deviceType, stateKey, stateValue);
        const unit = bshb_definition_1.BshbDefinition.determineUnit(deviceType, stateKey);
        const states = bshb_definition_1.BshbDefinition.determineStates(deviceType, stateKey);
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
                type: bshb_definition_1.BshbDefinition.determineType(stateValue),
                role: role,
                read: true,
                write: typeof write === 'undefined' ? bshb_definition_1.BshbDefinition.determineWrite(deviceType, stateKey) : write,
                unit: unit,
                states: states,
            },
            native: { device: device, deviceService: deviceService, state: stateKey },
        }).pipe((0, rxjs_1.switchMap)(() => (0, rxjs_1.from)(this.bshb.setStateChangedAsync(id, { val: this.mapValueToStorage(stateValue), ack: true }))), (0, rxjs_1.map)(() => undefined));
    }
    /** Write faults (and lowBattery for BatteryLevel) of a device service event, only when changed. */
    writeFaults(prefix, device, deviceService, resultEntry) {
        const faults = BshbDeviceHandler.getFaults(resultEntry);
        const writes = [
            (0, rxjs_1.from)(this.bshb.setStateChangedAsync(`${prefix}.faults`, { val: this.mapValueToStorage(faults), ack: true })),
        ];
        if (deviceService.id === 'BatteryLevel') {
            writes.push(this.importLowBattery(prefix, device, deviceService, faults));
        }
        return (0, rxjs_1.concat)(...writes).pipe((0, rxjs_1.last)(undefined, undefined), (0, rxjs_1.map)(() => undefined));
    }
    /**
     * Read-only indicator for a low battery. BatteryLevel has no state, a low battery is only reported as fault.
     */
    importLowBattery(prefix, device, deviceService, faults) {
        const id = `${prefix}.lowBattery`;
        const exists = this.lowBatteryIds.has(id) || this.bshb.objectCache.has(id);
        const create = exists
            ? (0, rxjs_1.of)(undefined)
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
        return create.pipe((0, rxjs_1.tap)(() => this.lowBatteryIds.add(id)), (0, rxjs_1.switchMap)(() => (0, rxjs_1.from)(this.bshb.setStateChangedAsync(id, { val: BshbDeviceHandler.isLowBattery(faults), ack: true }))), (0, rxjs_1.map)(() => undefined));
    }
    static isLowBattery(faults) {
        return faults.some(fault => BshbDeviceHandler.LOW_BATTERY_FAULTS.includes(fault?.type));
    }
    addRoom(deviceId, deviceServiceId, itemId, roomId) {
        if (roomId) {
            const room = this.getRoomById(roomId);
            if (room && room.name) {
                this.addRoomEnum(room.name, deviceId, deviceServiceId, itemId);
            }
        }
    }
    addFunction(deviceId, deviceServiceId, itemId) {
        const name = bshb_definition_1.BshbDefinition.determineFunction(deviceServiceId);
        this.addFunctionEnum(name, deviceId, deviceServiceId, itemId);
    }
    getDeviceName(device) {
        let name = device.name || 'Unknown';
        if (device.deviceModel === 'ROOM_CLIMATE_CONTROL') {
            const room = this.getRoomById(device.roomId);
            name = 'RCC.' + (room?.name || 'Unknown');
        }
        else if (device.deviceModel === 'INTRUSION_DETECTION_SYSTEM') {
            name = 'IDS';
        }
        else if (device.deviceModel === 'SMOKE_DETECTION_SYSTEM') {
            name = 'SDS';
        }
        else if (device.deviceModel === 'VENTILATION_SERVICE') {
            name = 'VS';
        }
        else if (device.deviceModel === 'PRESENCE_SIMULATION_SERVICE') {
            name = 'PSS';
        }
        return name;
    }
    getRoomById(roomId) {
        return this.cachedRooms.get(roomId);
    }
    static getFaults(object) {
        if (object && object.faults && object.faults.entries && object.faults.entries.length > 0) {
            return object.faults.entries;
        }
        else {
            return [];
        }
    }
    static getId(device, deviceService, stateKey) {
        let id;
        if (device) {
            id = device.id + '.' + deviceService.id;
        }
        else {
            id = deviceService.id;
        }
        if (stateKey) {
            return id + '.' + stateKey;
        }
        else {
            return id;
        }
    }
    // This are very special cases where values are not expected/visible/temporary/etc.
    handleBshcUpdateSpecialCases(id, device, deviceService, value) {
        if (id.includes('intrusionDetectionSystem.IntrusionDetectionControl.value')) {
            if (value === 'SYSTEM_DISARMED') {
                this.bshb.setState('intrusionDetectionSystem.IntrusionDetectionControl.remainingTimeUntilArmed', {
                    val: -1,
                    ack: true,
                });
            }
            else if (value === 'SYSTEM_ARMED') {
                this.bshb.setState('intrusionDetectionSystem.IntrusionDetectionControl.remainingTimeUntilArmed', {
                    val: 0,
                    ack: true,
                });
            }
        }
    }
    name() {
        return 'deviceHandler';
    }
}
exports.BshbDeviceHandler = BshbDeviceHandler;
//# sourceMappingURL=bshb-device-handler.js.map