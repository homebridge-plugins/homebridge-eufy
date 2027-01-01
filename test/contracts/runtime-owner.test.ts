import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ArmingMode,
  DeviceChannelUnresolvedError,
  MegaApiError,
  SessionExpiredError,
  type AvailabilityObservation,
  type Device,
  type DeviceManifest,
  type EufyMega,
  type PersistedSession,
} from '@mega-yfue/eufy-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AccountOwnership } from '../../src/account/ownership.js';
import { AccountSessionPersistence } from '../../src/account/persistence.js';
import { parseConfig } from '../../src/configuration.js';
import type { CompleteDeviceSnapshot } from '../../src/device/snapshot.js';
import { createSdkLogger } from '../../src/diagnostics.js';
import { FfmpegLiveMedia } from '../../src/media/live-stream.js';
import { createEufyPlatform, type PlatformLifecycleEvent } from '../../src/platform.js';
import { isChildBridgeTitle, RuntimeOwner } from '../../src/runtime/owner.js';
import { PersistedSdkClient, type SdkClient, type SdkStartResult } from '../../src/runtime/sdk-client.js';
import { RuntimeTracker } from '../../src/runtime/tracker.js';

/** Hardware encoder qualification spawns FFmpeg, which no platform here is meant to run. */
vi.spyOn(FfmpegLiveMedia.prototype, 'qualify').mockResolvedValue({});

const roots: string[] = [];

function manifest(serial: string): DeviceManifest {
  return {
    sn: serial,
    name: 'Synthetic device',
    modelName: 'Synthetic model',
    codec: 'unknown',
    source: 'security',
    bound: true,
    capabilities: [],
    details: [],
  };
}

function snapshot(serial: string): CompleteDeviceSnapshot {
  return { version: 1, complete: true, devices: [manifest(serial)] };
}

function sdkDevice(serial: string): Device {
  return { describe: () => manifest(serial) } as unknown as Device;
}

function realtimeReady() {
  return {
    state: 'ready',
    push: { required: 1, ready: 1, failed: 0, pending: 0 },
    mqtt: { required: 0, ready: 0, failed: 0, pending: 0 },
    wiredP2p: { required: 1, ready: 1, failed: 0, pending: 0 },
  };
}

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

async function activeRuntime(withSession = true): Promise<{
  directory: string;
  persistence: AccountSessionPersistence;
}> {
  const directory = await mkdtemp(join(tmpdir(), 'eufy-runtime-owner-'));
  roots.push(directory);
  const persistence = new AccountSessionPersistence(join(directory, 'homebridge-eufy', 'accounts'));
  const staging = await persistence.stage('runtime@example.invalid');
  staging.configuration.save(
    parseConfig({
      platform: 'HomebridgeEufy',
      username: 'runtime@example.invalid',
      password: 'persisted-password',
    }),
  );
  if (withSession) {
    staging.session.save(session());
  }
  staging.snapshot.save(snapshot('synthetic-old'));
  await staging.commit();
  return { directory, persistence };
}

function lifecycle() {
  const listeners: Partial<Record<PlatformLifecycleEvent, () => void>> = {};
  return {
    listeners,
    api(directory: string) {
      return {
        on(event: PlatformLifecycleEvent, listener: () => void): void {
          listeners[event] = listener;
        },
        user: { storagePath: () => directory },
      };
    },
  };
}

async function releaseLease(onReleased?: () => void): Promise<{ state: 'stopped' }> {
  onReleased?.();
  return { state: 'stopped' };
}

afterEach(async () => {
  // A platform under test can still be flushing its log when the test ends, so rmdir may race one last write.
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true, maxRetries: 3 })));
});

describe('persisted runtime owner', () => {
  it('routes SDK debug diagnostics through a redacted Homebridge logger', () => {
    const debug = vi.fn();
    const error = vi.fn();
    const logger = createSdkLogger({ debug, info: vi.fn(), warn: vi.fn(), error })!;

    logger.debug(
      '[mega] connection error for device T8000P0000000000 at 192.0.2.1 belonging to account@example.invalid',
      Object.assign(new Error('must-not-appear'), { name: 'SensitiveDeviceName' }),
      { token: 'must-not-appear' },
    );
    logger.error('synthetic upstream error', 'must-not-appear');

    expect(debug).toHaveBeenCalledTimes(2);
    expect(debug.mock.calls[0]?.[0]).toContain('"subsystem":"mega"');
    expect(debug.mock.calls[0]?.[0]).toContain('"errorType":"Error"');
    expect(debug.mock.calls[0]?.[0]).toContain('"type":"object"');
    expect(debug.mock.calls[0]?.[0]).not.toContain('T8000');
    expect(debug.mock.calls[0]?.[0]).not.toContain('192.0.2.1');
    expect(debug.mock.calls[0]?.[0]).not.toContain('account@example.invalid');
    expect(debug.mock.calls[0]?.[0]).not.toContain('must-not-appear');
    expect(debug.mock.calls[0]?.[0]).not.toContain('SensitiveDeviceName');
    expect(debug.mock.calls[1]?.[0]).toContain('"level":"error"');
    expect(error).not.toHaveBeenCalled();
  });
  it('names a channel-unresolved refusal in an SDK debug diagnostic', () => {
    const debug = vi.fn();
    const logger = createSdkLogger({ debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() })!;

    logger.debug('[mega] connection error', new DeviceChannelUnresolvedError('T8000P0000000000', 'T8010P0000000000'));

    expect(debug.mock.calls[0]?.[0]).toContain('"errorType":"DeviceChannelUnresolvedError"');
    expect(debug.mock.calls[0]?.[0]).not.toContain('T80');
  });
  it('starts the SDK with the stored sign-in and every other setting from config.json', async () => {
    const stored = parseConfig({
      platform: 'HomebridgeEufy',
      username: 'runtime@example.invalid',
      password: 'stored-password',
      country: 'DE',
      ffmpegPath: '/synthetic/removed-package/ffmpeg',
      warmUpEvents: ['doorbellPress'],
    });
    const configured = parseConfig({
      platform: 'HomebridgeEufy',
      username: 'runtime@example.invalid',
      ffmpegPath: '/synthetic/current-package/ffmpeg',
      warmUpEvents: ['doorbellPress', 'personDetected'],
    });
    const clientFactory = vi.fn((): SdkClient => ({
      start: vi.fn(async () => ({ state: 'authentication-required' as const })),
      stop: vi.fn(async () => undefined),
      deviceAvailability: vi.fn(() => undefined),
    }));
    const runtime = new RuntimeOwner({ error: vi.fn(), warn: vi.fn() }, configured, clientFactory, {
      storageRoot: '/synthetic-runtime',
      ownership: {
        acquire: vi.fn(async () => ({
          state: 'owner' as const,
          lease: { release: vi.fn(async () => ({ state: 'stopped' as const })) },
          recovered: false,
        })),
      },
      persistence: {
        active: vi.fn(async () => ({
          account: 'runtime@example.invalid',
          generation: 'synthetic-generation',
          configuration: { load: () => stored },
          session: { load: () => session(), save: vi.fn(), clear: vi.fn() },
          push: { load: () => null, save: vi.fn(), clear: vi.fn() },
          snapshot: { load: () => null, save: vi.fn() },
        })),
      },
      statusPublisher: { start: vi.fn(() => true), update: vi.fn(() => true), stop: vi.fn() },
    });

    await runtime.start();
    await runtime.stop();

    expect(clientFactory.mock.calls.at(-1)?.[0]).toMatchObject({
      password: 'stored-password',
      country: 'DE',
      ffmpegPath: '/synthetic/current-package/ffmpeg',
      warmUpEvents: ['doorbellPress', 'personDetected'],
    });
  });
  it('owns startup, complete publication, and shutdown through one direct interface', async () => {
    const calls: string[] = [];
    const config = parseConfig({
      platform: 'HomebridgeEufy',
      username: 'runtime@example.invalid',
      password: 'persisted-password',
    });
    const current = snapshot('synthetic-current');
    const release = vi.fn(async (onReleased?: () => void) => {
      calls.push('release');
      onReleased?.();
      return { state: 'stopped' as const };
    });
    const availability: AvailabilityObservation = {
      entity: { kind: 'device', sn: 'synthetic-current' },
      availability: 'unavailable',
      source: { transport: 'smqtt', signal: 'state-info' },
      scope: 'device',
      receivedAt: 1,
    };
    const client: SdkClient = {
      start: vi.fn(async () => {
        calls.push('client:start');
        return {
          state: 'ready' as const,
          registry: new Map([['synthetic-current', sdkDevice('synthetic-current')]]),
          snapshot: current,
        };
      }),
      stop: vi.fn(async () => {
        calls.push('client:stop');
      }),
      deviceAvailability: vi.fn(() => availability),
    };
    const runtime = new RuntimeOwner({ error: vi.fn(), warn: vi.fn() }, config, () => client, {
      storageRoot: '/synthetic-runtime',
      ownership: {
        acquire: vi.fn(async () => {
          calls.push('acquire');
          return { state: 'owner' as const, lease: { release }, recovered: false };
        }),
      },
      persistence: {
        active: vi.fn(async () => ({
          account: 'runtime@example.invalid',
          generation: 'synthetic-generation',
          configuration: { load: () => config },
          session: { load: () => session(), save: vi.fn(), clear: vi.fn() },
          push: { load: () => null, save: vi.fn(), clear: vi.fn() },
          snapshot: {
            load: () => null,
            save: vi.fn(() => calls.push('snapshot:save')),
          },
        })),
      },
      statusPublisher: {
        start: vi.fn(() => {
          calls.push('status:starting');
          return true;
        }),
        update: vi.fn((state) => {
          calls.push(`status:${state}`);
          return true;
        }),
        stop: vi.fn(() => calls.push('status:stopped')),
      },
    });

    await Promise.all([runtime.start(), runtime.start()]);
    expect(runtime.currentAvailability('synthetic-current')).toBe(availability);
    await Promise.all([runtime.stop(), runtime.stop()]);
    expect(runtime.currentAvailability('synthetic-current')).toBeUndefined();

    expect(client.start).toHaveBeenCalledOnce();
    expect(client.stop).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(calls).toEqual([
      'acquire',
      'status:starting',
      'client:start',
      'snapshot:save',
      'status:ready',
      'status:stopping',
      'client:stop',
      'release',
      'status:stopped',
    ]);
  });

  it('publishes versioned complete registry views separately from runtime availability', async () => {
    const config = parseConfig({
      platform: 'HomebridgeEufy',
      username: 'runtime@example.invalid',
      password: 'persisted-password',
    });
    const first = snapshot('synthetic-first');
    const second = snapshot('synthetic-second');
    let reportInventory: ((result: SdkStartResult) => void) | undefined;
    let reportEvent: ((event: { eventName: 'contactState'; deviceSn: string; open: boolean }) => void) | undefined;
    const client: SdkClient = {
      onEvent(listener): void {
        reportEvent = listener;
      },
      onInventory(listener): void {
        reportInventory = listener;
      },
      start: vi.fn(async () => ({
        state: 'ready' as const,
        registry: new Map([['synthetic-first', sdkDevice('synthetic-first')]]),
        snapshot: first,
      })),
      stop: vi.fn(async () => undefined),
    };
    const warn = vi.fn();
    const updateStatus = vi.fn(() => true);
    const runtime = new RuntimeOwner({ error: vi.fn(), warn }, config, () => client, {
      storageRoot: '/synthetic-runtime',
      ownership: {
        acquire: vi.fn(async () => ({
          state: 'owner' as const,
          lease: { release: vi.fn(releaseLease) },
          recovered: false,
        })),
      },
      persistence: {
        active: vi.fn(async () => ({
          account: 'runtime@example.invalid',
          generation: 'synthetic-generation',
          configuration: { load: () => config },
          session: { load: () => session(), save: vi.fn(), clear: vi.fn() },
          push: { load: () => null, save: vi.fn(), clear: vi.fn() },
          snapshot: { load: () => null, save: vi.fn() },
        })),
      },
      statusPublisher: { start: () => true, update: updateStatus, stop: vi.fn() },
    });
    const states: string[] = [];
    const views: Array<{ version: number; serials: string[]; state: string }> = [];
    const events: string[] = [];
    const unsubscribeState = runtime.subscribeState((state) => states.push(state));
    const unsubscribeEvents = runtime.subscribeEvents((event) => events.push(`${event.eventName}:${event.deviceSn}`));
    runtime.subscribeRegistry(() => {
      throw new Error('synthetic subscriber failure');
    });
    const unsubscribeRegistry = runtime.subscribeRegistry((view) => {
      views.push({ version: view.version, serials: [...view.registry.keys()], state: runtime.currentState() });
      expect(runtime.currentRegistry()).toBe(view);
    });

    expect(runtime.currentState()).toBe('stopped');
    expect(runtime.currentRegistry()).toBeUndefined();
    await runtime.start();

    expect(runtime.currentState()).toBe('ready');
    expect(runtime.currentRegistry()).toMatchObject({
      version: 1,
      generation: 'synthetic-generation',
      snapshot: first,
    });
    expect(states).toEqual(['acquiring-ownership', 'starting', 'ready']);
    expect(views).toEqual([{ version: 1, serials: ['synthetic-first'], state: 'starting' }]);
    expect(warn).toHaveBeenCalledWith(
      '[registry-subscriber-failed] A device registry consumer failed; review Homebridge Eufy health in the dashboard.',
    );

    reportEvent?.({ eventName: 'contactState', deviceSn: 'synthetic-first', open: true });
    expect(events).toEqual(['contactState:synthetic-first']);

    reportInventory?.({
      state: 'degraded',
      complete: true,
      registry: new Map([['synthetic-second', sdkDevice('synthetic-second')]]),
      snapshot: second,
    });
    await vi.waitFor(() => expect(runtime.currentRegistry()?.version).toBe(2));
    expect(views.at(-1)).toEqual({ version: 2, serials: ['synthetic-second'], state: 'ready' });
    expect(runtime.currentState()).toBe('degraded');
    expect(updateStatus).toHaveBeenLastCalledWith('degraded', {
      generation: 'synthetic-generation',
      complete: true,
      snapshot: second,
      status: 'transport-degraded',
    });

    reportInventory?.({ state: 'authentication-required' });
    await vi.waitFor(() => expect(runtime.currentState()).toBe('authentication-required'));
    expect(runtime.currentRegistry()).toMatchObject({ version: 2, snapshot: second });

    unsubscribeRegistry();
    unsubscribeEvents();
    unsubscribeState();
    await runtime.stop();
    expect(runtime.currentState()).toBe('stopped');
    expect(runtime.currentRegistry()).toMatchObject({ version: 2, snapshot: second });
  });

  it('acquires once and publishes a complete snapshot before becoming ready', async () => {
    const { directory, persistence } = await activeRuntime();
    const active = await persistence.active();
    const nextSnapshot = snapshot('synthetic-current');
    const client: SdkClient = {
      start: vi.fn(async () => ({
        state: 'ready' as const,
        registry: new Map([['synthetic-current', sdkDevice('synthetic-current')]]),
        snapshot: nextSnapshot,
      })),
      stop: vi.fn(async () => undefined),
    };
    const factory = vi.fn(() => client);
    const acquire = vi.spyOn(AccountOwnership.prototype, 'acquire');
    const events = lifecycle();
    const Platform = createEufyPlatform(factory);

    new Platform(
      { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
      { platform: 'HomebridgeEufy' },
      events.api(directory),
    );
    events.listeners.didFinishLaunching?.();
    events.listeners.didFinishLaunching?.();

    const tracker = new RuntimeTracker(join(directory, 'homebridge-eufy', 'tracker.json'));
    await vi.waitFor(
      async () =>
        await expect(tracker.read()).resolves.toMatchObject({
          state: 'ready',
          generation: active?.generation,
          complete: true,
          snapshot: nextSnapshot,
        }),
    );
    expect(factory).toHaveBeenCalledOnce();
    expect(acquire).toHaveBeenCalledOnce();
    expect(factory).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ account: 'runtime@example.invalid', generation: active?.generation }),
      expect.objectContaining({ error: expect.any(Function), info: expect.any(Function), warn: expect.any(Function) }),
    );
    expect(client.start).toHaveBeenCalledOnce();
    expect((await persistence.active())?.snapshot.load()).toEqual(nextSnapshot);
    acquire.mockRestore();
  });

  it('enters authentication-required without constructing a client when the active session is missing', async () => {
    const { directory } = await activeRuntime(false);
    const events = lifecycle();
    const factory = vi.fn();
    const Platform = createEufyPlatform(factory);

    new Platform(
      { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
      { platform: 'HomebridgeEufy' },
      events.api(directory),
    );
    events.listeners.didFinishLaunching?.();

    const tracker = new RuntimeTracker(join(directory, 'homebridge-eufy', 'tracker.json'));
    await vi.waitFor(
      async () => await expect(tracker.read()).resolves.toMatchObject({ state: 'authentication-required' }),
    );
    expect(factory).not.toHaveBeenCalled();
    const ownership = new AccountOwnership(join(directory, 'homebridge-eufy', 'ownership'));
    const result = await ownership.acquire('runtime@example.invalid', 'temporary-authentication');
    expect(result.state).toBe('owner');
    if (result.state === 'owner') {
      await result.lease.release();
    }
  });

  it('preserves the latest complete snapshot when current inventory is partial, and says so', async () => {
    const { directory, persistence } = await activeRuntime();
    const client: SdkClient = {
      start: vi.fn(async () => ({ state: 'degraded' as const })),
      stop: vi.fn(async () => undefined),
    };
    const events = lifecycle();
    const Platform = createEufyPlatform(() => client);
    const warn = vi.fn();

    new Platform({ error: vi.fn(), info: vi.fn(), warn }, { platform: 'HomebridgeEufy' }, events.api(directory));
    events.listeners.didFinishLaunching?.();

    const tracker = new RuntimeTracker(join(directory, 'homebridge-eufy', 'tracker.json'));
    await vi.waitFor(
      async () =>
        await expect(tracker.read()).resolves.toMatchObject({
          state: 'degraded',
          complete: false,
          snapshot: snapshot('synthetic-old'),
        }),
    );
    expect((await persistence.active())?.snapshot.load()).toEqual(snapshot('synthetic-old'));
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/^\[discovery-incomplete\] Eufy device discovery did not complete/),
    );
  });

  it('reports a drop after a complete inventory as transport, keeping its snapshot', async () => {
    const { directory, persistence } = await activeRuntime();
    let reportInventory: ((result: { state: 'degraded' }) => void) | undefined;
    const current = snapshot('synthetic-current');
    const client: SdkClient = {
      onInventory(listener): void {
        reportInventory = listener;
      },
      start: vi.fn(async () => ({
        state: 'ready' as const,
        registry: new Map([['synthetic-current', sdkDevice('synthetic-current')]]),
        snapshot: current,
      })),
      stop: vi.fn(async () => undefined),
    };
    const events = lifecycle();
    const Platform = createEufyPlatform(() => client);
    const warn = vi.fn();

    new Platform({ error: vi.fn(), info: vi.fn(), warn }, { platform: 'HomebridgeEufy' }, events.api(directory));
    events.listeners.didFinishLaunching?.();
    const tracker = new RuntimeTracker(join(directory, 'homebridge-eufy', 'tracker.json'));
    await vi.waitFor(async () => await expect(tracker.read()).resolves.toMatchObject({ state: 'ready' }));

    reportInventory?.({ state: 'degraded' });

    await vi.waitFor(
      async () =>
        await expect(tracker.read()).resolves.toMatchObject({
          state: 'degraded',
          status: 'transport-degraded',
          snapshot: current,
        }),
    );
    expect((await persistence.active())?.snapshot.load()).toEqual(current);
    expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/^\[discovery-incomplete\]/));
  });

  it('cleans up a client and lease when the persisted session is rejected', async () => {
    const { directory } = await activeRuntime();
    const client: SdkClient = {
      start: vi.fn(async () => ({ state: 'authentication-required' as const })),
      stop: vi.fn(async () => undefined),
    };
    const factory = vi.fn(() => client);
    const events = lifecycle();
    const Platform = createEufyPlatform(factory);

    new Platform(
      { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
      { platform: 'HomebridgeEufy' },
      events.api(directory),
    );
    events.listeners.didFinishLaunching?.();

    const tracker = new RuntimeTracker(join(directory, 'homebridge-eufy', 'tracker.json'));
    await vi.waitFor(
      async () => await expect(tracker.read()).resolves.toMatchObject({ state: 'authentication-required' }),
    );
    expect(factory).toHaveBeenCalledOnce();
    expect(client.stop).toHaveBeenCalledOnce();
    const ownership = new AccountOwnership(join(directory, 'homebridge-eufy', 'ownership'));
    const result = await ownership.acquire('runtime@example.invalid', 'temporary-authentication');
    expect(result.state).toBe('owner');
    if (result.state === 'owner') {
      await result.lease.release();
    }
  });

  it('reports owner conflict without constructing or stopping a client or stealing the live lease', async () => {
    const { directory, persistence } = await activeRuntime();
    const ownership = new AccountOwnership(join(directory, 'homebridge-eufy', 'ownership'));
    const held = await ownership.acquire('runtime@example.invalid', 'runtime');
    expect(held.state).toBe('owner');
    const active = await persistence.active();
    const tracker = new RuntimeTracker(join(directory, 'homebridge-eufy', 'tracker.json'));
    tracker.start('ready', {
      generation: active?.generation,
      complete: true,
      snapshot: active?.snapshot.load() ?? undefined,
    });
    const events = lifecycle();
    const factory = vi.fn();
    const error = vi.fn();
    const Platform = createEufyPlatform(factory);

    try {
      new Platform({ error, info: vi.fn(), warn: vi.fn() }, { platform: 'HomebridgeEufy' }, events.api(directory));
      events.listeners.didFinishLaunching?.();

      await vi.waitFor(() => expect(error).toHaveBeenCalledOnce());
      expect(error.mock.calls[0]![0]).toContain(
        '[runtime-owner-conflict] Another process owns the Eufy account session.',
      );
      await expect(tracker.read()).resolves.toMatchObject({ state: 'ready' });
      expect(factory).not.toHaveBeenCalled();
      await expect(ownership.acquire('runtime@example.invalid', 'temporary-authentication')).resolves.toMatchObject({
        state: 'owner-conflict',
        owner: { kind: 'runtime' },
      });
      events.listeners.shutdown?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await expect(tracker.read()).resolves.toMatchObject({ state: 'ready' });
    } finally {
      tracker.stop();
      if (held.state === 'owner') {
        await held.lease.release();
      }
    }
  });

  it('never calls login when the persisted session is not locally accepted by the SDK', async () => {
    const { persistence } = await activeRuntime();
    const active = await persistence.active();
    expect(active).not.toBeNull();
    const login = vi.fn();
    const client = {
      loggedIn: false,
      login,
      on: vi.fn(),
    } as unknown as EufyMega;
    const runtime = new PersistedSdkClient(
      parseConfig({
        platform: 'HomebridgeEufy',
        username: 'runtime@example.invalid',
        password: 'persisted-password',
      }),
      active!,
      client,
    );

    await expect(runtime.start()).resolves.toEqual({ state: 'authentication-required' });
    expect(login).not.toHaveBeenCalled();
  });

  it('installs listeners before accepted-session inventory and builds one canonical registry pass', async () => {
    const { persistence } = await activeRuntime();
    const active = await persistence.active();
    expect(active).not.toBeNull();
    const calls: string[] = [];
    const login = vi.fn(async () => {
      calls.push('login');
      return { status: 'ok' as const, raw: { restored: true } };
    });
    const getDevices = vi.fn(async () => {
      calls.push('getDevices');
      return [{ sn: 'synthetic-current' }];
    });
    const waitForRealtime = vi.fn(async () => {
      calls.push('waitForRealtime');
      return realtimeReady();
    });
    const getDevice = vi.fn(async () => {
      calls.push('getDevice');
      return { describe: () => manifest('synthetic-current') };
    });
    const client = {
      loggedIn: true,
      login,
      waitForRealtime,
      on: vi.fn((event: string) => {
        calls.push(`on:${event}`);
      }),
      off: vi.fn(),
      getDevices,
      getDevice,
    } as unknown as EufyMega;
    const runtime = new PersistedSdkClient(
      parseConfig({
        platform: 'HomebridgeEufy',
        username: 'runtime@example.invalid',
        password: 'persisted-password',
      }),
      active!,
      client,
    );

    await expect(runtime.start()).resolves.toMatchObject({
      state: 'ready',
      snapshot: snapshot('synthetic-current'),
    });
    expect(calls.slice(0, 8)).toEqual([
      'on:error',
      'on:sessionExpired',
      'on:event',
      'on:connect',
      'on:disconnect',
      'on:deviceAdded',
      'on:deviceRemoved',
      'on:deviceCapabilities',
    ]);
    expect(calls.indexOf('login')).toBeLessThan(calls.indexOf('getDevices'));
    expect(calls.indexOf('waitForRealtime')).toBeLessThan(calls.indexOf('getDevices'));
    expect(getDevices).toHaveBeenCalledOnce();
    expect(getDevice).toHaveBeenCalledExactlyOnceWith('synthetic-current');
  });

  /** A fault the SDK reports while listing devices is not a lost registry: discovery still completes. */
  it('publishes the registry when the SDK reports a fault during discovery', async () => {
    const { persistence } = await activeRuntime();
    const active = await persistence.active();
    const errorListeners: ((error: Error) => void)[] = [];
    const client = {
      loggedIn: true,
      login: vi.fn(async () => ({ status: 'ok' as const, raw: { restored: true } })),
      waitForRealtime: vi.fn(async () => realtimeReady()),
      on: vi.fn((event: string, listener: (error: Error) => void) => {
        if (event === 'error') errorListeners.push(listener);
      }),
      off: vi.fn(),
      getDevices: vi.fn(async () => {
        errorListeners.forEach((listener) => listener(new Error('synthetic P2P connect timeout')));
        return [{ sn: 'synthetic-current' }];
      }),
      getDevice: vi.fn(async () => sdkDevice('synthetic-current')),
    } as unknown as EufyMega;
    const runtime = new PersistedSdkClient(
      parseConfig({ platform: 'HomebridgeEufy', username: 'runtime@example.invalid', password: 'persisted-password' }),
      active!,
      client,
    );

    await expect(runtime.start()).resolves.toMatchObject({ state: 'ready', snapshot: snapshot('synthetic-current') });
  });

  /** A realtime startup that never settles bounds the wait, and discovery proceeds on a degraded runtime. */
  it('discovers devices when realtime startup never settles', async () => {
    const { persistence } = await activeRuntime();
    const active = await persistence.active();
    const client = {
      loggedIn: true,
      login: vi.fn(async () => ({ status: 'ok' as const, raw: { restored: true } })),
      waitForRealtime: vi.fn(async (options?: { timeoutMs?: number }) =>
        options?.timeoutMs === undefined
          ? new Promise<never>(() => undefined)
          : { ...realtimeReady(), state: 'timed-out' as const },
      ),
      on: vi.fn(),
      off: vi.fn(),
      getDevices: vi.fn(async () => [{ sn: 'synthetic-current' }]),
      getDevice: vi.fn(async () => sdkDevice('synthetic-current')),
    } as unknown as EufyMega;
    const runtime = new PersistedSdkClient(
      parseConfig({ platform: 'HomebridgeEufy', username: 'runtime@example.invalid', password: 'persisted-password' }),
      active!,
      client,
    );

    await expect(runtime.start()).resolves.toMatchObject({
      state: 'degraded',
      complete: true,
      snapshot: snapshot('synthetic-current'),
    });
  });

  it('stays ready when one wired station of several fails to start', async () => {
    const { persistence } = await activeRuntime();
    const active = await persistence.active();
    expect(active).not.toBeNull();
    const current = snapshot('synthetic-current');
    const getDevices = vi.fn(async () => [{ sn: 'synthetic-current' }]);
    const client = {
      loggedIn: true,
      login: vi.fn(async () => ({ status: 'ok' as const, raw: { restored: true } })),
      waitForRealtime: vi.fn(async () => ({
        ...realtimeReady(),
        state: 'partial' as const,
        wiredP2p: { required: 2, ready: 1, failed: 1, pending: 0 },
      })),
      on: vi.fn(),
      off: vi.fn(),
      getDevices,
      getDevice: vi.fn(async () => sdkDevice('synthetic-current')),
      disconnect: vi.fn(async () => undefined),
    } as unknown as EufyMega;
    const runtime = new PersistedSdkClient(
      parseConfig({
        platform: 'HomebridgeEufy',
        username: 'runtime@example.invalid',
        password: 'persisted-password',
      }),
      active!,
      client,
    );

    await expect(runtime.start()).resolves.toMatchObject({ state: 'ready', snapshot: current });
    expect(getDevices).toHaveBeenCalledOnce();
  });

  it('arms the house discovery placed the device in without listing devices again', async () => {
    const { persistence } = await activeRuntime();
    const active = await persistence.active();
    const getDevices = vi.fn(async () => [{ sn: 'synthetic-current', houseId: 'synthetic-house' }]);
    const setHouseMode = vi.fn(async () => [{ sn: 'synthetic-current', result: 'answered' }]);
    const client = {
      loggedIn: true,
      login: vi.fn(async () => ({ status: 'ok' as const, raw: { restored: true } })),
      waitForRealtime: vi.fn(async () => realtimeReady()),
      on: vi.fn(),
      off: vi.fn(),
      getDevices,
      getDevice: vi.fn(async () => sdkDevice('synthetic-current')),
      setHouseMode,
      disconnect: vi.fn(async () => undefined),
    } as unknown as EufyMega;
    const runtime = new PersistedSdkClient(
      parseConfig({ platform: 'HomebridgeEufy', username: 'runtime@example.invalid', password: 'persisted-password' }),
      active!,
      client,
    );
    await runtime.start();

    await runtime.setHouseMode('synthetic-current', ArmingMode.away);
    expect(setHouseMode).toHaveBeenCalledExactlyOnceWith('synthetic-house', ArmingMode.away);
    expect(getDevices).toHaveBeenCalledOnce();

    const skipped = (mode: string) => [{ sn: 'synthetic-current', result: 'skipped', mode }];
    setHouseMode.mockResolvedValueOnce(skipped('away') as never);
    await expect(runtime.setHouseMode('synthetic-current', ArmingMode.away)).resolves.toBeUndefined();
    for (const results of [skipped('home'), []]) {
      setHouseMode.mockResolvedValueOnce(results as never);
      await expect(runtime.setHouseMode('synthetic-current', ArmingMode.away)).rejects.toThrow('did not confirm');
    }
  });

  /**
   * A device in no house, or in a house whose guard mode the cloud refuses this account, is armed on its own guard
   * mode, by the integer it reads. So is a custom mode, which no house is armed in, without asking the house.
   */
  it.each([
    ['in no house', undefined, vi.fn(), ArmingMode.disarmed, 63, 0],
    [
      'in a house the cloud refuses',
      'synthetic-house',
      vi.fn(async () => {
        throw new MegaApiError('synthetic refusal', 290002, 200);
      }),
      ArmingMode.disarmed,
      63,
      1,
    ],
    ['set to a custom mode', 'synthetic-house', vi.fn(), 'custom1', 3, 0],
  ])('writes the station its own mode where it is %s', async (_, houseId, setHouseMode, mode, wire, houseWrites) => {
    const { persistence } = await activeRuntime();
    const active = await persistence.active();
    const setMode = vi.fn(async () => undefined);
    const arming = {
      capability: 'arming',
      accessor: 'arming',
      reads: [
        {
          accessor: 'mode',
          property: 'armingMode',
          type: 'enum',
          writable: true,
          labels: { '0': 'away', '1': 'home', '3': 'custom1', '63': 'disarmed' },
        },
      ],
      actions: [],
      undescribedActions: [],
      events: [],
    };
    const device = {
      describe: () => ({ ...manifest('synthetic-shared'), details: [arming] }),
      arming: () => ({ setMode }),
    } as unknown as Device;
    const client = {
      loggedIn: true,
      login: vi.fn(async () => ({ status: 'ok' as const, raw: { restored: true } })),
      waitForRealtime: vi.fn(async () => realtimeReady()),
      on: vi.fn(),
      off: vi.fn(),
      getDevices: vi.fn(async () => [{ sn: 'synthetic-shared', ...(houseId ? { houseId } : {}) }]),
      getDevice: vi.fn(async () => device),
      setHouseMode,
      disconnect: vi.fn(async () => undefined),
    } as unknown as EufyMega;
    const runtime = new PersistedSdkClient(
      parseConfig({ platform: 'HomebridgeEufy', username: 'runtime@example.invalid', password: 'persisted-password' }),
      active!,
      client,
    );
    await runtime.start();

    await runtime.setHouseMode('synthetic-shared', mode);
    expect(setMode).toHaveBeenCalledExactlyOnceWith(wire);
    expect(setHouseMode).toHaveBeenCalledTimes(houseWrites);
  });

  it('degrades when every wired station fails to start', async () => {
    const { persistence } = await activeRuntime();
    const active = await persistence.active();
    expect(active).not.toBeNull();
    const current = snapshot('synthetic-current');
    const getDevices = vi.fn(async () => [{ sn: 'synthetic-current' }]);
    const client = {
      loggedIn: true,
      login: vi.fn(async () => ({ status: 'ok' as const, raw: { restored: true } })),
      waitForRealtime: vi.fn(async () => ({
        ...realtimeReady(),
        state: 'partial' as const,
        wiredP2p: { required: 2, ready: 0, failed: 2, pending: 0 },
      })),
      on: vi.fn(),
      off: vi.fn(),
      getDevices,
      getDevice: vi.fn(async () => sdkDevice('synthetic-current')),
      disconnect: vi.fn(async () => undefined),
    } as unknown as EufyMega;
    const runtime = new PersistedSdkClient(
      parseConfig({
        platform: 'HomebridgeEufy',
        username: 'runtime@example.invalid',
        password: 'persisted-password',
      }),
      active!,
      client,
    );

    await expect(runtime.start()).resolves.toMatchObject({ state: 'degraded', snapshot: current });
    expect(getDevices).toHaveBeenCalledOnce();
  });

  /**
   * A first device list the SDK reports incomplete withdraws nothing; a later complete list from the same client is
   * published.
   */
  it('keeps the persisted topology when the first device list is incomplete', async () => {
    const { persistence } = await activeRuntime();
    const active = await persistence.active();
    const listeners = new Map<string, () => void>();
    const client = {
      loggedIn: true,
      login: vi.fn(async () => ({ status: 'ok' as const, raw: { restored: true } })),
      waitForRealtime: vi.fn(async () => realtimeReady()),
      on: vi.fn((event: string, listener: () => void) => listeners.set(event, listener)),
      off: vi.fn(),
      getDevices: vi.fn(async () => []),
      getDevice: vi.fn(),
      deviceListComplete: false,
    };
    const runtime = new PersistedSdkClient(
      parseConfig({ platform: 'HomebridgeEufy', username: 'runtime@example.invalid', password: 'persisted-password' }),
      active!,
      client as unknown as EufyMega,
    );
    const inventory = vi.fn();
    runtime.onInventory(inventory);

    await expect(runtime.start()).resolves.toEqual({ state: 'degraded' });
    listeners.get('deviceRemoved')!();
    await vi.waitFor(() => expect(inventory).toHaveBeenCalled());
    expect(inventory.mock.calls).toEqual([[{ state: 'degraded' }]]);
    client.deviceListComplete = true;
    listeners.get('deviceRemoved')!();
    await vi.waitFor(() =>
      expect(inventory).toHaveBeenCalledWith(
        expect.objectContaining({ state: 'ready', snapshot: { version: 1, complete: true, devices: [] } }),
      ),
    );
  });

  /** A first discovery that fails is tried again on a doubling wait until it completes, and never after a stop. */
  it('retries a failed first discovery with backoff until it completes', async () => {
    const { persistence } = await activeRuntime();
    const active = await persistence.active();
    const getDevices = vi
      .fn()
      .mockRejectedValueOnce(new Error('synthetic cloud outage'))
      .mockRejectedValueOnce(new Error('synthetic cloud outage'))
      .mockResolvedValue([{ sn: 'synthetic-old' }]);
    const client = {
      loggedIn: true,
      login: vi.fn(async () => ({ status: 'ok' as const, raw: { restored: true } })),
      waitForRealtime: vi.fn(async () => realtimeReady()),
      on: vi.fn(),
      off: vi.fn(),
      getDevices,
      getDevice: vi.fn(async () => sdkDevice('synthetic-old')),
      disconnect: vi.fn(async () => undefined),
    } as unknown as EufyMega;
    const runtime = new PersistedSdkClient(
      parseConfig({ platform: 'HomebridgeEufy', username: 'runtime@example.invalid', password: 'persisted-password' }),
      active!,
      client,
    );
    const inventory = vi.fn();
    runtime.onInventory(inventory);
    vi.useFakeTimers();
    try {
      await expect(runtime.start()).resolves.toEqual({ state: 'degraded' });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(getDevices).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(getDevices).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(inventory).toHaveBeenLastCalledWith(
        expect.objectContaining({ state: 'ready', snapshot: snapshot('synthetic-old') }),
      );
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(getDevices).toHaveBeenCalledTimes(3);

      getDevices.mockRejectedValue(new Error('synthetic cloud outage'));
      const stopped = new PersistedSdkClient(
        parseConfig({
          platform: 'HomebridgeEufy',
          username: 'runtime@example.invalid',
          password: 'persisted-password',
        }),
        active!,
        client,
      );
      await expect(stopped.start()).resolves.toEqual({ state: 'degraded' });
      expect(vi.getTimerCount()).toBe(1);
      await stopped.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * Once an inventory was complete, a refresh that fails is tried again on the same backoff, and the retried list is
   * published even when the SDK reports it incomplete.
   */
  it('retries a failed refresh after a complete inventory and publishes a later incomplete one', async () => {
    const { persistence } = await activeRuntime();
    const active = await persistence.active();
    const listeners = new Map<string, () => void>();
    const getDevices = vi.fn(async () => [{ sn: 'synthetic-old' }]);
    const client = {
      loggedIn: true,
      login: vi.fn(async () => ({ status: 'ok' as const, raw: { restored: true } })),
      waitForRealtime: vi.fn(async () => realtimeReady()),
      on: vi.fn((event: string, listener: () => void) => listeners.set(event, listener)),
      off: vi.fn(),
      getDevices,
      getDevice: vi.fn(async () => sdkDevice('synthetic-old')),
      disconnect: vi.fn(async () => undefined),
      deviceListComplete: true,
    };
    const runtime = new PersistedSdkClient(
      parseConfig({ platform: 'HomebridgeEufy', username: 'runtime@example.invalid', password: 'persisted-password' }),
      active!,
      client as unknown as EufyMega,
    );
    const inventory = vi.fn();
    runtime.onInventory(inventory);
    vi.useFakeTimers();
    try {
      await expect(runtime.start()).resolves.toMatchObject({ state: 'ready' });
      getDevices.mockRejectedValueOnce(new Error('synthetic cloud outage'));
      client.deviceListComplete = false;
      listeners.get('deviceAdded')!();
      await vi.advanceTimersByTimeAsync(0);
      expect(inventory).toHaveBeenLastCalledWith({ state: 'degraded' });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(inventory).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'ready' }));
      await runtime.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * A battery device that closes its own P2P session or goes silent is named on the console as asleep; a session
   * this side closed, or a mains device losing one, states nothing, and the record never carries the name.
   */
  it('names a battery device that ended its own session as asleep', async () => {
    const { persistence } = await activeRuntime();
    const active = await persistence.active();
    const devices: Record<string, Device> = {
      'synthetic-battery': {
        name: 'Synthetic Garden',
        describe: () => manifest('synthetic-battery'),
      } as unknown as Device,
      'synthetic-mains': { name: 'Synthetic Hall', describe: () => manifest('synthetic-mains') } as unknown as Device,
    };
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const client = {
      loggedIn: true,
      login: vi.fn(async () => ({ status: 'ok' as const, raw: { restored: true } })),
      waitForRealtime: vi.fn(async () => realtimeReady()),
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => listeners.set(event, listener)),
      off: vi.fn(),
      getDevices: vi.fn(async () => Object.keys(devices).map((sn) => ({ sn }))),
      getDevice: vi.fn(async (sn: string) => devices[sn]),
      powerTierOf: (sn: string) => (sn === 'synthetic-battery' ? 'battery' : 'wired'),
    } as unknown as EufyMega;
    const info = vi.fn();
    const debug = vi.fn();
    const config = parseConfig({ platform: 'HomebridgeEufy', username: 'runtime@example.invalid', password: 'p' });
    await new PersistedSdkClient(config, active!, client, { info, debug }).start();
    debug.mockClear();

    const close = listeners.get('p2pClose')!;
    close('synthetic-battery', 'peer-closed');
    close('synthetic-battery', 'timed-out');
    close('synthetic-battery', 'local');
    close('synthetic-mains', 'timed-out');

    expect(info.mock.calls).toEqual([
      ['[camera-asleep] Synthetic Garden went to sleep to preserve its battery; the next view wakes it.'],
      ['[camera-asleep] Synthetic Garden went to sleep to preserve its battery; the next view wakes it.'],
    ]);
    expect(JSON.stringify(debug.mock.calls)).not.toContain('Synthetic Garden');
  });

  /** Each plane's startup is recorded by its counts, which a ready-or-degraded outcome alone cannot tell apart. */
  it('records how each realtime plane settled', async () => {
    const { persistence } = await activeRuntime();
    const active = await persistence.active();
    const debug = vi.fn();
    const client = {
      loggedIn: true,
      login: vi.fn(async () => ({ status: 'ok' as const, raw: { restored: true } })),
      waitForRealtime: vi.fn(async () => ({
        ...realtimeReady(),
        state: 'partial' as const,
        push: { required: 1, ready: 0, failed: 1, pending: 0 },
        mqtt: { required: 1, ready: 0, failed: 0, pending: 1 },
      })),
      on: vi.fn(),
      off: vi.fn(),
      getDevices: vi.fn(async () => [{ sn: 'synthetic-current' }]),
      getDevice: vi.fn(async () => sdkDevice('synthetic-current')),
    } as unknown as EufyMega;
    const config = parseConfig({ platform: 'HomebridgeEufy', username: 'runtime@example.invalid', password: 'p' });

    await new PersistedSdkClient(config, active!, client, { debug }).start();

    expect(debug.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual({
      scope: 'sdk',
      level: 'debug',
      subsystem: 'push',
      event: 'realtime-readiness',
      state: 'partial',
      required: 1,
      ready: 0,
      failed: 1,
      pending: 0,
      mqtt: { required: 1, ready: 0, failed: 0, pending: 1 },
      wiredP2p: { required: 1, ready: 1, failed: 0, pending: 0 },
    });
  });

  it('lets final realtime readiness settle initial transport lifecycle events', async () => {
    const { persistence } = await activeRuntime();
    const active = await persistence.active();
    expect(active).not.toBeNull();
    const listeners = new Map<string, (...args: never[]) => void>();
    let finishReadiness: ((readiness: ReturnType<typeof realtimeReady>) => void) | undefined;
    const waitForRealtime = vi.fn(
      () =>
        new Promise<ReturnType<typeof realtimeReady>>((resolve) => {
          finishReadiness = resolve;
        }),
    );
    const getDevices = vi.fn(async () => [{ sn: 'synthetic-current' }]);
    const client = {
      loggedIn: true,
      login: vi.fn(async () => ({ status: 'ok' as const, raw: { restored: true } })),
      waitForRealtime,
      on: vi.fn((event: string, listener: (...args: never[]) => void) => listeners.set(event, listener)),
      off: vi.fn(),
      getDevices,
      getDevice: vi.fn(async () => sdkDevice('synthetic-current')),
      disconnect: vi.fn(async () => undefined),
    } as unknown as EufyMega;
    const runtime = new PersistedSdkClient(
      parseConfig({
        platform: 'HomebridgeEufy',
        username: 'runtime@example.invalid',
        password: 'persisted-password',
      }),
      active!,
      client,
    );

    const starting = runtime.start();
    await vi.waitFor(() => expect(waitForRealtime).toHaveBeenCalledOnce());
    listeners.get('connect')?.();
    listeners.get('disconnect')?.();
    expect(getDevices).not.toHaveBeenCalled();
    finishReadiness?.(realtimeReady());

    await expect(starting).resolves.toMatchObject({ state: 'degraded', snapshot: snapshot('synthetic-current') });
    expect(getDevices).toHaveBeenCalledOnce();
  });

  it('degrades on connectivity loss, refreshes after recovery, and removes every SDK listener on stop', async () => {
    const { persistence } = await activeRuntime();
    const active = await persistence.active();
    expect(active).not.toBeNull();
    const listeners = new Map<string, Set<(...args: never[]) => void>>();
    const on = vi.fn((event: string, listener: (...args: never[]) => void) => {
      const eventListeners = listeners.get(event) ?? new Set();
      eventListeners.add(listener);
      listeners.set(event, eventListeners);
    });
    const off = vi.fn((event: string, listener: (...args: never[]) => void) => {
      const eventListeners = listeners.get(event);
      eventListeners?.delete(listener);
      if (eventListeners?.size === 0) {
        listeners.delete(event);
      }
    });
    const disconnect = vi.fn(async () => undefined);
    let finishRefresh: ((devices: Array<{ sn: string }>) => void) | undefined;
    const getDevices = vi.fn(() => {
      if (getDevices.mock.calls.length === 2) {
        return new Promise<Array<{ sn: string }>>((resolve) => {
          finishRefresh = resolve;
        });
      }
      return Promise.resolve([{ sn: 'synthetic-current' }]);
    });
    const client = {
      loggedIn: true,
      login: vi.fn(async () => ({ status: 'ok' as const, raw: { restored: true } })),
      waitForRealtime: vi.fn(async () => realtimeReady()),
      on,
      off,
      disconnect,
      getDevices,
      getDevice: vi.fn(async () => ({ describe: () => manifest('synthetic-current') })),
    } as unknown as EufyMega;
    const runtime = new PersistedSdkClient(
      parseConfig({
        platform: 'HomebridgeEufy',
        username: 'runtime@example.invalid',
        password: 'persisted-password',
      }),
      active!,
      client,
    );
    const inventory = vi.fn();
    const events = vi.fn();
    runtime.onInventory(inventory);
    runtime.onEvent(events);

    await expect(runtime.start()).resolves.toMatchObject({ state: 'ready' });
    expect([...listeners.keys()]).toEqual([
      'error',
      'sessionExpired',
      'event',
      'connect',
      'disconnect',
      'deviceAdded',
      'deviceRemoved',
      'deviceCapabilities',
      'p2pClose',
    ]);

    const contactEvent = { eventName: 'contactState', deviceSn: 'synthetic-current', open: true };
    listeners.get('event')?.forEach((listener) => listener(contactEvent as never));
    expect(events).toHaveBeenCalledWith(contactEvent);

    listeners.get('deviceAdded')?.forEach((listener) => listener());
    await vi.waitFor(() => expect(getDevices).toHaveBeenCalledTimes(2));
    listeners.get('disconnect')?.forEach((listener) => listener());
    expect(inventory).toHaveBeenCalledWith({ state: 'degraded' });
    finishRefresh?.([{ sn: 'synthetic-current' }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(inventory).toHaveBeenLastCalledWith({ state: 'degraded' });

    listeners.get('connect')?.forEach((listener) => listener());
    await vi.waitFor(() => expect(getDevices).toHaveBeenCalledTimes(3));
    expect(inventory).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'ready', snapshot: snapshot('synthetic-current') }),
    );
    listeners.get('error')?.forEach((listener) => listener(new Error('synthetic transport fault') as never));
    expect(
      inventory,
      'a transport fault is not an authentication failure; the session is still the one the account granted',
    ).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'ready' }));

    listeners
      .get('sessionExpired')
      ?.forEach((listener) => listener(new SessionExpiredError('synthetic persisted session expired') as never));
    expect(
      inventory,
      'the SDK announces a kicked session only here, so this is the only place a passive expiry can be observed',
    ).toHaveBeenLastCalledWith({ state: 'authentication-required' });

    const installedListeners = [...listeners.entries()].flatMap(([event, eventListeners]) =>
      [...eventListeners].map((listener) => [event, listener] as const),
    );
    const priorOffCalls = off.mock.calls.length;
    await runtime.stop();

    expect(disconnect).toHaveBeenCalledOnce();
    expect(off).toHaveBeenCalledTimes(priorOffCalls + installedListeners.length);
    for (const [event, listener] of installedListeners) {
      expect(off).toHaveBeenCalledWith(event, listener);
    }
    expect(listeners.size).toBe(0);
  });

  it('converges authentication expiry and shutdown on one cleanup operation', async () => {
    const config = parseConfig({
      platform: 'HomebridgeEufy',
      username: 'runtime@example.invalid',
      password: 'persisted-password',
    });
    let reportInventory: ((result: SdkStartResult) => void) | undefined;
    let finishDisconnect: (() => void) | undefined;
    const release = vi.fn(releaseLease);
    const client: SdkClient = {
      onInventory(listener): void {
        reportInventory = listener;
      },
      start: vi.fn(async () => ({
        state: 'ready' as const,
        registry: new Map([['synthetic-current', sdkDevice('synthetic-current')]]),
        snapshot: snapshot('synthetic-current'),
      })),
      stop: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishDisconnect = resolve;
          }),
      ),
    };
    const statusPublisher = { start: vi.fn(() => true), update: vi.fn(() => true), stop: vi.fn() };
    const runtime = new RuntimeOwner({ error: vi.fn(), warn: vi.fn() }, config, () => client, {
      storageRoot: '/synthetic-runtime',
      ownership: {
        acquire: vi.fn(async () => ({
          state: 'owner' as const,
          lease: { release },
          recovered: false,
        })),
      },
      persistence: {
        active: vi.fn(async () => ({
          account: 'runtime@example.invalid',
          generation: 'synthetic-generation',
          configuration: { load: () => config },
          session: { load: () => session(), save: vi.fn(), clear: vi.fn() },
          push: { load: () => null, save: vi.fn(), clear: vi.fn() },
          snapshot: { load: () => snapshot('synthetic-current'), save: vi.fn() },
        })),
      },
      statusPublisher,
    });
    await runtime.start();

    reportInventory?.({ state: 'authentication-required' });
    const shutdown = runtime.stop();
    expect(runtime.currentState()).toBe('stopping');
    expect(client.stop).toHaveBeenCalledOnce();
    finishDisconnect?.();
    await shutdown;

    expect(release).toHaveBeenCalledOnce();
    expect(runtime.currentState()).toBe('stopped');
    expect(statusPublisher.stop).toHaveBeenCalledOnce();
  });

  it('bounds stalled disconnect, releases its lease once, and publishes failed cleanup', async () => {
    vi.useFakeTimers();
    const config = parseConfig({
      platform: 'HomebridgeEufy',
      username: 'runtime@example.invalid',
      password: 'persisted-password',
    });
    const release = vi.fn(releaseLease);
    const client: SdkClient = {
      start: vi.fn(async () => ({ state: 'degraded' as const })),
      stop: vi.fn(() => new Promise<void>(() => {})),
    };
    const statusPublisher = { start: vi.fn(() => true), update: vi.fn(() => true), stop: vi.fn() };
    const warn = vi.fn();
    const runtime = new RuntimeOwner({ error: vi.fn(), warn }, config, () => client, {
      storageRoot: '/synthetic-runtime',
      shutdownTimeoutMs: 1_000,
      channel: { open: async () => true, close: () => undefined },
      ownership: {
        acquire: vi.fn(async () => ({
          state: 'owner' as const,
          lease: { release },
          recovered: false,
        })),
      },
      persistence: {
        active: vi.fn(async () => ({
          account: 'runtime@example.invalid',
          generation: 'synthetic-generation',
          configuration: { load: () => config },
          session: { load: () => session(), save: vi.fn(), clear: vi.fn() },
          push: { load: () => null, save: vi.fn(), clear: vi.fn() },
          snapshot: { load: () => snapshot('synthetic-old'), save: vi.fn() },
        })),
      },
      statusPublisher,
    });
    await runtime.start();

    const stopping = runtime.stop();
    expect(runtime.currentState()).toBe('stopping');
    await vi.advanceTimersByTimeAsync(1_000);
    await stopping;

    expect(client.stop).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(runtime.currentState()).toBe('failed');
    expect(statusPublisher.update).toHaveBeenLastCalledWith('failed');
    const shutdownWarnings = warn.mock.calls.filter(([line]) => !String(line).startsWith('[discovery-incomplete]'));
    expect(shutdownWarnings).toHaveLength(1);
    expect(shutdownWarnings[0]![0]).toContain(
      '[shutdown-timeout] The Eufy runtime exceeded its shutdown deadline; Homebridge shutdown will continue. (1000 ms)',
    );
    await runtime.stop();
    expect(client.stop).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it('publishes failed and retains the latest snapshot when owned startup fails', async () => {
    const config = parseConfig({
      platform: 'HomebridgeEufy',
      username: 'runtime@example.invalid',
      password: 'persisted-password',
    });
    const previousSnapshot = snapshot('synthetic-old');
    const release = vi.fn(releaseLease);
    const client: SdkClient = {
      start: vi.fn(async () => {
        throw new Error('synthetic owned startup failure');
      }),
      stop: vi.fn(async () => undefined),
    };
    const statusPublisher = { start: vi.fn(() => true), update: vi.fn(() => true), stop: vi.fn() };
    const error = vi.fn();
    const runtime = new RuntimeOwner({ error, warn: vi.fn() }, config, () => client, {
      storageRoot: '/synthetic-runtime',
      ownership: {
        acquire: vi.fn(async () => ({
          state: 'owner' as const,
          lease: { release },
          recovered: false,
        })),
      },
      persistence: {
        active: vi.fn(async () => ({
          account: 'runtime@example.invalid',
          generation: 'synthetic-generation',
          configuration: { load: () => config },
          session: { load: () => session(), save: vi.fn(), clear: vi.fn() },
          push: { load: () => null, save: vi.fn(), clear: vi.fn() },
          snapshot: { load: () => previousSnapshot, save: vi.fn() },
        })),
      },
      statusPublisher,
    });

    await runtime.start();

    expect(runtime.currentState()).toBe('failed');
    expect(client.stop).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(statusPublisher.start).toHaveBeenCalledWith('starting', {
      generation: 'synthetic-generation',
      complete: false,
      snapshot: previousSnapshot,
    });
    expect(statusPublisher.update).toHaveBeenLastCalledWith('failed');
    expect(error).not.toHaveBeenCalled();
    await runtime.stop();
    expect(client.stop).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it('bounds pending ownership and releases a lease granted after shutdown', async () => {
    vi.useFakeTimers();
    const config = parseConfig({
      platform: 'HomebridgeEufy',
      username: 'runtime@example.invalid',
      password: 'persisted-password',
    });
    let finishAcquire:
      | ((value: { state: 'owner'; lease: { release: () => Promise<{ state: 'stopped' }> }; recovered: false }) => void)
      | undefined;
    const release = vi.fn(releaseLease);
    const acquire = vi.fn(
      () =>
        new Promise<{
          state: 'owner';
          lease: { release: () => Promise<{ state: 'stopped' }> };
          recovered: false;
        }>((resolve) => {
          finishAcquire = resolve;
        }),
    );
    const factory = vi.fn();
    const statusPublisher = { start: vi.fn(() => true), update: vi.fn(() => true), stop: vi.fn() };
    const runtime = new RuntimeOwner({ error: vi.fn(), warn: vi.fn() }, config, factory, {
      storageRoot: '/synthetic-runtime',
      shutdownTimeoutMs: 1_000,
      ownership: { acquire },
      persistence: {
        active: vi.fn(async () => ({
          account: 'runtime@example.invalid',
          generation: 'synthetic-generation',
          configuration: { load: () => config },
          session: { load: () => session(), save: vi.fn(), clear: vi.fn() },
          push: { load: () => null, save: vi.fn(), clear: vi.fn() },
          snapshot: { load: () => snapshot('synthetic-old'), save: vi.fn() },
        })),
      },
      statusPublisher,
    });

    const starting = runtime.start();
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());
    const stopping = runtime.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    await stopping;

    expect(runtime.currentState()).toBe('failed');
    expect(statusPublisher.update).not.toHaveBeenCalled();
    finishAcquire?.({ state: 'owner', lease: { release }, recovered: false });
    await starting;
    await vi.advanceTimersByTimeAsync(0);

    expect(release).toHaveBeenCalledOnce();
    expect(factory).not.toHaveBeenCalled();
    expect(runtime.currentState()).toBe('failed');
    vi.useRealTimers();
  });

  it('does not publish shutdown state when pending ownership resolves to conflict', async () => {
    const config = parseConfig({
      platform: 'HomebridgeEufy',
      username: 'runtime@example.invalid',
      password: 'persisted-password',
    });
    let finishAcquire:
      | ((value: {
          state: 'owner-conflict';
          owner: { version: 1; kind: 'runtime'; pid: number; acquiredAt: string };
        }) => void)
      | undefined;
    const acquire = vi.fn(
      () =>
        new Promise<{
          state: 'owner-conflict';
          owner: { version: 1; kind: 'runtime'; pid: number; acquiredAt: string };
        }>((resolve) => {
          finishAcquire = resolve;
        }),
    );
    const statusPublisher = { start: vi.fn(() => true), update: vi.fn(() => true), stop: vi.fn() };
    const runtime = new RuntimeOwner({ error: vi.fn(), warn: vi.fn() }, config, vi.fn(), {
      storageRoot: '/synthetic-runtime',
      ownership: { acquire },
      persistence: {
        active: vi.fn(async () => ({
          account: 'runtime@example.invalid',
          generation: 'synthetic-generation',
          configuration: { load: () => config },
          session: { load: () => session(), save: vi.fn(), clear: vi.fn() },
          push: { load: () => null, save: vi.fn(), clear: vi.fn() },
          snapshot: { load: () => snapshot('synthetic-old'), save: vi.fn() },
        })),
      },
      statusPublisher,
    });

    const starting = runtime.start();
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());
    const stopping = runtime.stop();
    finishAcquire?.({
      state: 'owner-conflict',
      owner: { version: 1, kind: 'runtime', pid: 42, acquiredAt: '2026-01-01T00:00:00.000Z' },
    });
    await Promise.all([starting, stopping]);

    expect(runtime.currentState()).toBe('stopped');
    expect(statusPublisher.start).not.toHaveBeenCalled();
    expect(statusPublisher.update).not.toHaveBeenCalled();
    expect(statusPublisher.stop).not.toHaveBeenCalled();
  });

  it('does not replace stopped with authentication-required after a late account lookup', async () => {
    const config = parseConfig({ platform: 'HomebridgeEufy' });
    let finishLookup: ((active: null) => void) | undefined;
    const statusPublisher = { start: vi.fn(() => true), update: vi.fn(() => true), stop: vi.fn() };
    const runtime = new RuntimeOwner({ error: vi.fn(), warn: vi.fn() }, config, vi.fn(), {
      storageRoot: '/synthetic-runtime',
      persistence: {
        active: vi.fn(
          () =>
            new Promise<null>((resolve) => {
              finishLookup = resolve;
            }),
        ),
      },
      statusPublisher,
    });

    const starting = runtime.start();
    await runtime.stop();
    finishLookup?.(null);
    await starting;

    expect(runtime.currentState()).toBe('stopped');
    expect(statusPublisher.update).not.toHaveBeenCalledWith('authentication-required');
  });
});

describe('a runtime standing down on request and taking the session back', () => {
  function harness(
    acquisitions: readonly ('owner' | 'conflict' | 'unreachable')[],
    options: {
      generations?: readonly string[];
      rearmIntervalMs?: number;
      rearmWindowMs?: number;
      incomplete?: boolean;
    } = {},
  ) {
    const config = parseConfig({
      platform: 'HomebridgeEufy',
      username: 'runtime@example.invalid',
      password: 'persisted-password',
    });
    const releases: ReturnType<typeof vi.fn>[] = [];
    const states: string[] = [];
    const warn = vi.fn();
    const info = vi.fn();
    const client: SdkClient = {
      start: vi.fn(async () =>
        options.incomplete
          ? { state: 'degraded' as const, complete: false }
          : {
              state: 'ready' as const,
              registry: new Map([['synthetic-current', sdkDevice('synthetic-current')]]),
              snapshot: snapshot('synthetic-current'),
            },
      ),
      stop: vi.fn(async () => undefined),
    };
    let attempt = 0;
    let generation = 0;
    const statusPublisher = { start: vi.fn(() => true), update: vi.fn(() => true), stop: vi.fn() };
    const channel = { open: vi.fn(async () => true), close: vi.fn() };
    const acquire = vi.fn(async () => {
      const outcome = acquisitions[Math.min(attempt++, acquisitions.length - 1)]!;
      if (outcome === 'unreachable') {
        throw new Error('synthetic ownership failure');
      }
      if (outcome === 'conflict') {
        return {
          state: 'owner-conflict' as const,
          owner: { acquiredAt: '2026-09-01T00:00:00.000Z', kind: 'temporary-authentication' as const, pid: 4242 },
        };
      }
      const release = vi.fn(releaseLease);
      releases.push(release);
      return { state: 'owner' as const, lease: { release }, recovered: false };
    });
    const runtime = new RuntimeOwner({ error: vi.fn(), info, warn }, config, () => client, {
      storageRoot: '/synthetic-runtime',
      shutdownTimeoutMs: 1_000,
      rearmIntervalMs: options.rearmIntervalMs ?? 5,
      rearmWindowMs: options.rearmWindowMs ?? 5_000,
      channel,
      ownership: { acquire },
      persistence: {
        active: vi.fn(async () => ({
          account: 'runtime@example.invalid',
          generation:
            options.generations?.[Math.min(generation++, options.generations.length - 1)] ?? 'synthetic-generation',
          configuration: { load: () => config },
          session: { load: () => session(), save: vi.fn(), clear: vi.fn() },
          push: { load: () => null, save: vi.fn(), clear: vi.fn() },
          snapshot: { load: () => snapshot('synthetic-current'), save: vi.fn() },
        })),
      },
      statusPublisher,
    });
    runtime.subscribeState((state) => states.push(state));
    return { acquire, channel, client, info, releases, runtime, states, statusPublisher, warn };
  }

  /**
   * The cycle end to end: the runtime releases the lease so an interactive authentication can own the session,
   * and takes it back on its own once it is free again, restoring its endpoint and its published record. Each
   * lease is released exactly once, which is the invariant cycling must not turn into two release paths.
   */
  it('releases the lease once, then takes it back and serves again', async () => {
    const { channel, client, releases, runtime } = harness(['owner', 'conflict', 'conflict', 'owner'], {
      rearmIntervalMs: 40,
    });
    await runtime.start();
    expect(runtime.currentState()).toBe('ready');

    expect(runtime.standDown()).toBe(true);
    await vi.waitFor(() => expect(runtime.currentState()).toBe('stopped'));
    expect(client.stop).toHaveBeenCalledOnce();
    expect(channel.close).toHaveBeenCalledOnce();

    await vi.waitFor(() => expect(runtime.currentState()).toBe('ready'));
    expect(client.start).toHaveBeenCalledTimes(2);
    expect(channel.open).toHaveBeenCalledTimes(2);
    expect(releases).toHaveLength(2);
    expect(releases[0]).toHaveBeenCalledOnce();

    await runtime.stop();
    expect(releases[1]).toHaveBeenCalledOnce();
    expect(releases[0]).toHaveBeenCalledOnce();
  });

  /**
   * An attempt that finds the lease still held is the ordinary case for as long as the authentication it stood
   * down for is running, so it reports nothing. A window that outlasts a five-minute flow would otherwise fill
   * the Homebridge log with a conflict the user asked for.
   */
  it('reports no state and no notice while the lease is still held', async () => {
    const { runtime, states, statusPublisher, warn } = harness(['owner', 'conflict', 'conflict', 'owner']);
    await runtime.start();
    expect(runtime.standDown()).toBe(true);
    await vi.waitFor(() => expect(runtime.currentState()).toBe('ready'));

    expect(states).toEqual(['acquiring-ownership', 'starting', 'ready', 'stopping', 'stopped', 'starting', 'ready']);
    expect(warn).not.toHaveBeenCalled();
    expect(statusPublisher.update).not.toHaveBeenCalledWith('owner-conflict', expect.anything());
    await runtime.stop();
  });

  /**
   * The retained inventory is what HomeKit's topology is built from, and a runtime standing down is a stopped
   * runtime, which keeps it. Withdrawing it would unpublish every accessory for the length of an authentication.
   */
  it('keeps its retained registry view for the whole time it is down', async () => {
    const { runtime } = harness(['owner', 'conflict', 'owner'], { rearmIntervalMs: 40 });
    await runtime.start();
    const view = runtime.currentRegistry();
    expect(view?.snapshot).toEqual(snapshot('synthetic-current'));

    runtime.standDown();
    await vi.waitFor(() => expect(runtime.currentState()).toBe('stopped'));
    expect(runtime.currentRegistry()).toBe(view);

    await vi.waitFor(() => expect(runtime.currentState()).toBe('ready'));
    await runtime.stop();
    expect(runtime.currentRegistry()?.snapshot).toEqual(snapshot('synthetic-current'));
  });

  /**
   * The generation a re-arm must match is the account the runtime started against, not the inventory it managed
   * to publish. A runtime that held the lease without ever completing an inventory is the case an authentication
   * is most likely to be requested for, and it must still come back.
   */
  it('takes the session back after standing down without having published an inventory', async () => {
    const { client, runtime, warn } = harness(['owner', 'owner'], { incomplete: true });
    await runtime.start();
    expect(runtime.currentState()).toBe('degraded');
    expect(runtime.currentRegistry()).toBeUndefined();

    expect(runtime.standDown()).toBe(true);
    await vi.waitFor(() => expect(client.start).toHaveBeenCalledTimes(2));

    expect(warn.mock.calls.every(([line]) => String(line).startsWith('[discovery-incomplete]'))).toBe(true);
    await runtime.stop();
  });

  /**
   * A re-arm reads `accounts/active.json` like any start, so a replacement committed while the runtime was down
   * would otherwise be adopted without the HomeKit reconciliation a restart performs. The restart requirement
   * after an account replacement is a separate decision and stays.
   */
  it('abandons the re-arm when the active generation is no longer the one it stood down from', async () => {
    const { client, runtime, warn } = harness(['owner', 'owner'], {
      generations: ['synthetic-generation', 'replacement-generation'],
    });
    await runtime.start();
    expect(runtime.standDown()).toBe(true);
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());

    expect(runtime.currentState()).toBe('stopped');
    expect(client.start).toHaveBeenCalledOnce();
    await runtime.stop();
  });

  /**
   * Only a lease another process still holds is worth another attempt on the stand-down interval. A failed
   * attempt waits for the slower retry instead.
   */
  it('retries only a held lease on the stand-down interval', async () => {
    const { acquire, client, runtime } = harness(['owner', 'unreachable'], { rearmIntervalMs: 5 });
    await runtime.start();
    expect(runtime.standDown()).toBe(true);

    await vi.waitFor(() => expect(runtime.currentState()).toBe('failed'));
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(acquire).toHaveBeenCalledTimes(2);
    expect(client.start).toHaveBeenCalledOnce();
    expect(runtime.currentState()).toBe('failed');
    await runtime.stop();
  });

  /**
   * A Homebridge shutdown is not a stand-down. Whether it arrives while the stand-down is still running or
   * after it, the runtime stays down rather than re-acquiring a session the process is about to lose.
   */
  it('cancels the re-arm when Homebridge shuts down', async () => {
    const during = harness(['owner', 'owner']);
    await during.runtime.start();
    during.runtime.standDown();
    await during.runtime.stop();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(during.client.start).toHaveBeenCalledOnce();
    expect(during.runtime.currentState()).toBe('stopped');

    const after = harness(['owner', 'conflict', 'owner'], { rearmIntervalMs: 40 });
    await after.runtime.start();
    after.runtime.standDown();
    await vi.waitFor(() => expect(after.runtime.currentState()).toBe('stopped'));
    await after.runtime.stop();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(after.client.start).toHaveBeenCalledOnce();
  });

  /**
   * The window is bounded, so a lease held by something that never gives it back leaves the runtime stopped and
   * says so once, rather than retrying for the life of the process.
   */
  it('gives up and reports once when the window expires', async () => {
    const { client, runtime, warn } = harness(['owner', 'conflict'], { rearmWindowMs: 60 });
    await runtime.start();
    runtime.standDown();

    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    expect(runtime.currentState()).toBe('stopped');
    expect(client.start).toHaveBeenCalledOnce();
    await runtime.stop();
  });

  /**
   * Standing down is releasing the lease, so a runtime that holds none has nothing to release and refuses. The
   * UI then reports what it reports without the channel, which is the behaviour the whole design degrades to.
   */
  it('refuses when it holds no lease', async () => {
    const { runtime } = harness(['conflict']);
    expect(runtime.standDown()).toBe(false);

    await runtime.start();
    expect(runtime.currentState()).toBe('owner-conflict');
    expect(runtime.standDown()).toBe(false);
    await runtime.stop();
  });

  /**
   * A second request while the first is still running is the same stand-down, not another one, so it does not
   * start a second cleanup or a second re-arm.
   */
  it('refuses a second request while the first is still standing down', async () => {
    const { runtime } = harness(['owner', 'conflict', 'owner']);
    await runtime.start();

    expect(runtime.standDown()).toBe(true);
    expect(runtime.standDown()).toBe(false);

    await vi.waitFor(() => expect(runtime.currentState()).toBe('ready'));
    await runtime.stop();
  });
});

/**
 * Ending a process is only ever offered where Homebridge would bring it back, which the process title states.
 *
 * The main process wears the plain title and is not respawned, so ending it would take every other plugin down
 * with it. Anything unrecognised is treated as the main process, so a host that titles its processes differently
 * loses the offer rather than the bridge.
 */
describe('child bridge recognition', () => {
  it('recognises only a child bridge as replaceable', () => {
    expect(isChildBridgeTitle('homebridge: @homebridge-plugins/homebridge-eufy')).toBe(true);
    expect(isChildBridgeTitle('homebridge: some other plugin')).toBe(true);
    expect(isChildBridgeTitle('homebridge')).toBe(false);
    expect(isChildBridgeTitle('homebridge-config-ui-x')).toBe(false);
    expect(isChildBridgeTitle('node')).toBe(false);
    expect(isChildBridgeTitle('')).toBe(false);
  });
});

/** A runtime that nobody stopped comes back on its own, except where only a new sign-in can help. */
describe('a runtime retrying a start that did not succeed', () => {
  function harness(options: { conflicts?: number; failures?: number; expired?: boolean } = {}) {
    const config = parseConfig({
      platform: 'HomebridgeEufy',
      username: 'runtime@example.invalid',
      password: 'persisted-password',
    });
    let conflicts = options.conflicts ?? 0;
    let failures = options.failures ?? 0;
    const acquire = vi.fn(async () =>
      conflicts-- > 0
        ? {
            state: 'owner-conflict' as const,
            owner: { acquiredAt: '2026-09-01T00:00:00.000Z', kind: 'temporary-authentication' as const, pid: 4242 },
          }
        : { state: 'owner' as const, lease: { release: releaseLease }, recovered: false },
    );
    const client: SdkClient = {
      start: vi.fn(async () => {
        if (failures-- > 0) {
          throw new Error('synthetic start failure');
        }
        return options.expired
          ? { state: 'authentication-required' as const }
          : {
              state: 'ready' as const,
              registry: new Map([['synthetic-current', sdkDevice('synthetic-current')]]),
              snapshot: snapshot('synthetic-current'),
            };
      }),
      stop: vi.fn(async () => undefined),
    };
    const runtime = new RuntimeOwner({ error: vi.fn(), warn: vi.fn() }, config, () => client, {
      storageRoot: '/synthetic-runtime',
      channel: { open: vi.fn(async () => true), close: vi.fn() },
      ownership: { acquire },
      persistence: {
        active: vi.fn(async () => ({
          account: 'runtime@example.invalid',
          generation: 'synthetic-generation',
          configuration: { load: () => config },
          session: { load: () => session(), save: vi.fn(), clear: vi.fn() },
          push: { load: () => null, save: vi.fn(), clear: vi.fn() },
          snapshot: { load: () => snapshot('synthetic-current'), save: vi.fn() },
        })),
      },
      statusPublisher: { start: vi.fn(() => true), update: vi.fn(() => true), stop: vi.fn() },
    });
    return { acquire, client, runtime };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('takes a session held at boot once it is free', async () => {
    vi.useFakeTimers();
    const { client, runtime } = harness({ conflicts: 2 });
    await runtime.start();
    expect(runtime.currentState()).toBe('owner-conflict');

    await vi.advanceTimersByTimeAsync(40_000);

    expect(runtime.currentState()).toBe('ready');
    expect(client.start).toHaveBeenCalledOnce();
    await runtime.stop();
  });

  it('waits longer after each failed start', async () => {
    vi.useFakeTimers();
    const { client, runtime } = harness({ failures: 3 });
    await runtime.start();

    for (const [attempts, wait] of [10_000, 30_000, 300_000].entries()) {
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(client.start).toHaveBeenCalledTimes(attempts + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(client.start).toHaveBeenCalledTimes(attempts + 2);
    }

    expect(runtime.currentState()).toBe('ready');
    await runtime.stop();
  });

  it('never retries a refused session', async () => {
    vi.useFakeTimers();
    const { acquire, client, runtime } = harness({ failures: 1, expired: true });
    await runtime.start();

    await vi.advanceTimersByTimeAsync(60 * 60_000);

    expect(runtime.currentState()).toBe('authentication-required');
    expect(client.start).toHaveBeenCalledTimes(2);
    expect(acquire).toHaveBeenCalledTimes(2);
    await runtime.stop();
  });
});
