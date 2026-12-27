"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.Bshb = void 0;
const utils = __importStar(require("@iobroker/adapter-core"));
const bshb_controller_1 = require("./bshb-controller");
const rxjs_1 = require("rxjs");
const migration_1 = require("./migration");
const utils_1 = require("./utils");
const client_cert_1 = require("./client-cert");
const object_cache_1 = require("./object-cache");
const bosch_smart_home_bridge_1 = require("bosch-smart-home-bridge");
const rate_limiter_1 = require("./rate-limiter");
const system_password_1 = require("./system-password");
const fs = __importStar(require("node:fs"));
/**
 * @author Christopher Holomek
 * @since 27.09.2019
 */
class Bshb extends utils.Adapter {
    bshbController;
    bshcConnected = false;
    alive = new rxjs_1.Subject();
    /** All adapter objects, loaded by the controller before detection (see ObjectCache). */
    objectCache = new object_cache_1.ObjectCache();
    /** Handlers request a new detection run here (reason as text), e.g. when an unknown device shows up. */
    resyncRequests = new rxjs_1.Subject();
    constructor(options = {}) {
        super({
            ...options,
            name: 'bshb',
        });
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }
    /**
     * Is called when databases are connected and adapter received configuration.
     */
    async onReady() {
        // Overwrite configuration
        // make sure that identifier is valid regarding Bosch T&C
        this.log.silly('onReady called. Load configuration');
        // Has to be first: every configuration update encrypts what js-controller decrypted before.
        await this.encryptPlainTextPassword();
        if (!this.config.identifier) {
            this.config.identifier = bosch_smart_home_bridge_1.BshbUtils.generateIdentifier();
            this.saveConfig({ identifier: this.config.identifier });
        }
        this.config.host = this.config.host ? this.config.host.trim() : '';
        const notPrefixedIdentifier = this.config.identifier ? this.config.identifier.trim() : '';
        this.config.identifier = 'ioBroker.bshb_' + notPrefixedIdentifier;
        this.config.systemPassword = this.config.systemPassword ? this.config.systemPassword.trim() : '';
        this.config.certsPath = this.config.certsPath ? this.config.certsPath.trim() : '';
        if (typeof this.config.skipServerCertificateCheck === 'undefined') {
            this.config.skipServerCertificateCheck = false;
        }
        else if (this.config.skipServerCertificateCheck) {
            this.log.warn('Server certificate check skipped due to configuration. Use at your own risk.');
        }
        // The adapters config (in the instance object everything under the attribute "native") is accessible via
        // this.config:
        this.log.debug('config host: ' + this.config.host);
        this.log.debug('config identifier: ' + this.config.identifier);
        this.log.debug('config systemPassword: ' + (this.config.systemPassword != undefined));
        this.log.debug('config pairingDelay: ' + this.config.pairingDelay);
        // Old configurations have a string or nothing here. Store a valid number once.
        const rateLimit = (0, rate_limiter_1.normalizeRateLimit)(this.config.rateLimit);
        if (rateLimit !== this.config.rateLimit) {
            this.log.info(`rateLimit "${this.config.rateLimit}" is not valid. Using ${rateLimit}`);
            this.config.rateLimit = rateLimit;
            this.saveConfig({ rateLimit });
        }
        this.log.debug('config rateLimit: ' + this.config.rateLimit);
        if (!notPrefixedIdentifier) {
            throw utils_1.Utils.createError(this.log, 'Identifier not defined but it is a mandatory parameter.');
        }
        // Objects and states exist already from the last run. Be usable right away, even if the controller is not
        // reachable: listen to state changes and report disconnected until long polling works.
        await this.handleAdapterInformation();
        this.log.info('Subscribe to ioBroker states');
        this.subscribeStates('*');
        this.loadCertificates(notPrefixedIdentifier).subscribe({
            next: clientCert => {
                // Create controller for bosch-smart-home-bridge
                this.bshbController = new bshb_controller_1.BshbController(this, clientCert.certificate, clientCert.privateKey);
                this.init(this.bshbController);
            },
            error: error => {
                this.log.error(utils_1.Utils.handleError('Could not initialize adapter. See more details in error', error));
            },
        });
    }
    /**
     * load certificates:<br/>
     * 1. load from system.certificates<br/>
     * 2. If not found search for old configuration to allow smooth migration<br/>
     * 3. If not found generate a new certificate<br/>
     *
     * @param notPrefixedIdentifier
     *        identifier without "ioBroker.bshb_" prefix which is used for system.certificates
     */
    loadCertificates(notPrefixedIdentifier) {
        return new rxjs_1.Observable(subscriber => {
            this.getForeignObject('system.certificates', (err, obj) => {
                if (err || !obj) {
                    subscriber.error(utils_1.Utils.createError(this.log, 'Could not load certificates. This should not happen. Error: ' + err));
                    subscriber.complete();
                    return;
                }
                const certificateKeys = utils_1.Utils.getCertificateKeys(notPrefixedIdentifier);
                const clientCert = new client_cert_1.ClientCert(obj.native.certificates[certificateKeys.cert], obj.native.certificates[certificateKeys.key]);
                if (clientCert.certificate && clientCert.privateKey) {
                    this.readCertificate(clientCert, subscriber);
                }
                else {
                    this.generateCertificate(clientCert, obj, certificateKeys, subscriber);
                }
            });
        });
    }
    generateCertificate(clientCert, obj, certificateKeys, subscriber) {
        // no certificates found.
        this.log.info('Could not find client certificate. Check for old configuration');
        const migrationResult = this.migration();
        if (migrationResult) {
            clientCert = migrationResult;
            // store information
            this.storeCertificate(obj, certificateKeys, clientCert).subscribe({
                next: () => {
                    subscriber.next(clientCert);
                    subscriber.complete();
                },
                error: error => {
                    subscriber.error(error);
                    subscriber.complete();
                },
            });
        }
        else {
            this.log.info('No client certificate found in old configuration or it failed. Generate new certificate');
            (0, rxjs_1.from)(Bshb.generateCertificate()).subscribe({
                next: cert => {
                    clientCert = cert;
                    // store information
                    this.storeCertificate(obj, certificateKeys, clientCert).subscribe({
                        next: () => {
                            subscriber.next(clientCert);
                            subscriber.complete();
                        },
                        error: error => {
                            subscriber.error(error);
                            subscriber.complete();
                        },
                    });
                },
                error: error => {
                    subscriber.error(error);
                    subscriber.complete();
                },
            });
        }
    }
    readCertificate(clientCert, subscriber) {
        // found certificates
        this.log.info('Client certificate found in system.certificates');
        this.log.info('Check if certificate is file reference or actual content');
        const actualCert = this.loadFromFile(clientCert.certificate, 'certificate');
        const actualPrivateKey = this.loadFromFile(clientCert.privateKey, 'private key');
        clientCert = new client_cert_1.ClientCert(actualCert, actualPrivateKey);
        subscriber.next(clientCert);
        subscriber.complete();
    }
    loadFromFile(file, type) {
        try {
            if (fs.existsSync(file)) {
                this.log.info(`${type} is a file reference. Read from file`);
                return fs.readFileSync(file, 'utf-8');
            }
            else {
                this.log.info(`${type} seems to be actual content. Use value from state.`);
                return file;
            }
        }
        catch (e) {
            this.log.info(`${type} seems to be actual content or reading from file failed. Use value from state. For more details restart adapter with debug log level.`);
            this.log.debug(`Error during reading file: ${e}`);
            return file;
        }
    }
    storeCertificate(obj, certificateKeys, clientCert) {
        // store information
        obj.native.certificates[certificateKeys.cert] = clientCert.certificate;
        obj.native.certificates[certificateKeys.key] = clientCert.privateKey;
        return (0, rxjs_1.from)(this.setForeignObjectAsync('system.certificates', obj)).pipe((0, rxjs_1.catchError)(err => {
            throw utils_1.Utils.createError(this.log, 'Could not store client certificate in system.certificates due to an error:' + err);
        }), (0, rxjs_1.tap)(() => this.log.info('Client certificate stored in system.certificates.')), (0, rxjs_1.map)(() => undefined));
    }
    migration() {
        // migration:
        const certsPath = this.config.certsPath;
        if (!certsPath) {
            // We abort if we could nof find the certificate path
            return undefined;
        }
        this.log.info(`Found old configuration in certsPath: ${certsPath}. Try to read information`);
        try {
            const result = new client_cert_1.ClientCert(migration_1.Migration.loadCertificate(this, certsPath), migration_1.Migration.loadPrivateKey(this, certsPath));
            this.log.info(`Load client certificate from old configuration successful. Consider removing them from: ${certsPath}. They are not needed anymore`);
            return result;
        }
        catch (err) {
            // something went wrong we abort. Logging was already done.
            return undefined;
        }
    }
    static async generateCertificate() {
        const certificateDefinition = await bosch_smart_home_bridge_1.BshbUtils.generateClientCertificate();
        return new client_cert_1.ClientCert(certificateDefinition.cert, certificateDefinition.private);
    }
    /**
     * Recover and encrypt a system password which an older version stored in plain text.
     */
    async encryptPlainTextPassword() {
        try {
            const instance = await this.getForeignObjectAsync(`system.adapter.${this.namespace}`);
            if (!instance?.encryptedNative?.includes('systemPassword')) {
                return;
            }
            const stored = instance.native.systemPassword;
            const systemConfig = await this.getForeignObjectAsync('system.config');
            if ((0, system_password_1.isPlainTextPassword)(stored, this.config.systemPassword, systemConfig?.native?.secret)) {
                this.config.systemPassword = stored;
                await this.updateConfig({ systemPassword: stored });
                this.log.info('System password is stored encrypted now');
            }
        }
        catch (err) {
            this.log.warn(utils_1.Utils.handleError('Could not check if the system password is encrypted', err));
        }
    }
    saveConfig(config) {
        this.updateConfig(config).catch(err => this.log.warn(utils_1.Utils.handleError('Could not update configuration', err)));
    }
    init(bshbController) {
        // start pairing if needed
        bshbController
            .pairDeviceIfNeeded(this.config.systemPassword)
            .pipe((0, rxjs_1.catchError)((err) => {
            this.log.error(utils_1.Utils.handleError('Something went wrong during initialization', err));
            return rxjs_1.EMPTY;
        }), (0, rxjs_1.takeUntil)(this.alive))
            .subscribe({
            next: () => {
                // Subscribe to BSHC changes first. Detection runs once subscribed; events in between are buffered.
                bshbController.startPolling(connected => this.updateInfoConnectionState(connected));
            },
            error: err => this.log.error(utils_1.Utils.handleError('Something went wrong during initialization', err)),
        });
    }
    async handleAdapterInformation() {
        try {
            await this.setObjectNotExistsAsync('info', {
                type: 'channel',
                common: {
                    name: 'Information',
                },
                native: {},
            });
            await this.setObjectNotExistsAsync('info.connection', {
                type: 'state',
                common: {
                    name: 'If connected to BSHC',
                    type: 'boolean',
                    role: 'indicator.connected',
                    read: true,
                    write: false,
                    def: false,
                },
                native: {},
            });
            // we start with disconnected
            await this.setStateAsync('info.connection', { val: false, ack: true });
        }
        catch (err) {
            this.log.warn(utils_1.Utils.handleError('Could not create info.connection', err));
        }
    }
    updateInfoConnectionState(connected) {
        this.bshcConnected = connected;
        this.setState('info.connection', { val: connected, ack: true });
    }
    /**
     * Is called when adapter shuts down - callback has to be called under any circumstances!
     */
    onUnload(callback) {
        try {
            this.log.info('unloading...');
            this.alive.next(false);
            this.alive.complete();
            // stops polling, detection and timers
            this.bshbController?.close();
            this.updateInfoConnectionState(false);
            this.log.info('unload complete');
            callback();
        }
        catch (e) {
            callback();
        }
    }
    /**
     * Is called if a subscribed state changes
     */
    onStateChange(id, state) {
        if (!this.bshbController) {
            this.log.warn('Could not handle state change because controller was not initialized yet: ' + id);
            return;
        }
        if (state) {
            if (!state.ack) {
                // The state was changed
                this.log.debug(`state ${id} changed: ${state.val} (ack = ${state.ack})`);
                if (!this.bshcConnected) {
                    this.log.warn(`Not connected to BSHC. Change of ${id} may not reach the controller.`);
                }
                this.bshbController.setState(id, state);
            }
        }
        else {
            // The state was deleted
            // Currently we do not need this
        }
    }
}
exports.Bshb = Bshb;
if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options) => new Bshb(options);
}
else {
    // otherwise start the instance directly
    (() => new Bshb())();
}
//# sourceMappingURL=main.js.map