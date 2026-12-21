import { expect } from 'chai';
import { lastValueFrom, throwError } from 'rxjs';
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

  it('imports services of the controller itself (root device, not listed in /devices)', async () => {
    const adapter = new FakeAdapter();
    const controllerService = {
      '@type': 'DeviceServiceData',
      id: 'SoftwareUpdate',
      deviceId: plug.rootDeviceId,
      path: `/devices/${plug.rootDeviceId}/services/SoftwareUpdate`,
      state: { '@type': 'softwareUpdateState', swUpdateState: 'NO_UPDATE_AVAILABLE' },
    };

    await detect(adapter, { rooms, devices: [plug], services: [plugService, controllerService] });

    expect(adapter.objects.get(`${plug.rootDeviceId}.SoftwareUpdate.swUpdateState`)).to.not.equal(undefined);
    expect(adapter.warnings().join('\n')).to.not.contain('Skip device service');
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

/** FakeAdapter with call recording and the adapter APIs the device handler needs beyond the shared fake. */
class RecordingAdapter extends FakeAdapter {
  calls: { fn: string; args: any[] }[] = [];
  inFlight = 0;
  maxInFlight = 0;
  writeDelay = 0;

  count(fn: string): number {
    return this.calls.filter(c => c.fn === fn).length;
  }

  override async getObjectAsync(id: string): Promise<any> {
    this.calls.push({ fn: 'getObjectAsync', args: [id] });
    return super.getObjectAsync(id);
  }

  getObject(id: string, cb: (err: any, obj: any) => void): void {
    cb(null, this.objects.get(id) ?? null);
  }

  override async setObject(id: string, obj: any): Promise<any> {
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    if (this.writeDelay) {
      await new Promise(resolve => setTimeout(resolve, this.writeDelay));
    }
    this.inFlight--;
    return super.setObject(id, obj);
  }

  override setState(id: string, state: any): void {
    this.calls.push({ fn: 'setState', args: [id, state] });
    super.setState(id, state);
  }

  override async setStateChangedAsync(id: string, state: any): Promise<any> {
    this.calls.push({ fn: 'setStateChangedAsync', args: [id, state] });
    return super.setStateChangedAsync(id, state);
  }

  override async addChannelToEnumAsync(...args: any[]): Promise<void> {
    this.calls.push({ fn: 'addChannelToEnumAsync', args });
  }

  async deleteChannelFromEnumAsync(...args: any[]): Promise<void> {
    this.calls.push({ fn: 'deleteChannelFromEnumAsync', args });
  }

  override async delObjectAsync(id: string, options?: { recursive?: boolean }): Promise<void> {
    this.calls.push({ fn: 'delObjectAsync', args: [id, options] });
    return super.delObjectAsync(id, options);
  }

  override async getChannelsOfAsync(deviceId?: string): Promise<any[]> {
    return [...this.objects.entries()]
      .filter(([id, obj]) => obj.type === 'channel' && id.startsWith(`${deviceId}.`))
      .map(([id, obj]) => ({ ...structuredClone(obj), _id: `${this.namespace}.${id}` }));
  }

  override async getStatesOfAsync(deviceId?: string, channelId?: string): Promise<any[]> {
    return [...this.objects.entries()]
      .filter(([id, obj]) => obj.type === 'state' && id.startsWith(`${deviceId}.${channelId}.`))
      .map(([id, obj]) => ({ ...structuredClone(obj), _id: `${this.namespace}.${id}` }));
  }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 20));

const newHandler = (adapter: FakeAdapter, data: Parameters<typeof fakeBridge>[0]) =>
  new BshbDeviceHandler(adapter as any, fakeBridge(data));

const run = (handler: BshbDeviceHandler) => lastValueFrom(handler.handleDetection(), { defaultValue: undefined });

/** controller whose device services fetch fails */
const failingServicesBridge = (data: Parameters<typeof fakeBridge>[0]) => {
  const bridge = fakeBridge(data);
  const client = bridge.getBshcClient();
  client.getDevicesServices = () => throwError(() => new Error('timeout'));
  return bridge;
};

const resyncs = (adapter: FakeAdapter) => {
  const reasons: string[] = [];
  adapter.resyncRequests.subscribe(r => reasons.push(r));
  return reasons;
};

const batteryService = (faults?: string[]) => ({
  '@type': 'DeviceServiceData',
  id: 'BatteryLevel',
  deviceId: plug.id,
  path: `/devices/${plug.id}/services/BatteryLevel`,
  ...(faults ? { faults: { entries: faults.map(type => ({ type, category: 'WARNING' })) } } : {}),
});

describe('BshbDeviceHandler performance', () => {
  it('imports devices with bounded concurrency', async () => {
    const adapter = new RecordingAdapter();
    adapter.writeDelay = 2;
    const devices = Array.from({ length: 30 }, (_, i) => ({ ...plug, id: `hdm:ZigBee:${i}`, name: `Plug ${i}` }));

    await detect(adapter, { rooms, devices, services: [] });

    expect(adapter.objects.get('hdm:ZigBee:29')).to.not.equal(undefined);
    expect(adapter.maxInFlight).to.be.at.most(10);
  });

  it('updates values of existing states on startup', async () => {
    const adapter = new RecordingAdapter();
    adapter.states.set(`${plug.id}.status`, { val: 'UNAVAILABLE', ack: true });
    adapter.states.set(`${plug.id}.PowerSwitch.switchState`, { val: 'OFF', ack: true });

    await detect(adapter, { rooms, devices: [plug], services: [plugService] });

    expect(adapter.states.get(`${plug.id}.status`).val).to.equal('AVAILABLE');
    expect(adapter.states.get(`${plug.id}.PowerSwitch.switchState`).val).to.equal('ON');
  });

  it('reads no object from the database for events of known states', async () => {
    const adapter = new RecordingAdapter();
    const handler = newHandler(adapter, { rooms, devices: [plug], services: [plugService] });
    await run(handler);
    adapter.calls = [];

    handler.handleBshcUpdate({ ...plugService, state: { '@type': 'powerSwitchState', switchState: 'OFF' } });
    await tick();

    expect(adapter.count('getObjectAsync')).to.equal(0);
    expect(adapter.states.get(`${plug.id}.PowerSwitch.switchState`).val).to.equal('OFF');
    // faults only written when changed
    expect(adapter.calls.filter(c => c.fn === 'setState' && c.args[0].endsWith('.faults'))).to.have.length(0);
  });

  it('creates a state for an unknown state key of a known device service', async () => {
    const adapter = new RecordingAdapter();
    const handler = newHandler(adapter, { rooms, devices: [plug], services: [plugService] });
    await run(handler);

    handler.handleBshcUpdate({ ...plugService, state: { '@type': 'powerSwitchState', automaticPowerOffTime: 5 } });
    await tick();

    expect(adapter.objects.get(`${plug.id}.PowerSwitch.automaticPowerOffTime`)).to.not.equal(undefined);
    expect(adapter.states.get(`${plug.id}.PowerSwitch.automaticPowerOffTime`).val).to.equal(5);
  });
});

describe('BshbDeviceHandler resync', () => {
  it('requests a resync once for an event of an unknown device service', async () => {
    const adapter = new RecordingAdapter();
    const reasons = resyncs(adapter);
    const handler = newHandler(adapter, { rooms, devices: [plug], services: [plugService] });
    await run(handler);

    handler.handleBshcUpdate(rccService);
    handler.handleBshcUpdate(rccService);
    handler.handleBshcUpdate(plugService);

    expect(reasons).to.have.length(1);
    expect(reasons[0]).to.contain(rccService.path);
  });

  it('requests a resync for an unknown, moved or deleted device and an unknown room', async () => {
    const adapter = new RecordingAdapter();
    const reasons = resyncs(adapter);
    const handler = newHandler(adapter, { rooms, devices: [plug], services: [plugService] });
    await run(handler);

    handler.handleBshcUpdate(plug);
    handler.handleBshcUpdate({ ...plug, status: 'UNAVAILABLE' });
    expect(reasons).to.have.length(0);

    handler.handleBshcUpdate(rcc);
    handler.handleBshcUpdate({ ...plug, roomId: 'hz_4' });
    handler.handleBshcUpdate({ ...plug, deleted: true });
    handler.handleBshcUpdate({ '@type': 'room', id: 'hz_9', name: 'Neu' });
    handler.handleBshcUpdate({ '@type': 'room', id: 'hz_1', name: 'Wohnzimmer' });

    expect(reasons).to.have.length(4);
  });
});

describe('BshbDeviceHandler cache', () => {
  const existing = (adapter: FakeAdapter) => {
    adapter.objects.set(plug.id, { type: 'device', common: { name: 'Plug' }, native: { device: plug } });
    adapter.objects.set(`${plug.id}.PowerSwitch`, {
      type: 'channel',
      common: { name: 'Plug.PowerSwitch' },
      native: { device: plug, deviceService: plugService },
    });
    adapter.objects.set(`${plug.id}.PowerSwitch.switchState`, {
      type: 'state',
      common: { name: 'Plug.PowerSwitch.switchState', type: 'string' },
      native: { device: plug, deviceService: plugService, state: 'switchState' },
    });
  };

  for (const loaded of [false, true]) {
    it(`restores devices without a rooms cache when the controller is down (object cache loaded: ${loaded})`, async () => {
      const adapter = new RecordingAdapter();
      existing(adapter);
      if (loaded) {
        await adapter.objectCache.load(adapter as any);
      }
      const handler = new BshbDeviceHandler(adapter as any, failingServicesBridge({ rooms, devices: [plug] }));
      await run(handler);
      adapter.calls = [];

      handler.handleBshcUpdate({ ...plugService, state: { '@type': 'powerSwitchState', switchState: 'OFF' } });
      await tick();

      expect(adapter.states.get(`${plug.id}.PowerSwitch.switchState`).val).to.equal('OFF');
      expect(adapter.count('getObjectAsync')).to.equal(0);
    });
  }
});

describe('BshbDeviceHandler removal', () => {
  const old = { ...plug, id: 'hdm:ZigBee:old', name: 'Old' };
  const oldService = { ...plugService, deviceId: old.id, path: `/devices/${old.id}/services/PowerSwitch` };
  const setup = (adapter: FakeAdapter) => {
    adapter.objects.set(old.id, { type: 'device', common: { name: 'Old' }, native: { device: old } });
    adapter.objects.set(`${old.id}.PowerSwitch`, {
      type: 'channel',
      common: {},
      native: { device: old, deviceService: oldService },
    });
    adapter.objects.set(`${old.id}.PowerSwitch.switchState`, { type: 'state', common: {}, native: {} });
    adapter.objects.set(plug.id, { type: 'device', common: { name: 'Plug' }, native: { device: plug } });
    adapter.objects.set(`${plug.id}.Gone`, {
      type: 'channel',
      common: {},
      native: { device: plug, deviceService: { ...plugService, id: 'Gone' } },
    });
    adapter.objects.set(`${plug.id}.Gone.x`, { type: 'state', common: {}, native: {} });
    adapter.objects.set(plug.rootDeviceId, {
      type: 'device',
      common: { name: 'BSHC' },
      native: { device: { id: plug.rootDeviceId, name: 'BSHC' } },
    });
  };

  it('deletes devices and device services the controller no longer knows', async () => {
    const adapter = new RecordingAdapter();
    setup(adapter);
    await adapter.objectCache.load(adapter as any);

    await detect(adapter, { rooms, devices: [plug], services: [plugService] });

    expect(adapter.objects.has(old.id)).to.equal(false);
    expect(adapter.objects.has(`${old.id}.PowerSwitch.switchState`)).to.equal(false);
    expect(adapter.objects.has(`${plug.id}.Gone`)).to.equal(false);
    expect(adapter.objects.has(`${plug.id}.Gone.x`)).to.equal(false);
    expect(adapter.objects.has(plug.id)).to.equal(true);
    expect(adapter.objects.has(`${plug.id}.PowerSwitch.switchState`)).to.equal(true);
    expect(adapter.objects.has(plug.rootDeviceId)).to.equal(true);
    expect(adapter.objectCache.has(old.id)).to.equal(false);
    expect(adapter.objectCache.has(`${old.id}.PowerSwitch`)).to.equal(false);
  });

  it('keeps the root device even if the controller returns no devices', async () => {
    const adapter = new RecordingAdapter();
    setup(adapter);

    await detect(adapter, { rooms, devices: [], services: [] });

    expect(adapter.objects.has(plug.rootDeviceId)).to.equal(true);
  });

  it('deletes nothing after a failed controller fetch', async () => {
    const adapter = new RecordingAdapter();
    setup(adapter);

    const handler = new BshbDeviceHandler(adapter as any, failingServicesBridge({ rooms, devices: [plug] }));
    await run(handler);

    expect(adapter.count('delObjectAsync')).to.equal(0);
    expect(adapter.objects.has(old.id)).to.equal(true);
  });
});

describe('BshbDeviceHandler rooms', () => {
  it('moves a device and its device services to the new room', async () => {
    const adapter = new RecordingAdapter();
    adapter.objects.set(plug.id, {
      type: 'device',
      common: { name: 'Plug' },
      native: { device: { ...plug, roomId: 'hz_4' } },
    });

    await detect(adapter, { rooms, devices: [plug], services: [plugService] });
    await tick();

    const deleted = adapter.calls.filter(c => c.fn === 'deleteChannelFromEnumAsync').map(c => c.args);
    expect(deleted).to.deep.include(['rooms', plug.id, '']);
    expect(deleted).to.deep.include(['rooms', plug.id, 'PowerSwitch']);
    const added = adapter.calls.filter(c => c.fn === 'addChannelToEnumAsync').map(c => c.args);
    expect(added).to.deep.include(['rooms', 'Wohnzimmer', plug.id, '']);
    expect(added).to.deep.include(['rooms', 'Wohnzimmer', plug.id, 'PowerSwitch']);
  });
});

describe('BshbDeviceHandler low battery', () => {
  it('creates a read-only lowBattery indicator from the battery faults', async () => {
    const adapter = new RecordingAdapter();

    await detect(adapter, { rooms, devices: [plug], services: [batteryService(['LOW_BATTERY'])] });

    const obj = adapter.objects.get(`${plug.id}.BatteryLevel.lowBattery`);
    expect(obj.common.role).to.equal('indicator.lowbat');
    expect(obj.common.type).to.equal('boolean');
    expect(obj.common.write).to.equal(false);
    expect(adapter.states.get(`${plug.id}.BatteryLevel.lowBattery`).val).to.equal(true);
    expect(adapter.states.get(`${plug.id}.BatteryLevel.faults`).val).to.contain('LOW_BATTERY');
  });

  it('follows battery fault events', async () => {
    const adapter = new RecordingAdapter();
    const handler = newHandler(adapter, { rooms, devices: [plug], services: [batteryService()] });
    await run(handler);
    expect(adapter.states.get(`${plug.id}.BatteryLevel.lowBattery`).val).to.equal(false);

    handler.handleBshcUpdate(batteryService(['CRITICALLY_LOW_BATTERY']));
    await tick();
    expect(adapter.states.get(`${plug.id}.BatteryLevel.lowBattery`).val).to.equal(true);

    handler.handleBshcUpdate(batteryService());
    await tick();
    expect(adapter.states.get(`${plug.id}.BatteryLevel.lowBattery`).val).to.equal(false);
    expect(adapter.states.get(`${plug.id}.BatteryLevel.faults`).val).to.equal('[]');
  });
});
