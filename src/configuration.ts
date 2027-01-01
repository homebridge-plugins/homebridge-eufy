import bundledFfmpegPath from 'ffmpeg-for-homebridge';

import { PLATFORM_NAME } from './settings.js';

export const DEFAULT_COUNTRY = 'US';
export const DEFAULT_TRUSTED_DEVICE_NAME = 'Homebridge Eufy';
export const DEFAULT_POLLING_INTERVAL_MINUTES = 10;
/** No declared ceiling on concurrent media, which is what the plugin has always behaved as. */
export const DEFAULT_MAX_CONCURRENT_MEDIA_SESSIONS = 0;
export const DEFAULT_WARM_UP_EVENTS: readonly string[] = ['doorbellPress'];

export type SnapshotMode = 'Cloud' | 'Refresh';

/**
 * The four states HomeKit's security system names, which is the whole domain a guard-mode map is keyed by.
 *
 * HomeKit has four and a station reports nine, so which eufy mode each HomeKit state means is the user's
 * decision: a household running its base on a schedule, a geofence or a custom posture has no way for this
 * plugin to guess which HomeKit state should stand for it.
 */
export type ArmingSlot = 'home' | 'away' | 'night' | 'off';

/**
 * Which eufy guard mode each HomeKit state means for one station, for the states the user assigned.
 *
 * The values are the nine modes a station reports. Only away, home and disarmed can be set, since a house is
 * armed in one of those; a state assigned another still reads that mode, and HomeKit cannot set it.
 */
type ArmingModeMap = Readonly<Partial<Record<ArmingSlot, string>>>;

/**
 * One device's preferences; a camera live video setting it carries overrides the general one for that camera
 * alone. Hardware encoding and packet size are host and network settings, so no camera carries its own.
 */
interface EntityPreference extends Partial<Pick<LiveVideoSettings, CameraLiveVideoSetting>> {
  represented?: boolean;
  audio?: boolean;
  securitySystem?: boolean;
  cameraSwitch?: boolean;
  snapshotMode?: SnapshotMode;
  armingModes?: ArmingModeMap;
}

export interface EufyConfig {
  platform: typeof PLATFORM_NAME;
  username?: string;
  password?: string;
  country: string;
  trustedDeviceName: string;
  pollingIntervalMinutes: number;
  maxConcurrentMediaSessions: number;
  /**
   * Events whose arrival may open a camera's connection before HomeKit asks for media.
   *
   * The names are the SDK's own semantic events, not a vocabulary invented here: the interface offers whatever
   * the discovered devices report, so an event the SDK gains needs no change in this plugin, and the list is
   * handed straight back to the SDK. That is also why an unrecognised entry is kept rather than refused — this
   * plugin cannot know the whole valid set, which depends on the devices and the SDK version, and a stored name
   * the SDK no longer emits simply never fires.
   *
   * Opening a connection early is what makes the media HomeKit asks for straight afterwards start immediately
   * instead of waiting on a cold one. The list is global and the warming is not: an event opens the connection of
   * the camera that reported it and no other, so each camera is warmed only by the events it reports itself. It is
   * not free either — a camera running on its own battery is kept awake for the whole idle window that follows, so
   * a camera reporting often may never sleep. Which events earn that is the user's call.
   */
  warmUpEvents: string[];
  ffmpegPath: string | undefined;
  smallVideoPackets: boolean;
  liveVideoPassthrough: boolean;
  /** Whether live video may be coded by a qualified hardware encoder. On unless set to `false`. */
  hardwareVideoEncoder: boolean;
  hdLiveVideo: boolean;
  /** Whether live video and sound are held in a playout buffer and released at the camera's own pace. */
  smoothLiveVideo: boolean;
  ignoreHomeBitRate: boolean;
  entityPreferences: Record<string, EntityPreference>;
  discardedV4Settings: string[];
  discardedV4Acknowledged: boolean;
}

/** The settings that decide how a live session codes its video. */
export type LiveVideoSettings = Pick<
  EufyConfig,
  'smallVideoPackets' | 'liveVideoPassthrough' | 'hardwareVideoEncoder' | 'ignoreHomeBitRate'
>;

/** The live video settings and the iPhone ask a live preview codes with, tried without being saved. */
export interface LivePreviewAdaptation extends LiveVideoSettings {
  ask: 'wifi' | 'cellular';
}

const CAMERA_LIVE_VIDEO_SETTINGS = ['liveVideoPassthrough', 'ignoreHomeBitRate'] as const;
type CameraLiveVideoSetting = (typeof CAMERA_LIVE_VIDEO_SETTINGS)[number];
const BOOLEAN_PREFERENCES = [
  'represented',
  'audio',
  'securitySystem',
  'cameraSwitch',
  ...CAMERA_LIVE_VIDEO_SETTINGS,
] as const;
const ENTITY_PREFERENCE_KEYS = new Set<keyof EntityPreference>([...BOOLEAN_PREFERENCES, 'snapshotMode', 'armingModes']);
const SNAPSHOT_MODES = new Set<SnapshotMode>(['Cloud', 'Refresh']);
const ARMING_SLOTS = new Set<ArmingSlot>(['home', 'away', 'night', 'off']);
const GUARD_MODES = ['away', 'home', 'schedule', 'custom1', 'custom2', 'custom3', 'off', 'geo', 'disarmed'];

/** Whether a value is an object that is neither null nor an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(config: Record<string, unknown>, key: string): string | undefined {
  const value = config[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new TypeError(`${key} must be a string`);
  }
  return value;
}

function parseEntityPreferences(value: unknown): Record<string, EntityPreference> {
  if (value === undefined) {
    return {};
  }
  if (!isRecord(value)) {
    throw new TypeError('entityPreferences must be an object keyed by SDK entity serial');
  }

  return Object.fromEntries(
    Object.entries(value).map(([serial, candidate]) => {
      if (serial.length === 0 || !isRecord(candidate)) {
        throw new TypeError(`entityPreferences.${serial || '<empty>'} must be an object`);
      }
      for (const key of Object.keys(candidate)) {
        if (!ENTITY_PREFERENCE_KEYS.has(key as keyof EntityPreference)) {
          throw new TypeError(`entityPreferences.${serial}.${key} is not a V5 entity preference`);
        }
      }
      for (const key of BOOLEAN_PREFERENCES) {
        if (candidate[key] !== undefined && typeof candidate[key] !== 'boolean') {
          throw new TypeError(`entityPreferences.${serial}.${key} must be a boolean`);
        }
      }
      // Live was removed: a stored one reads as Refresh, and the platform says so once.
      const retiredLive = candidate.snapshotMode === 'Live';
      if (
        candidate.snapshotMode !== undefined &&
        !retiredLive &&
        !SNAPSHOT_MODES.has(candidate.snapshotMode as SnapshotMode)
      ) {
        throw new TypeError(`entityPreferences.${serial}.snapshotMode must be Cloud or Refresh`);
      }
      if (candidate.armingModes !== undefined) {
        if (!isRecord(candidate.armingModes)) {
          throw new TypeError(`entityPreferences.${serial}.armingModes must be an object keyed by HomeKit state`);
        }
        for (const [slot, mode] of Object.entries(candidate.armingModes)) {
          if (!ARMING_SLOTS.has(slot as ArmingSlot)) {
            throw new TypeError(`entityPreferences.${serial}.armingModes.${slot} is not a HomeKit security state`);
          }
          if (typeof mode !== 'string' || !GUARD_MODES.includes(mode)) {
            throw new TypeError(
              `entityPreferences.${serial}.armingModes.${slot} must be one of ${GUARD_MODES.join(', ')}`,
            );
          }
        }
      }

      return [
        serial,
        {
          ...candidate,
          ...(candidate.armingModes === undefined ? {} : { armingModes: { ...candidate.armingModes } }),
          ...(retiredLive ? { snapshotMode: 'Refresh' } : {}),
        } as EntityPreference,
      ];
    }),
  );
}

function parseDiscardedV4Settings(value: unknown): string[] {
  if (value === undefined) {
    return [];
  }
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== 'string' || !entry.match(/^[A-Za-z][A-Za-z0-9]{0,63}$/))
  ) {
    throw new TypeError('discardedV4Settings must contain bounded setting names');
  }
  return [...new Set(value)].sort();
}

/** Validates a Homebridge block and resolves the current defaults. */
export function parseConfig(value: unknown): EufyConfig {
  if (!isRecord(value)) {
    throw new TypeError('configuration must be an object');
  }
  if (value.platform !== PLATFORM_NAME) {
    throw new TypeError(`platform must be ${PLATFORM_NAME}`);
  }
  if (value.capabilities !== undefined) {
    throw new TypeError('capabilities cannot be supplied by configuration');
  }

  const country = optionalString(value, 'country') ?? DEFAULT_COUNTRY;
  if (!/^[a-z]{2}$/i.test(country)) {
    throw new TypeError('country must be a two-letter country code');
  }
  const trustedDeviceName = optionalString(value, 'trustedDeviceName') ?? DEFAULT_TRUSTED_DEVICE_NAME;
  if (trustedDeviceName.length === 0) {
    throw new TypeError('trustedDeviceName must not be empty');
  }
  const pollingIntervalMinutes = value.pollingIntervalMinutes ?? DEFAULT_POLLING_INTERVAL_MINUTES;
  if (!Number.isInteger(pollingIntervalMinutes) || (pollingIntervalMinutes as number) < 0) {
    throw new TypeError('pollingIntervalMinutes must be a non-negative integer');
  }
  const maxConcurrentMediaSessions = value.maxConcurrentMediaSessions ?? DEFAULT_MAX_CONCURRENT_MEDIA_SESSIONS;
  if (!Number.isInteger(maxConcurrentMediaSessions) || (maxConcurrentMediaSessions as number) < 0) {
    throw new TypeError('maxConcurrentMediaSessions must be a non-negative integer');
  }
  const warmUpEvents = parseWarmUpEvents(value.warmUpEvents);
  const configuredFfmpegPath = optionalString(value, 'ffmpegPath');
  if (configuredFfmpegPath === '') {
    throw new TypeError('ffmpegPath must not be empty');
  }

  return {
    platform: PLATFORM_NAME,
    username: optionalString(value, 'username'),
    password: optionalString(value, 'password'),
    country: country.toUpperCase(),
    trustedDeviceName,
    pollingIntervalMinutes: pollingIntervalMinutes as number,
    maxConcurrentMediaSessions: maxConcurrentMediaSessions as number,
    warmUpEvents,
    ffmpegPath: configuredFfmpegPath ?? bundledFfmpegPath,
    smallVideoPackets: value.smallVideoPackets === true,
    liveVideoPassthrough: value.liveVideoPassthrough === true,
    hardwareVideoEncoder: value.hardwareVideoEncoder !== false,
    hdLiveVideo: value.hdLiveVideo === true,
    smoothLiveVideo: value.smoothLiveVideo === true,
    ignoreHomeBitRate: value.ignoreHomeBitRate === true,
    entityPreferences: parseEntityPreferences(value.entityPreferences),
    discardedV4Settings: parseDiscardedV4Settings(value.discardedV4Settings),
    discardedV4Acknowledged: value.discardedV4Acknowledged === true,
  };
}

/**
 * Whether a resolved FFmpeg path names the binary bundled with the plugin or one an administrator chose.
 *
 * The two are different builds with different encoder sets on the same host, so an adaptation failure cannot be
 * attributed without knowing which one ran. It is decided by comparing the resolved value with the bundled
 * one rather than by remembering which branch produced it, because a configuration this plugin serialized
 * carries the resolved path back as an explicit setting and would otherwise report the bundled binary as a
 * chosen one.
 */
export function ffmpegPathSource(path: string): 'bundled' | 'configured' {
  return path === bundledFfmpegPath ? 'bundled' : 'configured';
}

/**
 * The chosen warm-up events, refusing anything unrecognised rather than dropping it.
 *
 * Silently ignoring an unknown entry would leave a user who mistyped one believing a camera is warmed when it
 * is not. Duplicates collapse and the declared order is restored, so the stored list is comparable however the
 * interface happened to build it.
 */
function parseWarmUpEvents(value: unknown): string[] {
  if (value === undefined) {
    return [...DEFAULT_WARM_UP_EVENTS];
  }
  if (!Array.isArray(value)) {
    throw new TypeError('warmUpEvents must be an array');
  }
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0) {
      throw new TypeError('warmUpEvents entries must be non-empty strings');
    }
  }
  return [...new Set(value as string[])].sort();
}

export function serializeConfig(config: EufyConfig): Record<string, unknown> {
  return {
    platform: PLATFORM_NAME,
    username: config.username,
    password: config.password,
    country: config.country,
    trustedDeviceName: config.trustedDeviceName,
    pollingIntervalMinutes: config.pollingIntervalMinutes,
    maxConcurrentMediaSessions: config.maxConcurrentMediaSessions,
    warmUpEvents: [...config.warmUpEvents],
    ffmpegPath: config.ffmpegPath,
    ...(config.smallVideoPackets ? { smallVideoPackets: true } : {}),
    ...(config.liveVideoPassthrough ? { liveVideoPassthrough: true } : {}),
    ...(config.hardwareVideoEncoder ? {} : { hardwareVideoEncoder: false }),
    ...(config.hdLiveVideo ? { hdLiveVideo: true } : {}),
    ...(config.smoothLiveVideo ? { smoothLiveVideo: true } : {}),
    ...(config.ignoreHomeBitRate ? { ignoreHomeBitRate: true } : {}),
    entityPreferences: Object.fromEntries(
      Object.entries(config.entityPreferences).map(([serial, preference]) => [serial, { ...preference }]),
    ),
    ...(config.discardedV4Settings.length > 0 ? { discardedV4Settings: [...config.discardedV4Settings] } : {}),
    ...(config.discardedV4Acknowledged ? { discardedV4Acknowledged: true } : {}),
  };
}

/**
 * The live video settings one camera is coded with: its own value of each camera setting, else the general one,
 * and the general host and network settings.
 */
export function resolveLiveVideoSettings(config: EufyConfig, serial: string): LiveVideoSettings {
  const preference = config.entityPreferences[serial];
  return {
    smallVideoPackets: config.smallVideoPackets,
    hardwareVideoEncoder: config.hardwareVideoEncoder,
    liveVideoPassthrough: preference?.liveVideoPassthrough ?? config.liveVideoPassthrough,
    ignoreHomeBitRate: preference?.ignoreHomeBitRate ?? config.ignoreHomeBitRate,
  };
}
