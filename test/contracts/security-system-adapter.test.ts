import {
  ArmingMode,
  CapabilityNotSupportedError,
  CommandResultError,
  type AnyDeviceEvent,
  type ArmingActions,
} from '@mega-yfue/eufy-sdk';
import { Accessory, Characteristic, HAPStatus, HapStatusError, Service, uuid } from '@homebridge/hap-nodejs';
import type { PlatformAccessory } from 'homebridge';
import { describe, expect, it, vi } from 'vitest';

import {
  SECURITY_SYSTEM_ADAPTER,
  SECURITY_SYSTEM_ADAPTER_KEY,
  type SecuritySystemDiagnostic,
  type SecuritySystemSdkDevice,
} from '../../src/homekit/adapters/security-system.js';

const HAP = { Service, Characteristic, HAPStatus, HapStatusError };
/**
 * The SDK's own guard-mode labels, which is where the adapter reads what a wire value means.
 *
 * Keyed by the value the `mode` read answers with, exactly as the manifest carries it. Written out here rather
 * than derived, so a change to the vendor's vocabulary fails this contract instead of passing silently.
 */
const ARMING_MODE_LABELS = {
  '0': 'away',
  '1': 'home',
  '2': 'schedule',
  '3': 'custom1',
  '4': 'custom2',
  '5': 'custom3',
  '6': 'off',
  '47': 'geo',
  '63': 'disarmed',
} as const;

const ARMING_EVIDENCE = new Map(
  SECURITY_SYSTEM_ADAPTER.requires.map((requirement) => [
    requirement.id,
    requirement.id === 'arming.mode.read' ? { ...requirement, labels: ARMING_MODE_LABELS } : requirement,
  ]),
);

function accessory(): PlatformAccessory {
  return new Accessory(
    'Synthetic security system',
    uuid.generate('synthetic-security-system'),
  ) as unknown as PlatformAccessory;
}

/** Arming actions, with the house write the adapter is handed beside them. */
type ArmingFake = Partial<ArmingActions> & { setHouseMode?: (mode: string) => Promise<void> };

function armingDevice(actions: ArmingFake): SecuritySystemSdkDevice {
  return { arming: () => actions as ArmingActions };
}

function houseWrite(device: SecuritySystemSdkDevice) {
  const { setHouseMode } = (device.arming?.() ?? {}) as ArmingFake;
  return setHouseMode ? { setHouseMode } : {};
}

function attach(
  device: SecuritySystemSdkDevice,
  target: PlatformAccessory,
  diagnose: (diagnostic: SecuritySystemDiagnostic) => void = vi.fn(),
  armingModes?: Partial<Record<'home' | 'away' | 'night' | 'off', string>>,
) {
  return SECURITY_SYSTEM_ADAPTER.attach({
    device: device as never,
    ...houseWrite(device),
    evidence: ARMING_EVIDENCE,
    accessory: target,
    hap: HAP,
    ...(armingModes === undefined ? {} : { armingModes }),
    diagnose,
    observed: vi.fn(),
    persist: vi.fn(),
  });
}

function deferred(): { promise: Promise<void>; resolve(): void; reject(error: Error): void } {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('security-system capability adapter', () => {
  it('maps authoritative Home, Away, and Disarmed modes and exposes only those targets', async () => {
    const target = accessory();
    const setHouseMode = vi.fn(async () => undefined);
    const actions = { mode: 1, setHouseMode };
    const adapter = attach(armingDevice(actions), target);
    const service = target.getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!;
    const current = service.getCharacteristic(Characteristic.SecuritySystemCurrentState);
    const desired = service.getCharacteristic(Characteristic.SecuritySystemTargetState);

    expect(adapter).toBeDefined();
    await expect(current.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemCurrentState.STAY_ARM);
    await expect(desired.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemTargetState.STAY_ARM);
    expect(desired.props.validValues).toEqual([
      Characteristic.SecuritySystemTargetState.STAY_ARM,
      Characteristic.SecuritySystemTargetState.AWAY_ARM,
      Characteristic.SecuritySystemTargetState.DISARM,
    ]);

    await desired.handleSetRequest(Characteristic.SecuritySystemTargetState.AWAY_ARM);
    expect(setHouseMode).toHaveBeenCalledExactlyOnceWith(ArmingMode.away);

    actions.mode = 0;
    await expect(current.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemCurrentState.AWAY_ARM);
    actions.mode = 63;
    await expect(current.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemCurrentState.DISARMED);
  });

  /**
   * A station reports nine modes and HomeKit names four, so the five armed postures HomeKit cannot name read
   * as night and hold `StatusFault`. Answering the read is what keeps the accessory alive: a read that errors
   * takes the whole station to "No Response", which names the bridge instead of the mode.
   */
  it.each([
    [2, 'schedule'],
    [3, 'custom 1'],
    [4, 'custom 2'],
    [5, 'custom 3'],
    [47, 'geofencing'],
  ])('reads eufy mode %i (%s) as night and faults, rather than failing the read', async (mode) => {
    const target = accessory();
    const diagnostics: SecuritySystemDiagnostic[] = [];
    const setHouseMode = vi.fn(async () => undefined);
    const adapter = attach(armingDevice({ mode, setHouseMode }), target, (diagnostic) => diagnostics.push(diagnostic))!;
    const service = target.getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!;
    const current = service.getCharacteristic(Characteristic.SecuritySystemCurrentState);
    const desired = service.getCharacteristic(Characteristic.SecuritySystemTargetState);

    await expect(current.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemCurrentState.NIGHT_ARM);
    await expect(desired.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemTargetState.DISARM);
    expect(desired.props.validValues).not.toContain(Characteristic.SecuritySystemCurrentState.NIGHT_ARM);
    expect(service.getCharacteristic(Characteristic.StatusFault).value).toBe(Characteristic.StatusFault.GENERAL_FAULT);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'unsupported-arming-mode', member: 'mode', active: true, reason: 'unsupported' }),
    );
    expect(adapter.event?.({ eventName: 'armingModeChanged' } as AnyDeviceEvent)).toMatchObject({
      event: 'arming-mode-changed',
      observation: 'malformed',
    });
  });

  it('reads a station whose alarm system is switched off as disarmed', async () => {
    const target = accessory();
    const diagnostics: SecuritySystemDiagnostic[] = [];
    attach(armingDevice({ mode: 6, setHouseMode: vi.fn(async () => undefined) }), target, (diagnostic) =>
      diagnostics.push(diagnostic),
    );
    const service = target.getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!;

    await expect(service.getCharacteristic(Characteristic.SecuritySystemCurrentState).handleGetRequest()).resolves.toBe(
      Characteristic.SecuritySystemCurrentState.DISARMED,
    );
    expect(service.getCharacteristic(Characteristic.StatusFault).value).toBe(Characteristic.StatusFault.NO_FAULT);
    expect(diagnostics).not.toContainEqual(expect.objectContaining({ code: 'unsupported-arming-mode', active: true }));
  });

  /**
   * A mode nothing can be read from answers with the last state read exactly, and disarmed where the station
   * has reported none, because HomeKit has no way to show that a state is unknown other than not answering —
   * which costs the accessory.
   */
  it('answers an unreadable mode with the last exact state, and faults until one is read', async () => {
    const target = accessory();
    const diagnostics: SecuritySystemDiagnostic[] = [];
    const setHouseMode = vi.fn(async () => undefined);
    const actions = { mode: undefined as unknown as number, setHouseMode };
    const adapter = attach(armingDevice(actions), target, (diagnostic) => diagnostics.push(diagnostic))!;
    const service = target.getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!;
    const current = service.getCharacteristic(Characteristic.SecuritySystemCurrentState);
    const fault = service.getCharacteristic(Characteristic.StatusFault);

    await expect(current.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemCurrentState.DISARMED);
    expect(fault.value).toBe(Characteristic.StatusFault.GENERAL_FAULT);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'unsupported-arming-mode', member: 'mode', active: true, reason: 'missing' }),
    );

    actions.mode = 0;
    expect(adapter.event?.({ eventName: 'armingModeChanged' } as AnyDeviceEvent)).toMatchObject({
      event: 'arming-mode-changed',
      observation: 'valid',
    });
    await expect(current.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemCurrentState.AWAY_ARM);
    expect(fault.value).toBe(Characteristic.StatusFault.NO_FAULT);

    actions.mode = 'nonsense' as unknown as number;
    await expect(current.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemCurrentState.AWAY_ARM);
    expect(fault.value).toBe(Characteristic.StatusFault.GENERAL_FAULT);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'unsupported-arming-mode', member: 'mode', active: true, reason: 'malformed' }),
    );
  });

  /**
   * HomeKit names four states and a station reports nine, so a user assigns the pairing. An assignment makes the
   * mode read exactly; a house mode or a custom one makes its HomeKit state writable, and any other is reported.
   */
  it('reads the modes a user assigned to HomeKit states and writes only the settable ones', async () => {
    const target = accessory();
    const diagnose = vi.fn();
    const setHouseMode = vi.fn(async () => undefined);
    const actions = { mode: 2, setHouseMode };
    attach(armingDevice(actions), target, diagnose, { night: 'schedule', off: 'off' });
    const service = target.getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!;
    const current = service.getCharacteristic(Characteristic.SecuritySystemCurrentState);
    const desired = service.getCharacteristic(Characteristic.SecuritySystemTargetState);

    await expect(current.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemCurrentState.NIGHT_ARM);
    expect(service.getCharacteristic(Characteristic.StatusFault).value).toBe(Characteristic.StatusFault.NO_FAULT);
    expect(desired.props.validValues).toEqual([
      Characteristic.SecuritySystemTargetState.STAY_ARM,
      Characteristic.SecuritySystemTargetState.AWAY_ARM,
    ]);
    expect(diagnose).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'unsettable-arming-mode', active: true, reason: 'unsupported' }),
    );
    await expect(desired.handleSetRequest(Characteristic.SecuritySystemTargetState.NIGHT_ARM)).rejects.toBeDefined();
    expect(setHouseMode).not.toHaveBeenCalled();

    const settableTarget = accessory();
    diagnose.mockClear();
    attach(armingDevice({ mode: 2, setHouseMode }), settableTarget, diagnose, { night: ArmingMode.away });
    expect(diagnose).toHaveBeenCalledWith(expect.objectContaining({ code: 'unsettable-arming-mode', active: false }));
    await settableTarget
      .getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!
      .getCharacteristic(Characteristic.SecuritySystemTargetState)
      .handleSetRequest(Characteristic.SecuritySystemTargetState.NIGHT_ARM);
    expect(setHouseMode).toHaveBeenCalledExactlyOnceWith(ArmingMode.away);

    const customTarget = accessory();
    setHouseMode.mockClear();
    attach(armingDevice({ mode: 2, setHouseMode }), customTarget, vi.fn(), { night: 'custom2' });
    await customTarget
      .getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!
      .getCharacteristic(Characteristic.SecuritySystemTargetState)
      .handleSetRequest(Characteristic.SecuritySystemTargetState.NIGHT_ARM);
    expect(setHouseMode).toHaveBeenCalledExactlyOnceWith('custom2');
  });

  /** Two states may name one mode, and the first assignment in HomeKit's own order is what the station reads as. */
  it('reads a mode two HomeKit states name as the first of them', async () => {
    const target = accessory();
    attach(armingDevice({ mode: 1, setHouseMode: vi.fn(async () => undefined) }), target, vi.fn(), {
      night: ArmingMode.home,
    });
    const service = target.getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!;

    await expect(service.getCharacteristic(Characteristic.SecuritySystemCurrentState).handleGetRequest()).resolves.toBe(
      Characteristic.SecuritySystemCurrentState.STAY_ARM,
    );
  });

  /**
   * The wire values of a guard mode are the SDK's protocol facts, carried as the labels of its enumerated read.
   * Without them nothing here can say that a value means away, and guessing is what a support case cannot undo.
   */
  it('reports a fault rather than guessing when the SDK named no modes', async () => {
    const target = accessory();
    const diagnostics: SecuritySystemDiagnostic[] = [];
    SECURITY_SYSTEM_ADAPTER.attach({
      device: armingDevice({ mode: 0 }) as never,
      setHouseMode: vi.fn(async () => undefined),
      evidence: new Map(SECURITY_SYSTEM_ADAPTER.requires.map((requirement) => [requirement.id, requirement])),
      accessory: target,
      hap: HAP,
      diagnose: (diagnostic) => diagnostics.push(diagnostic as SecuritySystemDiagnostic),
      observed: vi.fn(),
      persist: vi.fn(),
    } as never);
    const service = target.getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!;

    await expect(service.getCharacteristic(Characteristic.SecuritySystemCurrentState).handleGetRequest()).resolves.toBe(
      Characteristic.SecuritySystemCurrentState.DISARMED,
    );
    expect(service.getCharacteristic(Characteristic.StatusFault).value).toBe(Characteristic.StatusFault.GENERAL_FAULT);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'unsupported-arming-mode', member: 'mode', active: true, reason: 'missing' }),
    );
  });

  it('keeps admitted controls available while a mode reads inexactly', async () => {
    const target = accessory();
    const setHouseMode = vi.fn(async () => undefined);
    const actions = { mode: 2, setHouseMode };
    const adapter = attach(armingDevice(actions), target)!;
    const service = target.getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!;
    const desired = service.getCharacteristic(Characteristic.SecuritySystemTargetState);

    await desired.handleSetRequest(Characteristic.SecuritySystemTargetState.DISARM);
    expect(setHouseMode).toHaveBeenCalledExactlyOnceWith(ArmingMode.disarmed);

    actions.mode = 63;
    expect(adapter.event?.({ eventName: 'armingModeChanged' } as AnyDeviceEvent)).toMatchObject({
      event: 'arming-mode-changed',
      observation: 'valid',
    });
    await expect(service.getCharacteristic(Characteristic.SecuritySystemCurrentState).handleGetRequest()).resolves.toBe(
      Characteristic.SecuritySystemCurrentState.DISARMED,
    );
    expect(service.getCharacteristic(Characteristic.StatusFault).value).toBe(Characteristic.StatusFault.NO_FAULT);
  });

  it.each(['delayed', 'triggered'] as const)(
    'reports a %s alarm immediately and holds it until a stop or an arming observation',
    async (phase) => {
      vi.useFakeTimers();
      const target = accessory();
      const actions = { mode: 1, setHouseMode: vi.fn(async () => undefined) };
      const adapter = attach(armingDevice(actions), target)!;
      const service = target.getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!;
      const current = service.getCharacteristic(Characteristic.SecuritySystemCurrentState);
      const alarmType = service.getCharacteristic(Characteristic.SecuritySystemAlarmType);

      expect(adapter.event?.({ eventName: 'alarm', phase } as AnyDeviceEvent)).toMatchObject({
        event: 'security-system-alarm',
        observation: 'valid',
      });
      await expect(current.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemCurrentState.ALARM_TRIGGERED);
      expect(current.value).toBe(Characteristic.SecuritySystemCurrentState.ALARM_TRIGGERED);
      expect(alarmType.value).toBe(Characteristic.SecuritySystemAlarmType.UNKNOWN);

      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await expect(current.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemCurrentState.ALARM_TRIGGERED);

      actions.mode = 0;
      adapter.event?.({ eventName: 'armingModeChanged' } as AnyDeviceEvent);
      await expect(current.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemCurrentState.AWAY_ARM);
      expect(alarmType.value).toBe(Characteristic.SecuritySystemAlarmType.NO_ALARM);
      vi.useRealTimers();
    },
  );

  /** A stopped alarm hands the current state back to the arming mode the station still reads. */
  it('clears a triggered alarm when the station reports it stopped', async () => {
    const target = accessory();
    const adapter = attach(armingDevice({ mode: 1, setHouseMode: vi.fn(async () => undefined) }), target)!;
    const service = target.getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!;
    const current = service.getCharacteristic(Characteristic.SecuritySystemCurrentState);

    adapter.event?.({ eventName: 'alarm', phase: 'triggered' } as AnyDeviceEvent);
    expect(adapter.event?.({ eventName: 'alarm', phase: 'stopped' } as AnyDeviceEvent)).toMatchObject({
      event: 'security-system-alarm',
      observation: 'valid',
    });
    expect(current.value).toBe(Characteristic.SecuritySystemCurrentState.STAY_ARM);
    await expect(current.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemCurrentState.STAY_ARM);
    expect(service.getCharacteristic(Characteristic.SecuritySystemAlarmType).value).toBe(
      Characteristic.SecuritySystemAlarmType.NO_ALARM,
    );
  });

  it('projects only the target until a matching or conflicting authoritative observation arrives', async () => {
    const target = accessory();
    const operation = deferred();
    const actions = { mode: 1, setHouseMode: vi.fn(() => operation.promise) };
    const adapter = attach(armingDevice(actions), target)!;
    const service = target.getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!;
    const current = service.getCharacteristic(Characteristic.SecuritySystemCurrentState);
    const desired = service.getCharacteristic(Characteristic.SecuritySystemTargetState);

    const write = desired.handleSetRequest(Characteristic.SecuritySystemTargetState.AWAY_ARM);
    await vi.waitFor(() => expect(actions.setHouseMode).toHaveBeenCalledExactlyOnceWith(ArmingMode.away));
    await expect(current.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemCurrentState.STAY_ARM);
    await expect(desired.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemTargetState.AWAY_ARM);
    operation.resolve();
    await write;

    actions.mode = 63;
    adapter.event?.({ eventName: 'armingModeChanged' } as AnyDeviceEvent);
    await expect(current.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemCurrentState.DISARMED);
    await expect(desired.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemTargetState.DISARM);

    await desired.handleSetRequest(Characteristic.SecuritySystemTargetState.AWAY_ARM);
    actions.mode = 0;
    adapter.event?.({ eventName: 'armingModeChanged' } as AnyDeviceEvent);
    await expect(current.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemCurrentState.AWAY_ARM);
    await expect(desired.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemTargetState.AWAY_ARM);
  });

  it('maps operation failures and blocks a typed absent operation until capability withdrawal', async () => {
    const failedTarget = accessory();
    const failure = vi.fn(async () => {
      throw new Error('synthetic operation failure');
    });
    attach(armingDevice({ mode: 1, setHouseMode: failure }), failedTarget);
    const failedDesired = failedTarget
      .getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!
      .getCharacteristic(Characteristic.SecuritySystemTargetState);

    await expect(failedDesired.handleSetRequest(Characteristic.SecuritySystemTargetState.AWAY_ARM)).rejects.toBe(
      HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );

    const target = accessory();
    const absent = vi.fn(async () => {
      throw new CapabilityNotSupportedError('synthetic-device', 'mode');
    });
    const firstAttachment = attach(armingDevice({ mode: 1, setHouseMode: absent }), target)!;
    const desired = target
      .getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!
      .getCharacteristic(Characteristic.SecuritySystemTargetState);

    await expect(desired.handleSetRequest(Characteristic.SecuritySystemTargetState.AWAY_ARM)).rejects.toBe(
      HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE,
    );
    await expect(desired.handleSetRequest(Characteristic.SecuritySystemTargetState.DISARM)).rejects.toBe(
      HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE,
    );
    expect(absent).toHaveBeenCalledOnce();

    const replacementSet = vi.fn(async () => undefined);
    const replacement = attach(armingDevice({ mode: 1, setHouseMode: replacementSet }), target)!;
    firstAttachment.detach?.();
    await expect(desired.handleSetRequest(Characteristic.SecuritySystemTargetState.DISARM)).rejects.toBe(
      HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE,
    );
    expect(replacementSet).not.toHaveBeenCalled();
    expect(
      target
        .getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!
        .getCharacteristic(Characteristic.StatusFault).value,
    ).toBe(Characteristic.StatusFault.GENERAL_FAULT);

    replacement.detach?.();
    attach(armingDevice({ mode: 1, setHouseMode: replacementSet }), target);
    await target
      .getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!
      .getCharacteristic(Characteristic.SecuritySystemTargetState)
      .handleSetRequest(Characteristic.SecuritySystemTargetState.DISARM);
    expect(replacementSet).toHaveBeenCalledOnce();
  });

  it('holds one unsettled attempt without timing it out and faults an acknowledgement unreconciled after 60 seconds', async () => {
    vi.useFakeTimers();
    const timedOutTarget = accessory();
    const timedOutOperation = vi.fn(() => new Promise<void>(() => undefined));
    const timedOutDiagnostics: SecuritySystemDiagnostic[] = [];
    attach(armingDevice({ mode: 1, setHouseMode: timedOutOperation }), timedOutTarget, (diagnostic) =>
      timedOutDiagnostics.push(diagnostic),
    );
    const timedOutDesired = timedOutTarget
      .getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!
      .getCharacteristic(Characteristic.SecuritySystemTargetState);
    const timedOutWrite = timedOutDesired.handleSetRequest(Characteristic.SecuritySystemTargetState.AWAY_ARM);

    await vi.advanceTimersByTimeAsync(30_000);
    await expect(timedOutWrite).resolves.toBeUndefined();
    expect(timedOutDiagnostics.filter(({ active }) => active)).toEqual([]);
    expect(timedOutDesired.value).toBe(Characteristic.SecuritySystemTargetState.AWAY_ARM);
    expect(timedOutOperation).toHaveBeenCalledOnce();

    const target = accessory();
    const diagnostics: SecuritySystemDiagnostic[] = [];
    attach(armingDevice({ mode: 1, setHouseMode: vi.fn(async () => undefined) }), target, (diagnostic) =>
      diagnostics.push(diagnostic),
    );
    const service = target.getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!;
    await service
      .getCharacteristic(Characteristic.SecuritySystemTargetState)
      .handleSetRequest(Characteristic.SecuritySystemTargetState.AWAY_ARM);

    await vi.advanceTimersByTimeAsync(59_999);
    expect(diagnostics.some(({ code, active }) => code === 'arming-reconciliation-expired' && active)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'arming-reconciliation-expired', member: 'mode', active: true }),
    );
    expect(service.getCharacteristic(Characteristic.StatusFault).value).toBe(Characteristic.StatusFault.GENERAL_FAULT);
    vi.useRealTimers();
  });

  /**
   * A station that applies a mode in seconds is answered before HAP flags the write as slow, as accepted and
   * without a diagnostic: the target holds the projection while the current state keeps the observation.
   */
  it('answers a slow mode change before three seconds and reports nothing', async () => {
    vi.useFakeTimers();
    const target = accessory();
    const operation = deferred();
    const diagnostics: SecuritySystemDiagnostic[] = [];
    const actions = { mode: 63, setHouseMode: vi.fn(() => operation.promise) };
    const adapter = attach(armingDevice(actions), target, (diagnostic) => diagnostics.push(diagnostic))!;
    const service = target.getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!;
    const current = service.getCharacteristic(Characteristic.SecuritySystemCurrentState);
    const desired = service.getCharacteristic(Characteristic.SecuritySystemTargetState);
    let answered = false;
    void desired.handleSetRequest(Characteristic.SecuritySystemTargetState.AWAY_ARM).then(() => (answered = true));

    await vi.advanceTimersByTimeAsync(2_999);
    expect(answered).toBe(true);
    await expect(desired.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemTargetState.AWAY_ARM);
    await expect(current.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemCurrentState.DISARMED);
    expect(current.value).toBe(Characteristic.SecuritySystemCurrentState.DISARMED);

    await vi.advanceTimersByTimeAsync(2_001);
    operation.resolve();
    actions.mode = 0;
    adapter.event?.({ eventName: 'armingModeChanged' } as AnyDeviceEvent);
    await vi.advanceTimersByTimeAsync(0);
    expect(current.value).toBe(Characteristic.SecuritySystemCurrentState.AWAY_ARM);
    expect(diagnostics.filter(({ active }) => active)).toEqual([]);
    vi.useRealTimers();
  });

  /** A rejection after HomeKit was answered is the failure: diagnosed, and the target re-read from the station. */
  it('diagnoses a mode change rejected after HomeKit was answered and restores the observed target', async () => {
    vi.useFakeTimers();
    const target = accessory();
    const operation = deferred();
    const diagnostics: SecuritySystemDiagnostic[] = [];
    attach(armingDevice({ mode: 63, setHouseMode: vi.fn(() => operation.promise) }), target, (diagnostic) =>
      diagnostics.push(diagnostic),
    );
    const desired = target
      .getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!
      .getCharacteristic(Characteristic.SecuritySystemTargetState);
    const write = desired.handleSetRequest(Characteristic.SecuritySystemTargetState.AWAY_ARM);
    await vi.advanceTimersByTimeAsync(2_500);
    await expect(write).resolves.toBeUndefined();

    operation.reject(new Error('synthetic station refusal'));
    await vi.advanceTimersByTimeAsync(0);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'arming-operation-failed', active: true, reason: 'operation-failure' }),
    );
    expect(desired.value).toBe(Characteristic.SecuritySystemTargetState.DISARM);
    vi.useRealTimers();
  });

  it('answers a mode change rejected before the answer bound with the error', async () => {
    vi.useFakeTimers();
    const target = accessory();
    const operation = deferred();
    attach(armingDevice({ mode: 63, setHouseMode: vi.fn(() => operation.promise) }), target);
    const desired = target
      .getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!
      .getCharacteristic(Characteristic.SecuritySystemTargetState);
    const write = expect(desired.handleSetRequest(Characteristic.SecuritySystemTargetState.AWAY_ARM)).rejects.toBe(
      HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    operation.reject(new Error('synthetic station refusal'));
    await vi.advanceTimersByTimeAsync(0);
    await write;
    vi.useRealTimers();
  });

  /** The house write sends nothing to a station already in the mode, so no observation follows and none is owed. */
  it('confirms a write to the mode a station already reads without waiting for an observation', async () => {
    vi.useFakeTimers();
    const target = accessory();
    const diagnostics: SecuritySystemDiagnostic[] = [];
    attach(armingDevice({ mode: 0, setHouseMode: vi.fn(async () => undefined) }), target, (diagnostic) =>
      diagnostics.push(diagnostic),
    );
    await target
      .getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!
      .getCharacteristic(Characteristic.SecuritySystemTargetState)
      .handleSetRequest(Characteristic.SecuritySystemTargetState.AWAY_ARM);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(diagnostics.some(({ code, active }) => code === 'arming-reconciliation-expired' && active)).toBe(false);
    vi.useRealTimers();
  });

  it('serializes arming controls and coalesces queued requests to the newest target', async () => {
    const target = accessory();
    const operations = [deferred(), deferred()];
    const setHouseMode = vi
      .fn<(mode: ArmingMode) => Promise<void>>()
      .mockImplementationOnce(() => operations[0]!.promise)
      .mockImplementationOnce(() => operations[1]!.promise);
    attach(armingDevice({ mode: 1, setHouseMode }), target);
    const desired = target
      .getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!
      .getCharacteristic(Characteristic.SecuritySystemTargetState);

    const first = desired.handleSetRequest(Characteristic.SecuritySystemTargetState.AWAY_ARM);
    const superseded = desired.handleSetRequest(Characteristic.SecuritySystemTargetState.DISARM);
    const newest = desired.handleSetRequest(Characteristic.SecuritySystemTargetState.STAY_ARM);
    await vi.waitFor(() => expect(setHouseMode).toHaveBeenCalledTimes(1));

    operations[0]!.resolve();
    await first;
    await vi.waitFor(() => expect(setHouseMode).toHaveBeenCalledTimes(2));
    expect(setHouseMode.mock.calls).toEqual([[ArmingMode.away], [ArmingMode.home]]);

    operations[1]!.resolve();
    await expect(Promise.all([superseded, newest])).resolves.toEqual([undefined, undefined]);
  });

  it('does not overlap a queued control with a timed-out SDK operation', async () => {
    vi.useFakeTimers();
    const target = accessory();
    const operations = [deferred(), deferred()];
    const setHouseMode = vi
      .fn<(mode: ArmingMode) => Promise<void>>()
      .mockImplementationOnce(() => operations[0]!.promise)
      .mockImplementationOnce(() => operations[1]!.promise);
    attach(armingDevice({ mode: 1, setHouseMode }), target);
    const desired = target
      .getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!
      .getCharacteristic(Characteristic.SecuritySystemTargetState);

    const first = desired.handleSetRequest(Characteristic.SecuritySystemTargetState.AWAY_ARM);
    const firstFailure = expect(first).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    const queued = desired.handleSetRequest(Characteristic.SecuritySystemTargetState.DISARM);
    await vi.advanceTimersByTimeAsync(7_000);
    await firstFailure;
    expect(setHouseMode).toHaveBeenCalledExactlyOnceWith(ArmingMode.away);

    operations[0]!.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(setHouseMode.mock.calls).toEqual([[ArmingMode.away], [ArmingMode.disarmed]]);
    operations[1]!.resolve();
    await queued;
    vi.useRealTimers();
  });

  /** A station that lands its mode after eleven seconds is not a failure: nothing is reported and Current converges. */
  it('reports nothing for a mode change the SDK settles after eleven seconds', async () => {
    vi.useFakeTimers();
    const target = accessory();
    const operation = deferred();
    const diagnostics: SecuritySystemDiagnostic[] = [];
    const actions = { mode: 63, setHouseMode: vi.fn(() => operation.promise) };
    const adapter = attach(armingDevice(actions), target, (diagnostic) => diagnostics.push(diagnostic))!;
    const service = target.getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!;
    const current = service.getCharacteristic(Characteristic.SecuritySystemCurrentState);
    const desired = service.getCharacteristic(Characteristic.SecuritySystemTargetState);
    const write = desired.handleSetRequest(Characteristic.SecuritySystemTargetState.AWAY_ARM);

    await vi.advanceTimersByTimeAsync(11_000);
    await expect(write).resolves.toBeUndefined();
    expect(desired.value).toBe(Characteristic.SecuritySystemTargetState.AWAY_ARM);
    expect(current.value).toBe(Characteristic.SecuritySystemCurrentState.DISARMED);
    operation.resolve();
    actions.mode = 0;
    adapter.event?.({ eventName: 'armingModeChanged' } as AnyDeviceEvent);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(current.value).toBe(Characteristic.SecuritySystemCurrentState.AWAY_ARM);
    expect(desired.value).toBe(Characteristic.SecuritySystemTargetState.AWAY_ARM);
    expect(diagnostics.filter(({ active }) => active)).toEqual([]);
    expect(service.getCharacteristic(Characteristic.StatusFault).value).toBe(Characteristic.StatusFault.NO_FAULT);
    vi.useRealTimers();
  });

  it('keeps an in-flight control attached while a complete observation replaces the adapter handle', async () => {
    const target = accessory();
    const operation = deferred();
    const firstAttachment = attach(armingDevice({ mode: 1, setHouseMode: vi.fn(() => operation.promise) }), target)!;
    const desired = target
      .getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!
      .getCharacteristic(Characteristic.SecuritySystemTargetState);
    const write = desired.handleSetRequest(Characteristic.SecuritySystemTargetState.AWAY_ARM);

    attach(armingDevice({ mode: 63, setHouseMode: vi.fn(async () => undefined) }), target);
    firstAttachment.detach?.();
    operation.resolve();

    await expect(write).resolves.toBeUndefined();
    await expect(desired.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemTargetState.DISARM);
  });

  it('does not restore a queued projection reconciled by a later observation', async () => {
    const target = accessory();
    const operations = [deferred(), deferred()];
    const actions = {
      mode: 1,
      setHouseMode: vi
        .fn<(mode: ArmingMode) => Promise<void>>()
        .mockImplementationOnce(() => operations[0]!.promise)
        .mockImplementationOnce(() => operations[1]!.promise),
    };
    const adapter = attach(armingDevice(actions), target)!;
    const desired = target
      .getServiceById(Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY)!
      .getCharacteristic(Characteristic.SecuritySystemTargetState);
    const first = desired.handleSetRequest(Characteristic.SecuritySystemTargetState.AWAY_ARM);
    const queued = desired.handleSetRequest(Characteristic.SecuritySystemTargetState.DISARM);

    actions.mode = 1;
    adapter.event?.({ eventName: 'armingModeChanged' } as AnyDeviceEvent);
    operations[0]!.resolve();
    await first;
    await vi.waitFor(() => expect(actions.setHouseMode).toHaveBeenCalledTimes(2));
    operations[1]!.resolve();
    await queued;

    await expect(desired.handleGetRequest()).resolves.toBe(Characteristic.SecuritySystemTargetState.STAY_ARM);
  });

  it('reports an arming capability whose typed operation is absent as unavailable', () => {
    const target = accessory();
    const diagnose = vi.fn();

    expect(attach(armingDevice({}), target, diagnose)).toBeUndefined();

    expect(diagnose).toHaveBeenCalledWith({
      code: 'arming-capability-unavailable',
      capability: 'arming',
      member: 'mode',
      active: true,
      reason: 'missing',
    });
  });

  it('reports an arming write the station refused as a failed operation', async () => {
    const target = accessory();
    const diagnose = vi.fn();
    const setHouseMode = vi.fn(async () => {
      throw new Error('synthetic arming write fault');
    });
    attach(armingDevice({ mode: 1, setHouseMode }), target, diagnose);
    const desired = target
      .getService(Service.SecuritySystem)!
      .getCharacteristic(Characteristic.SecuritySystemTargetState);

    await expect(desired.handleSetRequest(Characteristic.SecuritySystemTargetState.AWAY_ARM)).rejects.toBe(
      HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );

    expect(setHouseMode).toHaveBeenCalledOnce();
    expect(diagnose).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'arming-operation-failed', capability: 'arming', active: true }),
    );
  });

  it('says why an arming write failed by the SDK error type and result code alone', async () => {
    const target = accessory();
    const diagnose = vi.fn();
    const setHouseMode = vi.fn(async () => {
      throw new CommandResultError('T8000P0000000000', 1234, -104, 5000);
    });
    attach(armingDevice({ mode: 1, setHouseMode }), target, diagnose);
    const desired = target
      .getService(Service.SecuritySystem)!
      .getCharacteristic(Characteristic.SecuritySystemTargetState);

    await expect(desired.handleSetRequest(Characteristic.SecuritySystemTargetState.AWAY_ARM)).rejects.toBe(
      HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );

    expect(diagnose).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'arming-operation-failed', failure: 'device-refused', resultCode: -104 }),
    );
    expect(JSON.stringify(diagnose.mock.calls)).not.toContain('T8000P0000000000');
  });
});
