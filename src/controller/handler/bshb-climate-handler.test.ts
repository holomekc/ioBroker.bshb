import { expect } from 'chai';
import { lastValueFrom } from 'rxjs';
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
});
