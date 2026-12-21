"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.BshbAutomationHandler = void 0;
const bshb_handler_1 = require("./bshb-handler");
const ensure_object_1 = require("./ensure-object");
const rxjs_1 = require("rxjs");
const AUTOMATION_STATES = [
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
class BshbAutomationHandler extends bshb_handler_1.BshbHandler {
    automationRegex = /bshb\.\d+\.automations\.(.+?)\.(.+)/;
    handleDetection() {
        return this.detectAutomations().pipe((0, rxjs_1.tap)({
            subscribe: () => this.bshb.log.info('Start detecting automations...'),
            finalize: () => this.bshb.log.info('Detecting automations finished'),
        }));
    }
    handleBshcUpdate(resultEntry) {
        if (resultEntry['@type'] === 'automationRule') {
            // only the changed automation, a full detection per event rewrote all automations
            const update = resultEntry.deleted ? this.removeAutomation(resultEntry.id) : this.writeAutomation(resultEntry);
            update.subscribe(this.handleBshcUpdateError(`id=${resultEntry.id}`));
            return true;
        }
        return false;
    }
    sendUpdateToBshc(id, state) {
        const match = this.automationRegex.exec(id);
        let result = (0, rxjs_1.of)(false);
        if (match) {
            const automationId = match[1];
            const key = match[2];
            this.bshb.log.debug(`Found automation with id=${automationId}, key=${key} and value=${state.val}`);
            if (key === 'trigger') {
                if (!state.val) {
                    // resetting the trigger must not run the automation
                    return (0, rxjs_1.of)(true);
                }
                result = this.getBshcClient()
                    .triggerAutomation(automationId, { timeout: this.long_timeout })
                    .pipe((0, rxjs_1.delay)(1000), (0, rxjs_1.switchMap)(() => (0, rxjs_1.from)(this.bshb.setState(id, {
                    val: false,
                    ack: true,
                }))), (0, rxjs_1.tap)(this.handleBshcSendError(`id=${automationId}, value=${state.val}, key=${key}, automationId=${automationId}`)), (0, rxjs_1.map)(() => true));
            }
            else {
                const idPrefix = 'automations.' + automationId;
                const data = {};
                data['@type'] = 'automationRule';
                data.id = automationId;
                result = (0, rxjs_1.from)(this.addAutomationValue(idPrefix, 'enabled', data)
                    .then(() => this.addAutomationValue(idPrefix, 'name', data))
                    .then(() => this.addAutomationValue(idPrefix, 'automationConditions', data, val => JSON.parse(val)))
                    .then(() => this.addAutomationValue(idPrefix, 'automationTriggers', data, val => JSON.parse(val)))
                    .then(() => this.addAutomationValue(idPrefix, 'automationActions', data, val => JSON.parse(val)))
                    .then(() => this.addAutomationValue(idPrefix, 'conditionLogicalOp', data))).pipe((0, rxjs_1.switchMap)(() => this.getBshcClient().setAutomation(automationId, data, {
                    timeout: this.long_timeout,
                })), (0, rxjs_1.tap)(this.handleBshcSendError(`id=${automationId}, value=${state.val}, data=${JSON.stringify(data)}`)), (0, rxjs_1.map)(() => true));
            }
        }
        return result;
    }
    async addAutomationValue(idPrefix, key, data, mapFnc) {
        const state = await this.bshb.getStateAsync(`${idPrefix}.${key}`);
        if (mapFnc) {
            return (data[key] = mapFnc(state.val));
        }
        else {
            return (data[key] = state.val);
        }
    }
    detectAutomations() {
        return this.ensureObject('automations', {
            type: 'folder',
            common: {
                name: 'automations',
                read: true,
            },
            native: {
                id: 'automations',
            },
        }).pipe((0, rxjs_1.switchMap)(() => this.getBshcClient().getAutomations(undefined, {
            timeout: this.long_timeout,
        })), (0, rxjs_1.switchMap)(response => {
            const automations = response.parsedResponse ?? [];
            return this.deleteMissingAutomations(automations).pipe((0, rxjs_1.switchMap)(() => automations.length ? (0, rxjs_1.forkJoin)(automations.map(a => this.writeAutomation(a, true))) : (0, rxjs_1.of)(undefined)));
        }), (0, rxjs_1.map)(() => undefined));
    }
    /**
     * Creates missing objects of one automation and writes the values contained in the given data. Existing objects
     * are not rewritten (only the name follows a rename).
     *
     * @param automation automation data from the controller (complete or only the changed keys)
     * @param resetTrigger set the trigger state back to false even if it already exists (detection)
     */
    writeAutomation(automation, resetTrigger = false) {
        this.bshb.log.debug(`Found automation ${automation.id}, ${automation.name || 'Unknown'}`);
        const id = `automations.${automation.id}`;
        const automationName = automation.name || automation.id || 'Unknown';
        return this.writeAutomationFolder(id, automation.id, automationName).pipe((0, rxjs_1.switchMap)(() => (0, rxjs_1.from)(AUTOMATION_STATES)), (0, rxjs_1.concatMap)(def => this.ensureObject(`${id}.${def.key}`, {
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
        }).pipe((0, rxjs_1.tap)(created => {
            if (def.key === 'trigger') {
                if (created || resetTrigger) {
                    this.bshb.setState(`${id}.trigger`, { val: false, ack: true });
                }
            }
            else if (def.key in automation) {
                this.bshb.setState(`${id}.${def.key}`, {
                    val: this.mapValueToStorage(automation[def.key]),
                    ack: true,
                });
            }
        }))), (0, rxjs_1.last)(undefined, undefined), (0, rxjs_1.map)(() => undefined));
    }
    writeAutomationFolder(id, automationId, name) {
        return this.getCachedObject(id).pipe((0, rxjs_1.switchMap)(obj => {
            if (!obj) {
                const folder = {
                    type: 'folder',
                    common: { name },
                    native: { id: automationId, name },
                };
                return (0, rxjs_1.from)(this.bshb.setObject(id, folder)).pipe((0, rxjs_1.tap)(() => this.bshb.objectCache.set(id, folder)));
            }
            if (obj.common?.name !== name) {
                return (0, rxjs_1.from)(this.bshb.extendObject(id, { common: { name }, native: { name } })).pipe((0, rxjs_1.tap)(() => this.bshb.objectCache.set(id, {
                    ...obj,
                    common: { ...obj.common, name },
                    native: { ...obj.native, name },
                })));
            }
            return (0, rxjs_1.of)(undefined);
        }));
    }
    deleteMissingAutomations(automations) {
        const known = new Set(automations.map(a => a.id));
        return (0, rxjs_1.defer)(() => this.loadCacheIfNeeded()).pipe((0, rxjs_1.map)(() => [...new Set(this.bshb.objectCache.idsBelow('automations').map(objectId => objectId.split('.')[1]))]), (0, rxjs_1.map)(ids => ids.filter(automationId => !known.has(automationId))), (0, rxjs_1.switchMap)(ids => (ids.length ? (0, rxjs_1.forkJoin)(ids.map(automationId => this.removeAutomation(automationId))) : (0, rxjs_1.of)([]))), (0, rxjs_1.map)(() => undefined));
    }
    removeAutomation(automationId) {
        const id = `automations.${automationId}`;
        return (0, rxjs_1.from)(this.bshb.delObjectAsync(id, { recursive: true })).pipe((0, rxjs_1.tap)(() => {
            [id, ...this.bshb.objectCache.idsBelow(id)].forEach(objectId => this.bshb.objectCache.delete(objectId));
            this.bshb.log.info(`automation with id=${automationId} removed because it does not exist anymore.`);
        }), (0, rxjs_1.catchError)(err => {
            this.logWarn(`Could not delete automation with id=${automationId}`, err);
            return (0, rxjs_1.of)(undefined);
        }));
    }
    ensureObject(id, obj) {
        return (0, ensure_object_1.ensureObject)(this, this.bshb.objectCache, id, obj);
    }
    getCachedObject(id) {
        return this.bshb.objectCache.loaded ? (0, rxjs_1.of)(this.bshb.objectCache.get(id)) : (0, rxjs_1.from)(this.bshb.getObjectAsync(id));
    }
    async loadCacheIfNeeded() {
        if (!this.bshb.objectCache.loaded) {
            await this.bshb.objectCache.load(this.bshb);
        }
    }
    name() {
        return 'automationHandler';
    }
}
exports.BshbAutomationHandler = BshbAutomationHandler;
//# sourceMappingURL=bshb-automation-handler.js.map