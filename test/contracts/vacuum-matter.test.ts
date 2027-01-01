import type { AnyDeviceEvent, Device, DeviceManifest } from '@mega-yfue/eufy-sdk';
import type { MatterAccessory } from 'homebridge';
import { describe, expect, it, vi } from 'vitest';

import { reportHomeKitEvent } from '../../src/diagnostics.js';
import { describeHomeKitRepresentation } from '../../src/homekit/representation.js';
import { representVacuums, type MatterVacuumHost } from '../../src/homekit/vacuum.js';
import { answeredStatus } from '../../src/runtime/channel.js';
import { readDashboard } from '../../src/ui/dashboard.js';

const SERIAL = 'T2351P0000000000';

const manifest: DeviceManifest = {
  sn: SERIAL,
  name: 'Synthetic vacuum',
  model: 'T2351',
  modelName: 'Synthetic vacuum',
  codec: 'vacuum',
  source: 'inferred',
  bound: true,
  capabilities: ['vacuum_clean'],
  details: [
    {
      capability: 'vacuum_clean',
      accessor: 'vacuumClean',
      reads: [
        { accessor: 'activity', property: 'activity', type: 'string', writable: false },
        { accessor: 'battery', property: 'battery', type: 'number', writable: false },
      ],
      actions: ['startCleaning', 'pauseCleaning', 'returnToDock'].map((name) => ({ name, form: 'momentary' as const })),
      undescribedActions: [],
      events: ['propertyChanged'],
    },
  ],
};

function fleet(details = manifest.details) {
  const vacuum = {
    activity: 'cleaning',
    battery: 80,
    startCleaning: vi.fn(async () => {}),
    pauseCleaning: vi.fn(async () => {}),
    returnToDock: vi.fn(async () => {}),
    locate: vi.fn(async () => {}),
  };
  const device = { sn: SERIAL, vacuumClean: () => vacuum, locate: () => vacuum } as unknown as Device;
  let emit: (event: AnyDeviceEvent) => void = () => {};
  let publish: (view: never) => void = () => {};
  const registry = new Map([[SERIAL, device]]);
  const view = (devices: DeviceManifest[]) =>
    ({ registry, snapshot: { version: 1, complete: true, devices } }) as never;
  const source = {
    currentRegistry: () => view([{ ...manifest, details }]),
    subscribeRegistry: (listener: (view: never) => void) => ((publish = listener), () => {}),
    subscribeEvents: (listener: (event: AnyDeviceEvent) => void) => ((emit = listener), () => {}),
  };
  return {
    vacuum,
    registry,
    source,
    emit: (event: AnyDeviceEvent) => emit(event),
    publish: (devices: DeviceManifest[], present = true) => {
      if (!present) registry.delete(SERIAL);
      publish(view(devices));
    },
  };
}

function matterHost() {
  const registered: MatterAccessory[] = [];
  const unregister = vi.fn(async () => {});
  const update = vi.fn(async () => {});
  const host: MatterVacuumHost = {
    deviceType: 'rvc' as never,
    uuid: (serial) => `uuid-${serial}`,
    register: async (accessory) => void registered.push(accessory),
    unregister,
    update,
  };
  return { host, registered, unregister, update };
}

const settled = () => new Promise((resolve) => setImmediate(resolve));

/**
 * A robot vacuum with the SDK's start, pause and return-to-dock actions is represented as a Matter robotic vacuum
 * cleaner whose commands reach those actions and whose state follows the device's own activity and battery; on a
 * bridge without Matter nothing is registered and the vacuum is named in one condition carrying the remedy.
 */
describe('Matter robot vacuum representation', () => {
  it('registers an evidenced vacuum, routes its commands, and presents its observations', async () => {
    const { vacuum, source, emit } = fleet();
    const registered: MatterAccessory[] = [];
    const update = vi.fn(async () => {});
    const host: MatterVacuumHost = {
      deviceType: 'rvc' as never,
      uuid: (serial) => `uuid-${serial}`,
      register: async (accessory) => void registered.push(accessory),
      unregister: async () => {},
      update,
    };
    const diagnose = vi.fn();

    representVacuums(source, host, diagnose, () => false);
    await new Promise((resolve) => setImmediate(resolve));

    expect(registered).toHaveLength(1);
    expect(registered[0]).toMatchObject({ UUID: `uuid-${SERIAL}`, deviceType: 'rvc' });
    expect(update).toHaveBeenCalledWith(`uuid-${SERIAL}`, 'rvcOperationalState', { operationalState: 1 });
    expect(update).toHaveBeenCalledWith(`uuid-${SERIAL}`, 'powerSource', { batPercentRemaining: 160 });

    await registered[0]!.handlers!.rvcOperationalState!.goHome!(undefined);
    await registered[0]!.handlers!.rvcRunMode!.changeToMode!({ newMode: 1 });
    expect(vacuum.returnToDock).toHaveBeenCalledOnce();
    expect(vacuum.startCleaning).toHaveBeenCalledOnce();

    vacuum.activity = 'docked';
    emit({ eventName: 'propertyChanged', deviceSn: SERIAL, property: 'activity' } as AnyDeviceEvent);
    expect(update).toHaveBeenCalledWith(`uuid-${SERIAL}`, 'rvcOperationalState', { operationalState: 0x42 });
    expect(update).toHaveBeenCalledWith(`uuid-${SERIAL}`, 'rvcRunMode', { currentMode: 0 });
    expect(diagnose).toHaveBeenCalledWith({ code: 'vacuum-matter', active: true, reason: 'pair-separately' }, [SERIAL]);
    expect(describeHomeKitRepresentation(manifest)).toMatchObject({ represented: true, services: ['vacuum.matter'] });
  });

  it('presents the state a command asked for once the SDK acknowledges it, and keeps a stopped robot Idle', async () => {
    const { vacuum, source, emit } = fleet();
    const { host, registered, update } = matterHost();
    representVacuums(source, host, vi.fn(), () => false);
    await settled();
    const { rvcOperationalState, rvcRunMode } = registered[0]!.handlers!;

    await rvcOperationalState!.pause!(undefined);
    expect(update).toHaveBeenLastCalledWith(`uuid-${SERIAL}`, 'rvcRunMode', { currentMode: 0 });
    expect(update).toHaveBeenCalledWith(`uuid-${SERIAL}`, 'rvcOperationalState', { operationalState: 2 });
    await rvcOperationalState!.goHome!(undefined);
    expect(update).toHaveBeenCalledWith(`uuid-${SERIAL}`, 'rvcOperationalState', { operationalState: 0x40 });

    await rvcRunMode!.changeToMode!({ newMode: 0 });
    expect(vacuum.pauseCleaning).toHaveBeenCalledTimes(2);
    update.mockClear();
    vacuum.activity = 'paused';
    emit({ eventName: 'propertyChanged', deviceSn: SERIAL, property: 'activity' } as AnyDeviceEvent);
    expect(update).toHaveBeenCalledWith(`uuid-${SERIAL}`, 'rvcOperationalState', { operationalState: 2 });
    expect(update).toHaveBeenCalledWith(`uuid-${SERIAL}`, 'rvcRunMode', { currentMode: 0 });
  });

  it('sends pause only while the robot is cleaning and passes a refused pause to Matter', async () => {
    const { vacuum, source } = fleet();
    const { host, registered } = matterHost();
    representVacuums(source, host, vi.fn(), () => false);
    await settled();
    const { rvcRunMode } = registered[0]!.handlers!;

    vacuum.activity = 'docked';
    await rvcRunMode!.changeToMode!({ newMode: 0 });
    expect(vacuum.pauseCleaning).not.toHaveBeenCalled();

    vacuum.activity = 'cleaning';
    vacuum.pauseCleaning.mockRejectedValueOnce(new Error('refused'));
    await expect(rvcRunMode!.changeToMode!({ newMode: 0 })).rejects.toThrow('refused');
  });

  /** Identify makes the robot beep, and a command the SDK refuses is stated with its failure until one is acknowledged. */
  it('locates on Identify and states a refused command until the next acknowledgement', async () => {
    const { vacuum, source } = fleet();
    const { host, registered } = matterHost();
    const diagnose = vi.fn();
    representVacuums(source, host, diagnose, () => false);
    await settled();
    const { identify, rvcOperationalState } = registered[0]!.handlers!;

    await identify!.identify!({} as never);
    expect(vacuum.locate).toHaveBeenCalledOnce();

    vacuum.pauseCleaning.mockRejectedValueOnce(new Error('refused'));
    await expect(rvcOperationalState!.pause!(undefined)).rejects.toThrow('refused');
    const failed = { code: 'vacuum-operation-failed', capability: 'vacuum_clean', member: 'pauseCleaning' };
    expect(diagnose).toHaveBeenCalledWith(
      { ...failed, active: true, reason: 'operation-failure', failure: 'unclassified' },
      [SERIAL],
    );
    await rvcOperationalState!.pause!(undefined);
    expect(diagnose).toHaveBeenLastCalledWith({ ...failed, active: false, reason: 'recovered' }, [SERIAL]);
  });

  it("keeps a vacuum's pairing when its evidence is withdrawn from a complete snapshot", async () => {
    const { registry, source, publish } = fleet();
    const { host, unregister } = matterHost();
    representVacuums(source, host, vi.fn(), () => false);
    await settled();

    publish([{ ...manifest, details: [] }]);
    expect(unregister).not.toHaveBeenCalled();
    publish([], false);
    expect(unregister).not.toHaveBeenCalled();
    registry.set('synthetic-other', {} as Device);
    publish([], false);
    expect(unregister).toHaveBeenCalledOnce();
  });

  it('declares a battery before the first realtime report states one', async () => {
    const { source } = fleet([
      { ...manifest.details[0]!, reads: manifest.details[0]!.reads.filter(({ accessor }) => accessor !== 'battery') },
    ]);
    const { host, registered } = matterHost();
    representVacuums(source, host, vi.fn(), () => false);
    await settled();

    expect(registered[0]!.clusters).toHaveProperty('powerSource');
  });

  it('does not report a vacuum as represented where the bridge runs without Matter', async () => {
    expect(describeHomeKitRepresentation(manifest, false)).toMatchObject({ represented: false, services: [] });

    const updatedAt = new Date().toISOString();
    const status = { state: 'ready', status: 'connected', complete: true, updatedAt } as const;
    const dashboard = (matter: boolean) =>
      readDashboard(
        {
          read: async () =>
            ({
              ...status,
              version: 1,
              source: 'runtime',
              snapshot: { version: 1, complete: true, devices: [manifest] },
            }) as never,
        },
        Date.now,
        {},
        { read: async () => ({ ready: true, status: answeredStatus({ ...status, matter }) }) },
      );
    expect((await dashboard(false)).devices[0]).toMatchObject({ represented: false });
    expect((await dashboard(true)).devices[0]).toMatchObject({ represented: true });
  });

  it('states that Matter is off instead of representing a vacuum without it', () => {
    const { source } = fleet();
    const diagnose = vi.fn();

    representVacuums(source, undefined, diagnose, () => false);

    expect(diagnose).toHaveBeenCalledWith({ code: 'vacuum-matter', active: true, reason: 'disabled' }, [SERIAL]);
  });

  /** An acknowledged command and the state presented to Home each leave a `homekit-log` record naming no serial. */
  it('records each acknowledged command and each presented state', async () => {
    const { source } = fleet();
    const { host, registered } = matterHost();
    const debug = vi.fn();
    representVacuums(
      source,
      host,
      vi.fn(),
      () => false,
      (trace) => reportHomeKitEvent({ debug }, trace, () => 'accessory-00000000-0000-4000-8000-000000000000'),
    );
    await settled();

    await registered[0]!.handlers!.rvcOperationalState!.pause!(undefined);

    const records = debug.mock.calls.map(([line]) => JSON.parse(line as string));
    const base = {
      scope: 'homekit',
      level: 'debug',
      adapter: 'vacuum.clean',
      observation: 'valid',
      accessory: 'accessory-00000000-0000-4000-8000-000000000000',
    };
    expect(records).toEqual([
      { ...base, event: 'vacuum-state', code: 1 },
      { ...base, event: 'pause-cleaning' },
      { ...base, event: 'vacuum-state', code: 2 },
    ]);
    expect(JSON.stringify(records)).not.toContain(SERIAL);
  });
});
