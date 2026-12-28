import * as utils from '@iobroker/adapter-core';
import { BshbController } from './bshb-controller';
import { catchError, EMPTY, from, map, Observable, Subject, Subscriber, takeUntil, tap } from 'rxjs';
import { Migration } from './migration';
import { Utils } from './utils';
import { ClientCert } from './client-cert';
import { ObjectCache } from './object-cache';
import { BshbUtils } from 'bosch-smart-home-bridge';
import { normalizeRateLimit } from './rate-limiter';
import { isPlainTextPassword } from './system-password';
import * as fs from 'node:fs';

/**
 * @author Christopher Holomek
 * @since 27.09.2019
 */
export class Bshb extends utils.Adapter {
  private bshbController: BshbController | undefined;
  private bshcConnected = false;
  public alive = new Subject<boolean>();
  /** All adapter objects, loaded by the controller before detection (see ObjectCache). */
  public readonly objectCache = new ObjectCache();
  /** Handlers request a new detection run here (reason as text), e.g. when an unknown device shows up. */
  public readonly resyncRequests = new Subject<string>();

  public constructor(options: Partial<utils.AdapterOptions> = {}) {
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
  private async onReady(): Promise<void> {
    // Overwrite configuration
    // make sure that identifier is valid regarding Bosch T&C
    this.log.silly('onReady called. Load configuration');

    // Has to be first: every configuration update encrypts what js-controller decrypted before.
    await this.encryptPlainTextPassword();

    if (!this.config.identifier) {
      this.config.identifier = BshbUtils.generateIdentifier();
      this.saveConfig({ identifier: this.config.identifier });
    }

    this.config.host = this.config.host ? this.config.host.trim() : '';
    const notPrefixedIdentifier = this.config.identifier ? this.config.identifier.trim() : '';
    this.config.identifier = 'ioBroker.bshb_' + notPrefixedIdentifier;
    this.config.systemPassword = this.config.systemPassword ? this.config.systemPassword.trim() : '';
    this.config.certsPath = this.config.certsPath ? this.config.certsPath.trim() : '';

    if (typeof this.config.skipServerCertificateCheck === 'undefined') {
      this.config.skipServerCertificateCheck = false;
    } else if (this.config.skipServerCertificateCheck) {
      this.log.warn('Server certificate check skipped due to configuration. Use at your own risk.');
    }

    // The adapters config (in the instance object everything under the attribute "native") is accessible via
    // this.config:
    this.log.debug('config host: ' + this.config.host);
    this.log.debug('config identifier: ' + this.config.identifier);
    this.log.debug('config systemPassword: ' + (this.config.systemPassword != undefined));
    this.log.debug('config pairingDelay: ' + this.config.pairingDelay);
    // Old configurations have a string or nothing here. Store a valid number once.
    const rateLimit = normalizeRateLimit(this.config.rateLimit);
    if (rateLimit !== this.config.rateLimit) {
      this.log.info(`rateLimit "${this.config.rateLimit}" is not valid. Using ${rateLimit}`);
      this.config.rateLimit = rateLimit;
      this.saveConfig({ rateLimit });
    }
    this.log.debug('config rateLimit: ' + this.config.rateLimit);

    if (!notPrefixedIdentifier) {
      throw Utils.createError(this.log, 'Identifier not defined but it is a mandatory parameter.');
    }

    // Objects and states exist already from the last run. Be usable right away, even if the controller is not
    // reachable: listen to state changes and report disconnected until long polling works.
    await this.handleAdapterInformation();
    this.log.info('Subscribe to ioBroker states');
    this.subscribeStates('*');

    this.loadCertificates(notPrefixedIdentifier).subscribe({
      next: clientCert => {
        // Create controller for bosch-smart-home-bridge
        this.bshbController = new BshbController(this, clientCert.certificate, clientCert.privateKey);
        this.init(this.bshbController);
      },
      error: error => {
        this.log.error(Utils.handleError('Could not initialize adapter. See more details in error', error));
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
  private loadCertificates(notPrefixedIdentifier: string) {
    return new Observable<ClientCert>(subscriber => {
      this.getForeignObject('system.certificates', (err, obj) => {
        if (err || !obj) {
          subscriber.error(
            Utils.createError(this.log, 'Could not load certificates. This should not happen. Error: ' + err)
          );
          subscriber.complete();
          return;
        }

        const certificateKeys = Utils.getCertificateKeys(notPrefixedIdentifier);

        const clientCert = new ClientCert(
          obj.native.certificates[certificateKeys.cert],
          obj.native.certificates[certificateKeys.key]
        );

        if (clientCert.certificate && clientCert.privateKey) {
          this.readCertificate(clientCert, subscriber);
        } else {
          this.generateCertificate(clientCert, obj, certificateKeys, subscriber);
        }
      });
    });
  }

  private generateCertificate(
    clientCert: ClientCert,
    obj: ioBroker.Object,
    certificateKeys: {
      cert: string;
      key: string;
    },
    subscriber: Subscriber<ClientCert>
  ) {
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
    } else {
      this.log.info('No client certificate found in old configuration or it failed. Generate new certificate');
      from(Bshb.generateCertificate()).subscribe({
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

  private readCertificate(clientCert: ClientCert, subscriber: Subscriber<ClientCert>) {
    // found certificates
    this.log.info('Client certificate found in system.certificates');

    this.log.info('Check if certificate is file reference or actual content');
    const actualCert = this.loadFromFile(clientCert.certificate, 'certificate');
    const actualPrivateKey = this.loadFromFile(clientCert.privateKey, 'private key');
    clientCert = new ClientCert(actualCert, actualPrivateKey);

    subscriber.next(clientCert);
    subscriber.complete();
  }

  private loadFromFile(file: string, type: string): string {
    try {
      if (fs.existsSync(file)) {
        this.log.info(`${type} is a file reference. Read from file`);
        return fs.readFileSync(file, 'utf-8');
      } else {
        this.log.info(`${type} seems to be actual content. Use value from state.`);
        return file;
      }
    } catch (e) {
      this.log.info(
        `${type} seems to be actual content or reading from file failed. Use value from state. For more details restart adapter with debug log level.`
      );
      this.log.debug(`Error during reading file: ${e}`);
      return file;
    }
  }

  private storeCertificate(
    obj: ioBroker.Object,
    certificateKeys: { cert: string; key: string },
    clientCert: ClientCert
  ): Observable<void> {
    // store information
    obj.native.certificates[certificateKeys.cert] = clientCert.certificate;
    obj.native.certificates[certificateKeys.key] = clientCert.privateKey;

    return from(this.setForeignObjectAsync('system.certificates', obj as any)).pipe(
      catchError(err => {
        throw Utils.createError(
          this.log,
          'Could not store client certificate in system.certificates due to an error:' + err
        );
      }),
      tap(() => this.log.info('Client certificate stored in system.certificates.')),
      map(() => undefined)
    );
  }

  private migration() {
    // migration:
    const certsPath: string = (this.config as any).certsPath;
    if (!certsPath) {
      // We abort if we could nof find the certificate path
      return undefined;
    }

    this.log.info(`Found old configuration in certsPath: ${certsPath}. Try to read information`);

    try {
      const result = new ClientCert(
        Migration.loadCertificate(this, certsPath),
        Migration.loadPrivateKey(this, certsPath)
      );
      this.log.info(
        `Load client certificate from old configuration successful. Consider removing them from: ${certsPath}. They are not needed anymore`
      );
      return result;
    } catch (err) {
      // something went wrong we abort. Logging was already done.
      return undefined;
    }
  }

  private static async generateCertificate(): Promise<ClientCert> {
    const certificateDefinition = await BshbUtils.generateClientCertificate();
    return new ClientCert(certificateDefinition.cert, certificateDefinition.private);
  }

  /**
   * Recover and encrypt a system password which an older version stored in plain text.
   */
  private async encryptPlainTextPassword(): Promise<void> {
    try {
      const instance = await this.getForeignObjectAsync(`system.adapter.${this.namespace}`);
      if (!instance?.encryptedNative?.includes('systemPassword')) {
        return;
      }
      const stored = instance.native.systemPassword;
      const systemConfig = await this.getForeignObjectAsync('system.config');

      if (isPlainTextPassword(stored, this.config.systemPassword, systemConfig?.native?.secret)) {
        this.config.systemPassword = stored;
        await this.updateConfig({ systemPassword: stored });
        this.log.info('System password is stored encrypted now');
      }
    } catch (err: any) {
      this.log.warn(Utils.handleError('Could not check if the system password is encrypted', err));
    }
  }

  private saveConfig(config: Partial<ioBroker.AdapterConfig>) {
    this.updateConfig(config).catch(err => this.log.warn(Utils.handleError('Could not update configuration', err)));
  }

  private init(bshbController: BshbController) {
    // start pairing if needed
    bshbController
      .pairDeviceIfNeeded(this.config.systemPassword)
      .pipe(
        catchError((err: any) => {
          this.log.error(Utils.handleError('Something went wrong during initialization', err));
          return EMPTY;
        }),
        takeUntil(this.alive)
      )
      .subscribe({
        next: () => {
          // Subscribe to BSHC changes first. Detection runs once subscribed; events in between are buffered.
          bshbController.startPolling(connected => this.updateInfoConnectionState(connected));
        },
        error: err => this.log.error(Utils.handleError('Something went wrong during initialization', err)),
      });
  }

  private async handleAdapterInformation(): Promise<void> {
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
    } catch (err: any) {
      this.log.warn(Utils.handleError('Could not create info.connection', err));
    }
  }

  private updateInfoConnectionState(connected: boolean) {
    this.bshcConnected = connected;
    this.setState('info.connection', { val: connected, ack: true });
  }

  /**
   * Is called when adapter shuts down - callback has to be called under any circumstances!
   */
  private onUnload(callback: () => void): void {
    try {
      this.log.info('unloading...');
      this.alive.next(false);
      this.alive.complete();

      // stops polling, detection and timers
      this.bshbController?.close();
      this.updateInfoConnectionState(false);
      this.log.info('unload complete');
      callback();
    } catch (e) {
      callback();
    }
  }

  /**
   * Is called if a subscribed state changes
   */
  private onStateChange(id: string, state: ioBroker.State | null | undefined): void {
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
    } else {
      // The state was deleted
      // Currently we do not need this
    }
  }
}

if (require.main !== module) {
  // Export the constructor in compact mode
  module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new Bshb(options);
} else {
  // otherwise start the instance directly
  (() => new Bshb())();
}
