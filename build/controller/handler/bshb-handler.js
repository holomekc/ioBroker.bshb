"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.BshbHandler = void 0;
const rxjs_1 = require("rxjs");
const utils_1 = require("../../utils");
/**
 * Abstract handler which can be used to handle the following things:<br/>
 * 1. detecting devices etc.<br/>
 * 2. handle updates from bshc controller.<br/>
 * 3. send messages to bshc controller.<br/>
 *
 * @author Christopher Holomek
 * @since 18.01.2020
 */
class BshbHandler {
    bshb;
    boschSmartHomeBridge;
    long_timeout = 20000;
    enumChain = new rxjs_1.Subject();
    /**
     * Create a new handler
     *
     * @param bshb
     *        adapter main class
     * @param boschSmartHomeBridge
     *        bshb
     */
    constructor(bshb, boschSmartHomeBridge) {
        this.bshb = bshb;
        this.boschSmartHomeBridge = boschSmartHomeBridge;
        this.enumChain
            .pipe((0, rxjs_1.concatMap)(enumObj => {
            const target = [enumObj.deviceId, enumObj.deviceServiceId, enumObj.itemId].filter(Boolean).join('.');
            // defer, so that a synchronous throw is caught per item as well
            return (0, rxjs_1.defer)(() => enumObj.itemId
                ? this.bshb.addStateToEnumAsync(enumObj.type, enumObj.name, enumObj.deviceId, enumObj.deviceServiceId, enumObj.itemId)
                : this.bshb.addChannelToEnumAsync(enumObj.type, enumObj.name, enumObj.deviceId, enumObj.deviceServiceId)).pipe(
            // one failing assignment must not stop all following ones
            (0, rxjs_1.catchError)(err => {
                this.logWarn(`Could not add "${target}" to enum ${enumObj.type} "${enumObj.name}"`, err);
                return rxjs_1.EMPTY;
            }));
        }))
            .subscribe({
            next: () => { },
            error: err => this.bshb.log.warn(utils_1.Utils.handleError('Could not add enum', err)),
        });
    }
    /**
     * Get bshb client
     */
    getBshcClient() {
        return this.boschSmartHomeBridge.getBshcClient();
    }
    addRoomEnum(name, deviceId, deviceServiceId, itemId) {
        if (name) {
            name = name.trim();
            if (name && name.length > 0) {
                this.addEnum('rooms', name, deviceId, deviceServiceId, itemId);
            }
        }
    }
    addFunctionEnum(name, deviceId, deviceServiceId, itemId) {
        if (name) {
            name = name.trim();
            if (name && name.length > 0) {
                this.addEnum('functions', name, deviceId, deviceServiceId, itemId);
            }
        }
    }
    addEnum(type, name, deviceId, deviceServiceId, itemId) {
        this.enumChain.next({
            type: type,
            name: name,
            deviceId: deviceId,
            deviceServiceId: deviceServiceId,
            itemId: itemId,
        });
    }
    mapValueToStorage(value) {
        // arrays are objects as well. null is a valid state value and must not become the string "null"
        if (value !== null && typeof value === 'object') {
            return JSON.stringify(value);
        }
        return value;
    }
    mapValueFromStorage(id, value) {
        return new rxjs_1.Observable(subscriber => {
            if (typeof value === 'string') {
                // in case we see a string we check object.common.type for array or object.
                const handleObject = (object) => {
                    if (object &&
                        object.common &&
                        (object.common.type === 'array' || object.common.type === 'object' || object.common.type === 'json')) {
                        try {
                            subscriber.next(JSON.parse(value));
                            subscriber.complete();
                            return;
                        }
                        catch (e) {
                            if (e instanceof Error) {
                                this.bshb.log.info(`Could not parse value "${value}" for id "${id}". Continue with actual value: ${e.message}`);
                            }
                            else {
                                this.bshb.log.info(`Could not parse value "${value}" for id "${id}". Continue with actual value: ${e}`);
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
                }
                else {
                    this.bshb.getObject(id, (_error, object) => handleObject(object));
                }
            }
            else {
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
    setObjectNotExistsAsync(id, object, options) {
        const cache = this.bshb.objectCache;
        // with a loaded cache all objects of this instance are known: no database read needed
        const existing = cache.loaded
            ? (0, rxjs_1.of)(cache.get(id))
            : (0, rxjs_1.from)(this.bshb.getObjectAsync(id, options));
        return existing.pipe((0, rxjs_1.switchMap)(obj => {
            if (!obj) {
                return (0, rxjs_1.from)(this.bshb.setObject(id, object)).pipe((0, rxjs_1.tap)(o => {
                    if (cache.loaded) {
                        cache.set(id, object);
                    }
                    if (o) {
                        o._bshbCreated = true;
                    }
                }), (0, rxjs_1.map)(o => o));
            }
            else {
                const result = { ...obj, id, _bshbCreated: false };
                const states = object.common?.states;
                if (!states || JSON.stringify(obj.common?.states) === JSON.stringify(states)) {
                    // copy, so that the marker does not end up in the cached object
                    return (0, rxjs_1.of)(result);
                }
                // value lists are generated: existing installations get updated lists, everything else stays untouched
                return (0, rxjs_1.from)(this.bshb.extendObject(id, { common: { states } })).pipe((0, rxjs_1.tap)(() => {
                    if (cache.loaded) {
                        cache.set(id, { ...obj, common: { ...obj.common, states } });
                    }
                }), (0, rxjs_1.map)(() => result));
            }
        }));
    }
    setInitialStateValueIfNotSet(id, state, value) {
        const val = this.mapValueToStorage(value);
        // only set again if a change is detected (or the value was never acknowledged).
        if (!state || state.val !== val || !state.ack) {
            // we do not wait, but a failed write must not end up as unhandled rejection
            Promise.resolve(this.bshb.setState(id, { val: val, ack: true })).catch(err => this.logWarn(`Could not set state "${id}"`, err));
        }
        return (0, rxjs_1.of)(undefined);
    }
    /**
     * Write the value (mapped to storage, ack true) only if it differs from the current state.
     * No prior getStateAsync needed. Errors are logged, the observable always completes.
     *
     * @param id id of the state
     * @param value value as received from the controller
     */
    updateState(id, value) {
        return (0, rxjs_1.from)(this.bshb.setStateChangedAsync(id, { val: this.mapValueToStorage(value), ack: true })).pipe((0, rxjs_1.map)(() => undefined), (0, rxjs_1.catchError)(err => {
            this.logWarn(`Could not update state "${id}"`, err);
            return (0, rxjs_1.of)(undefined);
        }));
    }
    /**
     * Ask the controller for a new detection run, e.g. when an update refers to something unknown.
     *
     * @param reason why a resync is needed (for logging)
     */
    requestResync(reason) {
        this.bshb.log.debug(`Request new detection: ${reason}`);
        this.bshb.resyncRequests.next(reason);
    }
    handleBshcUpdateError(...params) {
        return {
            next: () => this.bshb.log.debug(`Handled update for "${this.name()}" successfully.`),
            error: err => this.logWarn(`Could not handle update for "${this.name()}" with ${params}.`, err),
        };
    }
    handleBshcSendError(...params) {
        return {
            next: () => this.bshb.log.debug(`Send message for "${this.name()}" successfully.`),
            error: err => this.logWarn(`Could not send update for "${this.name()}" with ${params}.`, err),
        };
    }
    logWarn(message, cause) {
        this.bshb.log.warn(utils_1.Utils.handleError(message, cause));
    }
}
exports.BshbHandler = BshbHandler;
//# sourceMappingURL=bshb-handler.js.map