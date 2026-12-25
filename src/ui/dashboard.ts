import type { DeviceManifest } from '@mega-yfue/eufy-sdk';

import type { CompleteDeviceSnapshot } from '../device/snapshot.js';

import { describeHomeKitRepresentation } from '../homekit/representation.js';
import { MOTION_EVENT_REQUIREMENTS } from '../homekit/adapters/motion.js';
import { DOORBELL_PRESS_EVENT } from '../homekit/adapters/doorbell.js';
import type { RuntimeTrackerRecord } from '../runtime/tracker.js';
import type { RuntimeChannelDevice } from '../runtime/channel.js';
import { PLUGIN_BUILD, PLUGIN_VERSION, type ActiveCondition } from '../diagnostics.js';
import type { RuntimeChannelReading, RuntimeStatusChannel } from './runtime-channel-client.js';

const DASHBOARD_FRESH_THRESHOLD_MS = 90_000;

export type DashboardState =
  | 'ready'
  | 'degraded'
  | 'authentication-required'
  | 'owner-conflict'
  | 'missing'
  | 'stale'
  | 'incomplete'
  | 'failed'
  | 'restart-required';

export type DashboardCategory = 'security' | 'life' | 'clean';

export interface DashboardDevice {
  serial: string;
  name: string;
  modelName: string;
  category: DashboardCategory;
  deviceClass: 'camera' | 'homebase' | 'vacuum' | 'mower' | 'sensor' | 'light' | 'printer' | 'other';
  recognized: true;
  represented: boolean;
  controllable: boolean;
  diagnosticOnly: boolean;
  artwork?: string;
  preferences: Array<'represented' | 'audio' | 'snapshotMode' | 'securitySystem' | 'cameraSwitch' | 'armingModes'>;
  /**
   * The adapters that will represent this device in HomeKit, so the interface can name what it becomes.
   *
   * Empty for a device nothing represents. These are the registry's own keys rather than words, because what a
   * service is called belongs to the interface that shows it and has to be translated there.
   */
  representation: string[];
  /**
   * Whether the runtime reports this device reachable, where a runtime is there to report it.
   *
   * Absent means unobserved, which is not unreachable. Nothing is inferred from the published inventory, which
   * states what a device is and never how it is doing.
   */
  availability?: 'available' | 'unavailable';
  /**
   * Whether a camera reports itself switched on, where that reading may be relied on.
   *
   * Absent means unobserved, which is not switched off. A camera whose reading the SDK declines to stand
   * behind, and one on a runtime that is not running, are both absent here.
   */
  enabled?: boolean;
  /**
   * The battery percentage this device reports, where it reports one.
   *
   * Absent means unobserved, which is not empty. A device on mains power reports no level at all, and neither
   * does one on a runtime that is not running.
   */
  battery?: number;
  /** The serial of the HomeBase this device hangs off, as the running plugin states it. */
  station?: string;
}

export interface DashboardSnapshot {
  state: DashboardState;
  updatedAt?: string;
  devices: DashboardDevice[];
  /**
   * Every event the discovered devices can report, which is what the warm-up setting may choose from.
   *
   * Read off the manifests rather than listed here, so an event the SDK gains appears in the interface without
   * this plugin naming it, and an event no device reports is never offered. The names are the SDK's own,
   * because they are what the option passed back to it takes.
   */
  warmUpCandidates: string[];
  /**
   * The plugin build the runtime is running, stated only where it is not the build this process loaded.
   *
   * Present means every answer on this page came from superseded code: an upgrade landed on disk and the runtime
   * still holds the build it started on. Absent covers the two cases that deserve silence — the builds agree, or
   * the runtime is too old to say which it runs, and an upgrade that cannot be proven is not worth interrupting
   * anyone over.
   */
  runningVersion?: string;
  /** Whether ending that runtime would replace it, stated only alongside a `runningVersion`. */
  restartable?: boolean;
  /** The diagnostic conditions the live runtime holds active, absent where no runtime states them. */
  conditions?: ActiveCondition[];
  /** Present when the published inventory was discovered on the account that owns a device. */
  ownerAccount?: true;
}

export interface DashboardTracker {
  read(): Promise<RuntimeTrackerRecord | null>;
}

/**
 * The account the plugin is configured to run, and the inventory discovered for it.
 *
 * Declared beside its consumer. An interactive authentication discovers the account's devices and commits them
 * with the generation before it reports back, so this inventory exists for an account no runtime has started yet.
 */
export interface DashboardAccounts {
  active(): Promise<{ generation: string; snapshot: { load(): CompleteDeviceSnapshot | null } } | null>;
}

function categoryOf(codec: DeviceManifest['codec']): DashboardCategory {
  if (codec === 'vacuum' || codec === 'mower') {
    return 'clean';
  }
  if (codec === 'light' || codec === 'printer') {
    return 'life';
  }
  return 'security';
}

function artworkOf(manifest: DeviceManifest): string | undefined {
  const model = manifest.model?.toUpperCase();
  if (!model?.match(/^T[A-Z0-9]+$/)) {
    return undefined;
  }
  const family =
    manifest.codec === 'vacuum' ? 'clean' : manifest.codec === 'mower' ? 'mower' : categoryOf(manifest.codec);
  return `assets/devices/${family}/${family}-${model}.webp`;
}

function deviceClassOf(codec: DeviceManifest['codec']): DashboardDevice['deviceClass'] {
  const classes: Record<DeviceManifest['codec'], DashboardDevice['deviceClass']> = {
    station: 'homebase',
    camera: 'camera',
    sensor: 'sensor',
    vacuum: 'vacuum',
    mower: 'mower',
    lock: 'other',
    keypad: 'other',
    light: 'light',
    printer: 'printer',
    display: 'other',
    tracker: 'other',
    care: 'other',
  };
  return classes[codec];
}

/**
 * One device as the interface states it, offering only the preferences that device's representation would obey.
 *
 * A preference nothing reads is worse than an absent one: it invites a choice, records it, and changes nothing.
 * Audio and snapshot mode both reach a camera's stream and nowhere else, so both require the camera capability —
 * an `audio` capability alone is a speaker, which a station has for its siren and chimes and which no stream
 * setting governs. The guard-mode map is offered wherever the security-system adapter will attach, which is a
 * station and a camera that stands alone as its own, and nowhere else. Turning the security system off is offered
 * only on that camera, where it shares the accessory: a station is the security system, so `represented` already
 * governs it.
 */
function projectDevice(
  manifest: DeviceManifest,
  representationEnabled: boolean | undefined,
  matter?: boolean,
): DashboardDevice {
  const admission = describeHomeKitRepresentation(manifest, matter);
  const represented = admission.represented && representationEnabled !== false;
  const streams = admission.represented && manifest.capabilities.includes('camera');
  const preferences: DashboardDevice['preferences'] = admission.represented ? ['represented'] : [];
  if (streams && manifest.capabilities.includes('audio')) {
    preferences.push('audio');
  }
  if (streams) {
    preferences.push('snapshotMode');
  }
  if (streams && admission.services.includes('arming.security-system')) {
    preferences.push('securitySystem');
  }
  if (admission.services.includes('camera.controls')) {
    preferences.push('cameraSwitch');
  }
  if (admission.services.includes('arming.security-system')) {
    preferences.push('armingModes');
  }
  return {
    serial: manifest.sn,
    name: manifest.name,
    modelName: manifest.modelName,
    category: categoryOf(manifest.codec),
    deviceClass: deviceClassOf(manifest.codec),
    recognized: true,
    represented,
    controllable: admission.controllable && represented,
    diagnosticOnly: !admission.represented,
    artwork: artworkOf(manifest),
    preferences,
    representation: admission.services,
  };
}

/**
 * Adds what the runtime observes to what its published inventory states.
 *
 * Keyed by the serial the inventory already carries, which is the one field of an observation this does not
 * copy because the tile already states it. An unobserved field never arrives, so a device no observation
 * mentions and a runtime that serves none both leave a tile with no observed field rather than a false one.
 */
function observed(device: DashboardDevice, observations: ReadonlyMap<string, RuntimeChannelDevice>): DashboardDevice {
  const observation = observations.get(device.serial);
  if (!observation) {
    return device;
  }
  const { serial, ...fields } = observation;
  return { ...device, ...fields };
}

/**
 * Every media-triggering event the discovered devices report, which is what the warm-up setting may choose from.
 *
 * Read off the manifests of whichever inventory is being shown, so the offer matches the devices beside it.
 */
function warmUpCandidatesOf(snapshot: CompleteDeviceSnapshot | undefined): string[] {
  const mediaTriggering = new Set<string>([
    ...MOTION_EVENT_REQUIREMENTS.map(({ eventName }) => eventName),
    DOORBELL_PRESS_EVENT,
  ]);
  return [
    ...new Set(
      (snapshot?.devices ?? [])
        .flatMap((manifest) => manifest.details.flatMap(({ events }) => events))
        .filter((event) => mediaTriggering.has(event)),
    ),
  ].sort();
}

/** Classifies runtime evidence, whether it was published to a file or stated by the running process. */
function stateOf(evidence: Pick<RuntimeTrackerRecord, 'state' | 'status' | 'complete'>): DashboardState {
  if (evidence.state === 'authentication-required') {
    return 'authentication-required';
  }
  if (evidence.state === 'owner-conflict') {
    return 'owner-conflict';
  }
  if (evidence.state === 'failed') {
    return 'failed';
  }
  if (evidence.state === 'degraded' && evidence.status === 'transport-degraded') {
    return 'degraded';
  }
  if (evidence.state === 'ready' && evidence.complete) {
    return 'ready';
  }
  return 'incomplete';
}

/**
 * What the running build is, where it is not the one this process loaded.
 *
 * The comparison is only ever between two builds that both said which they are, so a runtime predating the field
 * reads as agreement. `restartable` is narrowed to a definite boolean here, because the interface offers an
 * action rather than a maybe.
 */
function superseded(live: RuntimeChannelReading): { runningVersion?: string; restartable?: boolean } {
  const agrees =
    live.version === undefined ||
    (live.version === PLUGIN_VERSION && (live.build === undefined || live.build === PLUGIN_BUILD));
  if (agrees) {
    return {};
  }
  return { runningVersion: live.version, restartable: live.restartable === true };
}

/**
 * Projects one persisted runtime snapshot without opening an Eufy connection.
 *
 * The devices only ever come from a published inventory, which is the allowlisted read model and the one
 * thing a stale or degraded runtime retains. The runtime's state is the live one whenever a runtime is there
 * to state it, and the file's own state and freshness alone when none is.
 *
 * A published `authentication-required` or `failed` never ages into `stale`. The runtime stops publishing once it
 * reaches either state, and the state stays true until the account is authenticated again or Homebridge restarts.
 *
 * An inventory committed for an account no runtime has started is shown as `restart-required`. That is the state
 * after an interactive authentication, which discovers the account's devices and commits them with the
 * generation, and on a first setup: the devices are known, and nothing about them is live until Homebridge
 * restarts. Whenever the published record names the account that is active, none of this applies.
 */
export async function readDashboard(
  tracker: DashboardTracker,
  now: () => number = Date.now,
  representationPreferences: Readonly<Record<string, boolean>> = {},
  channel?: RuntimeStatusChannel,
  accounts?: DashboardAccounts,
): Promise<DashboardSnapshot> {
  const record = await tracker.read();
  const project = (snapshot: CompleteDeviceSnapshot | undefined, matter?: boolean): DashboardDevice[] =>
    snapshot?.devices.map((manifest) => projectDevice(manifest, representationPreferences[manifest.sn], matter)) ?? [];
  const owner = (snapshot: CompleteDeviceSnapshot | undefined) =>
    snapshot?.ownerAccount ? { ownerAccount: true as const } : {};
  const active = await accounts?.active();
  if (active && record?.generation !== active.generation) {
    const discovered = active.snapshot.load() ?? undefined;
    if (discovered) {
      return {
        state: 'restart-required',
        devices: project(discovered),
        warmUpCandidates: warmUpCandidatesOf(discovered),
        ...owner(discovered),
      };
    }
  }
  if (!record) {
    return { state: 'missing', devices: [], warmUpCandidates: [] };
  }
  const updatedAt = Date.parse(record.updatedAt);
  const age = now() - updatedAt;
  const devices = project(record.snapshot);
  const warmUpCandidates = warmUpCandidatesOf(record.snapshot);
  const live = await channel?.read();
  if (live) {
    const observations = new Map((live.devices ?? []).map((observation) => [observation.serial, observation]));
    return {
      state: stateOf(live.status),
      updatedAt: live.status.updatedAt,
      devices: project(record.snapshot, live.status.matter).map((device) => observed(device, observations)),
      warmUpCandidates,
      ...superseded(live),
      ...(live.status.conditions === undefined ? {} : { conditions: live.status.conditions }),
      ...owner(record.snapshot),
    };
  }
  if (
    record.state !== 'authentication-required' &&
    record.state !== 'failed' &&
    (!Number.isFinite(updatedAt) || age < -5_000 || age > DASHBOARD_FRESH_THRESHOLD_MS)
  ) {
    return { state: 'stale', updatedAt: record.updatedAt, devices, warmUpCandidates, ...owner(record.snapshot) };
  }
  return { state: stateOf(record), updatedAt: record.updatedAt, devices, warmUpCandidates, ...owner(record.snapshot) };
}
