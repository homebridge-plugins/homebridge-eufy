import { join } from 'node:path';

import type {
  AnyDeviceEvent,
  AvailabilityObservation,
  Device,
  DeviceManifest,
  FcmStore,
  SessionStore,
} from '@mega-yfue/eufy-sdk';

import { AccountOwnership, type AccountOwnerEvidence, type AccountReleaseResult } from '../account/ownership.js';
import { AccountSessionPersistence } from '../account/persistence.js';
import type { EufyConfig, LivePreviewAdaptation } from '../configuration.js';
import {
  armDiagnosticsAuthorization,
  type ActiveCondition,
  PLUGIN_BUILD,
  PLUGIN_VERSION,
  reportRuntimeNotice,
  type PlatformLogger,
  type RuntimeState,
} from '../diagnostics.js';
import { indexDeviceEvidence } from '../device/member-evidence.js';
import { batteryLevel, cameraEnablementReader } from '../device/member-trust.js';
import { parseCompleteDeviceSnapshot, type CompleteDeviceSnapshot } from '../device/snapshot.js';
import {
  RuntimeChannelServer,
  runtimeChannelEndpointForHost,
  type RuntimeChannelDevice,
  type RuntimeChannelLiveCoding,
  type RuntimeChannelLivePreview,
  type RuntimeChannelStatus,
} from './channel.js';
import { readDeviceSettings, writeDeviceSetting } from './device-settings.js';
import type { SdkClient, SdkClientFactory, SdkStartResult } from './sdk-client.js';
import { RuntimeTracker, runtimeStatusFor, type RuntimeTrackerRecord, type RuntimeTrackerUpdate } from './tracker.js';

export type RuntimeLogger = Pick<PlatformLogger, 'error' | 'warn'> & Partial<Pick<PlatformLogger, 'debug' | 'info'>>;

/**
 * How long a runtime that stood down on request keeps trying to take the account session back.
 *
 * It outlasts the interactive authentication a stand-down is requested for, whose own deadline is five minutes.
 */
const REARM_WINDOW_MS = 15 * 60_000;

/** How long between attempts to take the account session back after standing down on request. */
const REARM_INTERVAL_MS = 15_000;

/** The waits before each successive retry after a boot owner conflict or a failed start; the last one repeats. */
const RETRY_DELAYS_MS = [10_000, 30_000, 5 * 60_000];

export interface RuntimeOwnership {
  acquire(
    accountScope: string,
    kind: 'runtime',
  ): Promise<
    | { state: 'owner'; lease: RuntimeLease; recovered: boolean }
    | { state: 'owner-conflict'; owner: AccountOwnerEvidence }
  >;
}

type RuntimeOwnershipResult = Awaited<ReturnType<RuntimeOwnership['acquire']>>;

export interface RuntimeLease {
  release(onReleased?: () => void): Promise<AccountReleaseResult>;
}

export interface RuntimePersistence {
  active(): Promise<RuntimeActiveAccount | null>;
}

export interface RuntimeActiveAccount {
  account: string;
  generation: string;
  configuration: { load(): EufyConfig | null };
  session: SessionStore;
  push: FcmStore;
  snapshot: {
    load(): CompleteDeviceSnapshot | null;
    save(value: CompleteDeviceSnapshot): void;
  };
}

export interface RuntimeStatusPublisher {
  start(state?: RuntimeState, update?: RuntimeTrackerUpdate): boolean;
  update(state: RuntimeState, update?: RuntimeTrackerUpdate): boolean;
  latest?(): RuntimeTrackerRecord | undefined;
  stop(): void;
}

/**
 * The live status channel this runtime serves while it owns the account session.
 *
 * Declared beside its consumer, so the runtime depends on an endpoint's lifetime rather than on a transport.
 * `open` reports whether it bound. `close` is synchronous and complete when it returns, so it may be called
 * from inside the ownership release guard.
 */
export interface RuntimeChannelHost {
  open(): Promise<boolean>;
  close(): void;
}

/**
 * One camera's live preview as JPEG pictures of the camera and of the live encoder's output decoded again, each
 * with its side, that encoder and the rate it coded at, started by the composition root that owns media with
 * `adaptation`. `onEnd` says whether the last HomeKit run yielded no picture.
 */
export type RuntimeLivePreview = (
  device: Device,
  adaptation: LivePreviewAdaptation,
  onPicture: (jpeg: Buffer, coding: RuntimeChannelLiveCoding) => void,
  onEnd: (unplayable: boolean) => void,
) => RuntimeChannelLivePreview | undefined;

export interface RuntimeOwnerOptions {
  storageRoot?: string;
  shutdownTimeoutMs?: number;
  rearmWindowMs?: number;
  rearmIntervalMs?: number;
  ownership?: RuntimeOwnership;
  persistence?: RuntimePersistence;
  statusPublisher?: RuntimeStatusPublisher;
  channel?: RuntimeChannelHost;
  /** The diagnostic conditions active now, which the live channel answers with the status. */
  conditions?: () => ActiveCondition[];
  /** Whether the bridge runs Matter, which the live channel answers with the status. */
  matter?: boolean;
  /** Starts one camera's live preview for the live channel, returning its stop, or nothing where it has none. */
  livePreview?: RuntimeLivePreview;
}

export interface RuntimeRegistryView {
  readonly version: number;
  readonly generation: string;
  readonly registry: ReadonlyMap<string, Device>;
  readonly snapshot: CompleteDeviceSnapshot;
}

export type RuntimeRegistryListener = (view: RuntimeRegistryView) => void;
export type RuntimeEventListener = (event: AnyDeviceEvent) => void;
export type RuntimeStateListener = (state: RuntimeState) => void;

/**
 * Whether a process with this title is a Homebridge child bridge, and so may end itself to be replaced.
 *
 * Homebridge titles a child bridge `homebridge: <plugin name>` and leaves the main process plain `homebridge`.
 * Only a child bridge is respawned when it ends; ending the main process would stop every other plugin with it.
 * A title this does not recognise answers false, so an unfamiliar host loses the offer rather than the bridge.
 */
export function isChildBridgeTitle(title: string): boolean {
  return title.startsWith('homebridge: ');
}

/** Owns the long-lived SDK session, canonical registry, and runtime state transitions. */
export class RuntimeOwner {
  private client?: SdkClient;
  private startPromise?: Promise<void>;
  private stopPromise?: Promise<void>;
  private statusPublisher?: RuntimeStatusPublisher;
  private statusPublisherActive = false;
  private channel?: RuntimeChannelHost;
  private ownership?: RuntimeOwnership;
  private accountScope?: string;
  private runtimeLease?: RuntimeLease;
  private pendingOwnership?: Promise<RuntimeOwnershipResult>;
  private runtimeState: RuntimeState = 'stopped';
  private registryView?: RuntimeRegistryView;
  private registryVersion = 0;
  private readonly registryListeners = new Set<RuntimeRegistryListener>();
  private readonly eventListeners = new Set<RuntimeEventListener>();
  private readonly stateListeners = new Set<RuntimeStateListener>();
  private stopping = false;
  private cleanupTerminalState?: 'authentication-required' | 'failed' | 'stopped';
  private readonly storageRoot?: string;
  private readonly persistence?: RuntimePersistence;
  private readonly conditions?: () => ActiveCondition[];
  private readonly matter?: boolean;
  private readonly livePreview?: RuntimeLivePreview;
  private readonly shutdownTimeoutMs: number;
  private readonly rearmWindowMs: number;
  private readonly rearmIntervalMs: number;
  private shuttingDown = false;
  private standingDown = false;
  private rearming = false;
  private rearmTimer?: NodeJS.Timeout;
  private rearmGeneration?: string;
  private rearmBlocked = false;
  private retries = 0;
  private activeGeneration?: string;

  constructor(
    private readonly log: RuntimeLogger,
    private readonly configuredConfig: EufyConfig,
    private readonly clientFactory: SdkClientFactory,
    options: RuntimeOwnerOptions = {},
  ) {
    this.storageRoot = options.storageRoot;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? 10_000;
    this.rearmWindowMs = options.rearmWindowMs ?? REARM_WINDOW_MS;
    this.rearmIntervalMs = options.rearmIntervalMs ?? REARM_INTERVAL_MS;
    this.ownership = options.ownership;
    this.statusPublisher = options.statusPublisher;
    this.channel = options.channel;
    this.conditions = options.conditions;
    this.matter = options.matter;
    this.livePreview = options.livePreview;
    if (this.storageRoot) {
      this.persistence = options.persistence ?? new AccountSessionPersistence(join(this.storageRoot, 'accounts'));
    } else {
      this.persistence = options.persistence;
      this.client = clientFactory(configuredConfig);
    }
  }

  start(): Promise<void> {
    if (this.stopPromise) {
      return Promise.resolve();
    }
    this.startPromise ??= this.startClient();
    return this.startPromise;
  }

  currentRegistry(): RuntimeRegistryView | undefined {
    return this.registryView;
  }

  currentState(): RuntimeState {
    return this.runtimeState;
  }

  currentAvailability(serial: string): AvailabilityObservation | undefined {
    return this.client?.deviceAvailability?.(serial);
  }

  batteryPowered(serial: string): boolean {
    return this.client?.batteryPowered?.(serial) === true;
  }

  setHouseMode(serial: string, mode: string): Promise<void> {
    return this.client?.setHouseMode
      ? this.client.setHouseMode(serial, mode)
      : Promise.reject(new Error('the runtime has no SDK client'));
  }

  subscribeRegistry(listener: RuntimeRegistryListener): () => void {
    this.registryListeners.add(listener);
    return () => this.registryListeners.delete(listener);
  }

  subscribeEvents(listener: RuntimeEventListener): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  subscribeState(listener: RuntimeStateListener): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  stop(): Promise<void> {
    this.shuttingDown = true;
    this.clearRearm();
    return this.stopOwnership();
  }

  /**
   * Releases the account session so another process may own it, and takes it back when it can.
   *
   * Reports whether a stand-down was started, which is acceptance and not completion: the release runs the same
   * bounded cleanup a shutdown runs, and the endpoint closes inside the release guard. Only the lease is
   * evidence that the session is free. A runtime holding no lease, one already stopping, and one already
   * standing down each refuse, so the caller behaves as it does without this channel.
   */
  standDown(): boolean {
    if (!this.storageRoot || !this.runtimeLease || this.stopping || this.standingDown || this.shuttingDown) {
      return false;
    }
    this.standingDown = true;
    this.rearmGeneration = this.activeGeneration;
    void this.stopOwnership()
      .catch(() => reportRuntimeNotice(this.log, 'ownership-release-failed'))
      .finally(() => {
        this.standingDown = false;
        if (!this.shuttingDown) {
          this.scheduleRearm(Date.now() + this.rearmWindowMs);
        }
      });
    return true;
  }

  private stopOwnership(): Promise<void> {
    this.cleanupTerminalState = 'stopped';
    if (!this.stopPromise) {
      this.stopping = true;
      if (this.runtimeState !== 'owner-conflict') {
        this.transitionTo('stopping');
        if (this.statusPublisherActive) {
          this.statusPublisher?.update('stopping');
        }
      }
      this.stopPromise = this.cleanupWithinDeadline('stopped');
    } else if (
      this.runtimeState !== 'owner-conflict' &&
      this.runtimeState !== 'failed' &&
      this.runtimeState !== 'stopping'
    ) {
      this.transitionTo('stopping');
      if (this.statusPublisherActive) {
        this.statusPublisher?.update('stopping');
      }
    }
    return this.stopPromise.then(() => {
      if (this.runtimeState !== 'owner-conflict' && this.runtimeState !== 'failed' && this.runtimeState !== 'stopped') {
        if (this.statusPublisherActive) {
          this.statusPublisher?.stop();
        }
        this.transitionTo('stopped');
      }
    });
  }

  /**
   * Schedules the next attempt to take the account session, or gives up once the window has passed.
   *
   * An infinite deadline never passes, and waits longer after each attempt.
   *
   * Nothing can tell this runtime when the session is free: the endpoint's lifetime is the lease, so the channel
   * is gone for exactly as long as the reason to re-arm lasts, and the process that asked may itself be gone.
   */
  private scheduleRearm(deadline: number): void {
    this.rearming = true;
    if (Date.now() >= deadline) {
      this.clearRearm();
      reportRuntimeNotice(this.log, 'stand-down-not-rearmed');
      return;
    }
    const delay =
      deadline === Number.POSITIVE_INFINITY
        ? RETRY_DELAYS_MS[Math.min(this.retries++, RETRY_DELAYS_MS.length - 1)]
        : this.rearmIntervalMs;
    this.rearmTimer = setTimeout(
      () => void this.attemptRearm(deadline).catch(() => reportRuntimeNotice(this.log, 'ownership-acquisition-failed')),
      delay,
    );
    this.rearmTimer.unref();
  }

  /**
   * Takes the account session back if it is free, and schedules another attempt only if the lease is still held.
   *
   * A held lease is the ordinary case for as long as the authentication this runtime stood down for is running,
   * so it reports nothing and leaves this runtime stopped, which is what it is. Any other outcome is a state this
   * runtime reached and reported, and retrying it would report it again on every interval of the window.
   */
  private async attemptRearm(deadline: number): Promise<void> {
    this.rearmTimer = undefined;
    if (this.shuttingDown || !this.rearming) {
      return;
    }
    this.rearmBlocked = false;
    this.resetForRearm();
    await this.start();
    if (!this.rearming || this.rearmTimer) {
      return;
    }
    if (!this.rearmBlocked) {
      this.clearRearm();
      return;
    }
    this.scheduleRearm(deadline);
  }

  /**
   * Returns this owner to the state a start begins from, keeping what a stopped runtime is defined to retain.
   *
   * The latest complete registry view and its version survive, because HomeKit's topology is built from them
   * and only a later complete inventory may replace them. Everything a cleanup consumed is cleared so that one
   * cycle's cleanup cannot be a second cycle's, which is what keeps a lease from being released twice.
   */
  private resetForRearm(): void {
    this.startPromise = undefined;
    this.stopPromise = undefined;
    this.stopping = false;
    this.cleanupTerminalState = undefined;
    this.statusPublisherActive = false;
    this.pendingOwnership = undefined;
    this.client = undefined;
  }

  private clearRearm(): void {
    clearTimeout(this.rearmTimer);
    this.rearmTimer = undefined;
    this.rearming = false;
    this.rearmBlocked = false;
    this.rearmGeneration = undefined;
  }

  private async startClient(): Promise<void> {
    try {
      const { active, config } = await this.activeAccount();
      this.activeGeneration = active?.generation;
      if (this.stopping) {
        return;
      }
      if (this.rearming && this.rearmGeneration !== undefined && this.activeGeneration !== this.rearmGeneration) {
        reportRuntimeNotice(this.log, 'stand-down-account-replaced');
        this.clearRearm();
        return;
      }
      if (this.storageRoot && !active) {
        this.statusPublisher ??= this.createStatusPublisher();
        this.statusPublisherActive = this.statusPublisher.update('authentication-required');
        this.transitionTo('authentication-required');
        return;
      }
      if (this.storageRoot && config.username?.trim()) {
        this.accountScope = config.username.trim().toLowerCase();
        this.ownership ??= new AccountOwnership(join(this.storageRoot, 'ownership'));
        this.statusPublisher ??= this.createStatusPublisher();
      }
      if (this.ownership && this.accountScope && active) {
        if (!this.rearming) {
          this.transitionTo('acquiring-ownership');
        }
        const pendingOwnership = this.ownership.acquire(this.accountScope, 'runtime');
        this.pendingOwnership = pendingOwnership;
        const ownership = await pendingOwnership;
        if (this.stopping) {
          return;
        }
        this.pendingOwnership = undefined;
        if (ownership.state === 'owner-conflict') {
          if (this.rearming) {
            this.rearmBlocked = true;
          } else {
            this.transitionTo('owner-conflict');
            this.scheduleRearm(Number.POSITIVE_INFINITY);
          }
          return;
        }
        this.runtimeLease = ownership.lease;
        this.clearRearm();
        await this.openChannel();
        const previousSnapshot = active.snapshot.load() ?? undefined;
        if (
          !this.statusPublisher?.start('starting', {
            generation: active.generation,
            complete: false,
            snapshot: previousSnapshot,
          })
        ) {
          throw new Error('runtime status tracker could not be started');
        }
        this.statusPublisherActive = true;
        this.transitionTo('starting');
        if (!active.session.load()) {
          this.transitionTo('authentication-required');
          await this.beginCleanup('authentication-required', {
            generation: active.generation,
            complete: false,
            snapshot: previousSnapshot,
          });
          return;
        }
        this.client = this.clientFactory(config, active, this.log);
        this.client.onEvent?.((event) => this.publishEvent(event));
        this.client.onInventory?.((result) => {
          void this.applyRuntimeResult(active, result).catch(() => this.beginCleanup('failed'));
        });
        const result = await this.client.start();
        if (result) {
          await this.applyRuntimeResult(active, result);
        }
        return;
      }
      this.client ??= this.clientFactory(config, active ?? undefined, this.log);
      await this.client.start();
    } catch {
      await this.beginCleanup('failed');
    }
  }

  private async activeAccount(): Promise<{ active: RuntimeActiveAccount | null; config: EufyConfig }> {
    const active = await this.persistence?.active();
    const configuration = active?.configuration.load();
    if (!active) {
      return { active: null, config: this.configuredConfig };
    }
    if (!configuration) {
      if (this.configuredConfig.username?.trim().toLowerCase() !== active.account) {
        throw new Error('legacy active account generation does not match Homebridge configuration');
      }
      return { active, config: this.configuredConfig };
    }
    if (configuration.username?.trim().toLowerCase() !== active.account) {
      throw new Error('active account generation has mismatched configuration');
    }
    // The generation owns the sign-in; every other setting follows config.json, so an edit or a moved FFmpeg applies.
    const { username, password, country, trustedDeviceName } = configuration;
    return { active, config: { ...this.configuredConfig, username, password, country, trustedDeviceName } };
  }

  private createStatusPublisher(): RuntimeStatusPublisher {
    return new RuntimeTracker(join(this.storageRoot!, 'tracker.json'), Date.now, () => {
      reportRuntimeNotice(this.log, 'status-publication-failed');
    });
  }

  private async applyRuntimeResult(active: RuntimeActiveAccount, result: SdkStartResult): Promise<void> {
    if (
      this.stopping ||
      (this.runtimeState === 'authentication-required' && result.state !== 'authentication-required')
    ) {
      return;
    }
    const previousSnapshot = active.snapshot.load() ?? undefined;
    if (result.state === 'authentication-required') {
      if (this.runtimeState === 'authentication-required') {
        return;
      }
      this.transitionTo('authentication-required');
      await this.beginCleanup('authentication-required', {
        generation: active.generation,
        complete: false,
        snapshot: previousSnapshot,
      });
      return;
    }
    if (result.state === 'degraded') {
      let latestSnapshot = previousSnapshot;
      // A drop after this generation's registry was accepted keeps that registry: transport, not discovery.
      const completeTopology = result.complete === true || this.registryView?.generation === active.generation;
      if (!completeTopology) reportRuntimeNotice(this.log, 'discovery-incomplete');
      if (result.complete) {
        this.acceptCompleteRegistry(active, result.registry, result.snapshot);
        latestSnapshot = result.snapshot;
      }
      this.statusPublisher?.update('degraded', {
        generation: active.generation,
        complete: completeTopology,
        snapshot: latestSnapshot,
        status: completeTopology ? 'transport-degraded' : 'incomplete-inventory',
      });
      this.transitionTo('degraded');
      return;
    }
    this.acceptCompleteRegistry(active, result.registry, result.snapshot);
    if (
      !this.statusPublisher?.update('ready', {
        generation: active.generation,
        complete: true,
        snapshot: result.snapshot,
      })
    ) {
      throw new Error('complete runtime snapshot could not be published');
    }
    this.transitionTo('ready');
  }

  private acceptCompleteRegistry(
    active: RuntimeActiveAccount,
    registry: ReadonlyMap<string, Device>,
    snapshot: CompleteDeviceSnapshot,
  ): void {
    const registrySerials = [...registry.keys()].sort();
    const snapshotSerials = snapshot.devices.map((device) => device.sn).sort();
    if (JSON.stringify(registrySerials) !== JSON.stringify(snapshotSerials)) {
      throw new Error('canonical registry does not match its complete device snapshot');
    }
    active.snapshot.save(snapshot);
    this.publishRegistry(active.generation, registry, snapshot);
  }

  private async releaseRuntimeLease(onReleased: () => void = () => undefined): Promise<boolean> {
    const lease = this.runtimeLease;
    this.runtimeLease = undefined;
    if (!lease) {
      onReleased();
      return true;
    }
    try {
      let finalized = false;
      const release = await lease.release(() => {
        finalized = true;
        onReleased();
      });
      if (release.state !== 'stopped') {
        return false;
      }
      if (!finalized) {
        reportRuntimeNotice(this.log, 'ownership-release-not-finalized');
        return false;
      }
    } catch {
      reportRuntimeNotice(this.log, 'ownership-release-failed');
      return false;
    }
    return true;
  }

  private async stopRuntimeClient(): Promise<boolean> {
    const client = this.client;
    this.client = undefined;
    try {
      await client?.stop();
    } catch {
      reportRuntimeNotice(this.log, 'shutdown-failed');
      return false;
    }
    return true;
  }

  private beginCleanup(
    completedState: 'authentication-required' | 'failed' | 'stopped',
    update?: RuntimeTrackerUpdate,
  ): Promise<void> {
    this.stopping = true;
    if (!this.stopPromise) {
      this.cleanupTerminalState = completedState;
      this.stopPromise = this.cleanupWithinDeadline(completedState, update);
    }
    return this.stopPromise;
  }

  private async cleanupWithinDeadline(
    completedState: 'authentication-required' | 'failed' | 'stopped',
    update?: RuntimeTrackerUpdate,
  ): Promise<void> {
    if (this.runtimeState === 'owner-conflict' && !this.pendingOwnership) {
      return;
    }
    const deadline = Date.now() + this.shutdownTimeoutMs;
    const clientStopped = await this.boundedCleanup(this.stopRuntimeClient(), deadline);
    const ownershipSettled = await this.settlePendingOwnership(deadline);
    const cleanupFailedBeforeRelease = clientStopped !== true || ownershipSettled !== true;
    let publishedTerminalState = cleanupFailedBeforeRelease ? 'failed' : (this.cleanupTerminalState ?? completedState);
    const leaseReleased = await this.boundedCleanup(
      this.releaseRuntimeLease(() => {
        this.channel?.close();
        this.publishTerminalState(publishedTerminalState, update);
      }),
      deadline,
    );
    const timedOut = clientStopped === 'timeout' || ownershipSettled === 'timeout' || leaseReleased === 'timeout';
    if (timedOut) {
      reportRuntimeNotice(this.log, 'shutdown-timeout', { durationMs: this.shutdownTimeoutMs });
    }
    if (leaseReleased === 'timeout') {
      publishedTerminalState = 'failed';
      this.publishTerminalState('failed');
    }
    const terminalState = leaseReleased === true ? publishedTerminalState : 'failed';
    this.transitionTo(terminalState);
    if (completedState === 'failed' && !cleanupFailedBeforeRelease && leaseReleased === true && !this.shuttingDown) {
      this.rearmGeneration = this.registryView?.generation;
      this.scheduleRearm(Number.POSITIVE_INFINITY);
    }
  }

  /**
   * Binds the live channel once this process is the account's owner.
   *
   * The endpoint's lifetime is the lease's: opened here, and closed inside the release guard. An unbound
   * endpoint is reported and the runtime starts without one.
   */
  private async openChannel(): Promise<void> {
    if (this.storageRoot) {
      const storageRoot = this.storageRoot;
      this.channel ??= new RuntimeChannelServer(
        runtimeChannelEndpointForHost(storageRoot),
        () => this.channelStatus(),
        {
          devices: () => this.channelDevices(),
          authorization: (notice) => armDiagnosticsAuthorization(this.log, storageRoot, notice.supportCaseId),
          standDown: () => this.standDown(),
          version: PLUGIN_VERSION,
          build: PLUGIN_BUILD,
          restartable: isChildBridgeTitle(process.title),
          restart: () => this.endForReplacement(),
          deviceSettings: ({ serial }) => {
            const device = this.registryView?.registry.get(serial);
            return device ? readDeviceSettings(device) : undefined;
          },
          writeDeviceSetting: async (write) => {
            const device = this.registryView?.registry.get(write.serial);
            return device ? writeDeviceSetting(device, write) : false;
          },
          deviceLive: ({ serial, adaptation }, onPicture, onEnd) => {
            const device = this.registryView?.registry.get(serial);
            return device && this.livePreview ? this.livePreview(device, adaptation, onPicture, onEnd) : undefined;
          },
        },
      );
    }
    if (this.channel && !(await this.channel.open())) {
      reportRuntimeNotice(this.log, 'channel-serve-failed');
    }
  }

  /**
   * Ends this process so Homebridge replaces it with the installed build, reporting whether that was begun.
   *
   * Refused unless this process is a child bridge, because the main process is not respawned and every other
   * plugin would go down with it. The signal is deferred so the request that asked for it is answered first,
   * and it is the same signal Homebridge itself uses to cycle a child bridge, rather than an abrupt exit.
   */
  private endForReplacement(): boolean {
    if (!isChildBridgeTitle(process.title)) {
      return false;
    }
    setTimeout(() => process.kill(process.pid, 'SIGTERM'), 250).unref();
    return true;
  }

  /**
   * What the live channel answers: the state this runtime holds now, and the inventory it last published.
   *
   * `status` accompanies the state it was published with, and is otherwise derived from the live state
   * through the one mapping the tracker uses, so the pair cannot disagree. `generation` and `complete`
   * describe the published inventory and outlive a state change. `updatedAt` is when this answer was given.
   */
  private channelStatus(): RuntimeChannelStatus {
    const published = this.statusPublisher?.latest?.();
    const current = published?.state === this.runtimeState ? published : undefined;
    return {
      state: this.runtimeState,
      status: current?.status ?? runtimeStatusFor(this.runtimeState),
      ...(published?.generation === undefined ? {} : { generation: published.generation }),
      complete: published?.complete ?? false,
      updatedAt: new Date().toISOString(),
      ...(this.conditions === undefined ? {} : { conditions: this.conditions() }),
      ...(this.matter === undefined ? {} : { matter: this.matter }),
    };
  }

  /**
   * What the live channel observes about each device its published inventory names.
   *
   * Taken from the registry this runtime already holds and the evidence the same published manifest carries,
   * so no second capability model is built from SDK internals. Nothing is observed once the SDK client is
   * gone, because a surface belonging to a stopped client states nothing about a device now. A field left
   * `undefined` is dropped on the way to the wire: unobserved is not unreachable, and it is not switched off.
   */
  private channelDevices(): RuntimeChannelDevice[] {
    const view = this.registryView;
    if (!view || !this.client) {
      return [];
    }
    return view.snapshot.devices.map((manifest) => ({
      serial: manifest.sn,
      availability: this.currentAvailability(manifest.sn)?.availability,
      enabled: this.observedEnablement(view.registry.get(manifest.sn), manifest),
      battery: this.observedBattery(view.registry.get(manifest.sn), manifest),
      station: this.attachedStation(view.registry.get(manifest.sn)),
    }));
  }

  /** The HomeBase a device hangs off, or nothing for a device that is its own station. */
  private attachedStation(device: Device | undefined): string | undefined {
    const station = device?.stationSn;
    return station && station !== device.sn ? station : undefined;
  }

  /**
   * A camera's enablement where its own surface states one.
   *
   * The capability accessor is a call into the SDK's binding and can fault, and a device that is not a camera
   * has no accessor at all. Both are unobserved.
   */
  private observedEnablement(device: Device | undefined, manifest: DeviceManifest): boolean | undefined {
    try {
      const camera = device?.camera?.();
      return camera ? cameraEnablementReader(camera, indexDeviceEvidence(manifest).members)() : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * A device's battery level where its own surface states one.
   *
   * The capability accessor is a call into the SDK's binding and can fault, and a device that runs on mains
   * power has no accessor at all. Both are unobserved.
   */
  private observedBattery(device: Device | undefined, manifest: DeviceManifest): number | undefined {
    try {
      const battery = device?.battery?.();
      return battery ? batteryLevel(battery, indexDeviceEvidence(manifest).members) : undefined;
    } catch {
      return undefined;
    }
  }

  private publishTerminalState(
    terminalState: 'authentication-required' | 'failed' | 'stopped',
    update?: RuntimeTrackerUpdate,
  ): void {
    if (terminalState === 'stopped') {
      if (this.statusPublisherActive) {
        this.statusPublisher?.stop();
      }
    } else if (this.statusPublisherActive) {
      if (terminalState === 'authentication-required') {
        this.statusPublisher?.update(terminalState, update);
      } else {
        this.statusPublisher?.update(terminalState);
      }
    }
  }

  private async boundedCleanup(operation: Promise<boolean>, deadline: number): Promise<boolean | 'timeout'> {
    let timer: NodeJS.Timeout;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), Math.max(0, deadline - Date.now()));
      timer.unref();
    });
    const result = await Promise.race([operation, timeout]);
    clearTimeout(timer!);
    return result;
  }

  private async settlePendingOwnership(deadline: number): Promise<boolean | 'timeout'> {
    const pendingOwnership = this.pendingOwnership;
    if (!pendingOwnership) {
      return true;
    }
    const acquisition = pendingOwnership
      .then((ownership) => {
        if (this.pendingOwnership === pendingOwnership) {
          this.pendingOwnership = undefined;
        }
        if (ownership.state === 'owner') {
          this.runtimeLease = ownership.lease;
        }
        return true;
      })
      .catch(() => {
        reportRuntimeNotice(this.log, 'ownership-acquisition-failed');
        return false;
      });
    const settled = await this.boundedCleanup(acquisition, deadline);
    if (settled === 'timeout') {
      void acquisition.then(async (acquired) => {
        if (!acquired) {
          return;
        }
        const released = await this.boundedCleanup(this.releaseRuntimeLease(), Date.now() + this.shutdownTimeoutMs);
        if (released !== true) {
          reportRuntimeNotice(this.log, 'ownership-release-incomplete');
        }
      });
    }
    return settled;
  }

  private publishRegistry(
    generation: string,
    registry: ReadonlyMap<string, Device>,
    snapshot: CompleteDeviceSnapshot,
  ): void {
    const view = Object.freeze({
      version: ++this.registryVersion,
      generation,
      registry: new Map(registry),
      snapshot: parseCompleteDeviceSnapshot(snapshot),
    });
    this.registryView = view;
    for (const listener of this.registryListeners) {
      try {
        listener(view);
      } catch {
        reportRuntimeNotice(this.log, 'registry-subscriber-failed');
      }
    }
  }

  private publishEvent(event: AnyDeviceEvent): void {
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch {
        reportRuntimeNotice(this.log, 'event-subscriber-failed');
      }
    }
  }

  private transitionTo(state: RuntimeState): void {
    if (this.runtimeState === state) {
      return;
    }
    this.runtimeState = state;
    if (state === 'ready' || state === 'degraded') {
      this.retries = 0;
    }
    for (const listener of this.stateListeners) {
      try {
        listener(state);
      } catch {
        reportRuntimeNotice(this.log, 'state-subscriber-failed');
      }
    }
  }
}
