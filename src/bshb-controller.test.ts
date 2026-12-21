import { expect } from 'chai';
import { defer, Observable, of, Subject, throwError } from 'rxjs';
import { BshbErrorType, BshbError } from 'bosch-smart-home-bridge';
import proxyquire from 'proxyquire';
import type * as ControllerModule from './bshb-controller';
import type { BshbController, BshbControllerTimings } from './bshb-controller';
import { FakeAdapter } from './testing/fakes';

// The backup handler loads @iobroker/adapter-core, which needs a js-controller installation. Stub it.
const controllerModule = proxyquire('./bshb-controller', {
  '@iobroker/adapter-core': { '@global': true, '@noCallThru': true, getAbsoluteInstanceDataDir: () => '' },
}) as typeof ControllerModule;
const { classifyPollingError } = controllerModule;
const BshbControllerClass = controllerModule.BshbController;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const waitFor = async (condition: () => boolean, timeout = 1000) => {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeout) {
      throw new Error('condition not met in time');
    }
    await sleep(2);
  }
};

/** Handler stand-in: counts calls, detection result is configurable per call. */
class FakeHandler {
  detections = 0;
  updates: any[] = [];
  sent: string[] = [];
  detection: () => Observable<void> = () => of(undefined);
  sendUpdate: (id: string) => Observable<boolean> = () => of(false);

  constructor(private readonly handlerName: string) {}

  name() {
    return this.handlerName;
  }

  handleDetection(): Observable<void> {
    this.detections++;
    return this.detection();
  }

  handleBshcUpdate(resultEntry: any): boolean {
    this.updates.push(resultEntry);
    return true;
  }

  sendUpdateToBshc(id: string): Observable<boolean> {
    this.sent.push(id);
    return this.sendUpdate(id);
  }
}

/** Bshc client stand-in: every call returns a Subject the test drives. */
class FakeClient {
  subscriptions: Subject<any>[] = [];
  polls: { id: string; response: Subject<any> }[] = [];
  unsubscribed: string[] = [];

  subscribe() {
    const s = new Subject<any>();
    this.subscriptions.push(s);
    return s;
  }

  longPolling(id: string) {
    const response = new Subject<any>();
    this.polls.push({ id, response });
    return response;
  }

  unsubscribe(id: string) {
    this.unsubscribed.push(id);
    return of({});
  }

  lastPoll() {
    return this.polls[this.polls.length - 1];
  }

  answerSubscription(index: number, id: string) {
    this.subscriptions[index].next({ parsedResponse: { result: id } });
    this.subscriptions[index].complete();
  }

  answerPoll(result: any[], statusCode = 200) {
    const poll = this.lastPoll();
    poll.response.next({ incomingMessage: { statusCode }, parsedResponse: { result } });
    poll.response.complete();
  }

  failPoll(error: unknown) {
    this.lastPoll().response.error(error);
  }
}

const fastTimings: Partial<BshbControllerTimings> = {
  detectionRetryDelays: [1, 1, 1],
  resyncDebounce: 10,
  periodicResync: 60_000,
  pollRetryDelay: 5,
  resubscribeDelay: 5,
};

const createController = (
  handlers: FakeHandler[],
  options: { adapter?: FakeAdapter; client?: FakeClient; timings?: Partial<BshbControllerTimings> } = {}
) => {
  const adapter = options.adapter ?? new FakeAdapter();
  const client = options.client ?? new FakeClient();
  const controller = new BshbControllerClass(adapter as any, '', '', {
    bridge: { getBshcClient: () => client } as any,
    handlers: handlers as any,
    timings: { ...fastTimings, ...options.timings },
  });
  return { adapter, client, controller };
};

/** resolves when the adapter logged the given number of finished detections */
const detectionsFinished = (adapter: FakeAdapter, count: number) =>
  waitFor(() => adapter.logs.filter(l => l.msg === 'Detection finished').length >= count);

const runDetection = (controller: BshbController) =>
  new Promise<void>((resolve, reject) => controller.startDetection().subscribe({ complete: resolve, error: reject }));

describe('BshbController detection', () => {
  it('isolates a failing handler: the others still run and a warning names it', async () => {
    const failing = new FakeHandler('Failing');
    failing.detection = () => throwError(() => new Error('boom'));
    const ok = new FakeHandler('Ok');
    const { adapter, controller } = createController([failing, ok]);

    await runDetection(controller);

    expect(ok.detections).to.equal(1);
    expect(adapter.warnings().some(w => w.includes('Failing'))).to.equal(true);
    controller.close();
  });

  it('retries a failed handler with backoff, three times', async () => {
    const failing = new FakeHandler('Failing');
    failing.detection = () => throwError(() => new Error('boom'));
    const { controller } = createController([failing]);

    await runDetection(controller);

    expect(failing.detections).to.equal(4);
    controller.close();
  });

  it('succeeds when a retry works and does not warn', async () => {
    const flaky = new FakeHandler('Flaky');
    flaky.detection = () => (flaky.detections < 3 ? throwError(() => new Error('boom')) : of(undefined));
    const { adapter, controller } = createController([flaky]);

    await runDetection(controller);

    expect(flaky.detections).to.equal(3);
    expect(adapter.warnings()).to.deep.equal([]);
    controller.close();
  });

  it('isolates a handler that throws synchronously', async () => {
    const throwing = new FakeHandler('Throwing');
    throwing.handleDetection = () => {
      throwing.detections++;
      throw new Error('sync boom');
    };
    const ok = new FakeHandler('Ok');
    const { controller } = createController([throwing, ok]);

    await runDetection(controller);

    expect(ok.detections).to.equal(1);
    controller.close();
  });

  it('stops retrying on unload', async () => {
    const failing = new FakeHandler('Failing');
    failing.detection = () => throwError(() => new Error('boom'));
    const { adapter, controller } = createController([failing], { timings: { detectionRetryDelays: [30, 30, 30] } });

    const done = runDetection(controller);
    await sleep(5);
    adapter.alive.next(false);
    await done;
    await sleep(40);

    expect(failing.detections).to.equal(1);
    controller.close();
  });

  it('loads the object cache before each detection run', async () => {
    const adapter = new FakeAdapter();
    adapter.objects.set('roomA', { type: 'channel' });
    const handler = new FakeHandler('Rooms');
    let seenByHandler: boolean | undefined;
    handler.detection = () =>
      defer(() => {
        seenByHandler = adapter.objectCache.has('roomA');
        return of(undefined);
      });
    const { controller } = createController([handler], { adapter });

    await runDetection(controller);
    expect(seenByHandler).to.equal(true);

    adapter.objects.delete('roomA');
    await runDetection(controller);
    expect(seenByHandler).to.equal(false);
    controller.close();
  });
});

describe('BshbController detection scheduling', () => {
  it('buffers controller events until detection finished and replays them in order', async () => {
    const handler = new FakeHandler('Devices');
    const detection = new Subject<void>();
    handler.detection = () => detection;
    const { adapter, controller } = createController([handler]);

    controller.requestDetection('test');
    controller.setStateAck({ id: 1 });
    await waitFor(() => handler.detections === 1);
    controller.setStateAck({ id: 2 });
    expect(handler.updates).to.deep.equal([]);

    detection.complete();
    await detectionsFinished(adapter, 1);
    expect(handler.updates).to.deep.equal([{ id: 1 }, { id: 2 }]);

    controller.setStateAck({ id: 3 });
    expect(handler.updates).to.deep.equal([{ id: 1 }, { id: 2 }, { id: 3 }]);
    controller.close();
  });

  it('does not hold back events during later detections (only until the first one finished)', async () => {
    const slow = new FakeHandler('Slow');
    const { adapter, client, controller } = createController([slow]);
    controller.startPolling(() => {});
    client.answerSubscription(0, 'sub-1');
    await detectionsFinished(adapter, 1);

    const running = new Subject<void>();
    slow.detection = () => running;
    controller.requestDetection('test');
    controller.setStateAck({ id: 'live' });

    expect(slow.updates).to.deep.equal([{ id: 'live' }]);
    running.complete();
    controller.close();
  });

  it('never runs two detections at once and queues one follow-up run', async () => {
    const handler = new FakeHandler('Devices');
    const detections: Subject<void>[] = [];
    handler.detection = () => {
      const s = new Subject<void>();
      detections.push(s);
      return s;
    };
    const { adapter, controller } = createController([handler]);

    controller.requestDetection('one');
    await waitFor(() => handler.detections === 1);
    controller.requestDetection('two');
    controller.requestDetection('three');

    detections[0].complete();
    await waitFor(() => handler.detections === 2);

    detections[1].complete();
    await detectionsFinished(adapter, 2);
    await sleep(10);
    expect(handler.detections).to.equal(2);
    controller.close();
  });

  it('debounces resync requests of handlers into one detection', async () => {
    const handler = new FakeHandler('Devices');
    const { adapter, controller } = createController([handler]);
    controller.startPolling(() => {});

    adapter.resyncRequests.next('unknown device a');
    adapter.resyncRequests.next('unknown device b');
    adapter.resyncRequests.next('unknown device c');
    await sleep(30);

    expect(handler.detections).to.equal(1);
    controller.close();
  });

  it('resyncs periodically', async () => {
    const handler = new FakeHandler('Devices');
    const { controller } = createController([handler], { timings: { periodicResync: 10 } });
    controller.startPolling(() => {});

    await waitFor(() => handler.detections >= 2);
    controller.close();
  });
});

describe('BshbController long polling', () => {
  it('subscribes, runs the start detection and forwards events after it', async () => {
    const handler = new FakeHandler('Devices');
    const { adapter, client, controller } = createController([handler]);
    controller.startPolling(() => {});

    client.answerSubscription(0, 'sub-1');
    expect(client.lastPoll().id).to.equal('sub-1');
    client.answerPoll([{ id: 'event' }]);

    await detectionsFinished(adapter, 1);
    expect(handler.detections).to.equal(1);
    expect(handler.updates).to.deep.equal([{ id: 'event' }]);

    await waitFor(() => client.polls.length === 2);
    controller.close();
  });

  it('reports the connection: true only while polling works', async () => {
    const connection: boolean[] = [];
    const { client, controller } = createController([new FakeHandler('Devices')]);
    controller.startPolling(c => connection.push(c));

    client.answerSubscription(0, 'sub-1');
    expect(connection).to.deep.equal([]);

    client.answerPoll([]);
    expect(connection).to.deep.equal([true]);

    await waitFor(() => client.polls.length === 2);
    client.answerPoll([], 503);
    expect(connection).to.deep.equal([true, false]);
    controller.close();
  });

  it('accepts a subscription answer wrapped in an array', async () => {
    const { client, controller } = createController([new FakeHandler('Devices')]);
    controller.startPolling(() => {});

    client.subscriptions[0].next({ parsedResponse: [{ result: 'sub-1', jsonrpc: '2.0' }] });
    client.subscriptions[0].complete();

    expect(client.lastPoll()?.id).to.equal('sub-1');
    controller.close();
  });

  it('resubscribes with a warning when the answer has no subscription id', async () => {
    const { adapter, client, controller } = createController([new FakeHandler('Devices')]);
    controller.startPolling(() => {});

    client.subscriptions[0].next({ parsedResponse: { error: 'nope' } });
    client.subscriptions[0].complete();
    await waitFor(() => client.subscriptions.length === 2);

    expect(client.polls.length).to.equal(0);
    expect(adapter.warnings().length).to.be.greaterThan(0);
    controller.close();
  });

  it('retries the subscription when the controller is not reachable at start', async () => {
    const connection: boolean[] = [];
    const { adapter, client, controller } = createController([new FakeHandler('Devices')]);
    controller.startPolling(c => connection.push(c));

    client.subscriptions[0].error(new Error('ECONNREFUSED'));
    await waitFor(() => client.subscriptions.length === 2);

    expect(connection).to.deep.equal([false]);
    expect(adapter.warnings().length).to.be.greaterThan(0);
    controller.close();
  });

  it('runs a full detection again after polling recovered', async () => {
    const handler = new FakeHandler('Devices');
    const { adapter, client, controller } = createController([handler]);
    controller.startPolling(() => {});
    client.answerSubscription(0, 'sub-1');
    client.answerPoll([]);
    await detectionsFinished(adapter, 1);

    await waitFor(() => client.polls.length === 2);
    client.failPoll(new BshbError('error during polling', BshbErrorType.POLLING, { code: -32001 }));
    await waitFor(() => client.subscriptions.length === 2);
    client.answerSubscription(1, 'sub-2');

    await detectionsFinished(adapter, 2);
    expect(handler.detections).to.equal(2);
    expect(client.lastPoll().id).to.equal('sub-2');
    controller.close();
  });

  it('keeps polling with the same subscription after a non-200 answer and resyncs when it recovers', async () => {
    const handler = new FakeHandler('Devices');
    const { adapter, client, controller } = createController([handler]);
    controller.startPolling(() => {});
    client.answerSubscription(0, 'sub-1');
    client.answerPoll([]);
    await detectionsFinished(adapter, 1);

    await waitFor(() => client.polls.length === 2);
    client.answerPoll([], 503);
    await waitFor(() => client.polls.length === 3);
    expect(client.lastPoll().id).to.equal('sub-1');
    client.answerPoll([]);

    await detectionsFinished(adapter, 2);
    expect(handler.detections).to.equal(2);
    controller.close();
  });

  it('stops polling on close and unsubscribes at the controller', async () => {
    const { client, controller } = createController([new FakeHandler('Devices')], {
      timings: { pollRetryDelay: 10 },
    });
    controller.startPolling(() => {});
    client.answerSubscription(0, 'sub-1');
    client.answerPoll([], 503);

    controller.close();
    await sleep(30);

    expect(client.polls.length).to.equal(1);
    expect(client.unsubscribed).to.deep.equal(['sub-1']);
  });
});

describe('classifyPollingError', () => {
  it('recognizes a timeout of the long polling request', () => {
    const reaction = classifyPollingError(new BshbError('timeout during call to BSHC', BshbErrorType.TIMEOUT));
    expect(reaction.level).to.equal('info');
    expect(reaction.message).to.contain('timed-out');
    expect(reaction.resubscribe).to.equal(true);
  });

  it('recognizes an aborted request', () => {
    const reaction = classifyPollingError(new BshbError('aborted', BshbErrorType.ABORT));
    expect(reaction.level).to.equal('warn');
    expect(reaction.message).to.contain('closed');
    expect(reaction.resubscribe).to.equal(true);
  });

  it('recognizes a timeout wrapped as cause', () => {
    const reaction = classifyPollingError(
      new BshbError('error', BshbErrorType.ERROR, new BshbError('timeout', BshbErrorType.TIMEOUT))
    );
    expect(reaction.message).to.contain('timed-out');
  });

  it('resubscribes on a polling error of the controller (subscription gone)', () => {
    const reaction = classifyPollingError(new BshbError('polling', BshbErrorType.POLLING, { code: -32001 }));
    expect(reaction.level).to.equal('warn');
    expect(reaction.resubscribe).to.equal(true);
  });

  it('polls again later on other errors', () => {
    const reaction = classifyPollingError(new Error('ECONNRESET'));
    expect(reaction.level).to.equal('warn');
    expect(reaction.resubscribe).to.equal(false);
  });
});

describe('BshbController updates', () => {
  class LevelAdapter extends FakeAdapter {
    constructor(level: string) {
      super();
      (this.log as any).level = level;
    }
  }

  const countingEntry = () => {
    const entry = {
      serialized: 0,
      toJSON: () => {
        entry.serialized++;
        return {};
      },
    };
    return entry;
  };

  it('does not serialize events for silly logs when silly is off', async () => {
    const adapter = new LevelAdapter('info');
    const { controller } = createController([new FakeHandler('A'), new FakeHandler('B')], { adapter });
    controller.requestDetection('initial');
    await detectionsFinished(adapter, 1);

    const entry = countingEntry();
    controller.setStateAck(entry);

    expect(entry.serialized).to.equal(0);
    controller.close();
  });

  it('logs events with silly level', async () => {
    const adapter = new LevelAdapter('silly');
    const { controller } = createController([new FakeHandler('A')], { adapter });
    controller.requestDetection('initial');
    await detectionsFinished(adapter, 1);

    const entry = countingEntry();
    controller.setStateAck(entry);

    expect(entry.serialized).to.be.greaterThan(0);
    controller.close();
  });

  it('keeps sending state changes after a handler threw synchronously', async () => {
    const adapter = new FakeAdapter();
    adapter.config.rateLimit = 0;
    const handler = new FakeHandler('Devices');
    let calls = 0;
    handler.sendUpdateToBshc = (id: string) => {
      handler.sent.push(id);
      if (calls++ === 0) {
        throw new Error('sync boom');
      }
      return of(true);
    };
    const { controller } = createController([handler], { adapter });

    controller.setState('bshb.0.a', { val: 1, ack: false } as any);
    controller.setState('bshb.0.b', { val: 2, ack: false } as any);
    await waitFor(() => handler.sent.length === 2);

    expect(handler.sent).to.deep.equal(['bshb.0.a', 'bshb.0.b']);
    controller.close();
  });
});
