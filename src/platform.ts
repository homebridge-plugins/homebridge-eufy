import type { API, DynamicPlatformPlugin, HAP, PlatformAccessory, PlatformConfig } from 'homebridge';

import { ffmpegPathSource, parseConfig, resolveLiveVideoSettings, type EufyConfig } from './configuration.js';
import {
  createDiagnosticLogger,
  DiagnosticConditions,
  guidedDevices,
  recordFleet,
  recordHostEnvironment,
  describeHostInstall,
  reportAdaptationNotice,
  reportLivePreview,
  reportLiveVideoEncoders,
  reportHomeKitEvent,
  reportRuntimeNotice,
  reportStationClaim,
  type PlatformLogger,
} from './diagnostics.js';
import { deviceSnapshotLabel } from './device/snapshot.js';
import { HomeKitReconciler, type HomeKitAccessoryStore } from './homekit/reconciler.js';
import { describeHomeKitRepresentation } from './homekit/representation.js';
import { representVacuums } from './homekit/vacuum.js';
import type { AdaptationDiagnostics } from './media/contracts.js';
import { FfmpegLiveMedia, resolveFfmpegIdentity, SMALL_VIDEO_PACKET_SIZE } from './media/live-stream.js';
import { PLAYOUT_DELAY_MS } from './media/playout.js';
import { FfmpegRecordingMedia } from './media/recording.js';
import { PersistedLastSuccessfulImages } from './media/last-successful-image.js';
import { livePreviewResult, startLivePreview } from './media/live-preview.js';
import { SnapshotAcquisition } from './media/snapshot.js';
import { DeclaredMediaSessionBudget } from './media/session-budget.js';
import { StationLiveSessions } from './media/station-live-sessions.js';
import { RuntimeOwner } from './runtime/owner.js';
import { createPersistedSdkClient, type SdkClientFactory } from './runtime/sdk-client.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';
import { resolveStorageRoot } from './storage.js';

export type PlatformLifecycleEvent = 'didFinishLaunching' | 'shutdown';
type PlatformSignal = 'SIGHUP' | 'SIGINT' | 'SIGTERM';

interface PlatformSignalTarget {
  on(event: PlatformSignal, listener: () => void): unknown;
  off(event: PlatformSignal, listener: () => void): unknown;
}

interface PlatformApi {
  on(event: PlatformLifecycleEvent, listener: () => void): void;
  /** The host's own semver version, which decides whether this plugin can run on it at all. */
  serverVersion?: string;
  user?: { storagePath(): string };
  hap?: HAP;
  platformAccessory?: API['platformAccessory'];
  registerPlatformAccessories?: API['registerPlatformAccessories'];
  updatePlatformAccessories?: API['updatePlatformAccessories'];
  unregisterPlatformAccessories?: API['unregisterPlatformAccessories'];
  isMatterEnabled?: API['isMatterEnabled'];
  matter?: API['matter'];
}

interface EufyPlatformConstructor {
  new (log: PlatformLogger, config: PlatformConfig, api: PlatformApi): DynamicPlatformPlugin;
}

export function createEufyPlatform(
  clientFactory: SdkClientFactory,
  shutdownTimeoutMs = 10_000,
  signalTarget?: PlatformSignalTarget,
): EufyPlatformConstructor {
  return class EufyPlatform implements DynamicPlatformPlugin {
    private readonly runtime!: RuntimeOwner;
    private readonly cachedAccessories: PlatformAccessory[] = [];
    private reconciler?: HomeKitReconciler;
    private vacuums?: () => void;
    private fleet?: () => void;

    constructor(log: PlatformLogger, config: PlatformConfig, api: PlatformApi) {
      const ignored = new Set<string>();
      let configuredConfig: EufyConfig;
      let storageRoot: string | undefined;
      try {
        configuredConfig = parseConfig(config, (setting) => ignored.add(setting));
        storageRoot = api.user ? resolveStorageRoot(api.user.storagePath()) : undefined;
      } catch (error) {
        const { code, message } = error as NodeJS.ErrnoException;
        reportRuntimeNotice(log, 'startup-refused', {
          detail: code ? `the storage directory could not be renamed (${code})` : message,
        });
        api.on('didFinishLaunching', () => refuseAccessories(this.cachedAccessories, api.hap));
        return;
      }
      const diagnosticLog = createDiagnosticLogger(log, storageRoot);
      const diagnostics = new DiagnosticConditions(
        diagnosticLog,
        (serial) =>
          this.cachedAccessories.find((accessory) => {
            const context = accessory.context as { homebridgeEufy?: { version?: number; serial?: string } };
            return context.homebridgeEufy?.version === 1 && context.homebridgeEufy.serial === serial;
          })?.displayName ?? deviceSnapshotLabel(this.runtime.currentRegistry()?.snapshot, serial),
      );
      const adaptationDiagnostics: AdaptationDiagnostics = {
        report: (notice) => reportAdaptationNotice(diagnosticLog, notice),
      };
      const liveMedia = configuredConfig.ffmpegPath
        ? new FfmpegLiveMedia(
            configuredConfig.ffmpegPath,
            adaptationDiagnostics,
            undefined,
            undefined,
            undefined,
            configuredConfig.smallVideoPackets ? SMALL_VIDEO_PACKET_SIZE : undefined,
            configuredConfig.liveVideoPassthrough,
            configuredConfig.ignoreHomeBitRate,
            configuredConfig.smoothLiveVideo ? PLAYOUT_DELAY_MS : 0,
          )
        : undefined;
      const recordingMedia = configuredConfig.ffmpegPath
        ? new FfmpegRecordingMedia(configuredConfig.ffmpegPath, adaptationDiagnostics)
        : undefined;
      const mediaBudget = new DeclaredMediaSessionBudget(configuredConfig.maxConcurrentMediaSessions);
      const stationLiveSessions = new StationLiveSessions((decision) => reportStationClaim(diagnosticLog, decision));
      const snapshotMedia = new SnapshotAcquisition(
        storageRoot
          ? new PersistedLastSuccessfulImages(storageRoot, () =>
              reportRuntimeNotice(diagnosticLog, 'camera-snapshot-cache-invalid'),
            )
          : undefined,
        mediaBudget,
        undefined,
        undefined,
        stationLiveSessions,
      );
      for (const detail of ignored) {
        reportRuntimeNotice(diagnosticLog, 'setting-ignored', { detail });
      }
      if (configuredConfig.discardedV4Settings.length > 0 && !configuredConfig.discardedV4Acknowledged) {
        reportRuntimeNotice(diagnosticLog, 'discarded-v4-settings-unacknowledged');
      }
      const stored: Record<string, { snapshotMode?: unknown }> = config.entityPreferences ?? {};
      if (Object.values(stored).some((preference) => preference?.snapshotMode === 'Live')) {
        reportRuntimeNotice(diagnosticLog, 'live-snapshot-mode-removed');
      }
      const matterEnabled = api.isMatterEnabled?.() === true;
      this.runtime = new RuntimeOwner(diagnosticLog, configuredConfig, clientFactory, {
        storageRoot,
        shutdownTimeoutMs,
        conditions: () => diagnostics.current(),
        matter: matterEnabled,
        livePreview: (device, adaptation, onPicture, onEnd) => {
          const camera = device.camera?.();
          const ffmpegPath = configuredConfig.ffmpegPath;
          const refuse = (outcome: 'unavailable' | 'busy'): undefined =>
            void reportLivePreview(diagnosticLog, {
              ...livePreviewResult(adaptation, outcome),
              accessory: diagnostics.aliasFor(device.sn),
            });
          if (!ffmpegPath || !liveMedia || typeof camera?.live !== 'function') return refuse('unavailable');
          const live = camera.live.bind(camera);
          const claim = mediaBudget.claim();
          if (!claim) return refuse('busy');
          const releaseStation = stationLiveSessions.hold(device.stationSn, device.sn, 'live');
          return startLivePreview(
            ffmpegPath,
            liveMedia,
            { live },
            adaptation,
            onPicture,
            (result) => reportLivePreview(diagnosticLog, { ...result, accessory: diagnostics.aliasFor(device.sn) }),
            (unplayable) => {
              claim.release();
              releaseStation();
              onEnd(unplayable);
            },
            adaptationDiagnostics,
          );
        },
      });
      this.runtime.subscribeState((state) => diagnostics.reportRuntimeState(state));
      const ownerAccount = this.runtime.subscribeRegistry((view) => {
        if (view.snapshot.ownerAccount) {
          ownerAccount();
          reportRuntimeNotice(diagnosticLog, 'owner-account');
        }
      });
      if (storageRoot) {
        this.fleet ??= this.runtime.subscribeRegistry((view) =>
          recordFleet(
            storageRoot,
            view.snapshot.devices.map((manifest) => {
              const admission = describeHomeKitRepresentation(manifest, matterEnabled);
              const device = view.registry.get(manifest.sn);
              const station = device?.stationSn;
              const firmware = fleetFirmware(device);
              return {
                accessory: diagnostics.aliasFor(manifest.sn) ?? 'accessory-unaliased',
                ...(manifest.model === undefined ? {} : { model: manifest.model }),
                ...(firmware === undefined ? {} : { firmware }),
                represented: admission.represented,
                ...(station === undefined || station === manifest.sn
                  ? {}
                  : { station: diagnostics.aliasFor(station) ?? 'accessory-unaliased' }),
                services: admission.services,
              };
            }),
          ),
        );
      }
      const signals: PlatformSignal[] = ['SIGHUP', 'SIGINT', 'SIGTERM'];
      let listeningForSignals = Boolean(signalTarget);
      const stop = (): void => {
        if (listeningForSignals) {
          listeningForSignals = false;
          for (const signal of signals) {
            signalTarget?.off(signal, stop);
          }
        }
        this.reconciler?.stop();
        this.vacuums?.();
        void this.runtime
          .stop()
          .catch(() => reportRuntimeNotice(diagnosticLog, 'shutdown-failed'))
          .finally(() => diagnosticLog.flush?.());
      };
      for (const signal of signals) {
        signalTarget?.on(signal, stop);
      }
      api.on('didFinishLaunching', () => {
        const ffmpegPath = configuredConfig.ffmpegPath;
        const qualification =
          ffmpegPath && liveMedia && configuredConfig.hardwareVideoEncoder
            ? liveMedia.qualify({
                platform: process.platform,
                arch: process.arch,
                configured: ffmpegPathSource(ffmpegPath) === 'configured',
              })
            : undefined;
        void qualification
          ?.then((encoders) => reportLiveVideoEncoders(diagnosticLog, encoders))
          .catch(() => diagnosticLog.warn('live video encoder qualification did not complete'));
        if (storageRoot) {
          const homebridge = {
            ...(typeof api.serverVersion === 'string' ? { homebridge: api.serverVersion } : {}),
            ...describeHostInstall(configuredConfig),
          };
          recordHostEnvironment(storageRoot, homebridge);
          if (ffmpegPath) {
            void resolveFfmpegIdentity(ffmpegPath, ffmpegPathSource(ffmpegPath))
              .then(async ({ withoutFdkAac, ...ffmpeg }) => {
                if (withoutFdkAac) reportRuntimeNotice(diagnosticLog, 'ffmpeg-without-fdk-aac');
                recordHostEnvironment(storageRoot, { ...homebridge, ffmpeg });
                const encoders = await qualification;
                if (encoders) {
                  recordHostEnvironment(storageRoot, { ...homebridge, ffmpeg: { ...ffmpeg, encoders } });
                }
              })
              .catch(() => diagnosticLog.warn('ffmpeg identity was not recorded'));
          }
        }
        const accessoryStore = createAccessoryStore(api);
        if (accessoryStore) {
          this.reconciler ??= new HomeKitReconciler(
            this.runtime,
            accessoryStore,
            (diagnostic, affectedDeviceIds = []) => diagnostics.reportHomeKit(diagnostic, affectedDeviceIds),
            this.cachedAccessories,
            (trace) => reportHomeKitEvent(diagnosticLog, trace, (serial) => diagnostics.aliasFor(serial)),
            configuredConfig.entityPreferences,
            liveMedia,
            snapshotMedia,
            recordingMedia,
            mediaBudget,
            stationLiveSessions,
            configuredConfig.hdLiveVideo,
            (serial) => resolveLiveVideoSettings(configuredConfig, serial),
            storageRoot ? guidedDevices(storageRoot) : undefined,
          );
          this.reconciler.start();
        }
        const matter = matterEnabled ? api.matter : undefined;
        this.vacuums ??= representVacuums(
          this.runtime,
          matter && {
            deviceType: matter.deviceTypes.RoboticVacuumCleaner,
            uuid: (serial) => matter.uuid.generate(`d1_${serial}`),
            register: (accessory) => matter.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]),
            unregister: (accessory) => matter.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]),
            update: (uuid, cluster, state) => matter.updateAccessoryState(uuid, cluster, state),
          },
          (diagnostic, serials) => diagnostics.reportHomeKit(diagnostic, serials),
          (serial) => configuredConfig.entityPreferences[serial]?.represented === false,
          (trace) => reportHomeKitEvent(diagnosticLog, trace, (serial) => diagnostics.aliasFor(serial)),
        );
        void this.runtime.start().catch(() => reportRuntimeNotice(diagnosticLog, 'ownership-acquisition-failed'));
      });
      api.on('shutdown', stop);
    }

    configureAccessory(accessory: PlatformAccessory): void {
      this.cachedAccessories.push(accessory);
    }
  };
}

/** Makes every cached accessory answer No Response, its information service aside, rather than a stale value. */
function refuseAccessories(accessories: readonly PlatformAccessory[], hap: HAP | undefined): void {
  if (!hap) return;
  const refuse = (): never => {
    throw new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  };
  for (const service of accessories.flatMap((accessory) => accessory.services)) {
    if (service.UUID === hap.Service.AccessoryInformation.UUID) continue;
    for (const characteristic of service.characteristics) {
      characteristic.onGet(refuse).onSet(refuse);
    }
  }
}

function createAccessoryStore(api: PlatformApi): HomeKitAccessoryStore | undefined {
  if (
    !api.hap ||
    !api.platformAccessory ||
    !api.registerPlatformAccessories ||
    !api.updatePlatformAccessories ||
    !api.unregisterPlatformAccessories
  ) {
    return undefined;
  }
  return {
    hap: api.hap,
    generateUuid: (input) => api.hap!.uuid.generate(input),
    createAccessory: (name, uuid) => new api.platformAccessory!(name, uuid),
    register: (accessories) => api.registerPlatformAccessories!(PLUGIN_NAME, PLATFORM_NAME, accessories),
    update: (accessories) => api.updatePlatformAccessories!(accessories),
    unregister: (accessories) => api.unregisterPlatformAccessories!(PLUGIN_NAME, PLATFORM_NAME, accessories),
  };
}

export const EufyPlatform = createEufyPlatform(createPersistedSdkClient, 10_000, process);
/** The firmware version a device reports through its typed identity accessor; nothing where it reports none or the read faults. */
function fleetFirmware(device: unknown): string | undefined {
  try {
    const info = (device as { info?: () => { firmwareVersion?: unknown } | undefined } | undefined)?.info?.();
    return typeof info?.firmwareVersion === 'string' ? info.firmwareVersion : undefined;
  } catch {
    return undefined;
  }
}
