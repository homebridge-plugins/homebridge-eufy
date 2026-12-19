import { Device, type AnyDeviceEvent } from '@mega-yfue/eufy-sdk';
import * as hap from '@homebridge/hap-nodejs';
import { Accessory, Characteristic, Service, uuid } from '@homebridge/hap-nodejs';
import type { PlatformAccessory } from 'homebridge';
import { describe, expect, it, vi } from 'vitest';

import { batteryLevel } from '../../src/device/member-trust.js';
import { indexDeviceEvidence } from '../../src/device/member-evidence.js';
import { BATTERY_ADAPTER, BATTERY_ADAPTER_KEY } from '../../src/homekit/adapters/battery.js';
import { admittedHomeKitAdapters } from '../../src/homekit/representation.js';

const models = [
  { model: 'T8506', deviceType: 184 },
  { model: 'T85L0', deviceType: 201 },
  { model: 'T85D0', deviceType: 202 },
  { model: 'T85P0', deviceType: 209 },
  { model: 'T8531', deviceType: 189 },
];

function fixture(model: string, deviceType: number, battery: Record<number, string> = {}) {
  const serial = model + 'K0000000000';
  const params = { 6000: '4', ...battery };
  const device = Device.fromRecord(serial, { model, deviceType, params });
  const dispatch = vi.fn(async (_command: unknown) => {});
  device.bindActions(
    {
      model,
      serial,
      deviceType,
      channel: 0,
      codec: device.codec,
      capabilities: new Set(device.capabilities),
      paramIds: new Set(Object.keys(params).map(Number)),
      adminUserId: '0'.repeat(40),
      shortUserId: '0001',
      accountName: 'synthetic',
      homeBaseAttached: false,
    },
    { dispatch },
  );
  const evidence = indexDeviceEvidence(device.describe());
  const admitted = admittedHomeKitAdapters(device.describe(), evidence).map(([key]) => key);
  const accessory = new Accessory(
    'Synthetic lock',
    uuid.generate('synthetic-' + model),
  ) as unknown as PlatformAccessory;
  const context = {
    device,
    accessory,
    evidence: evidence.members,
    hap,
    diagnose: vi.fn(),
    observed: vi.fn(),
    persist: vi.fn(),
  };
  expect(admitted).toContain(BATTERY_ADAPTER_KEY);
  const adapter = BATTERY_ADAPTER.attach(context)!;
  const service = accessory.getServiceById(Service.Battery, BATTERY_ADAPTER_KEY)!;
  return { device, context, service, adapter };
}

describe.each(models)('battery on $model', ({ model, deviceType }) => {
  it('supplies the lock-only level to the dashboard and follows battery changes in HomeKit', async () => {
    const { context, device, adapter, service } = fixture(model, deviceType, { 6001: '100' });
    try {
      expect(device.battery?.()?.level).toBeUndefined();
      expect(batteryLevel(device, context.evidence)).toBe(100);
      const level = service.getCharacteristic(Characteristic.BatteryLevel);
      const low = service.getCharacteristic(Characteristic.StatusLowBattery);
      expect(await level.handleGetRequest()).toBe(100);
      expect(await low.handleGetRequest()).toBe(Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL);
      const property = context.evidence.get('lock.battery.read')!.property;
      adapter.event?.({ eventName: 'propertyChanged', property, value: 10 } as AnyDeviceEvent);
      expect([level.value, low.value]).toEqual([10, Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW]);
      adapter.event?.({ eventName: 'propertyChanged', property, value: 100 } as AnyDeviceEvent);
      expect([level.value, low.value]).toEqual([100, Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL]);
    } finally {
      adapter.detach?.();
    }
  });

  it.each([10, 100])('compares the SDK and HomeKit readings with lock battery %i', async (level) => {
    const { device, adapter, service } = fixture(model, deviceType, {
      1101: String(110 - level),
      6001: String(level),
    });
    try {
      expect(device.lock?.()?.battery).toBe(level);
      expect(await service.getCharacteristic(Characteristic.BatteryLevel).handleGetRequest()).toBe(level);
    } finally {
      adapter.detach?.();
    }
  });
});
