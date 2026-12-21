"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.BshbController = exports.classifyPollingError = exports.DEFAULT_TIMINGS = void 0;
const bosch_smart_home_bridge_1 = require("bosch-smart-home-bridge");
const bshb_logger_1 = require("./bshb-logger");
const rxjs_1 = require("rxjs");
const utils_1 = require("./utils");
const log_level_1 = require("./log-level");
const bshb_scenario_handler_1 = require("./controller/handler/bshb-scenario-handler");
const bshb_device_handler_1 = require("./controller/handler/bshb-device-handler");
const bshb_messages_handler_1 = require("./controller/handler/bshb-messages-handler");
const bshb_open_door_window_handler_1 = require("./controller/handler/bshb-open-door-window-handler");
const bshb_intrusion_detection_handler_1 = require("./controller/handler/bshb-intrusion-detection-handler");
const bshb_general_update_handler_1 = require("./controller/handler/bshb-general-update-handler");
const bshb_air_purity_guardian_handler_1 = require("./controller/handler/bshb-air-purity-guardian-handler");
const bshb_motion_lights_handler_1 = require("./controller/handler/bshb-motion-lights-handler");
const bshb_water_alarm_handler_1 = require("./controller/handler/bshb-water-alarm-handler");
const bshb_room_handler_1 = require("./controller/handler/bshb-room-handler");
const bshb_device_status_update_handler_1 = require("./controller/handler/bshb-device-status-update-handler");
const bshb_climate_handler_1 = require("./controller/handler/bshb-climate-handler");
const bshb_user_defined_states_handler_1 = require("./controller/handler/bshb-user-defined-states-handler");
const rate_limiter_1 = require("./rate-limiter");
const bshb_automation_handler_1 = require("./controller/handler/bshb-automation-handler");
const bshb_backup_handler_1 = require("./controller/handler/bshb-backup-handler");
exports.DEFAULT_TIMINGS = {
    detectionRetryDelays: [5000, 15000, 45000],
    resyncDebounce: 5000,
    periodicResync: 6 * 60 * 60 * 1000,
    pollRetryDelay: 10000,
    resubscribeDelay: 5000,
    maxBufferedEvents: 10000,
};
const errorTypeOf = (error) => {
    const type = error?.errorType;
    if (typeof type !== 'number') {
        return undefined;
    }
    // The bridge reports TIMEOUT/ABORT as error type of the error itself. Be tolerant if it is wrapped.
    const causeType = errorTypeOf(error.cause);
    if ((type === bosch_smart_home_bridge_1.BshbErrorType.ERROR || type === bosch_smart_home_bridge_1.BshbErrorType.POLLING) &&
        (causeType === bosch_smart_home_bridge_1.BshbErrorType.TIMEOUT || causeType === bosch_smart_home_bridge_1.BshbErrorType.ABORT)) {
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
const classifyPollingError = (error) => {
    switch (errorTypeOf(error)) {
        case bosch_smart_home_bridge_1.BshbErrorType.TIMEOUT:
            return {
                level: 'info',
                message: 'LongPolling connection timed-out before BSHC closed connection. Try to reconnect.',
                resubscribe: true,
            };
        case bosch_smart_home_bridge_1.BshbErrorType.ABORT:
            return { level: 'warn', message: 'Connection to BSHC closed by adapter. Try to reconnect.', resubscribe: true };
        case bosch_smart_home_bridge_1.BshbErrorType.POLLING:
            return {
                level: 'warn',
                message: `BSHC rejected long polling: ${JSON.stringify(error.cause)}. Try to reconnect.`,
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
exports.classifyPollingError = classifyPollingError;
/**
 * This controller encapsulates bosch-smart-home-bridge and provides it to iobroker.bshb
 *
 * @author Christopher Holomek
 * @since 27.09.2019
 */
class BshbController {
    bshb;
    boschSmartHomeBridge;
    clientName = 'ioBroker.bshb';
    $rateLimit = new rxjs_1.Subject();
    alive = new rxjs_1.Subject();
    handlers;
    timings;
    stop$;
    closed = false;
    detectionRunning = false;
    detectedOnce = false;
    pendingDetection;
    bufferedEvents = [];
    pollingStarted = false;
    subscriptionId;
    needsResync = true;
    syncedOnce = false;
    connected;
    connectionListener = () => { };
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
    constructor(bshb, clientCert, clientPrivateKey, deps = {}) {
        this.bshb = bshb;
        this.timings = { ...exports.DEFAULT_TIMINGS, ...deps.timings };
        this.stop$ = (0, rxjs_1.merge)(this.alive, this.bshb.alive);
        try {
            this.boschSmartHomeBridge =
                deps.bridge ??
                    bosch_smart_home_bridge_1.BoschSmartHomeBridgeBuilder.builder()
                        .withHost(bshb.config.host)
                        .withClientCert(clientCert)
                        .withClientPrivateKey(clientPrivateKey)
                        .withLogger(new bshb_logger_1.BshbLogger(bshb))
                        .withIgnoreCertificateCheck(this.bshb.config.skipServerCertificateCheck)
                        .build();
            this.handlers = deps.handlers ?? this.createHandlers();
            this.$rateLimit
                .pipe((0, rate_limiter_1.rateLimit)(this.bshb.config.rateLimit, this.bshb), (0, rxjs_1.concatMap)(data => (0, rxjs_1.merge)(...this.handlers.map(handler => this.sendToHandler(handler, data)))), (0, rxjs_1.takeUntil)(this.alive))
                .subscribe({
                error: err => this.bshb.log.error(utils_1.Utils.handleError('Sending state changes to BSHC stopped', err)),
            });
        }
        catch (e) {
            if (e instanceof Error) {
                throw utils_1.Utils.createError(bshb.log, e.message);
            }
            else {
                throw utils_1.Utils.createError(bshb.log, e);
            }
        }
    }
    createHandlers() {
        return [
            new bshb_general_update_handler_1.BshbGeneralUpdateHandler(this.bshb, this.boschSmartHomeBridge),
            new bshb_scenario_handler_1.BshbScenarioHandler(this.bshb, this.boschSmartHomeBridge),
            new bshb_automation_handler_1.BshbAutomationHandler(this.bshb, this.boschSmartHomeBridge),
            new bshb_user_defined_states_handler_1.BshbUserDefinedStatesHandler(this.bshb, this.boschSmartHomeBridge),
            new bshb_device_status_update_handler_1.BshbDeviceStatusUpdateHandler(this.bshb, this.boschSmartHomeBridge),
            new bshb_messages_handler_1.BshbMessagesHandler(this.bshb, this.boschSmartHomeBridge),
            new bshb_intrusion_detection_handler_1.BshbIntrusionDetectionHandler(this.bshb, this.boschSmartHomeBridge),
            new bshb_air_purity_guardian_handler_1.BshbAirPurityGuardianHandler(this.bshb, this.boschSmartHomeBridge),
            new bshb_motion_lights_handler_1.BshbMotionLightsHandler(this.bshb, this.boschSmartHomeBridge),
            new bshb_water_alarm_handler_1.BshbWaterAlarmHandler(this.bshb, this.boschSmartHomeBridge),
            new bshb_room_handler_1.BshbRoomHandler(this.bshb, this.boschSmartHomeBridge),
            new bshb_device_handler_1.BshbDeviceHandler(this.bshb, this.boschSmartHomeBridge),
            new bshb_open_door_window_handler_1.BshbOpenDoorWindowHandler(this.bshb, this.boschSmartHomeBridge),
            new bshb_climate_handler_1.BshbClimateHandler(this.bshb, this.boschSmartHomeBridge),
            new bshb_backup_handler_1.BshbBackupHandler(this.bshb, this.boschSmartHomeBridge),
        ];
    }
    sendToHandler(handler, data) {
        return (0, rxjs_1.defer)(() => handler.sendUpdateToBshc(data.id, data.state)).pipe(
        // Protect controller
        (0, rxjs_1.catchError)(err => {
            if (this.isSilly()) {
                this.bshb.log.silly(`Handler "${handler.name()}" failed with ${err}. This might happen when the controller answers with an error.`);
            }
            return (0, rxjs_1.of)(true);
        }), (0, rxjs_1.tap)(handled => {
            if (handled && this.isSilly()) {
                this.bshb.log.silly(`Handler "${handler.name()}" send message to controller with state id=${data.id} and value=${data.state.val}`);
            }
        }));
    }
    isSilly() {
        return utils_1.Utils.isLevelActive(this.bshb.log.level, log_level_1.LogLevel.silly);
    }
    getBshcClient() {
        return this.boschSmartHomeBridge.getBshcClient();
    }
    /**
     * Pair devices if needed
     *
     * @param systemPassword
     *        system password of BSHC
     */
    pairDeviceIfNeeded(systemPassword) {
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
        return new rxjs_1.Observable(subscriber => {
            const retry = new rxjs_1.BehaviorSubject(true);
            retry
                .pipe((0, rxjs_1.catchError)(err => err.pipe((0, rxjs_1.delay)(pairingDelay))), (0, rxjs_1.tap)(() => {
                this.boschSmartHomeBridge
                    .pairIfNeeded(this.clientName, this.bshb.config.identifier, systemPassword, pairingDelay, -1)
                    .pipe((0, rxjs_1.takeUntil)(this.bshb.alive))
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
                        (0, rxjs_1.timer)(pairingDelay)
                            .pipe((0, rxjs_1.takeUntil)(this.bshb.alive))
                            .subscribe(() => {
                            retry.next(true);
                        });
                    },
                });
            }), (0, rxjs_1.takeUntil)(this.bshb.alive))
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
    startDetection() {
        return (0, rxjs_1.defer)(() => (0, rxjs_1.from)(this.bshb.objectCache.load(this.bshb))).pipe((0, rxjs_1.catchError)(err => {
            this.bshb.log.warn(utils_1.Utils.handleError('Could not load adapter objects before detection', err));
            return (0, rxjs_1.of)(undefined);
        }), (0, rxjs_1.concatMap)(() => (0, rxjs_1.concat)(...this.handlers.map(handler => this.detectWithRetry(handler)))), (0, rxjs_1.last)(undefined, undefined), (0, rxjs_1.map)(() => undefined), (0, rxjs_1.takeUntil)(this.stop$));
    }
    detectWithRetry(handler) {
        const delays = this.timings.detectionRetryDelays;
        return (0, rxjs_1.defer)(() => handler.handleDetection()).pipe((0, rxjs_1.retry)({
            count: delays.length,
            delay: (err, attempt) => {
                const wait = delays[attempt - 1];
                this.bshb.log.info(`Detection of ${handler.name()} failed (${err}). Retry ${attempt} in ${wait / 1000}s.`);
                return (0, rxjs_1.timer)(wait).pipe((0, rxjs_1.takeUntil)(this.stop$));
            },
        }), (0, rxjs_1.catchError)(err => {
            this.bshb.log.warn(utils_1.Utils.handleError(`Detection of ${handler.name()} failed. Continue with the remaining detection`, err));
            return rxjs_1.EMPTY;
        }));
    }
    /**
     * Run a detection. Never two at once: requests during a run are merged into one follow-up run.
     * Events from the controller are buffered until the first detection finished and replayed afterwards.
     *
     * @param reason
     *        why the detection is needed (log only)
     */
    requestDetection(reason) {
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
                this.bshb.log.warn(utils_1.Utils.handleError('Detection failed', err));
                this.onDetectionFinished();
            },
            complete: () => this.onDetectionFinished(),
        });
    }
    onDetectionFinished() {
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
    startPolling(onConnectionChange) {
        if (this.pollingStarted || this.closed) {
            return;
        }
        this.pollingStarted = true;
        this.connectionListener = onConnectionChange;
        this.bshb.resyncRequests.pipe((0, rxjs_1.debounceTime)(this.timings.resyncDebounce), (0, rxjs_1.takeUntil)(this.stop$)).subscribe({
            next: reason => this.requestDetection(reason),
            error: err => this.bshb.log.warn(utils_1.Utils.handleError('Resync requests stopped', err)),
        });
        (0, rxjs_1.interval)(this.timings.periodicResync)
            .pipe((0, rxjs_1.takeUntil)(this.stop$))
            .subscribe({
            next: () => this.requestDetection('periodic resync'),
            error: err => this.bshb.log.warn(utils_1.Utils.handleError('Periodic resync stopped', err)),
        });
        this.subscribeToBshc();
    }
    subscribeToBshc() {
        if (this.closed) {
            return;
        }
        this.bshb.log.info('Listen to changes');
        this.subscriptionId = undefined;
        this.getBshcClient()
            .subscribe()
            .pipe((0, rxjs_1.takeUntil)(this.stop$))
            .subscribe({
            next: response => {
                const parsed = response.parsedResponse;
                const id = Array.isArray(parsed) ? parsed[0]?.result : parsed?.result;
                if (!id) {
                    this.connectionLost();
                    this.bshb.log.warn(`BSHC answered the subscription without id: ${JSON.stringify(parsed)}. Try again in ${this.timings.resubscribeDelay / 1000}s`);
                    this.schedule(this.timings.resubscribeDelay, () => this.subscribeToBshc());
                    return;
                }
                this.subscriptionId = id;
                this.onBshcReachable();
                this.poll();
            },
            error: err => {
                this.connectionLost();
                this.bshb.log.warn(utils_1.Utils.handleError(`Could not subscribe to BSHC. Try again in ${this.timings.resubscribeDelay / 1000}s`, err));
                this.schedule(this.timings.resubscribeDelay, () => this.subscribeToBshc());
            },
        });
    }
    poll() {
        const subscriptionId = this.subscriptionId;
        if (this.closed || !subscriptionId) {
            return;
        }
        let answered = false;
        this.getBshcClient()
            .longPolling(subscriptionId, 30000, 2000)
            .pipe((0, rxjs_1.takeUntil)(this.stop$))
            .subscribe({
            next: infoResponse => {
                answered = true;
                if (infoResponse.incomingMessage.statusCode !== 200) {
                    this.connectionLost();
                    const details = `HTTP=${infoResponse.incomingMessage.statusCode}, data=${JSON.stringify(infoResponse.parsedResponse)}`;
                    if (infoResponse.incomingMessage.statusCode === 503) {
                        this.bshb.log.warn(`BSHC is starting. Try to reconnect asap. ${details}`);
                    }
                    else {
                        this.bshb.log.warn(`Something went wrong during long polling. ${details}`);
                    }
                    this.schedule(this.timings.pollRetryDelay, () => this.poll());
                    return;
                }
                this.setConnected(true);
                this.onBshcReachable();
                const result = infoResponse.parsedResponse?.result ?? [];
                const debug = utils_1.Utils.isLevelActive(this.bshb.log.level, log_level_1.LogLevel.debug);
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
                const reaction = (0, exports.classifyPollingError)(err);
                this.bshb.log[reaction.level](reaction.message);
                if (reaction.resubscribe) {
                    this.schedule(this.timings.resubscribeDelay, () => this.subscribeToBshc());
                }
                else {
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
    onBshcReachable() {
        if (!this.needsResync) {
            return;
        }
        this.needsResync = false;
        this.requestDetection(this.syncedOnce ? 'reconnect' : 'start');
        this.syncedOnce = true;
    }
    connectionLost() {
        this.setConnected(false);
        this.needsResync = true;
    }
    setConnected(connected) {
        if (this.connected === connected) {
            return;
        }
        this.connected = connected;
        this.connectionListener(connected);
    }
    schedule(ms, action) {
        if (this.closed) {
            return;
        }
        (0, rxjs_1.timer)(ms)
            .pipe((0, rxjs_1.takeUntil)(this.stop$))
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
    setState(id, state) {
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
    setStateAck(resultEntry) {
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
    dispatchEvent(resultEntry) {
        const silly = this.isSilly();
        for (const handler of this.handlers) {
            const handled = handler.handleBshcUpdate(resultEntry);
            if (handled && silly) {
                this.bshb.log.silly(`Handler "${handler.name()}" handled update form controller with result entry: ${JSON.stringify(resultEntry)} `);
            }
        }
    }
    close() {
        this.closed = true;
        this.alive.next(true);
        this.alive.complete();
        if (this.subscriptionId) {
            this.getBshcClient()
                .unsubscribe(this.subscriptionId)
                .subscribe({ error: () => { } });
            this.subscriptionId = undefined;
        }
    }
}
exports.BshbController = BshbController;
//# sourceMappingURL=bshb-controller.js.map