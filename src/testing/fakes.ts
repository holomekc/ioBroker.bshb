import { of, Subject } from 'rxjs';
import { ObjectCache } from '../object-cache';

/**
 * In-memory stand-ins for the adapter and the bridge, for handler unit tests.
 * Not part of the build (see tsconfig.build.json).
 */
export class FakeAdapter {
  namespace = 'bshb.0';
  objects = new Map<string, any>();
  states = new Map<string, any>();
  logs: { level: string; msg: string }[] = [];
  objectCache = new ObjectCache();
  resyncRequests = new Subject<string>();
  alive = new Subject<boolean>();
  config: any = { rateLimit: 1000 };

  log = {
    silly: (msg: string) => this.logs.push({ level: 'silly', msg }),
    debug: (msg: string) => this.logs.push({ level: 'debug', msg }),
    info: (msg: string) => this.logs.push({ level: 'info', msg }),
    warn: (msg: string) => this.logs.push({ level: 'warn', msg }),
    error: (msg: string) => this.logs.push({ level: 'error', msg }),
  };

  async getObjectAsync(id: string): Promise<any> {
    const obj = this.objects.get(id);
    return obj ? structuredClone(obj) : null;
  }

  async setObject(id: string, obj: any): Promise<any> {
    this.objects.set(id, structuredClone(obj));
    return { id };
  }

  async extendObject(id: string, obj: any): Promise<any> {
    const merge = (target: any, source: any): any => {
      for (const [key, value] of Object.entries(source)) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          target[key] = merge(target[key] && typeof target[key] === 'object' ? target[key] : {}, value);
        } else {
          target[key] = value;
        }
      }
      return target;
    };
    this.objects.set(id, merge(this.objects.get(id) ?? {}, structuredClone(obj)));
    return { id };
  }

  async getAdapterObjectsAsync(): Promise<Record<string, any>> {
    return Object.fromEntries(
      [...this.objects.entries()].map(([id, obj]) => [
        `${this.namespace}.${id}`,
        { ...structuredClone(obj), _id: `${this.namespace}.${id}` },
      ])
    );
  }

  async delObjectAsync(id: string, options?: { recursive?: boolean }): Promise<void> {
    this.objects.delete(id);
    if (options?.recursive) {
      [...this.objects.keys()].filter(k => k.startsWith(`${id}.`)).forEach(k => this.objects.delete(k));
    }
  }

  async setStateChangedAsync(id: string, state: any): Promise<any> {
    const old = this.states.get(id);
    if (!old || old.val !== state.val || old.ack !== state.ack) {
      this.states.set(id, state);
    }
    return { id };
  }

  async getStateAsync(id: string): Promise<any> {
    return this.states.get(id) ?? null;
  }

  setState(id: string, state: any): void {
    this.states.set(id, state);
  }

  async addChannelToEnumAsync(): Promise<void> {}

  async addStateToEnumAsync(): Promise<void> {}

  async getDevicesAsync(): Promise<any[]> {
    return [...this.objects.entries()]
      .filter(([id, obj]) => obj.type === 'device' && !id.includes('.'))
      .map(([id, obj]) => ({ ...structuredClone(obj), _id: `${this.namespace}.${id}` }));
  }

  async getChannelsOfAsync(): Promise<any[]> {
    return [];
  }

  async getStatesOfAsync(): Promise<any[]> {
    return [];
  }

  warnings(): string[] {
    return this.logs.filter(l => l.level === 'warn' || l.level === 'error').map(l => l.msg);
  }
}

/** Bridge whose client answers with the given controller data. */
export const fakeBridge = (data: {
  rooms?: any[];
  devices?: any[];
  services?: any[];
  schedules?: Record<string, any>;
}): any => {
  const response = (parsedResponse: any) => of({ parsedResponse });
  const client = {
    getRooms: () => response(data.rooms ?? []),
    getDevices: () => response(data.devices ?? []),
    getDevicesServices: () => response(data.services ?? []),
    getDeviceServices: (deviceId: string, serviceId: string) =>
      response((data.services ?? []).filter(s => s.deviceId === deviceId && s.id === serviceId)),
    getClimateSchedules: (deviceId: string) => response(data.schedules?.[deviceId]),
  };
  return { getBshcClient: () => client };
};
