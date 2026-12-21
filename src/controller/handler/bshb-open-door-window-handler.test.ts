import { expect } from 'chai';
import { lastValueFrom, of } from 'rxjs';
import { BshbOpenDoorWindowHandler } from './bshb-open-door-window-handler';
import { FakeAdapter, fakeBridge } from '../../testing/fakes';

describe('BshbOpenDoorWindowHandler', () => {
  const openWindows = {
    allDoors: [{ name: 'Haustür' }],
    openDoors: [],
    unknownDoors: [],
    allWindows: [{ name: 'Bad' }, { name: 'Küche' }],
    openWindows: [{ name: 'Bad' }],
    unknownWindows: [],
    allOthers: [],
    openOthers: [],
    unknownOthers: [],
  };

  const setup = () => {
    const adapter = new FakeAdapter();
    const bridge = fakeBridge({});
    bridge.getBshcClient().getOpenWindows = () => of({ parsedResponse: openWindows });
    return { adapter, handler: new BshbOpenDoorWindowHandler(adapter as any, bridge) };
  };

  it('creates the openDoorsAndWindows folder', async () => {
    const { adapter, handler } = setup();

    await lastValueFrom(handler.handleDetection(), { defaultValue: undefined });

    expect(adapter.objects.get('openDoorsAndWindows')?.type).to.equal('folder');
  });

  it('writes lists and counts', async () => {
    const { adapter, handler } = setup();

    await lastValueFrom(handler.handleDetection(), { defaultValue: undefined });

    expect(adapter.states.get('openDoorsAndWindows.windows.open')?.val).to.equal('["Bad"]');
    expect(adapter.states.get('openDoorsAndWindows.all.allCount')?.val).to.equal(3);
  });
});

describe('BshbOpenDoorWindowHandler events', () => {
  it('refreshes once for a burst of shutter contact events', async () => {
    const adapter = new FakeAdapter();
    const bridge = fakeBridge({});
    let calls = 0;
    bridge.getBshcClient().getOpenWindows = () => {
      calls++;
      return of({ parsedResponse: {} });
    };
    const handler = new BshbOpenDoorWindowHandler(adapter as any, bridge);
    (handler as any).refreshDebounceMs = 5;

    for (let i = 0; i < 5; i++) {
      expect(handler.handleBshcUpdate({ '@type': 'DeviceServiceData', id: 'ShutterContact' })).to.equal(true);
    }
    await new Promise(resolve => setTimeout(resolve, 30));

    expect(calls).to.equal(1);
  });
});
