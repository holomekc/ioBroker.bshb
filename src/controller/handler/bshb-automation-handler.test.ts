import { expect } from 'chai';
import { lastValueFrom, of } from 'rxjs';
import { BshbAutomationHandler } from './bshb-automation-handler';
import { FakeAdapter, fakeBridge } from '../../testing/fakes';

const flush = (ms = 20): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const automation = (id: string, name: string, enabled = true) => ({
  '@type': 'automationRule',
  id,
  name,
  enabled,
  automationConditions: [],
  automationTriggers: [{ type: 'x' }],
  automationActions: [],
  conditionLogicalOp: 'AND',
});

describe('BshbAutomationHandler', () => {
  const setup = async (automations: any[]) => {
    const adapter = new FakeAdapter();
    await adapter.objectCache.load(adapter as any);
    const bridge = fakeBridge({});
    const client = bridge.getBshcClient();
    const calls = { getAutomations: 0, triggerAutomation: 0 };
    client.getAutomations = () => {
      calls.getAutomations++;
      return of({ parsedResponse: automations });
    };
    client.triggerAutomation = () => {
      calls.triggerAutomation++;
      return of({ parsedResponse: {} });
    };
    const handler = new BshbAutomationHandler(adapter as any, bridge);
    const detect = () => lastValueFrom(handler.handleDetection(), { defaultValue: undefined });
    return { adapter, handler, calls, detect };
  };

  it('creates objects and states of automations', async () => {
    const { adapter, detect } = await setup([automation('a1', 'Licht')]);

    await detect();

    expect(adapter.objects.get('automations.a1')?.common.name).to.equal('Licht');
    expect(adapter.states.get('automations.a1.enabled')?.val).to.equal(true);
    expect(adapter.states.get('automations.a1.automationTriggers')?.val).to.equal('[{"type":"x"}]');
    expect(adapter.states.get('automations.a1.trigger')?.val).to.equal(false);
  });

  it('removes automations that were deleted on the controller', async () => {
    const automations = [automation('a1', 'Licht'), automation('a2', 'Rollo')];
    const { adapter, detect } = await setup(automations);
    await detect();

    automations.pop();
    await detect();

    expect(adapter.objects.get('automations.a1')).to.not.equal(undefined);
    expect([...adapter.objects.keys()].filter(id => id.startsWith('automations.a2'))).to.deep.equal([]);
    expect(adapter.warnings()).to.deep.equal([]);
  });

  it('removes deleted automations with a freshly loaded cache', async () => {
    const automations = [automation('a1', 'Licht'), automation('a2', 'Rollo')];
    const { adapter, detect } = await setup(automations);
    await detect();
    await adapter.objectCache.load(adapter as any);

    automations.shift();
    await detect();

    expect([...adapter.objects.keys()].filter(id => id.startsWith('automations.a1'))).to.deep.equal([]);
    expect(adapter.objects.get('automations.a2')).to.not.equal(undefined);
  });

  it('does not trigger an automation when trigger is set to false', async () => {
    const { handler, calls } = await setup([]);

    const handled = await lastValueFrom(
      handler.sendUpdateToBshc('bshb.0.automations.a1.trigger', { val: false, ack: false } as any)
    );

    expect(handled).to.equal(true);
    expect(calls.triggerAutomation).to.equal(0);
  });

  describe('events', () => {
    it('updates only the changed automation without a new detection', async () => {
      const { adapter, handler, calls, detect } = await setup([automation('a1', 'Licht'), automation('a2', 'Rollo')]);
      await detect();
      const writes: string[] = [];
      const setObject = adapter.setObject.bind(adapter);
      adapter.setObject = async (id: string, obj: any) => {
        writes.push(id);
        return setObject(id, obj);
      };

      handler.handleBshcUpdate(automation('a1', 'Licht', false));
      await flush();

      expect(calls.getAutomations).to.equal(1);
      expect(writes).to.deep.equal([]);
      expect(adapter.states.get('automations.a1.enabled')?.val).to.equal(false);
    });

    it('follows a rename', async () => {
      const { adapter, handler, detect } = await setup([automation('a1', 'Licht')]);
      await detect();

      handler.handleBshcUpdate(automation('a1', 'Licht Flur'));
      await flush();

      expect(adapter.objects.get('automations.a1')?.common.name).to.equal('Licht Flur');
      expect(adapter.states.get('automations.a1.name')?.val).to.equal('Licht Flur');
    });

    it('creates a new automation', async () => {
      const { adapter, handler, detect } = await setup([]);
      await detect();

      handler.handleBshcUpdate(automation('a3', 'Neu'));
      await flush();

      expect(adapter.objects.get('automations.a3.enabled')).to.not.equal(undefined);
      expect(adapter.states.get('automations.a3.name')?.val).to.equal('Neu');
    });

    it('removes a deleted automation', async () => {
      const { adapter, handler, detect } = await setup([automation('a1', 'Licht')]);
      await detect();

      handler.handleBshcUpdate({ '@type': 'automationRule', id: 'a1', deleted: true });
      await flush();

      expect([...adapter.objects.keys()].filter(id => id.startsWith('automations.a1'))).to.deep.equal([]);
    });

    it('logs errors instead of throwing them unhandled', async () => {
      const { adapter, handler, detect } = await setup([]);
      await detect();
      adapter.setObject = () => Promise.reject(new Error('db down'));

      handler.handleBshcUpdate(automation('a4', 'Kaputt'));
      await flush();

      expect(adapter.warnings().join('\n')).to.contain('automationHandler');
    });
  });
});
