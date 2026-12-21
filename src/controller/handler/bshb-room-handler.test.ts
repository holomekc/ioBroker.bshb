import { expect } from 'chai';
import { lastValueFrom } from 'rxjs';
import { BshbRoomHandler } from './bshb-room-handler';
import { FakeAdapter, fakeBridge } from '../../testing/fakes';

const flush = (ms = 20): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

describe('BshbRoomHandler', () => {
  const livingRoom = { '@type': 'room', id: 'hz_2', iconId: 'icon_room_living_room', name: 'Wohnzimmer' };

  const setup = async () => {
    const adapter = new FakeAdapter();
    const handler = new BshbRoomHandler(adapter as any, fakeBridge({ rooms: [livingRoom] }));
    await lastValueFrom(handler.handleDetection(), { defaultValue: undefined });
    const resyncs: string[] = [];
    adapter.resyncRequests.subscribe(reason => resyncs.push(reason));
    return { adapter, handler, resyncs };
  };

  it('writes extProperties (humidity) of a room update', async () => {
    const { adapter, handler } = await setup();

    handler.handleBshcUpdate({ ...livingRoom, extProperties: { humidity: '81.5' } });
    await flush();

    expect(adapter.objects.get('rooms.hz_2.humidity')).to.not.equal(undefined);
    expect(adapter.states.get('rooms.hz_2.humidity')?.val).to.equal('81.5');
  });

  it('updates an existing humidity value', async () => {
    const { adapter, handler } = await setup();

    handler.handleBshcUpdate({ ...livingRoom, extProperties: { humidity: '50' } });
    await flush();
    handler.handleBshcUpdate({ ...livingRoom, extProperties: { humidity: '55.5' } });
    await flush();

    expect(adapter.states.get('rooms.hz_2.humidity')?.val).to.equal('55.5');
  });

  it('creates a new room and requests a resync', async () => {
    const { adapter, handler, resyncs } = await setup();

    handler.handleBshcUpdate({ '@type': 'room', id: 'hz_9', iconId: 'icon_room_office', name: 'Büro' });
    await flush();

    expect(adapter.objects.get('rooms.hz_9')?.common.name).to.equal('Büro');
    expect(adapter.states.get('rooms.hz_9.name')?.val).to.equal('Büro');
    expect(resyncs).to.have.length(1);
  });

  const withEnums = (adapter: FakeAdapter) => {
    const enums = new Map<string, any>();
    const a = adapter as any;
    a.getForeignObjectAsync = async (id: string) => enums.get(id) ?? null;
    a.setForeignObjectAsync = async (id: string, obj: any) => {
      enums.set(id, structuredClone(obj));
      return { id };
    };
    return enums;
  };

  it('moves the members of this adapter from the old room enum to the renamed one', async () => {
    const { adapter, handler } = await setup();
    const enums = withEnums(adapter);
    enums.set('enum.rooms.Wohnzimmer', {
      type: 'enum',
      common: { name: 'Wohnzimmer', members: ['bshb.0.dev1', 'bshb.0.dev1.Svc', 'hue.0.lamp'] },
      native: {},
    });

    handler.handleBshcUpdate({ ...livingRoom, name: 'Wohnen' });
    await flush();

    expect(enums.get('enum.rooms.Wohnzimmer').common.members).to.deep.equal(['hue.0.lamp']);
    expect(enums.get('enum.rooms.Wohnen').common.members).to.deep.equal(['bshb.0.dev1', 'bshb.0.dev1.Svc']);
  });

  it('moves enum members also when the rename happened while the adapter was off', async () => {
    const adapter = new FakeAdapter();
    const enums = withEnums(adapter);
    adapter.objects.set('rooms.hz_2', { type: 'folder', common: { name: 'Wohnzimmer' }, native: {} });
    enums.set('enum.rooms.Wohnzimmer', {
      type: 'enum',
      common: { name: 'Wohnzimmer', members: ['bshb.0.dev1'] },
      native: {},
    });
    const handler = new BshbRoomHandler(adapter as any, fakeBridge({ rooms: [{ ...livingRoom, name: 'Wohnen' }] }));

    await lastValueFrom(handler.handleDetection(), { defaultValue: undefined });
    await flush();

    expect(adapter.objects.get('rooms.hz_2')?.common.name).to.equal('Wohnen');
    expect(enums.get('enum.rooms.Wohnzimmer').common.members).to.deep.equal([]);
    expect(enums.get('enum.rooms.Wohnen').common.members).to.deep.equal(['bshb.0.dev1']);
  });

  it('follows a room rename and requests a resync', async () => {
    const { adapter, handler, resyncs } = await setup();

    handler.handleBshcUpdate({ ...livingRoom, name: 'Wohnen' });
    await flush();

    expect(adapter.objects.get('rooms.hz_2')?.common.name).to.equal('Wohnen');
    expect(adapter.states.get('rooms.hz_2.name')?.val).to.equal('Wohnen');
    expect(resyncs).to.have.length(1);
  });

  it('does not request a resync for unchanged rooms', async () => {
    const { handler, resyncs } = await setup();

    handler.handleBshcUpdate({ ...livingRoom });
    await flush();

    expect(resyncs).to.have.length(0);
  });
});
