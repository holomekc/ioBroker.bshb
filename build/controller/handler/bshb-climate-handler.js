"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.BshbClimateHandler = void 0;
const bshb_handler_1 = require("./bshb-handler");
const rxjs_1 = require("rxjs");
const bshb_definition_1 = require("../../bshb-definition");
const ensure_object_1 = require("./ensure-object");
class BshbClimateHandler extends bshb_handler_1.BshbHandler {
    climateTextActivateRegex = /bshb\.\d+\.(roomClimateControl_hz_\d+)\.ClimateSchedule\.activeScheduleId/;
    climateSwitchActivateRegex = /bshb\.\d+\.(roomClimateControl_hz_\d+)\.ClimateSchedule\.(.*?)\.active/;
    /** RoomClimateControl changes come in bursts (setpoint, valves, ...); fetch the schedule once per burst */
    scheduleDebounceMs = 1000;
    /** last seen schedule relevant part of the RoomClimateControl state per device */
    scheduleFingerprints = new Map();
    /** last seen room control mode per device */
    roomControlModes = new Map();
    scheduleRequests$ = new rxjs_1.Subject();
    constructor(bshb, boschSmartHomeBridge) {
        super(bshb, boschSmartHomeBridge);
        this.scheduleRequests$
            .pipe((0, rxjs_1.groupBy)(request => request.deviceId), (0, rxjs_1.mergeMap)(requests => requests.pipe((0, rxjs_1.debounce)(() => (0, rxjs_1.timer)(this.scheduleDebounceMs)), (0, rxjs_1.switchMap)(request => this.getAndProcessDeviceSchedule(request.deviceId, request.roomControlMode).pipe((0, rxjs_1.last)(undefined, undefined), (0, rxjs_1.tap)(this.handleBshcUpdateError(`deviceId=${request.deviceId}`)), (0, rxjs_1.catchError)(() => {
            // fetch again with the next event
            this.scheduleFingerprints.delete(request.deviceId);
            return rxjs_1.EMPTY;
        }))))), (0, rxjs_1.takeUntil)(this.bshb.alive))
            .subscribe();
    }
    handleDetection() {
        return this.detectClimateSchedules().pipe((0, rxjs_1.tap)({
            subscribe: () => this.bshb.log.info('Start detecting climate schedules...'),
            finalize: () => this.bshb.log.info('Detecting climate schedules finished'),
        }));
    }
    handleBshcUpdate(resultEntry) {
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
    sendUpdateToBshc(id, state) {
        const matchTextActivate = this.climateTextActivateRegex.exec(id);
        const matchSwitchActivate = this.climateSwitchActivateRegex.exec(id);
        let result = (0, rxjs_1.of)(false);
        if (matchTextActivate) {
            this.bshb.log.debug(`Found climate trigger with deviceId=${matchTextActivate[1]}, value=${state.val}`);
            result = this.mapValueFromStorage(id, state.val).pipe((0, rxjs_1.switchMap)(val => this.getBshcClient().activateClimateSchedules(matchTextActivate[1], val)), (0, rxjs_1.tap)(() => this.requestSchedule(matchTextActivate[1])), (0, rxjs_1.tap)(this.handleBshcSendError(`deviceId=${matchTextActivate[1]}, value=${state.val}`)), (0, rxjs_1.map)(() => true));
        }
        else if (matchSwitchActivate) {
            if (!state.val) {
                // switching a schedule off is not possible, only another one on. false must not activate it.
                return (0, rxjs_1.of)(true);
            }
            this.bshb.log.debug(`Found climate trigger with deviceId=${matchSwitchActivate[1]}, id=${matchSwitchActivate[2]}, value=${state.val}`);
            result = this.getBshcClient()
                .activateClimateSchedules(matchSwitchActivate[1], matchSwitchActivate[2])
                .pipe((0, rxjs_1.tap)(() => this.requestSchedule(matchSwitchActivate[1])), (0, rxjs_1.tap)(this.handleBshcSendError(`deviceId=${matchSwitchActivate[1]}, id=${matchSwitchActivate[2]}, value=${state.val}`)), (0, rxjs_1.map)(() => true));
        }
        return result;
    }
    detectClimateSchedules() {
        return this.getBshcClient()
            .getDevices()
            .pipe((0, rxjs_1.switchMap)(devices => (0, rxjs_1.from)(devices.parsedResponse)), (0, rxjs_1.filter)(device => device.deviceServiceIds.includes('RoomClimateControl')), (0, rxjs_1.mergeMap)(device => this.getBshcClient()
            .getDeviceServices(device.id, 'RoomClimateControl')
            .pipe((0, rxjs_1.map)(d => d.parsedResponse), (0, rxjs_1.map)(data => {
            let rcc;
            if (Array.isArray(data)) {
                rcc = data[0];
            }
            else {
                rcc = data;
            }
            return rcc;
        }), (0, rxjs_1.filter)(rcc => rcc !== null && typeof rcc !== 'undefined'), (0, rxjs_1.tap)(rcc => {
            this.scheduleFingerprints.set(device.id, this.scheduleFingerprint(rcc.state));
            this.roomControlModes.set(device.id, rcc?.state?.roomControlMode);
        }), (0, rxjs_1.filter)(rcc => this.hasSchedule(rcc?.state?.roomControlMode)), (0, rxjs_1.mergeMap)(rcc => this.getAndProcessDeviceSchedule(device.id, rcc.state.roomControlMode)))));
    }
    /** fetch the schedule of the device (debounced), e.g. to show which schedule is active after activating one */
    requestSchedule(deviceId) {
        this.scheduleRequests$.next({ deviceId, roomControlMode: this.roomControlModes.get(deviceId) });
    }
    hasSchedule(roomControlMode) {
        return roomControlMode === 'HEATING' || roomControlMode === 'COOLING';
    }
    scheduleFingerprint(state) {
        return JSON.stringify([state?.roomControlMode, state?.activeScheduleId, state?.scheduleId, state?.schedule]);
    }
    ensureObject(id, obj) {
        return (0, ensure_object_1.ensureObject)(this, this.bshb.objectCache, id, obj);
    }
    getAndProcessDeviceSchedule(deviceId, roomControlModel) {
        return this.getBshcClient()
            .getClimateSchedules(deviceId, roomControlModel)
            .pipe((0, rxjs_1.map)(d => d.parsedResponse), (0, rxjs_1.switchMap)(schedule => this.processDeviceSchedule(deviceId, schedule)));
    }
    processDeviceSchedule(deviceId, schedule) {
        // The device object itself belongs to device detection. Creating it here without controller data left it
        // incomplete forever (#1137).
        return this.ensureObject(`${deviceId}.ClimateSchedule`, {
            type: 'channel',
            common: {
                name: 'ClimateSchedule',
            },
            native: {},
        }).pipe((0, rxjs_1.switchMap)(() => {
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
            }).pipe((0, rxjs_1.tap)(() => this.bshb.setState(id, {
                val: this.mapValueToStorage(schedule.activeScheduleId),
                ack: true,
            })));
        }), (0, rxjs_1.switchMap)(() => (0, rxjs_1.from)(schedule.scheduleData)), (0, rxjs_1.mergeMap)(data => this.ensureObject(`${deviceId}.ClimateSchedule.${data.id}`, {
            type: 'folder',
            common: {
                name: data.name || data.id,
            },
            native: {},
        }).pipe((0, rxjs_1.switchMap)(() => {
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
            }).pipe((0, rxjs_1.tap)(() => this.bshb.setState(id, {
                val: this.mapValueToStorage(data.profiles),
                ack: true,
            })));
        }), (0, rxjs_1.switchMap)(() => {
            const id = `${deviceId}.ClimateSchedule.${data.id}.ScheduleType`;
            return this.ensureObject(id, {
                type: 'state',
                common: {
                    name: 'ScheduleType',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                    states: bshb_definition_1.BshbDefinition.determineStates('ClimateSchedule', 'ScheduleType'),
                },
                native: {},
            }).pipe((0, rxjs_1.tap)(() => this.bshb.setState(id, {
                val: this.mapValueToStorage(data.attributeExtensionMap?.ScheduleType),
                ack: true,
            })));
        }), (0, rxjs_1.switchMap)(() => {
            const id = `${deviceId}.ClimateSchedule.${data.id}.ClimateRoomControlMode`;
            return this.ensureObject(id, {
                type: 'state',
                common: {
                    name: 'ClimateRoomControlMode',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                    states: bshb_definition_1.BshbDefinition.determineStates('climateControlState', 'roomControlMode'),
                },
                native: {},
            }).pipe((0, rxjs_1.tap)(() => this.bshb.setState(id, {
                val: this.mapValueToStorage(data.attributeExtensionMap?.ClimateRoomControlMode),
                ack: true,
            })));
        }), (0, rxjs_1.switchMap)(() => {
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
            }).pipe((0, rxjs_1.tap)(() => this.bshb.setState(id, {
                val: this.mapValueToStorage(data.id === schedule.activeScheduleId),
                ack: true,
            })));
        }))));
    }
    name() {
        return 'climateHandler';
    }
}
exports.BshbClimateHandler = BshbClimateHandler;
//# sourceMappingURL=bshb-climate-handler.js.map