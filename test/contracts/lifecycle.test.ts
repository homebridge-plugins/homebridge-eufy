import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Accessory, Characteristic, HAPStatus, HapStatusError, Service, uuid } from '@homebridge/hap-nodejs';
import { describe, expect, it, vi } from 'vitest';
import type { PersistedSession } from '@mega-yfue/eufy-sdk';

import { AccountOwnership } from '../../src/account/ownership.js';
import { parseConfig } from '../../src/configuration.js';
import { AccountSessionPersistence } from '../../src/account/persistence.js';
import type { SdkClient } from '../../src/runtime/sdk-client.js';
import { FfmpegLiveMedia } from '../../src/media/live-stream.js';
import { createEufyPlatform, type PlatformLifecycleEvent } from '../../src/platform.js';
import { RuntimeTracker } from '../../src/runtime/tracker.js';

/** Hardware encoder qualification spawns FFmpeg, so the platform is observed asking for it instead. */
const qualify = vi.spyOn(FfmpegLiveMedia.prototype, 'qualify').mockResolvedValue({});

describe('platform lifecycle', () => {
  function session(): PersistedSession {
    return {
      userId: 'synthetic-user',
      authToken: 'synthetic-token',
      region: 'US',
      openudid: 'synthetic-openudid',
      shareKey: '00112233445566778899aabbccddeeff',
      keyIdent: 'synthetic-key',
      tokenExpiresAt: 0,
      savedAt: 1,
    } as PersistedSession;
  }

  /**
   * Holds until a launched and shut down platform has made its last storage writes, which the host's shutdown
   * event does not await: the FFmpeg identity record and the `stopped` log record.
   */
  async function storageSettled(directory: string): Promise<void> {
    const root = join(directory, 'homebridge-eufy');
    await vi.waitFor(
      async () => {
        await expect(readFile(join(root, 'diagnostics', 'host.json'), 'utf8')).resolves.toContain('"ffmpeg":');
        await expect(readFile(join(root, 'logs', 'homebridge-eufy.jsonl'), 'utf8')).resolves.toContain(
          '"event":"stopped"',
        );
      },
      { timeout: 10_000 },
    );
  }

  it('passes validated V5 configuration to its SDK client factory', () => {
    const client: SdkClient = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
    };
    const clientFactory = vi.fn(() => client);
    const Platform = createEufyPlatform(clientFactory);

    new Platform(
      { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
      {
        platform: 'HomebridgeEufy',
        country: 'ca',
        entityPreferences: { 'synthetic-absent-entity': { represented: false } },
      },
      { on: vi.fn() },
    );

    expect(clientFactory).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        country: 'CA',
        entityPreferences: { 'synthetic-absent-entity': { represented: false } },
      }),
    );
  });

  it('warns once per startup while discarded V4 settings await acknowledgement', () => {
    const warn = vi.fn();
    const Platform = createEufyPlatform(() => ({ start: vi.fn(), stop: vi.fn() }));

    new Platform(
      { error: vi.fn(), info: vi.fn(), warn },
      {
        platform: 'HomebridgeEufy',
        discardedV4Settings: ['cameras', 'ignoreDevices'],
      },
      { on: vi.fn() },
    );

    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]![0]).toContain(
      '[discarded-v4-settings-unacknowledged] Some legacy settings were discarded.',
    );

    const acknowledgedWarn = vi.fn();
    new Platform(
      { error: vi.fn(), info: vi.fn(), warn: acknowledgedWarn },
      {
        platform: 'HomebridgeEufy',
        discardedV4Settings: ['cameras'],
        discardedV4Acknowledged: true,
      },
      { on: vi.fn() },
    );
    expect(acknowledgedWarn).not.toHaveBeenCalled();
  });

  it('reads a removed Live snapshot mode as Refresh and says so once', () => {
    const warn = vi.fn();
    const clientFactory = vi.fn(() => ({ start: vi.fn(), stop: vi.fn() }));
    const Platform = createEufyPlatform(clientFactory);

    new Platform(
      { error: vi.fn(), info: vi.fn(), warn },
      {
        platform: 'HomebridgeEufy',
        entityPreferences: {
          'synthetic-camera': { snapshotMode: 'Live' },
          'synthetic-other': { snapshotMode: 'Live' },
        },
      },
      { on: vi.fn() },
    );

    expect(clientFactory).toHaveBeenCalledWith(
      expect.objectContaining({
        entityPreferences: {
          'synthetic-camera': { snapshotMode: 'Refresh' },
          'synthetic-other': { snapshotMode: 'Refresh' },
        },
      }),
    );
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]![0]).toContain('[live-snapshot-mode-removed] The Live snapshot mode was removed');
  });

  it('names an ignored preference in the log without its device', () => {
    const warn = vi.fn();
    const Platform = createEufyPlatform(() => ({ start: vi.fn(), stop: vi.fn() }));

    new Platform(
      { error: vi.fn(), info: vi.fn(), warn },
      { platform: 'HomebridgeEufy', entityPreferences: { 'synthetic-camera': { colour: 'red' } } },
      { on: vi.fn() },
    );

    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('entityPreferences.colour'));
    expect(warn.mock.calls[0]![0]).not.toContain('synthetic-camera');
  });

  /** A setting that cannot be read leaves the runtime off and the cached accessories kept, answering No Response. */
  it('keeps cached accessories unresponsive when a setting stops the start', async () => {
    const error = vi.fn();
    const clientFactory = vi.fn(() => ({ start: vi.fn(), stop: vi.fn() }));
    const listeners: Partial<Record<PlatformLifecycleEvent, () => void>> = {};
    const Platform = createEufyPlatform(clientFactory);
    const platform = new Platform(
      { error, info: vi.fn(), warn: vi.fn() },
      { platform: 'HomebridgeEufy', country: 'USA' },
      {
        hap: { HAPStatus, HapStatusError, Service } as never,
        on(event, listener): void {
          listeners[event] = listener;
        },
      },
    );
    const accessory = new Accessory('Synthetic', uuid.generate('synthetic'));
    const on = accessory.addService(Service.Switch).getCharacteristic(Characteristic.On);
    on.updateValue(true);

    platform.configureAccessory(accessory as never);
    listeners.didFinishLaunching?.();

    await expect(on.handleGetRequest()).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    await expect(on.handleSetRequest(false)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('country must be a two-letter'));
    expect(clientFactory).not.toHaveBeenCalled();
  });

  /**
   * Hardware encoders are qualified for this host once Homebridge has launched, without waiting on the answer,
   * and the log names what qualified. Turned off, nothing is qualified and libx264 codes every session.
   */
  it('qualifies hardware encoders for this host after launch, unless hardware encoding is off', async () => {
    const launch = (config: Record<string, unknown>) => {
      const listeners: Partial<Record<PlatformLifecycleEvent, () => void>> = {};
      const info = vi.fn();
      const Platform = createEufyPlatform(() => ({ start: vi.fn().mockResolvedValue(undefined), stop: vi.fn() }));
      new Platform(
        { error: vi.fn(), info, warn: vi.fn() },
        { platform: 'HomebridgeEufy', ...config },
        {
          on(event, listener): void {
            listeners[event] = listener;
          },
        },
      );
      expect(qualify, 'nothing is qualified before Homebridge has launched').not.toHaveBeenCalled();
      listeners.didFinishLaunching?.();
      return info;
    };
    qualify.mockClear();
    qualify.mockResolvedValueOnce({ h264_amf: { 'main@3.1': 'qualified' } });

    const info = launch({});
    expect(qualify).toHaveBeenCalledExactlyOnceWith({
      platform: process.platform,
      arch: process.arch,
      configured: false,
    });
    await vi.waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        '[live-video-encoders] Live video encoders, in order of use: h264_amf, libx264.',
      ),
    );

    qualify.mockClear();
    launch({ hardwareVideoEncoder: false });
    expect(qualify).not.toHaveBeenCalled();
  });

  it('starts its SDK client after Homebridge finishes launching', async () => {
    const client: SdkClient = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
    };
    const listeners: Partial<Record<PlatformLifecycleEvent, () => void>> = {};
    const Platform = createEufyPlatform(() => client);

    new Platform(
      { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
      { platform: 'HomebridgeEufy' },
      {
        on(event, listener): void {
          listeners[event] = listener;
        },
      },
    );
    listeners.didFinishLaunching?.();
    listeners.didFinishLaunching?.();

    await vi.waitFor(() => expect(client.start).toHaveBeenCalledOnce());
  });

  it('publishes fresh runtime evidence until the SDK client stops', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'eufy-platform-runtime-'));
    const persistence = new AccountSessionPersistence(join(directory, 'homebridge-eufy', 'accounts'));
    const staging = await persistence.stage('guest@example.invalid');
    staging.configuration.save(
      parseConfig({ platform: 'HomebridgeEufy', username: 'guest@example.invalid', password: 'synthetic-password' }),
    );
    staging.session.save(session());
    await staging.commit();
    const client: SdkClient = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
    };
    const listeners: Partial<Record<PlatformLifecycleEvent, () => void>> = {};
    const Platform = createEufyPlatform(() => client);

    try {
      new Platform(
        { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
        { platform: 'HomebridgeEufy', username: 'guest@example.invalid' },
        {
          on(event, listener): void {
            listeners[event] = listener;
          },
          user: { storagePath: () => directory },
        },
      );
      const tracker = new RuntimeTracker(join(directory, 'homebridge-eufy', 'tracker.json'));

      listeners.didFinishLaunching?.();
      await vi.waitFor(async () => await expect(tracker.fresh()).resolves.toMatchObject({ state: 'starting' }));
      await vi.waitFor(() => expect(client.start).toHaveBeenCalledOnce());
      const ownership = new AccountOwnership(join(directory, 'homebridge-eufy', 'ownership'));
      await expect(ownership.acquire('guest@example.invalid', 'temporary-authentication')).resolves.toMatchObject({
        state: 'owner-conflict',
        owner: { kind: 'runtime' },
      });
      listeners.shutdown?.();
      await vi.waitFor(() => expect(client.stop).toHaveBeenCalledOnce());
      await vi.waitFor(async () => await expect(tracker.fresh()).resolves.toBeNull());
      const acquired = await ownership.acquire('guest@example.invalid', 'temporary-authentication');
      expect(acquired.state).toBe('owner');
      if (acquired.state === 'owner') {
        await acquired.lease.release();
      }
      await storageSettled(directory);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it('acquires the atomically published replacement account only after a normal restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'eufy-platform-replacement-'));
    const root = join(directory, 'homebridge-eufy');
    const persistence = new AccountSessionPersistence(join(root, 'accounts'));
    const replacementConfig = parseConfig({
      platform: 'HomebridgeEufy',
      username: 'replacement@example.invalid',
      password: 'synthetic-password',
      country: 'CA',
      trustedDeviceName: 'Replacement Homebridge',
      entityPreferences: { 'absent-device': { represented: false } },
    });
    const staging = await persistence.stage('replacement@example.invalid');
    staging.configuration.save(replacementConfig);
    staging.session.save(session());
    staging.snapshot.save({ version: 1, complete: true, devices: [] });
    await staging.commit();
    const client: SdkClient = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
    };
    const clientFactory = vi.fn(() => client);
    const listeners: Partial<Record<PlatformLifecycleEvent, () => void>> = {};
    const Platform = createEufyPlatform(clientFactory);

    try {
      new Platform(
        { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
        { platform: 'HomebridgeEufy', username: 'old@example.invalid', password: 'old-password' },
        {
          on(event, listener): void {
            listeners[event] = listener;
          },
          user: { storagePath: () => directory },
        },
      );
      expect(clientFactory).not.toHaveBeenCalled();

      listeners.didFinishLaunching?.();

      await vi.waitFor(() =>
        expect(clientFactory).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            username: replacementConfig.username,
            password: replacementConfig.password,
            country: replacementConfig.country,
            trustedDeviceName: replacementConfig.trustedDeviceName,
          }),
          expect.objectContaining({ account: 'replacement@example.invalid' }),
          expect.objectContaining({
            error: expect.any(Function),
            info: expect.any(Function),
            warn: expect.any(Function),
          }),
        ),
      );
      await vi.waitFor(() => expect(client.start).toHaveBeenCalledOnce());
      const ownership = new AccountOwnership(join(root, 'ownership'));
      await expect(ownership.acquire('replacement@example.invalid', 'temporary-authentication')).resolves.toMatchObject(
        {
          state: 'owner-conflict',
          owner: { kind: 'runtime' },
        },
      );
      const oldAccount = await ownership.acquire('old@example.invalid', 'temporary-authentication');
      expect(oldAccount.state).toBe('owner');
      if (oldAccount.state === 'owner') {
        await oldAccount.lease.release();
      }
      listeners.shutdown?.();
      await vi.waitFor(() => expect(client.stop).toHaveBeenCalledOnce());
      let acquiredAfterShutdown: Awaited<ReturnType<AccountOwnership['acquire']>> | undefined;
      await vi.waitFor(async () => {
        const result = await ownership.acquire('replacement@example.invalid', 'temporary-authentication');
        if (result.state !== 'owner') {
          throw new Error('runtime ownership has not been released');
        }
        acquiredAfterShutdown = result;
      });
      if (acquiredAfterShutdown?.state === 'owner') {
        await acquiredAfterShutdown.lease.release();
      }
      await storageSettled(directory);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it('contains and reports SDK client startup failures', async () => {
    const client: SdkClient = {
      start: vi.fn().mockRejectedValue(new Error('synthetic startup failure')),
      stop: vi.fn().mockResolvedValue(undefined),
    };
    const listeners: Partial<Record<PlatformLifecycleEvent, () => void>> = {};
    const error = vi.fn();
    const Platform = createEufyPlatform(() => client);

    new Platform(
      { error, info: vi.fn(), warn: vi.fn() },
      { platform: 'HomebridgeEufy' },
      {
        on(event, listener): void {
          listeners[event] = listener;
        },
      },
    );
    listeners.didFinishLaunching?.();

    await vi.waitFor(() => expect(error).toHaveBeenCalledOnce());
    expect(error.mock.calls[0]![0]).toContain('[runtime-failed] The Eufy runtime failed.');
    expect(error.mock.calls[0]![0]).not.toContain('synthetic startup failure');
  });

  it('bounds shutdown when the SDK client does not stop', async () => {
    vi.useFakeTimers();
    const client: SdkClient = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockReturnValue(new Promise<void>(() => {})),
    };
    const listeners: Partial<Record<PlatformLifecycleEvent, () => void>> = {};
    const warn = vi.fn();
    const Platform = createEufyPlatform(() => client, 1_000);

    new Platform(
      { error: vi.fn(), info: vi.fn(), warn },
      { platform: 'HomebridgeEufy' },
      {
        on(event, listener): void {
          listeners[event] = listener;
        },
      },
    );
    listeners.shutdown?.();
    listeners.shutdown?.();

    expect(client.stop).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(999);
    expect(warn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]![0]).toContain(
      '[shutdown-timeout] The Eufy runtime exceeded its shutdown deadline; Homebridge shutdown will continue. (1000 ms)',
    );
    vi.useRealTimers();
  });

  it('disconnects an in-progress startup without waiting for its deadline', async () => {
    vi.useFakeTimers();
    let finishStartup: (() => void) | undefined;
    const client: SdkClient = {
      start: vi.fn().mockReturnValue(
        new Promise<void>((resolve) => {
          finishStartup = resolve;
        }),
      ),
      stop: vi.fn().mockResolvedValue(undefined),
    };
    const listeners: Partial<Record<PlatformLifecycleEvent, () => void>> = {};
    const Platform = createEufyPlatform(() => client, 1_000);

    new Platform(
      { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
      { platform: 'HomebridgeEufy' },
      {
        on(event, listener): void {
          listeners[event] = listener;
        },
      },
    );
    listeners.didFinishLaunching?.();
    listeners.shutdown?.();

    expect(client.stop).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    finishStartup?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(client.stop).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it.each(['SIGHUP', 'SIGINT', 'SIGTERM'] as const)(
    'routes %s and Homebridge shutdown through one runtime cleanup',
    async (signal) => {
      const client: SdkClient = {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
      };
      const lifecycleListeners: Partial<Record<PlatformLifecycleEvent, () => void>> = {};
      const signalListeners = new Map<string, () => void>();
      const signalTarget = {
        on: vi.fn((event: string, listener: () => void) => signalListeners.set(event, listener)),
        off: vi.fn((event: string, listener: () => void) => {
          if (signalListeners.get(event) === listener) {
            signalListeners.delete(event);
          }
        }),
      };
      const Platform = createEufyPlatform(() => client, 10_000, signalTarget);

      new Platform(
        { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
        { platform: 'HomebridgeEufy' },
        {
          on(event, listener): void {
            lifecycleListeners[event] = listener;
          },
        },
      );

      lifecycleListeners.didFinishLaunching?.();
      await vi.waitFor(() => expect(client.start).toHaveBeenCalledOnce());
      signalListeners.get(signal)?.();
      lifecycleListeners.shutdown?.();
      await vi.waitFor(() => expect(client.stop).toHaveBeenCalledOnce());
      expect(signalListeners.size).toBe(0);
      expect(signalTarget.off).toHaveBeenCalledTimes(3);
    },
  );
});
