import { expect } from 'chai';
import { lastValueFrom, of } from 'rxjs';
import { BshbClimateHandler } from './bshb-climate-handler';
import { FakeAdapter, fakeBridge } from '../../testing/fakes';

describe('BshbClimateHandler', () => {
  const data = {
    devices: [{ id: 'roomClimateControl_hz_4', deviceServiceIds: ['RoomClimateControl'] }],
    services: [
      {
        id: 'RoomClimateControl',
        deviceId: 'roomClimateControl_hz_4',
        state: { '@type': 'climateControlState', roomControlMode: 'HEATING' },
      },
    ],
    schedules: {
      roomClimateControl_hz_4: {
        id: 'roomClimateControl_hz_4',
        activeScheduleId: 'home',
        scheduleData: [{ id: 'home', name: 'Zuhause', profiles: [], ScheduleType: 'HEATING' }],
      },
    },
  };

  it('does not create the device object, so device detection can fill it (#1137)', async () => {
    const adapter = new FakeAdapter();
    const handler = new BshbClimateHandler(adapter as any, fakeBridge(data));

    await lastValueFrom(handler.handleDetection(), { defaultValue: undefined });

    expect(adapter.objects.get('roomClimateControl_hz_4')).to.equal(undefined);
    expect(adapter.objects.get('roomClimateControl_hz_4.ClimateSchedule.activeScheduleId')).to.not.equal(undefined);
  });

  const setup = async () => {
    const adapter = new FakeAdapter();
    // used by mapValueFromStorage
    (adapter as any).getObject = (_id: string, callback: (err: any, obj: any) => void) => callback(null, null);
    const bridge = fakeBridge(data);
    const client = bridge.getBshcClient();
    const calls = { schedules: 0, activate: 0 };
    const getClimateSchedules = client.getClimateSchedules;
    client.getClimateSchedules = (deviceId: string) => {
      calls.schedules++;
      return getClimateSchedules(deviceId);
    };
    client.activateClimateSchedules = () => {
      calls.activate++;
      return of({ parsedResponse: {} });
    };
    const handler = new BshbClimateHandler(adapter as any, bridge);
    (handler as any).scheduleDebounceMs = 5;
    await lastValueFrom(handler.handleDetection(), { defaultValue: undefined });
    return { adapter, handler, calls };
  };

  const event = (state: any, deviceId = 'roomClimateControl_hz_4') => ({
    '@type': 'DeviceServiceData',
    id: 'RoomClimateControl',
    deviceId,
    state: { '@type': 'climateControlState', ...state },
  });

  const flush = (ms = 40): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

  it('does not activate a schedule when active is set to false', async () => {
    const { handler, calls } = await setup();

    const handled = await lastValueFrom(
      handler.sendUpdateToBshc('bshb.0.roomClimateControl_hz_4.ClimateSchedule.home.active', {
        val: false,
        ack: false,
      } as any)
    );

    expect(handled).to.equal(true);
    expect(calls.activate).to.equal(0);
  });

  it('activates a schedule when active is set to true', async () => {
    const { handler, calls } = await setup();

    await lastValueFrom(
      handler.sendUpdateToBshc('bshb.0.roomClimateControl_hz_4.ClimateSchedule.home.active', {
        val: true,
        ack: false,
      } as any)
    );

    expect(calls.activate).to.equal(1);
  });

  it('refreshes the schedule after activating one', async () => {
    const { handler, calls } = await setup();
    calls.schedules = 0;

    await lastValueFrom(
      handler.sendUpdateToBshc('bshb.0.roomClimateControl_hz_4.ClimateSchedule.activeScheduleId', {
        val: 'away',
        ack: false,
      } as any)
    );
    await flush();

    expect(calls.schedules).to.equal(1);
  });

  it('does not fetch the schedule for temperature changes', async () => {
    const { handler, calls } = await setup();
    calls.schedules = 0;

    handler.handleBshcUpdate(event({ roomControlMode: 'HEATING', setpointTemperature: 21 }));
    handler.handleBshcUpdate(event({ roomControlMode: 'HEATING', setpointTemperature: 21.5 }));
    await flush();

    expect(calls.schedules).to.equal(0);
  });

  it('fetches the schedule once when the room control mode changes', async () => {
    const { handler, calls } = await setup();
    calls.schedules = 0;

    handler.handleBshcUpdate(event({ roomControlMode: 'COOLING' }));
    handler.handleBshcUpdate(event({ roomControlMode: 'HEATING' }));
    handler.handleBshcUpdate(event({ roomControlMode: 'COOLING' }));
    await flush();

    expect(calls.schedules).to.equal(1);
  });

  it('fetches the schedule when the schedule id changes', async () => {
    const { handler, calls } = await setup();
    handler.handleBshcUpdate(event({ roomControlMode: 'HEATING', activeScheduleId: 'home' }));
    await flush();
    calls.schedules = 0;

    handler.handleBshcUpdate(event({ roomControlMode: 'HEATING', activeScheduleId: 'away' }));
    await flush();

    expect(calls.schedules).to.equal(1);
  });

  it('reads no objects from the database for known schedule objects', async () => {
    const { adapter, handler } = await setup();
    await adapter.objectCache.load(adapter as any);
    let reads = 0;
    const getObjectAsync = adapter.getObjectAsync.bind(adapter);
    adapter.getObjectAsync = (id: string) => {
      reads++;
      return getObjectAsync(id);
    };

    handler.handleBshcUpdate(event({ roomControlMode: 'COOLING' }));
    await flush();

    expect(reads).to.equal(0);
  });
});
