import { expect } from 'chai';
import { lastValueFrom, of } from 'rxjs';
import { FakeAdapter, fakeBridge } from '../../testing/fakes';

// @iobroker/adapter-core needs a js-controller installation when loaded; the handler only needs the data dir.
const adapterCore = require.resolve('@iobroker/adapter-core');
require.cache[adapterCore] ??= {
  id: adapterCore,
  filename: adapterCore,
  loaded: true,
  exports: { getAbsoluteInstanceDataDir: () => '' },
} as any;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { BshbBackupHandler } = require('./bshb-backup-handler') as typeof import('./bshb-backup-handler');

describe('BshbBackupHandler', () => {
  it('frees the write queue when the READY state never arrives', async () => {
    const adapter = new FakeAdapter();
    adapter.config.systemPassword = 'test';
    const bridge = fakeBridge({});
    bridge.getBshcClient().createBackup = () => of({ parsedResponse: {} });
    const handler = new BshbBackupHandler(adapter as any, bridge);
    (handler as any).readyTimeoutMs = 10;

    const hang = new Promise(resolve => setTimeout(() => resolve('hang'), 200));
    const result = await Promise.race([
      lastValueFrom(handler.sendUpdateToBshc('bshb.0.backup.createBackup', { val: true } as any)),
      hang,
    ]);

    expect(result).to.equal(true);
    expect(adapter.states.get('bshb.0.backup.createBackup')).to.deep.equal({ val: false, ack: true });
    expect(adapter.warnings().join('\n')).to.contain('READY');
  });
});
