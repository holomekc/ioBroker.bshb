import { expect } from 'chai';
import proxyquire from 'proxyquire';
import { FakeAdapter } from './testing/fakes';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Stand-in for utils.Adapter of @iobroker/adapter-core. The controller never answers (no certificates). */
class FakeAdapterBase extends FakeAdapter {
  events: Record<string, (...args: any[]) => any> = {};
  subscribed: string[] = [];
  configUpdates: any[] = [];
  stateHistory: { id: string; val: unknown }[] = [];

  constructor(_options: unknown) {
    super();
  }

  on(event: string, handler: (...args: any[]) => any) {
    this.events[event] = handler;
    return this;
  }

  subscribeStates(pattern: string) {
    this.subscribed.push(pattern);
  }

  async setObjectNotExistsAsync(id: string, obj: any) {
    if (!this.objects.has(id)) {
      this.objects.set(id, obj);
    }
    return { id };
  }

  async setStateAsync(id: string, state: any, ack?: boolean) {
    const value = typeof state === 'object' && state !== null ? state : { val: state, ack: !!ack };
    this.stateHistory.push({ id, val: value.val });
    this.states.set(id, value);
    return { id };
  }

  setState(id: string, state: any, ack?: boolean): void {
    void this.setStateAsync(id, state, ack);
  }

  getForeignObject() {
    // system.certificates never answers: adapter has to come up without controller
  }

  async updateConfig(config: any) {
    this.configUpdates.push(config);
  }
}

const createAdapter = (config: Record<string, unknown>): FakeAdapterBase => {
  const factory = proxyquire('./main', {
    '@iobroker/adapter-core': {
      '@global': true,
      '@noCallThru': true,
      Adapter: FakeAdapterBase,
      getAbsoluteInstanceDataDir: () => '',
    },
  }) as (options: unknown) => FakeAdapterBase;
  const adapter = factory({});
  adapter.config = { identifier: 'test', host: '192.0.2.1', systemPassword: '', rateLimit: 1000, ...config };
  return adapter;
};

const start = async (adapter: FakeAdapterBase) => {
  await adapter.events['ready']();
  await sleep(5);
};

describe('Bshb adapter startup', () => {
  it('subscribes to its states and reports disconnected before the controller is reachable', async () => {
    const adapter = createAdapter({});
    adapter.states.set('info.connection', { val: true, ack: true });

    await start(adapter);

    expect(adapter.subscribed).to.deep.equal(['*']);
    expect(adapter.states.get('info.connection')?.val).to.equal(false);
  });

  it('reports disconnected on unload', async () => {
    const adapter = createAdapter({});
    await start(adapter);
    adapter.states.set('info.connection', { val: true, ack: true });

    let called = false;
    adapter.events['unload'](() => (called = true));
    await sleep(5);

    expect(called).to.equal(true);
    expect(adapter.states.get('info.connection')?.val).to.equal(false);
  });

  it('falls back to rate limit 1000 when the configured value is not a number', async () => {
    const adapter = createAdapter({ rateLimit: 'abc' });

    await start(adapter);

    expect(adapter.config.rateLimit).to.equal(1000);
    expect(adapter.configUpdates).to.deep.include({ rateLimit: 1000 });
  });

  it('parses an old string rate limit', async () => {
    const adapter = createAdapter({ rateLimit: '500' });

    await start(adapter);

    expect(adapter.config.rateLimit).to.equal(500);
  });
});
