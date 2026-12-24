import type { DeviceManifest, PropertyValueType } from '@mega-yfue/eufy-sdk';

type DeviceMemberKind = 'read' | 'event' | 'persistent-operation' | 'momentary-action';

/** Installed SDK member evidence indexed by its stable semantic row identifier. */
export interface DeviceMemberEvidence {
  readonly id: string;
  readonly kind: DeviceMemberKind;
  readonly type?: PropertyValueType;
  readonly writable?: boolean;
  /**
   * The name this read carries in the device's flat property namespace, for a read that has one.
   *
   * Retained because it is the join key for the SDK's generic property announcement: that announcement
   * names the property, while a row id and an adapter requirement name the capability accessor, and the
   * two are not always the same string. Keeping the manifest's own pairing here is what lets an adapter
   * follow an announcement for a member it already declares without matching on a guessed name.
   */
  readonly property?: string;
  /**
   * The SDK's own labels for an enumerated read, keyed by the wire value it answers with.
   *
   * Retained because the wire integers of an enum are the SDK's protocol facts: an adapter that has to name
   * the value it read — a guard mode a user mapped onto a HomeKit state, say — reads that name here instead of
   * carrying a second copy of the table it came from.
   */
  readonly labels?: Readonly<Record<string, string>>;
}

/** One device's member evidence, indexed from its complete manifest. */
export interface DeviceEvidenceIndex {
  readonly members: ReadonlyMap<string, DeviceMemberEvidence>;
}

function addEvidence(evidence: Map<string, DeviceMemberEvidence>, member: DeviceMemberEvidence): void {
  const previous = evidence.get(member.id);
  if (previous) {
    if (
      previous.kind !== member.kind ||
      previous.type !== member.type ||
      previous.writable !== member.writable ||
      previous.property !== member.property
    ) {
      throw new TypeError(`device manifest contains conflicting member evidence: ${member.id}`);
    }
    return;
  }
  evidence.set(member.id, member);
}

/** Indexes one described device without assigning HomeKit meaning to its members. */
function indexDeviceMemberEvidence(manifest: DeviceManifest): ReadonlyMap<string, DeviceMemberEvidence> {
  const evidence = new Map<string, DeviceMemberEvidence>();
  for (const detail of manifest.details) {
    for (const read of detail.reads) {
      const id = `${detail.capability}.${read.accessor}.read`;
      addEvidence(evidence, {
        id,
        kind: 'read',
        type: read.type,
        writable: read.writable,
        property: read.property,
        ...(read.labels === undefined ? {} : { labels: { ...read.labels } }),
      });
    }
    for (const action of detail.actions) {
      let kind: 'persistent-operation' | 'momentary-action';
      switch (action.form) {
        case 'stateful':
          kind = 'persistent-operation';
          break;
        case 'momentary':
          kind = 'momentary-action';
          break;
        default:
          throw new TypeError(`device manifest contains an unsupported action form: ${String(action.form)}`);
      }
      const member = kind === 'persistent-operation' ? (action.reflects ?? action.name) : action.name;
      const id = `${detail.capability}.${member}.${kind}`;
      addEvidence(evidence, { id, kind });
    }
    for (const event of detail.events) {
      const id = `${detail.capability}.${event}.event`;
      addEvidence(evidence, { id, kind: 'event' });
    }
  }
  return evidence;
}

/** Indexes the semantic members of one complete SDK manifest. */
export function indexDeviceEvidence(manifest: DeviceManifest): DeviceEvidenceIndex {
  return {
    members: indexDeviceMemberEvidence(manifest),
  };
}

/** Matches every required member plus at least one alternative when alternatives are declared. */
export function satisfiesMemberRequirements(
  evidence: ReadonlyMap<string, DeviceMemberEvidence>,
  requirements: readonly DeviceMemberEvidence[],
  alternatives: readonly DeviceMemberEvidence[] = [],
): boolean {
  const matches = (requirement: DeviceMemberEvidence): boolean => {
    const installed = evidence.get(requirement.id);
    return (
      installed?.kind === requirement.kind &&
      (requirement.type === undefined || installed.type === requirement.type) &&
      (requirement.writable === undefined || installed.writable === requirement.writable)
    );
  };
  return requirements.every(matches) && (alternatives.length === 0 || alternatives.some(matches));
}
