import { expect } from 'chai';
import { BshbIntrusionDetectionHandler } from './bshb-intrusion-detection-handler';
import { FakeAdapter, fakeBridge } from '../../testing/fakes';

const flush = (ms = 20): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

describe('BshbIntrusionDetectionHandler', () => {
  it('logs errors of control updates instead of throwing them unhandled', async () => {
    const adapter = new FakeAdapter();
    adapter.getObjectAsync = () => Promise.reject(new Error('db down'));
    const handler = new BshbIntrusionDetectionHandler(adapter as any, fakeBridge({}));

    handler.handleBshcUpdate({
      '@type': 'DeviceServiceData',
      id: 'IntrusionDetectionControl',
      state: { activeProfile: '0', value: 'SYSTEM_ARMED' },
    });
    await flush();

    expect(adapter.warnings().join('\n')).to.contain('intrusionDetectionHandler');
  });

  it('writes the profile switches of a control update', async () => {
    const adapter = new FakeAdapter();
    (adapter as any).setObjectNotExists = (id: string, obj: any, callback: () => void) =>
      adapter.setObject(id, obj).then(() => callback());
    const handler = new BshbIntrusionDetectionHandler(adapter as any, fakeBridge({}));

    handler.handleBshcUpdate({
      '@type': 'DeviceServiceData',
      id: 'IntrusionDetectionControl',
      state: { activeProfile: '0', value: 'SYSTEM_ARMED' },
    });
    await flush();

    expect(adapter.states.get('intrusionDetectionControl.fullProtection')?.val).to.equal(true);
    expect(adapter.states.get('intrusionDetectionControl.disarmProtection')?.val).to.equal(false);
  });
});
