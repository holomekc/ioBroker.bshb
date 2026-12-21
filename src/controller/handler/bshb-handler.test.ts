import { expect } from 'chai';
import { lastValueFrom, Observable, of } from 'rxjs';
import { BshbHandler } from './bshb-handler';
import { FakeAdapter, fakeBridge } from '../../testing/fakes';

/** FakeAdapter with call counting, callback getObject and switchable failures. */
class TestAdapter extends FakeAdapter {
  getObjectAsyncCalls = 0;
  getObjectCalls = 0;
  setObjectCalls = 0;
  failSetState = false;
  failSetStateChanged = false;
  failEnumFor = new Set<string>();
  enums: string[] = [];

  async getObjectAsync(id: string): Promise<any> {
    this.getObjectAsyncCalls++;
    return super.getObjectAsync(id);
  }

  getObject(id: string, callback: (err: Error | null, obj?: any) => void): void {
    this.getObjectCalls++;
    void this.getObjectAsync(id).then(obj => callback(null, obj));
  }

  async setObject(id: string, obj: any): Promise<any> {
    this.setObjectCalls++;
    return super.setObject(id, obj);
  }

  setState(id: string, state: any): any {
    if (this.failSetState) {
      return Promise.reject(new Error('db down'));
    }
    super.setState(id, state);
    return Promise.resolve(id);
  }

  async setStateChangedAsync(id: string, state: any): Promise<any> {
    if (this.failSetStateChanged) {
      throw new Error('db down');
    }
    return super.setStateChangedAsync(id, state);
  }

  async addChannelToEnumAsync(...args: any[]): Promise<void> {
    await this.enumCall(args);
  }

  async addStateToEnumAsync(...args: any[]): Promise<void> {
    await this.enumCall(args);
  }

  private async enumCall(args: any[]): Promise<void> {
    if (this.failEnumFor.has(args[1])) {
      throw new Error(`enum ${args[1]} failed`);
    }
    this.enums.push(`${args[0]}:${args[1]}:${args[2]}`);
  }
}

class TestHandler extends BshbHandler {
  name(): string {
    return 'test';
  }

  handleDetection(): Observable<void> {
    return of(undefined);
  }

  handleBshcUpdate(): boolean {
    return false;
  }

  sendUpdateToBshc(): Observable<boolean> {
    return of(false);
  }

  update(id: string, value: any) {
    return this.updateState(id, value);
  }

  resync(reason: string) {
    this.requestResync(reason);
  }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 10));
const run = <T>(o: Observable<T>) => lastValueFrom(o, { defaultValue: undefined });
const stateObj = (type = 'number') => ({
  type: 'state',
  common: { type, role: 'value', read: true, write: false },
  native: {},
});

describe('BshbHandler', () => {
  let adapter: TestAdapter;
  let handler: TestHandler;

  beforeEach(() => {
    adapter = new TestAdapter();
    handler = new TestHandler(adapter as any, fakeBridge({}));
  });

  describe('setInitialStateValueIfNotSet', () => {
    it('updates an existing state when the controller value changed', async () => {
      adapter.states.set('a.b', { val: 1, ack: true });

      await run(handler.setInitialStateValueIfNotSet('a.b', { val: 1, ack: true } as any, 2));
      await settle();

      expect(adapter.states.get('a.b')).to.deep.equal({ val: 2, ack: true });
    });

    it('does not write an unchanged value', async () => {
      const old = { val: 1, ack: true };
      adapter.states.set('a.b', old);

      await run(handler.setInitialStateValueIfNotSet('a.b', old as any, 1));
      await settle();

      expect(adapter.states.get('a.b')).to.equal(old);
    });

    it('compares objects by their storage representation', async () => {
      const old = { val: JSON.stringify({ x: 1 }), ack: true };
      adapter.states.set('a.json', old);

      await run(handler.setInitialStateValueIfNotSet('a.json', old as any, { x: 1 }));
      await settle();
      expect(adapter.states.get('a.json')).to.equal(old);

      await run(handler.setInitialStateValueIfNotSet('a.json', old as any, { x: 2 }));
      await settle();
      expect(adapter.states.get('a.json')).to.deep.equal({ val: JSON.stringify({ x: 2 }), ack: true });
    });

    it('acknowledges an unchanged but unacknowledged value', async () => {
      adapter.states.set('a.b', { val: 1, ack: false });

      await run(handler.setInitialStateValueIfNotSet('a.b', { val: 1, ack: false } as any, 1));
      await settle();

      expect(adapter.states.get('a.b')).to.deep.equal({ val: 1, ack: true });
    });

    it('writes when there is no previous state', async () => {
      await run(handler.setInitialStateValueIfNotSet('a.b', null, 5));
      await settle();

      expect(adapter.states.get('a.b')).to.deep.equal({ val: 5, ack: true });
    });

    it('logs a failed write instead of leaving an unhandled rejection', async () => {
      adapter.failSetState = true;

      await run(handler.setInitialStateValueIfNotSet('a.b', null, 5));
      await run(handler.setInitialStateValueIfNotSet('a.c', { val: 1, ack: true } as any, 2));
      await settle();

      expect(adapter.warnings()).to.have.length(2);
      expect(adapter.warnings()[0]).to.contain('a.b');
    });
  });

  describe('setObjectNotExistsAsync', () => {
    it('reads the database when the cache is not loaded', async () => {
      adapter.objects.set('dev', { type: 'device', common: {}, native: {} });

      const existing = await run(handler.setObjectNotExistsAsync('dev', { type: 'device' } as any));
      const created = await run(handler.setObjectNotExistsAsync('new', { type: 'device' } as any));

      expect(existing?._bshbCreated).to.equal(false);
      expect(created?._bshbCreated).to.equal(true);
      expect(adapter.getObjectAsyncCalls).to.equal(2);
    });

    it('answers from the cache without a database read once loaded', async () => {
      adapter.objects.set('dev', { type: 'device', common: {}, native: { a: 1 } });
      await adapter.objectCache.load(adapter as any);

      const existing = await run(handler.setObjectNotExistsAsync('dev', { type: 'device' } as any));

      expect(existing?._bshbCreated).to.equal(false);
      expect(adapter.getObjectAsyncCalls).to.equal(0);
      expect(adapter.setObjectCalls).to.equal(0);
      // the cached object itself is not polluted with the marker
      expect((adapter.objectCache.get('dev') as any)._bshbCreated).to.equal(undefined);
    });

    it('creates missing objects and remembers them in the cache', async () => {
      await adapter.objectCache.load(adapter as any);
      const obj = { type: 'channel', common: { name: 'x' }, native: {} } as any;

      const first = await run(handler.setObjectNotExistsAsync('dev.ch', obj));
      const second = await run(handler.setObjectNotExistsAsync('dev.ch', obj));

      expect(first?._bshbCreated).to.equal(true);
      expect(second?._bshbCreated).to.equal(false);
      expect(adapter.setObjectCalls).to.equal(1);
      expect(adapter.getObjectAsyncCalls).to.equal(0);
      expect(adapter.objectCache.has('dev.ch')).to.equal(true);
      expect(adapter.objects.get('dev.ch')).to.deep.equal(obj);
    });

    it('adds new value lists to existing states, keeps everything else', async () => {
      adapter.objects.set('dev.s', { type: 'state', common: { name: 'mine', role: 'state' }, native: { x: 1 } });
      await adapter.objectCache.load(adapter as any);
      const states = { A: 'A', B: 'B' };

      await run(
        handler.setObjectNotExistsAsync('dev.s', {
          type: 'state',
          common: { name: 'generated', role: 'state', states },
          native: {},
        } as any)
      );
      await run(
        handler.setObjectNotExistsAsync('dev.s', { type: 'state', common: { name: 'g', role: 'state', states } } as any)
      );

      const obj = adapter.objects.get('dev.s');
      expect(obj.common).to.deep.equal({ name: 'mine', role: 'state', states });
      expect(obj.native).to.deep.equal({ x: 1 });
      expect(adapter.objectCache.get('dev.s')?.common).to.deep.equal({ name: 'mine', role: 'state', states });
      expect(adapter.setObjectCalls).to.equal(0);
    });
  });

  describe('updateState', () => {
    it('writes only changed values, acknowledged and mapped to storage', async () => {
      await run(handler.update('a.b', { x: 1 }));
      const first = adapter.states.get('a.b');
      await run(handler.update('a.b', { x: 1 }));

      expect(first).to.deep.equal({ val: JSON.stringify({ x: 1 }), ack: true });
      expect(adapter.states.get('a.b')).to.equal(first);

      await run(handler.update('a.b', 3));
      expect(adapter.states.get('a.b')).to.deep.equal({ val: 3, ack: true });
    });

    it('logs a failed write and completes', async () => {
      adapter.failSetStateChanged = true;
      let completed = false;

      await new Promise<void>(resolve =>
        handler.update('a.b', 1).subscribe({
          complete: () => {
            completed = true;
            resolve();
          },
          error: () => resolve(),
        })
      );

      expect(completed).to.equal(true);
      expect(adapter.warnings()[0]).to.contain('a.b');
    });
  });

  describe('enums', () => {
    it('keeps assigning enums after one assignment failed', async () => {
      adapter.failEnumFor.add('Bad');

      handler.addRoomEnum('Bad', 'dev1', 'svc');
      handler.addRoomEnum('Kitchen', 'dev2', 'svc');
      handler.addFunctionEnum('Light', 'dev3', 'svc', 'item');
      await settle();

      expect(adapter.enums).to.deep.equal(['rooms:Kitchen:dev2', 'functions:Light:dev3']);
      expect(adapter.warnings()).to.have.length(1);
      expect(adapter.warnings()[0]).to.contain('Bad');
    });
  });

  describe('requestResync', () => {
    it('forwards the reason to the controller', () => {
      const reasons: string[] = [];
      adapter.resyncRequests.subscribe(r => reasons.push(r));

      handler.resync('unknown device x');

      expect(reasons).to.deep.equal(['unknown device x']);
    });
  });

  describe('mapValueToStorage', () => {
    it('keeps null and undefined instead of turning them into strings', () => {
      expect(handler.mapValueToStorage(null)).to.equal(null);
      expect(handler.mapValueToStorage(undefined)).to.equal(undefined);
      expect(handler.mapValueToStorage([1, 2])).to.equal('[1,2]');
      expect(handler.mapValueToStorage({ a: 1 })).to.equal('{"a":1}');
      expect(handler.mapValueToStorage('s')).to.equal('s');
    });
  });

  describe('mapValueFromStorage', () => {
    it('parses json strings of object states', async () => {
      adapter.objects.set('a.json', stateObj('object'));
      adapter.objects.set('a.str', stateObj('string'));

      expect(await run(handler.mapValueFromStorage('a.json', '{"a":1}'))).to.deep.equal({ a: 1 });
      expect(await run(handler.mapValueFromStorage('a.str', '{"a":1}'))).to.equal('{"a":1}');
      expect(await run(handler.mapValueFromStorage('a.json', 'not json'))).to.equal('not json');
      expect(await run(handler.mapValueFromStorage('a.json', 5))).to.equal(5);
    });

    it('uses the object cache instead of the database once loaded', async () => {
      adapter.objects.set('a.json', stateObj('array'));
      await adapter.objectCache.load(adapter as any);

      expect(await run(handler.mapValueFromStorage('a.json', '[1]'))).to.deep.equal([1]);
      expect(adapter.getObjectCalls).to.equal(0);
    });

    it('falls back to the database for objects missing in the cache', async () => {
      await adapter.objectCache.load(adapter as any);
      adapter.objects.set('late.json', stateObj('json'));

      expect(await run(handler.mapValueFromStorage('late.json', '{"b":2}'))).to.deep.equal({ b: 2 });
      expect(adapter.getObjectCalls).to.equal(1);
    });
  });
});
