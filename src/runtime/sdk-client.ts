import {
  MegaApiError,
  type AnyDeviceEvent,
  ArmingMode,
  type AvailabilityObservation,
  type Device,
  type EufyMega,
  type FcmStore,
  type Logger,
  type RealtimeReadiness,
  type SessionStore,
} from '@mega-yfue/eufy-sdk';

import type { EufyConfig } from '../configuration.js';
import { indexDeviceEvidence } from '../device/member-evidence.js';
import { discoverCompleteDeviceRegistry, type CompleteDeviceSnapshot } from '../device/snapshot.js';
import { createSdkLogger, reportRealtimeReadiness, reportRuntimeNotice, type PlatformLogger } from '../diagnostics.js';

export type SdkStartResult =
  | {
      state: 'ready';
      registry: ReadonlyMap<string, Device>;
      snapshot: CompleteDeviceSnapshot;
    }
  | { state: 'degraded'; complete?: false; registry?: never; snapshot?: never }
  | {
      state: 'degraded';
      complete: true;
      registry: ReadonlyMap<string, Device>;
      snapshot: CompleteDeviceSnapshot;
    }
  | { state: 'authentication-required' };

export interface SdkClient {
  start(): Promise<void | SdkStartResult>;
  stop(): Promise<void>;
  onInventory?(listener: (result: SdkStartResult) => void): void;
  onEvent?(listener: (event: AnyDeviceEvent) => void): void;
  deviceAvailability?(serial: string): AvailabilityObservation | undefined;
  batteryPowered?(serial: string): boolean;
  setHouseMode?(serial: string, mode: string): Promise<void>;
}

export interface RuntimeClientStores {
  account: string;
  session: SessionStore;
  push: FcmStore;
}

export type SdkLogger = Partial<PlatformLogger>;

/** How long discovery waits on realtime startup, which can stall without settling; startup continues in the background. */
const REALTIME_WAIT_MS = 60_000;
/** The cloud's answer to a house guard-mode write this account may not make; the station still takes its own. */
const HOUSE_MODE_REFUSED = 290002;
/** The first wait before discovery is tried again after a first discovery that did not complete; it doubles up to the max. */
const DISCOVERY_RETRY_MS = 30_000;
const DISCOVERY_RETRY_MAX_MS = 30 * 60_000;

export type SdkClientFactory = (config: EufyConfig, stores?: RuntimeClientStores, logger?: SdkLogger) => SdkClient;

/** Long-lived SDK adapter that can only start from a locally accepted persisted session. */
export class PersistedSdkClient implements SdkClient {
  private client?: EufyMega;
  private registry: ReadonlyMap<string, Device> = new Map();
  private houseIds: ReadonlyMap<string, string | undefined> = new Map();
  private inventoryListener?: (result: SdkStartResult) => void;
  private eventListener?: (event: AnyDeviceEvent) => void;
  private refresh = Promise.resolve();
  private epoch = 0;
  private connected = false;
  private inventoryReady = false;
  private retryTimer?: NodeJS.Timeout;
  /** The next wait before discovery is tried again, set while the latest discovery has not been published. */
  private retryMs?: number;
  /** Whether this client has published a complete inventory since it started. */
  private published = false;
  private readonly diagnostics?: Logger;
  private isSessionExpired: (error: unknown) => boolean = () => false;
  /**
   * Records one transport fault without changing runtime state.
   *
   * A reported fault is not an authentication failure and not a loss of the registry: the SDK announces a
   * kicked session on its own event, and connectivity through `disconnect`, so treating this bus as evidence
   * of either would degrade a runtime that is still serving.
   */
  private readonly handleError = (error: Error): void => {
    this.diagnostics?.error('[client] error event', error);
  };
  /**
   * Requires authentication again after the account's session was kicked or expired.
   *
   * The SDK clears the persisted session before announcing this and announces it nowhere else, so it is the
   * only way a passive expiry becomes observable — another client logging into the same account, or a token
   * lapsing, arrives on a fire-and-forget path with no call of this plugin's to reject. An expiry that
   * surfaces as a throw from a direct call is handled where that call is made.
   */
  private readonly handleSessionExpired = (error: Error): void => {
    this.diagnostics?.error('[client] session expired', error);
    this.inventoryListener?.({ state: 'authentication-required' });
  };
  private readonly handleEvent = (event: AnyDeviceEvent): void => this.eventListener?.(event);
  private readonly handleConnect = (): void => {
    this.connected = true;
    if (!this.inventoryReady) {
      return;
    }
    this.epoch += 1;
    this.scheduleRefresh();
  };
  private readonly handleDisconnect = (): void => {
    this.connected = false;
    if (!this.inventoryReady) {
      return;
    }
    this.epoch += 1;
    this.inventoryListener?.({ state: 'degraded' });
  };
  /**
   * States on the console that a battery device ended its own P2P session, by closing it or going silent, which
   * is how it sleeps to save power. A session this side closed, or one a mains device lost, states nothing.
   */
  private readonly handleP2pClose = (stationSn: string, reason: string): void => {
    const device = this.registry.get(stationSn);
    if ((reason === 'peer-closed' || reason === 'timed-out') && device && this.batteryPowered(stationSn)) {
      reportRuntimeNotice(this.logger ?? {}, 'camera-asleep', { device: device.name });
    }
  };
  private readonly refreshInventory = (): void => {
    if (this.inventoryReady) {
      this.scheduleRefresh();
    }
  };

  constructor(
    private readonly config: EufyConfig,
    private readonly stores: RuntimeClientStores,
    private readonly restoredClient?: EufyMega,
    private readonly logger?: SdkLogger,
  ) {
    this.diagnostics = createSdkLogger(logger);
  }

  /**
   * Signs in from the persisted session and discovers the account. A first device list the SDK does not report complete
   * withdraws nothing: on a fresh client it holds only the devices that answered, while later passes keep every device
   * already listed, so only the first list can drop a device that was not removed.
   */
  async start(): Promise<SdkStartResult> {
    if (!this.stores.session.load()) {
      return { state: 'authentication-required' };
    }
    const sdk = await import('@mega-yfue/eufy-sdk');
    this.isSessionExpired = (error) => error instanceof sdk.SessionExpiredError;
    const client =
      this.restoredClient ??
      new sdk.EufyMega({
        email: this.stores.account,
        password: this.config.password ?? '',
        countryCode: this.config.country,
        prewarmEvents: [...this.config.warmUpEvents] as never,
        phoneModel: this.config.trustedDeviceName,
        pollMs: this.config.pollingIntervalMinutes * 60_000,
        ffmpegPath: this.config.ffmpegPath,
        store: this.stores.session,
        pushStore: this.stores.push,
        logger: this.diagnostics,
      });
    const epoch = ++this.epoch;
    this.connected = true;
    this.client = client;
    client.on('error', this.handleError);
    client.on('sessionExpired', this.handleSessionExpired);
    client.on('event', this.handleEvent);
    client.on('connect', this.handleConnect);
    client.on('disconnect', this.handleDisconnect);
    client.on('deviceAdded', this.refreshInventory);
    client.on('deviceRemoved', this.refreshInventory);
    client.on('deviceCapabilities', this.refreshInventory);
    client.on('p2pClose', this.handleP2pClose);
    if (!client.loggedIn) {
      return { state: 'authentication-required' };
    }

    try {
      const login = await client.login();
      if (login.status !== 'ok') {
        return { state: 'authentication-required' };
      }
      const realtimeReady = await this.realtimeReady(client);
      const discovery = await discoverCompleteDeviceRegistry(client);
      if (epoch !== this.epoch) {
        return { state: 'degraded' };
      }
      this.registry = discovery.registry;
      this.houseIds = discovery.houseIds;
      this.inventoryReady = true;
      if (client.deviceListComplete === false) {
        this.retryDiscovery(DISCOVERY_RETRY_MS);
        return { state: 'degraded' };
      }
      this.published = true;
      if (realtimeReady && this.connected) {
        return { state: 'ready', registry: this.registry, snapshot: discovery.snapshot };
      }
      return { state: 'degraded', complete: true, registry: this.registry, snapshot: discovery.snapshot };
    } catch (error) {
      if (this.isSessionExpired(error)) {
        return { state: 'authentication-required' };
      }
      if (epoch === this.epoch) {
        this.inventoryReady = true;
        this.retryDiscovery(DISCOVERY_RETRY_MS);
      }
      return { state: 'degraded' };
    }
  }

  async stop(): Promise<void> {
    this.epoch += 1;
    this.connected = false;
    this.inventoryReady = false;
    clearTimeout(this.retryTimer);
    this.retryMs = undefined;
    this.published = false;
    const client = this.client;
    this.client = undefined;
    this.inventoryListener = undefined;
    this.eventListener = undefined;
    client?.off('error', this.handleError);
    client?.off('sessionExpired', this.handleSessionExpired);
    client?.off('event', this.handleEvent);
    client?.off('connect', this.handleConnect);
    client?.off('disconnect', this.handleDisconnect);
    client?.off('deviceAdded', this.refreshInventory);
    client?.off('deviceRemoved', this.refreshInventory);
    client?.off('deviceCapabilities', this.refreshInventory);
    client?.off('p2pClose', this.handleP2pClose);
    await client?.disconnect();
    this.registry = new Map();
    this.houseIds = new Map();
  }

  onInventory(listener: (result: SdkStartResult) => void): void {
    this.inventoryListener = listener;
  }

  onEvent(listener: (event: AnyDeviceEvent) => void): void {
    this.eventListener = listener;
  }

  deviceAvailability(serial: string): AvailabilityObservation | undefined {
    return this.client?.deviceAvailability(serial);
  }

  batteryPowered(serial: string): boolean {
    return this.client?.powerTierOf(serial) === 'battery';
  }

  /**
   * Arms the house `serial` is in, and resolves only where that station answered the write or was already in the
   * mode: every other station of the house reports its mode on its own `armingModeChanged`. A mode no house is armed in (a custom one), a
   * device the device list places in no house, or one in a house whose guard mode the cloud refuses this account
   * with `290002`, is written its own guard mode instead, by the integer its `arming.mode` read labels with `mode`.
   */
  async setHouseMode(serial: string, mode: string): Promise<void> {
    if (!this.client) {
      throw new Error('the SDK client is not running');
    }
    const houseId = this.houseIds.has(serial)
      ? this.houseIds.get(serial)
      : (await this.client.getDevices()).find((device) => device.sn === serial)?.houseId;
    const ownMode = (): Promise<void> => {
      const device = this.registry.get(serial);
      const labels = device && indexDeviceEvidence(device.describe()).members.get('arming.mode.read')?.labels;
      const wire = Object.keys(labels ?? {}).find((value) => labels?.[value] === mode);
      const arming = device?.arming?.();
      if (!arming || wire === undefined) {
        throw new Error('this device reports no guard mode of its own to write');
      }
      return arming.setMode(Number(wire));
    };
    if (!houseId || !Object.hasOwn(ArmingMode, mode)) {
      return ownMode();
    }
    const results = await this.client.setHouseMode(houseId, mode as ArmingMode).catch((error: unknown) => {
      if (error instanceof MegaApiError && error.code === HOUSE_MODE_REFUSED) return undefined;
      throw error;
    });
    if (!results) {
      return ownMode();
    }
    const own = results.find((result) => result.sn === serial);
    if (own?.result !== 'answered' && !(own?.result === 'skipped' && own.mode === mode)) {
      throw own?.error ?? new Error('the station did not confirm the mode');
    }
  }

  private scheduleRefresh(): void {
    const epoch = this.epoch;
    this.refresh = this.refresh.then(async () => {
      if (!this.client || !this.connected) {
        return;
      }
      try {
        const realtimeReady = await this.realtimeReady(this.client);
        const discovery = await discoverCompleteDeviceRegistry(this.client);
        if (epoch !== this.epoch || !this.connected) {
          return;
        }
        this.registry = discovery.registry;
        this.houseIds = discovery.houseIds;
        if (!this.published && this.client.deviceListComplete === false) {
          this.retryDiscovery(this.retryMs ?? DISCOVERY_RETRY_MS);
          this.inventoryListener?.({ state: 'degraded' });
          return;
        }
        this.published = true;
        clearTimeout(this.retryTimer);
        this.retryMs = undefined;
        this.inventoryListener?.(
          realtimeReady
            ? { state: 'ready', registry: this.registry, snapshot: discovery.snapshot }
            : { state: 'degraded', complete: true, registry: this.registry, snapshot: discovery.snapshot },
        );
      } catch (error) {
        if (epoch !== this.epoch || !this.connected) {
          return;
        }
        if (!this.isSessionExpired(error)) {
          this.retryDiscovery(this.retryMs ?? DISCOVERY_RETRY_MS);
        }
        this.inventoryListener?.(
          this.isSessionExpired(error) ? { state: 'authentication-required' } : { state: 'degraded' },
        );
      }
    });
  }

  /** Lists the account again after `delayMs`, and waits twice as long, up to the max, if that list fails too. */
  private retryDiscovery(delayMs: number): void {
    clearTimeout(this.retryTimer);
    this.retryMs = Math.min(delayMs * 2, DISCOVERY_RETRY_MAX_MS);
    this.retryTimer = setTimeout(() => this.scheduleRefresh(), delayMs);
    this.retryTimer.unref();
  }

  private async realtimeReady(client: EufyMega): Promise<boolean> {
    const readiness = await client.waitForRealtime({ timeoutMs: REALTIME_WAIT_MS });
    reportRealtimeReadiness(this.logger, readiness);
    return realtimeSettled(readiness);
  }
}

/**
 * Whether realtime startup leaves the account working. Push and MQTT serve every device, so any failure there
 * degrades it. A wired station that did not answer is that station's own fault, which its live view and
 * snapshot already report as `station-unreachable`; only every wired station failing is account-wide.
 */
function realtimeSettled({ state, push, mqtt, wiredP2p }: RealtimeReadiness): boolean {
  if (state !== 'partial') {
    return state === 'ready';
  }
  const planeReady = (plane: RealtimeReadiness['push']): boolean => plane.failed === 0 && plane.pending === 0;
  return (
    planeReady(push) && planeReady(mqtt) && wiredP2p.pending === 0 && (wiredP2p.failed === 0 || wiredP2p.ready > 0)
  );
}

export function createPersistedSdkClient(
  config: EufyConfig,
  stores?: RuntimeClientStores,
  logger?: SdkLogger,
): SdkClient {
  return stores
    ? new PersistedSdkClient(config, stores, undefined, logger)
    : { start: async () => {}, stop: async () => {} };
}
