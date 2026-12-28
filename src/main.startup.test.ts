import { expect } from 'chai';
import proxyquire from 'proxyquire';
import { FakeAdapter } from './testing/fakes';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Stand-in for utils.Adapter of @iobroker/adapter-core. The controller never answers (no certificates). */
class FakeAdapterBase extends FakeAdapter {
  events: Record<string, (...args: any[]) => any> = {};
  subscribed: string[] = [];
  configUpdates: any[] = [];
  foreignObjects: Record<string, any> = {};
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

  async getForeignObjectAsync(id: string) {
    return this.foreignObjects[id] ?? null;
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

  describe('system password', () => {
    const HEX_SECRET = '0123456789abcdef'.repeat(3);
    const LEGACY_SECRET = 'Zgfr56gFe87jJOM';

    // js-controller decrypts with XOR when a value has no aes prefix, also if it was never encrypted
    const xor = (key: string, value: string) =>
      [...value].map((c, i) => String.fromCharCode(key.charCodeAt(i % key.length) ^ c.charCodeAt(0))).join('');

    const createWithPassword = (options: {
      stored: string;
      loaded: string;
      secret?: string;
      encryptedNative?: string[];
      config?: Record<string, unknown>;
    }) => {
      const adapter = createAdapter({ systemPassword: options.loaded, ...options.config });
      adapter.foreignObjects['system.adapter.bshb.0'] = {
        native: { systemPassword: options.stored },
        encryptedNative: options.encryptedNative ?? ['systemPassword'],
      };
      adapter.foreignObjects['system.config'] = { native: { secret: options.secret ?? HEX_SECRET } };
      return adapter;
    };

    it('is declared as encrypted and protected', () => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const ioPackage = require('../io-package.json');
      expect(ioPackage.encryptedNative).to.deep.equal(['systemPassword']);
      expect(ioPackage.protectedNative).to.deep.equal(['systemPassword']);
    });

    it('recovers and encrypts a password stored in plain text by an older version', async () => {
      const adapter = createWithPassword({ stored: 'My$ecret1', loaded: xor(HEX_SECRET, 'My$ecret1') });

      await start(adapter);

      expect(adapter.config.systemPassword).to.equal('My$ecret1');
      expect(adapter.configUpdates).to.deep.equal([{ systemPassword: 'My$ecret1' }]);
    });

    it('saves the recovered password before any other configuration update', async () => {
      // every update re-encrypts what is stored, which would destroy a plain text password
      const adapter = createWithPassword({
        stored: 'secret',
        loaded: xor(HEX_SECRET, 'secret'),
        config: { rateLimit: '500' },
      });

      await start(adapter);

      expect(adapter.configUpdates).to.deep.equal([{ systemPassword: 'secret' }, { rateLimit: 500 }]);
    });

    it('keeps an encrypted password', async () => {
      const adapter = createWithPassword({ stored: '$/aes-192-cbc:00:11', loaded: 'secret' });

      await start(adapter);

      expect(adapter.config.systemPassword).to.equal('secret');
      expect(adapter.configUpdates).to.deep.equal([]);
    });

    it('keeps an empty password', async () => {
      const adapter = createWithPassword({ stored: '', loaded: '' });

      await start(adapter);

      expect(adapter.configUpdates).to.deep.equal([]);
    });

    it('does nothing if js-controller did not decrypt the password', async () => {
      const adapter = createWithPassword({ stored: 'secret', loaded: 'secret', encryptedNative: [] });

      await start(adapter);

      expect(adapter.config.systemPassword).to.equal('secret');
      expect(adapter.configUpdates).to.deep.equal([]);
    });

    it('recovers a plain text password on systems with an old secret', async () => {
      const adapter = createWithPassword({
        stored: 'MySecret1',
        loaded: xor(LEGACY_SECRET, 'MySecret1'),
        secret: LEGACY_SECRET,
      });

      await start(adapter);

      expect(adapter.config.systemPassword).to.equal('MySecret1');
      expect(adapter.configUpdates).to.deep.equal([{ systemPassword: 'MySecret1' }]);
    });

    it('keeps a password encrypted with an old secret', async () => {
      const adapter = createWithPassword({
        stored: xor(LEGACY_SECRET, 'MySecret1'),
        loaded: 'MySecret1',
        secret: LEGACY_SECRET,
      });

      await start(adapter);

      expect(adapter.config.systemPassword).to.equal('MySecret1');
      expect(adapter.configUpdates).to.deep.equal([]);
    });

    it('starts with the loaded password if the instance object cannot be read', async () => {
      const adapter = createWithPassword({ stored: 'x', loaded: 'secret' });
      adapter.getForeignObjectAsync = () => Promise.reject(new Error('db closed'));

      await start(adapter);

      expect(adapter.config.systemPassword).to.equal('secret');
      expect(adapter.subscribed).to.deep.equal(['*']);
      expect(adapter.warnings().join()).to.contain('db closed');
    });
  });
});
