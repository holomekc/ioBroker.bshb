import { BoschSmartHomeBridge, BoschSmartHomeBridgeBuilder, BshbErrorType } from 'bosch-smart-home-bridge';
import { Bshb } from './main';
import { BshbLogger } from './bshb-logger';
import {
  BehaviorSubject,
  catchError,
  concat,
  concatMap,
  debounceTime,
  defer,
  delay,
  EMPTY,
  from,
  interval,
  last,
  map,
  merge,
  Observable,
  of,
  retry,
  Subject,
  takeUntil,
  tap,
  timer,
} from 'rxjs';
import { Utils } from './utils';
import { LogLevel } from './log-level';
import { BshbHandler } from './controller/handler/bshb-handler';
import { BshbScenarioHandler } from './controller/handler/bshb-scenario-handler';
import { BshbDeviceHandler } from './controller/handler/bshb-device-handler';
import { BshbMessagesHandler } from './controller/handler/bshb-messages-handler';
import { BshbOpenDoorWindowHandler } from './controller/handler/bshb-open-door-window-handler';
import { BshbIntrusionDetectionHandler } from './controller/handler/bshb-intrusion-detection-handler';
import { BshbGeneralUpdateHandler } from './controller/handler/bshb-general-update-handler';
import { BshbAirPurityGuardianHandler } from './controller/handler/bshb-air-purity-guardian-handler';
import { BshbMotionLightsHandler } from './controller/handler/bshb-motion-lights-handler';
import { BshbWaterAlarmHandler } from './controller/handler/bshb-water-alarm-handler';
import { BshbRoomHandler } from './controller/handler/bshb-room-handler';
import { BshbDeviceStatusUpdateHandler } from './controller/handler/bshb-device-status-update-handler';
import { BshbClimateHandler } from './controller/handler/bshb-climate-handler';
import { BshbUserDefinedStatesHandler } from './controller/handler/bshb-user-defined-states-handler';
import { rateLimit } from './rate-limiter';
import { BshbAutomationHandler } from './controller/handler/bshb-automation-handler';
import { BshbBackupHandler } from './controller/handler/bshb-backup-handler';

/** Delays (ms) and limits of the controller. Overridable for tests. */
export interface BshbControllerTimings {
  /** wait time before each retry of a failed handler detection */
  detectionRetryDelays: number[];
  /** resync requests of handlers are collected for this time before a detection starts */
  resyncDebounce: number;
  /** full detection in this interval, to catch changes the long polling does not report */
  periodicResync: number;
  /** wait time before polling again after an unexpected answer or error */
  pollRetryDelay: number;
  /** wait time before a new subscription after the old one broke */
  resubscribeDelay: number;
  /** events received during a detection are kept up to this count */
  maxBufferedEvents: number;
}

export const DEFAULT_TIMINGS: BshbControllerTimings = {
  detectionRetryDelays: [5000, 15000, 45000],
  resyncDebounce: 5000,
  periodicResync: 6 * 60 * 60 * 1000,
  pollRetryDelay: 10000,
  resubscribeDelay: 5000,
  maxBufferedEvents: 10000,
};

/** Optional collaborators, used by tests. */
export interface BshbControllerDeps {
  bridge?: BoschSmartHomeBridge;
  handlers?: BshbHandler[];
  timings?: Partial<BshbControllerTimings>;
}

export interface PollingErrorReaction {
  level: 'info' | 'warn';
  message: string;
  /** true: subscription is likely gone, subscribe again. false: poll again later with the same subscription */
  resubscribe: boolean;
}

const errorTypeOf = (error: unknown): BshbErrorType | undefined => {
  const type = (error as { errorType?: unknown } | undefined)?.errorType;
  if (typeof type !== 'number') {
    return undefined;
  }
  // The bridge reports TIMEOUT/ABORT as error type of the error itself. Be tolerant if it is wrapped.
  const causeType = errorTypeOf((error as { cause?: unknown }).cause);
  if (
    (type === BshbErrorType.ERROR || type === BshbErrorType.POLLING) &&
    (causeType === BshbErrorType.TIMEOUT || causeType === BshbErrorType.ABORT)
  ) {
    return causeType;
  }
  return type;
};

/**
 * Decide how to log and react to an error of the long polling request.
 *
 * @param error
 *        error of the long polling observable
 */
export const classifyPollingError = (error: unknown): PollingErrorReaction => {
  switch (errorTypeOf(error)) {
    case BshbErrorType.TIMEOUT:
      return {
        level: 'info',
        message: 'LongPolling connection timed-out before BSHC closed connection. Try to reconnect.',
        resubscribe: true,
      };
    case BshbErrorType.ABORT:
      return { level: 'warn', message: 'Connection to BSHC closed by adapter. Try to reconnect.', resubscribe: true };
    case BshbErrorType.POLLING:
      return {
        level: 'warn',
        message: `BSHC rejected long polling: ${JSON.stringify((error as { cause?: unknown }).cause)}. Try to reconnect.`,
        resubscribe: true,
      };
    default:
      return {
        level: 'warn',
        message: `Something went wrong during long polling: ${error}. Try again later.`,
        resubscribe: false,
      };
  }
};

/**
 * This controller encapsulates bosch-smart-home-bridge and provides it to iobroker.bshb
 *
 * @author Christopher Holomek
 * @since 27.09.2019
 */
export class BshbController {
  private readonly boschSmartHomeBridge: BoschSmartHomeBridge;
  private clientName = 'ioBroker.bshb';

  private $rateLimit = new Subject<{ id: string; state: ioBroker.State }>();
  public alive = new Subject<boolean>();

  private handlers: BshbHandler[];
  private readonly timings: BshbControllerTimings;
  private readonly stop$: Observable<unknown>;
  private closed = false;

  private detectionRunning = false;
  private detectedOnce = false;
  private pendingDetection: string | undefined;
  private bufferedEvents: any[] = [];

  private pollingStarted = false;
  private subscriptionId: string | undefined;
  private needsResync = true;
  private syncedOnce = false;
  private connected: boolean | undefined;
  private connectionListener: (connected: boolean) => void = () => {};

  /**
   * Create a new instance of {@link BshbController}
   *
   * @param bshb
   *        instance of {@link Bshb}
   * @param clientCert
   *        client certificate
   * @param clientPrivateKey
   *        client private key
   * @param deps
   *        optional collaborators (tests)
   */
  constructor(
    private bshb: Bshb,
    clientCert: string,
    clientPrivateKey: string,
    deps: BshbControllerDeps = {}
  ) {
    this.timings = { ...DEFAULT_TIMINGS, ...deps.timings };
    this.stop$ = merge(this.alive, this.bshb.alive);
    try {
      this.boschSmartHomeBridge =
        deps.bridge ??
        BoschSmartHomeBridgeBuilder.builder()
          .withHost(bshb.config.host)
          .withClientCert(clientCert)
          .withClientPrivateKey(clientPrivateKey)
          .withLogger(new BshbLogger(bshb))
          .withIgnoreCertificateCheck(this.bshb.config.skipServerCertificateCheck)
          .build();

      this.handlers = deps.handlers ?? this.createHandlers();

      this.$rateLimit
        .pipe(
          rateLimit(this.bshb.config.rateLimit, this.bshb),
          concatMap(data => merge(...this.handlers.map(handler => this.sendToHandler(handler, data)))),
          takeUntil(this.alive)
        )
        .subscribe({
          error: err => this.bshb.log.error(Utils.handleError('Sending state changes to BSHC stopped', err)),
        });
    } catch (e: unknown) {
      if (e instanceof Error) {
        throw Utils.createError(bshb.log, e.message);
      } else {
        throw Utils.createError(bshb.log, e as string);
      }
    }
  }

  private createHandlers(): BshbHandler[] {
    return [
      new BshbGeneralUpdateHandler(this.bshb, this.boschSmartHomeBridge),
      new BshbScenarioHandler(this.bshb, this.boschSmartHomeBridge),
      new BshbAutomationHandler(this.bshb, this.boschSmartHomeBridge),
      new BshbUserDefinedStatesHandler(this.bshb, this.boschSmartHomeBridge),
      new BshbDeviceStatusUpdateHandler(this.bshb, this.boschSmartHomeBridge),
      new BshbMessagesHandler(this.bshb, this.boschSmartHomeBridge),
      new BshbIntrusionDetectionHandler(this.bshb, this.boschSmartHomeBridge),
      new BshbAirPurityGuardianHandler(this.bshb, this.boschSmartHomeBridge),
      new BshbMotionLightsHandler(this.bshb, this.boschSmartHomeBridge),
      new BshbWaterAlarmHandler(this.bshb, this.boschSmartHomeBridge),
      new BshbRoomHandler(this.bshb, this.boschSmartHomeBridge),
      new BshbDeviceHandler(this.bshb, this.boschSmartHomeBridge),
      new BshbOpenDoorWindowHandler(this.bshb, this.boschSmartHomeBridge),
      new BshbClimateHandler(this.bshb, this.boschSmartHomeBridge),
      new BshbBackupHandler(this.bshb, this.boschSmartHomeBridge),
    ];
  }

  private sendToHandler(handler: BshbHandler, data: { id: string; state: ioBroker.State }): Observable<boolean> {
    return defer(() => handler.sendUpdateToBshc(data.id, data.state)).pipe(
      // Protect controller
      catchError(err => {
        if (this.isSilly()) {
          this.bshb.log.silly(
            `Handler "${handler.name()}" failed with ${err}. This might happen when the controller answers with an error.`
          );
        }
        return of(true);
      }),
      tap(handled => {
        if (handled && this.isSilly()) {
          this.bshb.log.silly(
            `Handler "${handler.name()}" send message to controller with state id=${data.id} and value=${data.state.val}`
          );
        }
      })
    );
  }

  private isSilly(): boolean {
    return Utils.isLevelActive(this.bshb.log.level, LogLevel.silly);
  }

  public getBshcClient() {
    return this.boschSmartHomeBridge.getBshcClient();
  }

  /**
   * Pair devices if needed
   *
   * @param systemPassword
   *        system password of BSHC
   */
  public pairDeviceIfNeeded(systemPassword: string) {
    let pairingDelay = 5000;
    if (this.bshb.config.pairingDelay && this.bshb.config.pairingDelay > 5000) {
      pairingDelay = this.bshb.config.pairingDelay;
    }

    // Retry pairIfNeeded logic. It is a bit more complicated compared to before because pairIfNeeded completes stream after attempts.
    // Community wants that it reconnects all the time. But pairIfNeeded might not be suitable because client may be paired already but
    // connection is broken. Then pairIfNeeded never goes back to test if client is paired and is stuck.
    // Here we retry the pairIfNeeded without attempts configured. So we try once. If something is not ok we wait
    // for pairing delay before we try again. We use takeUntil to make sure that we stop streams if adapter shuts-down
    // takeUntil must be last in pipe to prevent issues.
    return new Observable(subscriber => {
      const retry = new BehaviorSubject<boolean>(true);
      retry
        .pipe(
          catchError(err => err.pipe(delay(pairingDelay))),
          tap(() => {
            this.boschSmartHomeBridge
              .pairIfNeeded(this.clientName, this.bshb.config.identifier, systemPassword, pairingDelay, -1)
              .pipe(takeUntil(this.bshb.alive))
              .subscribe({
                next: response => {
                  // Everything is ok. We can stop all.
                  this.bshb.log.info('Ok with pairing');
                  subscriber.next(response);
                  subscriber.complete();
                  retry.complete();
                },
                error: err => {
                  this.bshb.log.error(err);
                  // Something went wrong. Already logged by lib. We just wait and retry.
                  timer(pairingDelay)
                    .pipe(takeUntil(this.bshb.alive))
                    .subscribe(() => {
                      retry.next(true);
                    });
                },
              });
          }),
          takeUntil(this.bshb.alive)
        )
        .subscribe({
          error: err => subscriber.error(err),
        });
    });
  }

  /**
   * One detection run: load the object cache, then let every handler detect. A failing handler is retried with
   * backoff and finally skipped with a warning, so the others still run. Never errors.
   *
   * @return observable which emits once when done
   */
  public startDetection(): Observable<void> {
    return defer(() => from(this.bshb.objectCache.load(this.bshb))).pipe(
      catchError(err => {
        this.bshb.log.warn(Utils.handleError('Could not load adapter objects before detection', err));
        return of(undefined);
      }),
      concatMap(() => concat(...this.handlers.map(handler => this.detectWithRetry(handler)))),
      last(undefined, undefined),
      map(() => undefined),
      takeUntil(this.stop$)
    );
  }

  private detectWithRetry(handler: BshbHandler): Observable<void> {
    const delays = this.timings.detectionRetryDelays;
    return defer(() => handler.handleDetection()).pipe(
      retry({
        count: delays.length,
        delay: (err, attempt) => {
          const wait = delays[attempt - 1];
          this.bshb.log.info(`Detection of ${handler.name()} failed (${err}). Retry ${attempt} in ${wait / 1000}s.`);
          return timer(wait).pipe(takeUntil(this.stop$));
        },
      }),
      catchError(err => {
        this.bshb.log.warn(
          Utils.handleError(`Detection of ${handler.name()} failed. Continue with the remaining detection`, err)
        );
        return EMPTY;
      })
    );
  }

  /**
   * Run a detection. Never two at once: requests during a run are merged into one follow-up run.
   * Events from the controller are buffered until the first detection finished and replayed afterwards.
   *
   * @param reason
   *        why the detection is needed (log only)
   */
  public requestDetection(reason: string): void {
    if (this.closed) {
      return;
    }
    if (this.detectionRunning) {
      this.bshb.log.debug(`Detection already running. Queue another run (${reason}).`);
      this.pendingDetection = reason;
      return;
    }
    this.detectionRunning = true;
    this.bshb.log.info(`Start detection (${reason})`);
    this.startDetection().subscribe({
      error: err => {
        this.bshb.log.warn(Utils.handleError('Detection failed', err));
        this.onDetectionFinished();
      },
      complete: () => this.onDetectionFinished(),
    });
  }

  private onDetectionFinished() {
    this.detectionRunning = false;
    if (this.closed) {
      return;
    }
    this.detectedOnce = true;
    this.bshb.log.info('Detection finished');

    const events = this.bufferedEvents;
    this.bufferedEvents = [];
    events.forEach(event => this.dispatchEvent(event));

    if (this.pendingDetection !== undefined) {
      const reason = this.pendingDetection;
      this.pendingDetection = undefined;
      this.requestDetection(reason);
    }
  }

  /**
   * Start listening to the controller: subscribe, long polling, detection on start and after reconnects, resync
   * requests of handlers and the periodic resync.
   *
   * @param onConnectionChange
   *        called when the connection state changes. true only while long polling works.
   */
  public startPolling(onConnectionChange: (connected: boolean) => void): void {
    if (this.pollingStarted || this.closed) {
      return;
    }
    this.pollingStarted = true;
    this.connectionListener = onConnectionChange;

    this.bshb.resyncRequests.pipe(debounceTime(this.timings.resyncDebounce), takeUntil(this.stop$)).subscribe({
      next: reason => this.requestDetection(reason),
      error: err => this.bshb.log.warn(Utils.handleError('Resync requests stopped', err)),
    });
    interval(this.timings.periodicResync)
      .pipe(takeUntil(this.stop$))
      .subscribe({
        next: () => this.requestDetection('periodic resync'),
        error: err => this.bshb.log.warn(Utils.handleError('Periodic resync stopped', err)),
      });

    this.subscribeToBshc();
  }

  private subscribeToBshc(): void {
    if (this.closed) {
      return;
    }
    this.bshb.log.info('Listen to changes');
    this.subscriptionId = undefined;
    this.getBshcClient()
      .subscribe()
      .pipe(takeUntil(this.stop$))
      .subscribe({
        next: response => {
          const parsed: any = response.parsedResponse;
          const id = Array.isArray(parsed) ? parsed[0]?.result : parsed?.result;
          if (!id) {
            this.connectionLost();
            this.bshb.log.warn(
              `BSHC answered the subscription without id: ${JSON.stringify(parsed)}. Try again in ${this.timings.resubscribeDelay / 1000}s`
            );
            this.schedule(this.timings.resubscribeDelay, () => this.subscribeToBshc());
            return;
          }
          this.subscriptionId = id;
          this.onBshcReachable();
          this.poll();
        },
        error: err => {
          this.connectionLost();
          this.bshb.log.warn(
            Utils.handleError(`Could not subscribe to BSHC. Try again in ${this.timings.resubscribeDelay / 1000}s`, err)
          );
          this.schedule(this.timings.resubscribeDelay, () => this.subscribeToBshc());
        },
      });
  }

  private poll(): void {
    const subscriptionId = this.subscriptionId;
    if (this.closed || !subscriptionId) {
      return;
    }
    let answered = false;
    this.getBshcClient()
      .longPolling(subscriptionId, 30000, 2000)
      .pipe(takeUntil(this.stop$))
      .subscribe({
        next: infoResponse => {
          answered = true;
          if (infoResponse.incomingMessage.statusCode !== 200) {
            this.connectionLost();
            const details = `HTTP=${infoResponse.incomingMessage.statusCode}, data=${JSON.stringify(infoResponse.parsedResponse)}`;
            if (infoResponse.incomingMessage.statusCode === 503) {
              this.bshb.log.warn(`BSHC is starting. Try to reconnect asap. ${details}`);
            } else {
              this.bshb.log.warn(`Something went wrong during long polling. ${details}`);
            }
            this.schedule(this.timings.pollRetryDelay, () => this.poll());
            return;
          }

          this.setConnected(true);
          this.onBshcReachable();
          const result: any[] = infoResponse.parsedResponse?.result ?? [];
          const debug = Utils.isLevelActive(this.bshb.log.level, LogLevel.debug);
          result.forEach(resultEntry => {
            if (debug) {
              this.bshb.log.debug(JSON.stringify(resultEntry));
            }
            this.setStateAck(resultEntry);
          });
          this.schedule(0, () => this.poll());
        },
        error: err => {
          answered = true;
          this.connectionLost();
          const reaction = classifyPollingError(err);
          this.bshb.log[reaction.level](reaction.message);
          if (reaction.resubscribe) {
            this.schedule(this.timings.resubscribeDelay, () => this.subscribeToBshc());
          } else {
            this.schedule(this.timings.pollRetryDelay, () => this.poll());
          }
        },
        complete: () => {
          if (!answered && !this.closed) {
            this.bshb.log.warn('Long polling ended without answer. Try again later.');
            this.schedule(this.timings.pollRetryDelay, () => this.poll());
          }
        },
      });
  }

  /** Controller answered: run the start detection, or a full detection when the connection was lost in between. */
  private onBshcReachable() {
    if (!this.needsResync) {
      return;
    }
    this.needsResync = false;
    this.requestDetection(this.syncedOnce ? 'reconnect' : 'start');
    this.syncedOnce = true;
  }

  private connectionLost() {
    this.setConnected(false);
    this.needsResync = true;
  }

  private setConnected(connected: boolean) {
    if (this.connected === connected) {
      return;
    }
    this.connected = connected;
    this.connectionListener(connected);
  }

  private schedule(ms: number, action: () => void) {
    if (this.closed) {
      return;
    }
    timer(ms)
      .pipe(takeUntil(this.stop$))
      .subscribe(() => action());
  }

  /**
   * Changes on a state which results in a call to bshc controller
   *
   * @param id
   *        id of state which changed
   * @param state
   *        state itself
   */
  public setState(id: string, state: ioBroker.State) {
    this.$rateLimit.next({ id: id, state: state });
  }

  /**
   * Changes from bshc controller which results in updates on ioBroker state. Buffered until the first detection
   * finished, so that no event hits objects which do not exist yet. Later detections (resync, reconnect) do not hold
   * events back: objects exist then, and handlers create missing ones or request another resync.
   *
   * @param resultEntry
   *        entry of changes which will be mapped to a state
   */
  public setStateAck(resultEntry: any) {
    if (!this.detectedOnce) {
      if (this.bufferedEvents.length >= this.timings.maxBufferedEvents) {
        this.bufferedEvents.shift();
        this.bshb.log.debug('Too many events during detection. Dropping the oldest one.');
      }
      this.bufferedEvents.push(resultEntry);
      return;
    }
    this.dispatchEvent(resultEntry);
  }

  private dispatchEvent(resultEntry: any) {
    const silly = this.isSilly();
    for (const handler of this.handlers) {
      const handled = handler.handleBshcUpdate(resultEntry);
      if (handled && silly) {
        this.bshb.log.silly(
          `Handler "${handler.name()}" handled update form controller with result entry: ${JSON.stringify(resultEntry)} `
        );
      }
    }
  }

  public close() {
    this.closed = true;
    this.alive.next(true);
    this.alive.complete();
    if (this.subscriptionId) {
      this.getBshcClient()
        .unsubscribe(this.subscriptionId)
        .subscribe({ error: () => {} });
      this.subscriptionId = undefined;
    }
  }
}
