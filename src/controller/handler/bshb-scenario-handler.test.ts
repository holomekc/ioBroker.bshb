import { expect } from 'chai';
import { lastValueFrom, of } from 'rxjs';
import { BshbScenarioHandler } from './bshb-scenario-handler';
import { FakeAdapter, fakeBridge } from '../../testing/fakes';

describe('BshbScenarioHandler', () => {
  it('removes every scenario that was deleted on the controller', async () => {
    const adapter = new FakeAdapter();
    adapter.getStatesOfAsync = async () =>
      ['s1', 's2', 's3'].map(id => ({ _id: `bshb.0.scenarios.${id}`, native: { id } }));
    const bridge = fakeBridge({});
    bridge.getBshcClient().getScenarios = () => of({ parsedResponse: [{ id: 's2', name: 'Kino' }] });
    const handler = new BshbScenarioHandler(adapter as any, bridge);

    await lastValueFrom(handler.handleDetection(), { defaultValue: undefined });

    const removed = adapter.logs.filter(l => l.level === 'info' && l.msg.includes('removed')).map(l => l.msg);
    expect(removed).to.have.length(2);
    expect(adapter.objects.get('scenarios.s2')?.common.name).to.equal('Kino');
  });
});
