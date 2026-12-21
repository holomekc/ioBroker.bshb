/**
 * This class contains definitions for iobroker based on bshb data
 *
 * @author Christopher Holomek
 * @since 27.09.2019
 */
import { ROLES } from './definition/roles';
import { FUNCTIONS } from './definition/function';
import { UNITS } from './definition/units';
import { STATES } from './definition/states';
import { GENERATED_STATES } from './definition/states-generated';
import { WRITE } from './definition/write';

export class BshbDefinition {
  public static determineFunction(value: string): string {
    const func = FUNCTIONS[value];
    if (func !== null && typeof func !== 'undefined') {
      return func;
    }
    return undefined as unknown as string;
  }

  /**
   * Check if value can be written by type and key. Default is true.
   *
   * @param type
   *        '@type' of bsh
   * @param key
   *        key of a device state
   */
  public static determineWrite(type: string, key: string): boolean {
    const writeType = WRITE[type];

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
  public static determineType(value: any): 'number' | 'string' | 'boolean' | 'array' | 'object' | 'mixed' {
    if (Array.isArray(value)) {
      return 'array';
    }
    return typeof value as 'number' | 'string' | 'boolean' | 'array' | 'object' | 'mixed';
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
  public static determineRole(type: string, key: string, value: any): string {
    // faults are always a list. Does not matter which service.
    if (key === 'faults') {
      return 'list';
    }

    const roleType = ROLES[type];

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

  public static determineUnit(type: string, key: string): string | undefined {
    const unitType = UNITS[type];

    if (unitType !== null && typeof unitType !== 'undefined') {
      const unit = unitType[key];

      if (unit !== null && typeof unit !== 'undefined') {
        return unit;
      }
    }

    return undefined;
  }

  private static readonly generatedStatesCache = new Map<string, Record<string, string>>();

  /**
   * Get allowed values of a bsh device state. Hand-written lists win, otherwise
   * the list generated from the public schema is used (value maps to itself).
   *
   * @param type
   *        '@type' of bsh
   * @param key
   *        key of a device state
   */
  static determineStates(type: any, key: string): Record<string, string> | string | undefined {
    const state = STATES[type]?.[key];
    if (state !== null && typeof state !== 'undefined') {
      return state;
    }

    if (!Object.hasOwn(GENERATED_STATES, type) || !Object.hasOwn(GENERATED_STATES[type], key)) {
      return undefined;
    }

    const cacheKey = `${type}.${key}`;
    let generated = BshbDefinition.generatedStatesCache.get(cacheKey);
    if (!generated) {
      generated = Object.fromEntries(GENERATED_STATES[type][key].map(value => [value, value]));
      BshbDefinition.generatedStatesCache.set(cacheKey, generated);
    }
    return generated;
  }
}
