import type { AnyDeviceEvent, Device, VacuumActivity } from '@mega-yfue/eufy-sdk';
import type { MatterAccessory } from 'homebridge';

import { indexDeviceEvidence, satisfiesMemberRequirements } from '../device/member-evidence.js';
import type { DeviceMemberEvidence } from '../device/member-evidence.js';
import type { CompleteDeviceSnapshot } from '../device/snapshot.js';
import { operationFailure, type OperationFailure } from './device-control.js';

/** The SDK members that make a device a controllable robot vacuum: start, pause and return to the dock. */
const VACUUM_REQUIREMENTS = (['startCleaning', 'pauseCleaning', 'returnToDock'] as const).map(
  (verb) => ({ id: `vacuum_clean.${verb}.momentary-action`, kind: 'momentary-action' }) as const,
);

/** Matter `RvcOperationalState.OperationalState` for each SDK activity; `unknown` is never presented. */
const OPERATIONAL_STATE: Readonly<Record<Exclude<VacuumActivity, 'unknown'>, number>> = {
  idle: 0,
  cleaning: 1,
  paused: 2,
  error: 3,
  returning: 0x40,
  docked: 0x42,
};

/** The two Matter run modes, tagged `Idle` (0x4000) and `Cleaning` (0x4001) as the RVC device type requires. */
const RUN_MODES = [
  { label: 'Idle', mode: 0, modeTags: [{ value: 0x4000 }] },
  { label: 'Cleaning', mode: 1, modeTags: [{ value: 0x4001 }] },
];

/** Whether one device's indexed evidence admits it as a Matter robot vacuum. */
export function admitsVacuum(evidence: ReadonlyMap<string, DeviceMemberEvidence>): boolean {
  return satisfiesMemberRequirements(evidence, VACUUM_REQUIREMENTS);
}

/** The Homebridge Matter operations a vacuum representation needs, absent when the bridge has Matter off. */
export interface MatterVacuumHost {
  readonly deviceType: MatterAccessory['deviceType'];
  uuid(serial: string): string;
  register(accessory: MatterAccessory): Promise<void>;
  unregister(accessory: MatterAccessory): Promise<void>;
  update(uuid: string, cluster: string, state: Record<string, unknown>): Promise<void>;
}

/** The complete-registry and event seam the vacuum representation follows. */
export interface VacuumSource {
  currentRegistry(): { registry: ReadonlyMap<string, Device>; snapshot: CompleteDeviceSnapshot } | undefined;
  subscribeRegistry(
    listener: (view: { registry: ReadonlyMap<string, Device>; snapshot: CompleteDeviceSnapshot }) => void,
  ): () => void;
  subscribeEvents(listener: (event: AnyDeviceEvent) => void): () => void;
}

/**
 * The conditions this representation states: vacuums are not on the bridge, Matter off or paired on their own; and
 * one Matter command the SDK refused, cleared by that command's next acknowledgement.
 */
type VacuumDiagnostic =
  | { code: 'vacuum-matter'; active: boolean; reason: 'disabled' | 'pair-separately' | 'recovered' }
  | ({
      code: 'vacuum-operation-failed';
      capability: 'vacuum_clean' | 'locate';
      member: Verb;
      active: boolean;
      reason: 'operation-failure' | 'recovered';
    } & Partial<OperationFailure>);

/** Every SDK operation a Matter command reaches; `locate` answers Identify. */
type Verb = 'startCleaning' | 'pauseCleaning' | 'returnToDock' | 'resumeCleaning' | 'locate';

/** The `homekit-log` record of one command the SDK acknowledged, or of the state presented to Home. */
type VacuumTrace = { adapter: 'vacuum.clean'; serial: string; event: string; observation: 'valid'; code?: number };

/** The `homekit-log` event naming each acknowledged command. */
const COMMAND_TRACES: Readonly<Record<Verb, string>> = {
  startCleaning: 'start-cleaning',
  pauseCleaning: 'pause-cleaning',
  resumeCleaning: 'resume-cleaning',
  returnToDock: 'return-to-dock',
  locate: 'locate',
};

/** What an acknowledged command projects until the next observation replaces it. */
type Projected = 'cleaning' | 'paused' | 'returning';

/**
 * Represents every admitted robot vacuum as a Matter robotic vacuum cleaner, and returns its stop.
 *
 * A command acknowledged by the SDK presents the state it asked for, which the next observation replaces: Homebridge
 * refuses a pause, resume or go-home that contradicts the presented state. A `paused` robot shows run mode Idle, so
 * Home's Stop holds. The accessory lives on its own Matter server, so withdrawn evidence does not unregister it, which
 * would lose its pairing; only a serial gone from a non-empty registry or hidden by the user does.
 */
export function representVacuums(
  source: VacuumSource,
  host: MatterVacuumHost | undefined,
  diagnose: (diagnostic: VacuumDiagnostic, serials: readonly string[]) => void,
  hidden: (serial: string) => boolean,
  trace: (trace: VacuumTrace) => void = () => {},
): () => void {
  const represented = new Map<string, { device: Device; accessory: MatterAccessory }>();

  const present = (serial: string, projected?: Projected): void => {
    const entry = represented.get(serial);
    const vacuum = entry && host ? entry.device.vacuumClean?.() : undefined;
    if (!entry || !host || !vacuum) return;
    const update = (cluster: string, state: Record<string, unknown>) =>
      void host.update(entry.accessory.UUID, cluster, state).catch(() => {});
    const activity = projected ?? vacuum.activity;
    if (activity !== undefined && activity !== 'unknown') {
      trace({
        adapter: 'vacuum.clean',
        serial,
        event: 'vacuum-state',
        observation: 'valid',
        code: OPERATIONAL_STATE[activity],
      });
      update('rvcOperationalState', { operationalState: OPERATIONAL_STATE[activity] });
      update('rvcRunMode', { currentMode: activity === 'cleaning' ? 1 : 0 });
    }
    if (!projected && typeof vacuum.battery === 'number') {
      update('powerSource', { batPercentRemaining: Math.round(vacuum.battery * 2) });
    }
  };

  const act = async (serial: string, verb: Verb, projected?: Projected) => {
    const device = represented.get(serial)?.device;
    const vacuum = device?.vacuumClean?.();
    const run =
      verb === 'locate'
        ? device?.locate?.()?.locate
        : (vacuum?.[verb] ?? (verb === 'resumeCleaning' ? vacuum?.startCleaning : undefined));
    if (!run) throw new Error(`${verb} is unavailable`);
    const condition = {
      code: 'vacuum-operation-failed',
      capability: verb === 'locate' ? 'locate' : 'vacuum_clean',
      member: verb,
    } as const;
    try {
      await run();
    } catch (cause) {
      diagnose({ ...condition, active: true, reason: 'operation-failure', ...operationFailure(cause) }, [serial]);
      throw cause;
    }
    diagnose({ ...condition, active: false, reason: 'recovered' }, [serial]);
    trace({ adapter: 'vacuum.clean', serial, event: COMMAND_TRACES[verb], observation: 'valid' });
    if (projected) present(serial, projected);
  };

  const reconcile = (view: { registry: ReadonlyMap<string, Device>; snapshot: CompleteDeviceSnapshot }): void => {
    if (view.registry.size === 0 && represented.size > 0) return;
    const admitted = view.snapshot.devices.filter(
      (manifest) => !hidden(manifest.sn) && admitsVacuum(indexDeviceEvidence(manifest).members),
    );
    diagnose(
      {
        code: 'vacuum-matter',
        active: admitted.length > 0,
        reason: admitted.length === 0 ? 'recovered' : host ? 'pair-separately' : 'disabled',
      },
      admitted.map((manifest) => manifest.sn),
    );
    if (!host) return;
    for (const manifest of admitted) {
      if (represented.has(manifest.sn)) continue;
      const device = view.registry.get(manifest.sn)!;
      const accessory: MatterAccessory = {
        UUID: host.uuid(manifest.sn),
        displayName: manifest.name,
        deviceType: host.deviceType,
        serialNumber: manifest.sn,
        manufacturer: 'eufy',
        model: manifest.model ?? manifest.modelName,
        context: {},
        clusters: {
          rvcRunMode: { supportedModes: RUN_MODES, currentMode: 0 },
          rvcOperationalState: {
            operationalStateList: Object.values(OPERATIONAL_STATE).map((operationalStateId) => ({
              operationalStateId,
            })),
            operationalState: OPERATIONAL_STATE.idle,
            operationalError: { errorStateId: 0 },
          },
          powerSource: { batPercentRemaining: null },
        },
        handlers: {
          rvcRunMode: {
            changeToMode: async ({ newMode }: { newMode: number }) => {
              if (newMode === 1) return act(manifest.sn, 'startCleaning', 'cleaning');
              if (represented.get(manifest.sn)?.device.vacuumClean?.()?.activity === 'cleaning') {
                await act(manifest.sn, 'pauseCleaning', 'paused');
              }
            },
          },
          rvcOperationalState: {
            pause: () => act(manifest.sn, 'pauseCleaning', 'paused'),
            resume: () => act(manifest.sn, 'resumeCleaning', 'cleaning'),
            goHome: () => act(manifest.sn, 'returnToDock', 'returning'),
          },
          ...(device.locate?.()?.locate ? { identify: { identify: () => act(manifest.sn, 'locate') } } : {}),
        },
      };
      represented.set(manifest.sn, { device, accessory });
      void host
        .register(accessory)
        .then(() => present(manifest.sn))
        .catch(() => {});
    }
    for (const [serial, entry] of represented) {
      const device = view.registry.get(serial);
      if (device && !hidden(serial)) {
        entry.device = device;
        continue;
      }
      represented.delete(serial);
      void host.unregister(entry.accessory).catch(() => {});
    }
  };

  const unsubscribeRegistry = source.subscribeRegistry(reconcile);
  const unsubscribeEvents = source.subscribeEvents((event) => {
    if (event.eventName === 'propertyChanged') present(event.deviceSn);
  });
  const current = source.currentRegistry();
  if (current) reconcile(current);
  return () => {
    unsubscribeRegistry();
    unsubscribeEvents();
  };
}
