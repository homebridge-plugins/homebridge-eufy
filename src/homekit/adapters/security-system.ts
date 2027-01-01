import { ArmingMode, type ArmingActions } from '@mega-yfue/eufy-sdk';

/**
 * What each HomeKit security state means where the user assigned nothing.
 *
 * `night` is absent: no vendor mode is a night posture, so HomeKit offers the state only once a user says what
 * it stands for on that station.
 */
const DEFAULT_ARMING_MODES: Readonly<Partial<Record<ArmingSlot, string>>> = {
  home: ArmingMode.home,
  away: ArmingMode.away,
  off: ArmingMode.disarmed,
};

/**
 * The HomeKit states a station's guard mode is read against, in the order a mode is looked up in.
 *
 * Two states may name one mode — HomeKit's night standing for the same posture as home, say — so the order
 * decides which one a station reporting that mode reads as, and the first assignment wins.
 */
const SLOT_ORDER = ['home', 'away', 'night', 'off'] as const;

/** One of the four states HomeKit's security system names. */
type ArmingSlot = (typeof SLOT_ORDER)[number];

import {
  ownService,
  type AdapterAttachmentContext,
  type AdapterDiagnostic,
  type AdapterEventTrace,
  type AttachedAdapter,
  type HomeKitAdapter,
} from '../adapter.js';
import { PersistentMemberWrites, requireAvailable } from '../device-control.js';

export const SECURITY_SYSTEM_ADAPTER_KEY = 'arming.security-system';

/** The modes a station is set to on its own, beside the house modes `ArmingMode` names. */
const CUSTOM_MODES = new Set(['custom1', 'custom2', 'custom3']);

interface SecuritySystemState {
  owner: symbol;
  arming: ArmingActions;
  setHouseMode: (mode: string) => Promise<void>;
  alarmTriggered: boolean;
  unsupportedFault: boolean;
  operationFault: boolean;
  reconciliationFault: boolean;
  /** The last state read exactly, which is what the target answers with while the mode is an approximated one. */
  lastExact?: number;
  writes?: PersistentMemberWrites<number>;
}

const SECURITY_SYSTEM_STATES = new WeakMap<object, SecuritySystemState>();

const ARMING_MODE_READ = {
  id: 'arming.mode.read',
  kind: 'read',
  type: 'enum',
} as const;
const ARMING_MODE_EVENT = {
  id: 'arming.armingModeChanged.event',
  kind: 'event',
} as const;
const ARMING_ALARM_EVENT = {
  id: 'arming.alarm.event',
  kind: 'event',
} as const;

/** The typed SDK arming accessor consumed by HomeKit. */
export interface SecuritySystemSdkDevice {
  arming?: () => ArmingActions | undefined;
}

/** Structured conditions emitted by the security-system adapter. */
export interface SecuritySystemDiagnostic extends AdapterDiagnostic {
  code:
    | 'arming-capability-unavailable'
    | 'unsupported-arming-mode'
    | 'unsettable-arming-mode'
    | 'arming-operation-failed'
    | 'arming-reconciliation-expired';
  capability: 'arming';
  member: 'mode' | 'alarm';
  active: boolean;
  reason:
    | 'missing'
    | 'malformed'
    | 'unsupported'
    | 'sdk-fault'
    | 'operation-failure'
    | 'capability-not-supported'
    | 'timeout'
    | 'expired'
    | 'recovered';
}

const COVERAGE = [ARMING_MODE_READ, ARMING_MODE_EVENT, ARMING_ALARM_EVENT].map(({ id }) => id);

/** Complete HomeKit policy for evidenced arming modes and alarm events. */
export const SECURITY_SYSTEM_ADAPTER = {
  key: SECURITY_SYSTEM_ADAPTER_KEY,
  role: 'primary-purpose',
  requires: [ARMING_MODE_READ, ARMING_MODE_EVENT, ARMING_ALARM_EVENT],
  coverage: COVERAGE,
  attach: attachSecuritySystem,
} as const satisfies HomeKitAdapter;

/**
 * Attaches authoritative arming state to one official Security System service.
 *
 * A station reports nine guard modes and HomeKit names four states. `away` and `home` are exact, `off` and
 * `disarmed` both read as disarmed because HomeKit has one unarmed state, and `schedule`, `custom1` to
 * `custom3` and `geo` read as night: they are armed postures HomeKit cannot name, and night is the one state
 * left to carry them. An approximated mode holds `StatusFault`, which is the only place a state HomeKit shows
 * inexactly says so.
 *
 * A read of a mode that is missing, unreadable or unlabelled fails, as does any read of an unavailable device;
 * a triggered alarm still answers the current state.
 *
 * Only an exact mode reaches the target state, whose valid values are the states assigned away, home, disarmed
 * or a custom mode. Away, home and disarmed are set for the station's whole house, so setting one station's
 * state sets every station of its house, each reporting its new mode on its own `armingModeChanged`; a custom
 * mode is set on that station alone, as no house is armed in one. A state assigned another mode still reads
 * it, and holds `unsettable-arming-mode` until it is reassigned.
 * Night is a state the station reports and nothing here sets, so the target keeps the last mode written or
 * read exactly, and HomeKit offers no control that would have to be refused.
 *
 * A device whose owner turned the security system off gets no service, and loses the one a cached accessory
 * still carries.
 */
function attachSecuritySystem(context: AdapterAttachmentContext): AttachedAdapter | undefined {
  const { accessory, hap } = context;
  if (context.securitySystemEnabled === false) {
    const cached = accessory.getServiceById(hap.Service.SecuritySystem, SECURITY_SYSTEM_ADAPTER_KEY);
    if (cached) {
      accessory.removeService(cached);
    }
    return undefined;
  }
  const device = context.device as SecuritySystemSdkDevice;
  let arming: ArmingActions | undefined;
  try {
    arming = device.arming?.();
  } catch {
    context.diagnose({
      code: 'arming-capability-unavailable',
      capability: 'arming',
      member: 'mode',
      active: true,
      reason: 'sdk-fault',
    });
    return undefined;
  }
  const setHouseMode = context.setHouseMode;
  if (!arming || !setHouseMode) {
    context.diagnose({
      code: 'arming-capability-unavailable',
      capability: 'arming',
      member: 'mode',
      active: true,
      reason: 'missing',
    });
    return undefined;
  }
  context.diagnose({
    code: 'arming-capability-unavailable',
    capability: 'arming',
    member: 'mode',
    active: false,
    reason: 'recovered',
  });
  context.observed('arming-capability-unavailable');

  const service = ownService(accessory, hap.Service.SecuritySystem, accessory.displayName, SECURITY_SYSTEM_ADAPTER_KEY);
  const previousState = SECURITY_SYSTEM_STATES.get(service);
  const owner = Symbol('security-system-owner');
  const state: SecuritySystemState = previousState ?? {
    owner,
    arming,
    setHouseMode,
    alarmTriggered: false,
    unsupportedFault: false,
    operationFault: false,
    reconciliationFault: false,
  };
  state.owner = owner;
  state.arming = arming;
  state.setHouseMode = setHouseMode;
  SECURITY_SYSTEM_STATES.set(service, state);
  const current = service.getCharacteristic(hap.Characteristic.SecuritySystemCurrentState);
  const target = service.getCharacteristic(hap.Characteristic.SecuritySystemTargetState);
  const statusFault = service.getCharacteristic(hap.Characteristic.StatusFault);
  service.addOptionalCharacteristic(hap.Characteristic.SecuritySystemAlarmType);
  const alarmType = service.getCharacteristic(hap.Characteristic.SecuritySystemAlarmType);
  const assigned: Partial<Record<ArmingSlot, string>> = {
    ...DEFAULT_ARMING_MODES,
    ...context.armingModes,
  };
  const slotState: Record<ArmingSlot, number> = {
    home: hap.Characteristic.SecuritySystemCurrentState.STAY_ARM,
    away: hap.Characteristic.SecuritySystemCurrentState.AWAY_ARM,
    night: hap.Characteristic.SecuritySystemCurrentState.NIGHT_ARM,
    off: hap.Characteristic.SecuritySystemCurrentState.DISARMED,
  };
  const modeNames = context.evidence.get(ARMING_MODE_READ.id)?.labels;
  const settable = (mode: string | undefined): mode is string =>
    mode !== undefined && (Object.hasOwn(ArmingMode, mode) || CUSTOM_MODES.has(mode));
  const unsettable = SLOT_ORDER.some((slot) => assigned[slot] !== undefined && !settable(assigned[slot]));
  context.diagnose({
    code: 'unsettable-arming-mode',
    capability: 'arming',
    member: 'mode',
    active: unsettable,
    reason: unsettable ? 'unsupported' : 'recovered',
  });
  if (!unsettable) {
    context.observed('unsettable-arming-mode');
  }
  const targets = SLOT_ORDER.filter((slot) => settable(assigned[slot])).map((slot) => slotState[slot]);
  const targetOf = (value: number | undefined): number | undefined =>
    value !== undefined && targets.includes(value) ? value : undefined;
  target.setProps({ validValues: targets });

  const homeKitMode = (value: unknown): { state: number; exact: boolean } | undefined => {
    const name = modeNames?.[String(value)];
    if (name === undefined) {
      return undefined;
    }
    const slot = SLOT_ORDER.find((candidate) => assigned[candidate] === name);
    if (slot !== undefined) {
      return { state: slotState[slot], exact: true };
    }
    return name === ArmingMode.disarmed || name === 'off'
      ? { state: hap.Characteristic.SecuritySystemCurrentState.DISARMED, exact: true }
      : { state: hap.Characteristic.SecuritySystemCurrentState.NIGHT_ARM, exact: false };
  };
  const sdkMode = (value: unknown): string => {
    const mode = SLOT_ORDER.filter((slot) => slotState[slot] === value).map((slot) => assigned[slot])[0];
    if (!settable(mode)) {
      throw new hap.HapStatusError(hap.HAPStatus.INVALID_VALUE_IN_REQUEST);
    }
    return mode;
  };

  const updateStatusFault = (): void => {
    statusFault.updateValue(
      state.unsupportedFault || state.operationFault || state.reconciliationFault
        ? hap.Characteristic.StatusFault.GENERAL_FAULT
        : hap.Characteristic.StatusFault.NO_FAULT,
    );
  };
  const diagnoseMode = (
    active: boolean,
    reason: 'missing' | 'malformed' | 'unsupported' | 'sdk-fault' | 'recovered',
  ) => {
    state.unsupportedFault = active;
    context.diagnose({
      code: 'unsupported-arming-mode',
      capability: 'arming',
      member: 'mode',
      active,
      reason,
    });
    updateStatusFault();
    if (!active) {
      context.observed('unsupported-arming-mode');
    }
  };
  const readMode = (): { state: number; exact: boolean } | undefined => {
    let value: unknown;
    try {
      value = state.arming.mode;
    } catch {
      diagnoseMode(true, 'sdk-fault');
      return undefined;
    }
    const mapped = homeKitMode(value);
    if (mapped === undefined) {
      diagnoseMode(true, modeNames === undefined || value === undefined ? 'missing' : 'malformed');
      return undefined;
    }
    if (!mapped.exact) {
      diagnoseMode(true, 'unsupported');
      return mapped;
    }
    diagnoseMode(false, 'recovered');
    state.lastExact = mapped.state;
    return mapped;
  };
  const observeMode = (): AdapterEventTrace => {
    const mode = readMode();
    state.alarmTriggered = false;
    state.writes?.observe();
    if (mode !== undefined) {
      current.updateValue(mode.state);
      if (mode.exact && targetOf(mode.state) !== undefined) {
        target.updateValue(mode.state);
      }
    }
    alarmType.updateValue(hap.Characteristic.SecuritySystemAlarmType.NO_ALARM);
    return { event: 'arming-mode-changed', observation: mode?.exact ? 'valid' : 'malformed' };
  };

  state.writes ??= new PersistentMemberWrites<number>(
    hap,
    async (value) => {
      await state.setHouseMode(sdkMode(value));
      // A station already in the mode is sent nothing and reports nothing, so its read is what confirms it.
      if (readMode()?.state === value) {
        state.writes!.observe();
      }
    },
    (condition, active, reason, detail) => {
      const code = condition === 'operation' ? 'arming-operation-failed' : 'arming-reconciliation-expired';
      if (condition === 'operation') {
        state.operationFault = active;
      } else {
        state.reconciliationFault = active;
      }
      updateStatusFault();
      context.diagnose({ code, capability: 'arming', member: 'mode', active, reason, ...detail });
      if (!active) {
        context.observed(code);
      }
    },
    (cause) => {
      if (cause === 'completed') {
        return;
      }
      const mode = readMode();
      const value = state.writes!.read() ?? (mode?.exact ? targetOf(mode.state) : undefined);
      if (value !== undefined) {
        target.updateValue(value);
      }
    },
    { holdAbandoned: true },
  );
  updateStatusFault();
  observeMode();
  const answerableMode = (): { state: number; exact: boolean } => {
    requireAvailable(context);
    const mode = readMode();
    if (mode === undefined) {
      throw new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return mode;
  };
  current.onGet(() =>
    state.alarmTriggered ? hap.Characteristic.SecuritySystemCurrentState.ALARM_TRIGGERED : answerableMode().state,
  );
  target.onGet(() => {
    const mode = answerableMode();
    return (
      state.writes!.read() ??
      (mode.exact ? targetOf(mode.state) : undefined) ??
      targetOf(state.lastExact) ??
      hap.Characteristic.SecuritySystemTargetState.DISARM
    );
  });
  target.onSet((value) => {
    sdkMode(value);
    return state.writes!.request(value as number);
  });

  return {
    event(event): AdapterEventTrace | undefined {
      if (event.eventName === 'armingModeChanged') {
        return observeMode();
      }
      if (event.eventName !== 'alarm') {
        return undefined;
      }
      if (event.phase === 'stopped') {
        state.alarmTriggered = false;
        const mode = readMode();
        if (mode !== undefined) {
          current.updateValue(mode.state);
        }
        alarmType.updateValue(hap.Characteristic.SecuritySystemAlarmType.NO_ALARM);
        return { event: 'security-system-alarm', observation: 'valid' };
      }
      if (event.phase !== 'delayed' && event.phase !== 'triggered') {
        return { event: 'security-system-alarm', observation: event.phase === undefined ? 'missing' : 'malformed' };
      }
      state.alarmTriggered = true;
      current.updateValue(hap.Characteristic.SecuritySystemCurrentState.ALARM_TRIGGERED);
      alarmType.updateValue(hap.Characteristic.SecuritySystemAlarmType.UNKNOWN);
      return { event: 'security-system-alarm', observation: 'valid' };
    },
    detach(): void {
      if (SECURITY_SYSTEM_STATES.get(service)?.owner !== owner) {
        return;
      }
      state.writes?.detach();
      SECURITY_SYSTEM_STATES.delete(service);
      accessory.removeService(service);
    },
  };
}
