"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.BshbDefinition = void 0;
/**
 * This class contains definitions for iobroker based on bshb data
 *
 * @author Christopher Holomek
 * @since 27.09.2019
 */
const roles_1 = require("./definition/roles");
const function_1 = require("./definition/function");
const units_1 = require("./definition/units");
const states_1 = require("./definition/states");
const states_generated_1 = require("./definition/states-generated");
const write_1 = require("./definition/write");
class BshbDefinition {
    static determineFunction(value) {
        const func = function_1.FUNCTIONS[value];
        if (func !== null && typeof func !== 'undefined') {
            return func;
        }
        return undefined;
    }
    /**
     * Check if value can be written by type and key. Default is true.
     *
     * @param type
     *        '@type' of bsh
     * @param key
     *        key of a device state
     */
    static determineWrite(type, key) {
        const writeType = write_1.WRITE[type];
        if (writeType !== null && typeof writeType !== 'undefined') {
            const write = writeType[key];
            if (write !== null && typeof write !== 'undefined') {
                return write;
            }
        }
        return true;
    }
    /**
     * Get the type of the specified value from bsh
     *
     * @param value value to determine type for
     */
    static determineType(value) {
        if (Array.isArray(value)) {
            return 'array';
        }
        return typeof value;
    }
    /**
     * Get role of bsh device state
     * @param type
     *        '@type' of bsh
     * @param key
     *        key of a device state
     *@param value
     *       value of a device state
     */
    static determineRole(type, key, value) {
        // faults are always a list. Does not matter which service.
        if (key === 'faults') {
            return 'list';
        }
        const roleType = roles_1.ROLES[type];
        if (roleType !== null && typeof roleType !== 'undefined') {
            const role = roleType[key];
            if (role !== null && typeof role !== 'undefined') {
                return role;
            }
        }
        if (Array.isArray(value)) {
            return 'list';
        }
        return 'state';
    }
    static determineUnit(type, key) {
        const unitType = units_1.UNITS[type];
        if (unitType !== null && typeof unitType !== 'undefined') {
            const unit = unitType[key];
            if (unit !== null && typeof unit !== 'undefined') {
                return unit;
            }
        }
        return undefined;
    }
    static generatedStatesCache = new Map();
    /**
     * Get allowed values of a bsh device state. Hand-written lists win, otherwise
     * the list generated from the public schema is used (value maps to itself).
     *
     * @param type
     *        '@type' of bsh
     * @param key
     *        key of a device state
     */
    static determineStates(type, key) {
        const state = states_1.STATES[type]?.[key];
        if (state !== null && typeof state !== 'undefined') {
            return state;
        }
        if (!Object.hasOwn(states_generated_1.GENERATED_STATES, type) || !Object.hasOwn(states_generated_1.GENERATED_STATES[type], key)) {
            return undefined;
        }
        const cacheKey = `${type}.${key}`;
        let generated = BshbDefinition.generatedStatesCache.get(cacheKey);
        if (!generated) {
            generated = Object.fromEntries(states_generated_1.GENERATED_STATES[type][key].map(value => [value, value]));
            BshbDefinition.generatedStatesCache.set(cacheKey, generated);
        }
        return generated;
    }
}
exports.BshbDefinition = BshbDefinition;
//# sourceMappingURL=bshb-definition.js.map