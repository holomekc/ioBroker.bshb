import { expect } from 'chai';
import { BshbDefinition } from './bshb-definition';
import { STATES } from './definition/states';
import { GENERATED_STATES } from './definition/states-generated';

describe('BshbDefinition.determineStates', () => {
  it('returns generated values for ShutterControl operationState incl. CALIBRATING/MOVING', () => {
    const states = BshbDefinition.determineStates('shutterControlState', 'operationState') as Record<string, string>;
    expect(states).to.deep.equal({
      CALIBRATING: 'CALIBRATING',
      CLOSING: 'CLOSING',
      MOVING: 'MOVING',
      OPENING: 'OPENING',
      STOPPED: 'STOPPED',
    });
  });

  it('keeps hand-written RoomClimateControl operationMode (incl. UNKNOWN)', () => {
    const states = BshbDefinition.determineStates('climateControlState', 'operationMode');
    expect(states).to.deep.equal({
      MANUAL: 'MANUAL',
      AUTOMATIC: 'AUTOMATIC',
      OFF: 'OFF',
      UNKNOWN: 'UNKNOWN',
    });
  });

  it('falls back to generated values for keys missing in a hand-written type', () => {
    const states = BshbDefinition.determineStates('climateControlState', 'nextOperationMode');
    expect(states).to.deep.equal({ AUTOMATIC: 'AUTOMATIC', MANUAL: 'MANUAL', OFF: 'OFF' });
  });

  it('keeps hand-written ValveTappet value list', () => {
    const states = BshbDefinition.determineStates('valveTappetState', 'value');
    expect(states).to.equal(STATES.valveTappetState.value);
    expect(states).to.not.have.property('FIX_MOTOR_LOGIC_REQUESTED');
  });

  it('returns hand-written lists unchanged for every hand-written type/key', () => {
    for (const [type, keys] of Object.entries(STATES)) {
      for (const [key, values] of Object.entries(keys)) {
        expect(BshbDefinition.determineStates(type, key), `${type}.${key}`).to.equal(values);
      }
    }
  });

  it('maps generated values to themselves', () => {
    const states = BshbDefinition.determineStates('doorLockState', 'lockState') as Record<string, string>;
    expect(states).to.not.equal(undefined);
    for (const [k, v] of Object.entries(states)) {
      expect(v).to.equal(k);
    }
  });

  it('returns undefined for unknown type, unknown key and non-enum fields', () => {
    expect(BshbDefinition.determineStates('unknownState', 'value')).to.equal(undefined);
    expect(BshbDefinition.determineStates('shutterControlState', 'unknownKey')).to.equal(undefined);
    expect(BshbDefinition.determineStates('shutterControlState', 'level')).to.equal(undefined);
    expect(BshbDefinition.determineStates(null, 'value')).to.equal(undefined);
  });

  it('does not expose faults lists (faults are arrays)', () => {
    expect(BshbDefinition.determineStates('shutterControlState', 'faults')).to.equal(undefined);
  });
});

describe('GENERATED_STATES', () => {
  it('is sorted by type and key', () => {
    const types = Object.keys(GENERATED_STATES);
    expect(types).to.deep.equal([...types].sort());
    for (const keys of Object.values(GENERATED_STATES)) {
      expect(Object.keys(keys)).to.deep.equal(Object.keys(keys).sort());
    }
  });

  it('contains only non-empty value lists', () => {
    for (const [type, keys] of Object.entries(GENERATED_STATES)) {
      for (const [key, values] of Object.entries(keys)) {
        expect(values.length, `${type}.${key}`).to.be.greaterThan(0);
      }
    }
  });
});
