import { describe, expect, it } from 'vitest';

import { discoverCompleteDeviceRegistry, parseCompleteDeviceSnapshot } from '../../src/device/snapshot.js';

function snapshotWith(detail: Record<string, unknown>): unknown {
  const device = {
    sn: 'SYNTHETIC0000MAN1',
    name: 'Front Door',
    modelName: 'Synthetic Camera',
    codec: 'camera',
    source: 'cloud',
    bound: true,
    capabilities: ['personDetection'],
    details: [{ capability: 'personDetection', reads: [], actions: [], undescribedActions: [], events: [], ...detail }],
  };
  return { version: 1, complete: true, devices: [device] };
}

/** A capability whose whole surface is inbound events states no accessor, and the snapshot still parses. */
describe('a manifest detail in a device snapshot', () => {
  it('accepts an absent accessor and rejects one that is not a string', () => {
    expect(parseCompleteDeviceSnapshot(snapshotWith({})).devices).toHaveLength(1);
    expect(parseCompleteDeviceSnapshot(snapshotWith({ accessor: 'personDetection' })).devices).toHaveLength(1);
    expect(() => parseCompleteDeviceSnapshot(snapshotWith({ accessor: 7 }))).toThrow('malformed manifest');
  });
});

/** A discovery on the account that owns a device (`memberType` 2) marks the snapshot, and the mark survives persistence. */
describe('the owner account mark on a device snapshot', () => {
  it('is set only by an owned device and round-trips through parsing', async () => {
    const manifest = (snapshotWith({}) as { devices: never[] }).devices[0];
    const discover = (memberType: number) =>
      discoverCompleteDeviceRegistry({
        on: () => undefined,
        off: () => undefined,
        getDevices: async () => [{ sn: 'SYNTHETIC0000MAN1', memberType }],
        getDevice: async () => ({ describe: () => manifest }),
      });
    const owned = (await discover(2)).snapshot;
    expect(owned.ownerAccount).toBe(true);
    expect(parseCompleteDeviceSnapshot(JSON.parse(JSON.stringify(owned))).ownerAccount).toBe(true);
    expect((await discover(1)).snapshot).not.toHaveProperty('ownerAccount');
  });
});
