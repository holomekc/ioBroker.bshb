import { expect } from 'chai';
import { lastValueFrom, of } from 'rxjs';
import { BshbWaterAlarmHandler } from './bshb-water-alarm-handler';
import { FakeAdapter, fakeBridge } from '../../testing/fakes';

describe('BshbWaterAlarmHandler', () => {
  const setup = () => {
    const adapter = new FakeAdapter();
    const bridge = fakeBridge({});
    const calls = { mute: 0 };
    bridge.getBshcClient().muteWaterAlarm = () => {
      calls.mute++;
      return of({ parsedResponse: {} });
    };
    return { adapter, calls, handler: new BshbWaterAlarmHandler(adapter as any, bridge) };
  };

  it('does not mute the alarm when mute is set to false', async () => {
    const { handler, calls } = setup();

    const handled = await lastValueFrom(
      handler.sendUpdateToBshc('bshb.0.waterAlarm.waterAlarmSystemState.mute', { val: false, ack: false } as any)
    );

    expect(handled).to.equal(true);
    expect(calls.mute).to.equal(0);
  });

  it('mutes the alarm when mute is set to true', async () => {
    const { adapter, handler, calls } = setup();

    await lastValueFrom(
      handler.sendUpdateToBshc('bshb.0.waterAlarm.waterAlarmSystemState.mute', { val: true, ack: false } as any)
    );

    expect(calls.mute).to.equal(1);
    expect(adapter.states.get('bshb.0.waterAlarm.waterAlarmSystemState.mute')?.val).to.equal(false);
  });
});
