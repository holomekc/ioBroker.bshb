import { expect } from 'chai';
import { lastValueFrom } from 'rxjs';
import { BshbDeviceHandler } from './bshb-device-handler';
import { FakeAdapter, fakeBridge } from '../../testing/fakes';

const rcc = {
  '@type': 'device',
  id: 'roomClimateControl_hz_4',
  rootDeviceId: '64-da-a0-00-00-01',
  deviceModel: 'ROOM_CLIMATE_CONTROL',
  roomId: 'hz_4',
  name: '-RoomClimateControl-',
  status: 'AVAILABLE',
  deviceServiceIds: ['RoomClimateControl', 'TemperatureLevel'],
};

const rccService = {
  '@type': 'DeviceServiceData',
  id: 'TemperatureLevel',
  deviceId: 'roomClimateControl_hz_4',
  path: '/devices/roomClimateControl_hz_4/services/TemperatureLevel',
  state: { '@type': 'temperatureLevelState', temperature: 21.5 },
};

const plug = {
  '@type': 'device',
  id: 'hdm:ZigBee:000d6f000aaaaaaa',
  rootDeviceId: '64-da-a0-00-00-01',
  deviceModel: 'PSM',
  roomId: 'hz_1',
  name: 'Plug',
  status: 'AVAILABLE',
  deviceServiceIds: ['PowerSwitch'],
};

const plugService = {
  '@type': 'DeviceServiceData',
  id: 'PowerSwitch',
  deviceId: 'hdm:ZigBee:000d6f000aaaaaaa',
  path: '/devices/hdm:ZigBee:000d6f000aaaaaaa/services/PowerSwitch',
  state: { '@type': 'powerSwitchState', switchState: 'ON' },
};

const rooms = [
  { id: 'hz_1', name: 'Wohnzimmer' },
  { id: 'hz_4', name: 'Bad' },
];

const detect = (adapter: FakeAdapter, data: Parameters<typeof fakeBridge>[0]) => {
  const handler = new BshbDeviceHandler(adapter as any, fakeBridge(data));
  return lastValueFrom(handler.handleDetection(), { defaultValue: undefined });
};

describe('BshbDeviceHandler detection', () => {
  it('repairs a device object that exists without native.device (#1137)', async () => {
    const adapter = new FakeAdapter();
    // left behind by the climate handler before device detection ever saw this device
    adapter.objects.set('roomClimateControl_hz_4', { type: 'device', common: {}, native: {} });

    await detect(adapter, { rooms, devices: [rcc], services: [rccService] });

    const device = adapter.objects.get('roomClimateControl_hz_4');
    expect(device.native.device.id).to.equal('roomClimateControl_hz_4');
    expect(device.common.name).to.equal('RCC.Bad');
    expect(adapter.objects.get('roomClimateControl_hz_4.TemperatureLevel.temperature')).to.not.equal(undefined);
    expect(adapter.warnings().join('\n')).to.not.contain('Failure during detection');
  });

  it('keeps importing other devices when one device service cannot be imported', async () => {
    const adapter = new FakeAdapter();
    // device object of the controller exists, but is unusable and the device is unknown to the controller
    adapter.objects.set('roomClimateControl_hz_4', { type: 'device', common: {}, native: {} });

    await detect(adapter, { rooms, devices: [plug], services: [rccService, plugService] });

    expect(adapter.objects.get('hdm:ZigBee:000d6f000aaaaaaa.PowerSwitch.switchState')).to.not.equal(undefined);
    expect(adapter.warnings().join('\n')).to.not.contain('Failure during detection');
    expect(adapter.warnings().join('\n')).to.contain('roomClimateControl_hz_4');
  });

  it('keeps a name the user changed when refreshing device data', async () => {
    const adapter = new FakeAdapter();
    adapter.objects.set('hdm:ZigBee:000d6f000aaaaaaa', {
      type: 'device',
      common: { name: 'Kaffeemaschine' },
      native: { device: { ...plug, name: 'Old name' } },
    });

    await detect(adapter, { rooms, devices: [plug], services: [plugService] });

    const device = adapter.objects.get('hdm:ZigBee:000d6f000aaaaaaa');
    expect(device.common.name).to.equal('Kaffeemaschine');
    expect(device.native.device.name).to.equal('Plug');
  });
});

describe('BshbDeviceHandler names', () => {
  it('follows a rename in the Bosch app when the user kept the generated name', async () => {
    const adapter = new FakeAdapter();
    adapter.objects.set('hdm:ZigBee:000d6f000aaaaaaa', {
      type: 'device',
      common: { name: 'Old name' },
      native: { device: { ...plug, name: 'Old name' } },
    });

    await detect(adapter, { rooms, devices: [plug], services: [plugService] });

    expect(adapter.objects.get('hdm:ZigBee:000d6f000aaaaaaa').common.name).to.equal('Plug');
  });
});
