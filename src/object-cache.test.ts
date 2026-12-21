import { expect } from 'chai';
import { ObjectCache } from './object-cache';

describe('ObjectCache', () => {
  const adapter = {
    namespace: 'bshb.0',
    getAdapterObjectsAsync: async () => ({
      'bshb.0.dev1': { _id: 'bshb.0.dev1', type: 'device', common: {}, native: {} },
      'bshb.0.dev1.svc': { _id: 'bshb.0.dev1.svc', type: 'channel', common: {}, native: {} },
    }),
  };

  it('is not loaded until load() and answers undefined then', () => {
    const cache = new ObjectCache();
    expect(cache.loaded).to.equal(false);
    expect(cache.get('dev1')).to.equal(undefined);
  });

  it('loads all adapter objects once, keyed by id without namespace', async () => {
    const cache = new ObjectCache();
    await cache.load(adapter as any);
    expect(cache.loaded).to.equal(true);
    expect(cache.get('dev1')?.type).to.equal('device');
    expect(cache.has('dev1.svc')).to.equal(true);
    expect(cache.idsBelow('dev1')).to.deep.equal(['dev1.svc']);
  });

  it('tracks set and delete', async () => {
    const cache = new ObjectCache();
    await cache.load(adapter as any);
    cache.set('dev2', { type: 'device', common: {}, native: {} } as any);
    cache.delete('dev1');
    expect(cache.has('dev2')).to.equal(true);
    expect(cache.has('dev1')).to.equal(false);
  });
});
