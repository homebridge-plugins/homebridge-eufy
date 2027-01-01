import {
  constants,
  createCipheriv,
  createDecipheriv,
  createHash,
  generateKeyPairSync,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
} from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

import { describe, expect, it, vi } from 'vitest';

import {
  armDiagnosticsAuthorization,
  createDiagnosticLogger,
  describeHostInstall,
  type DiagnosticsProfile,
  GuidedDiagnostics,
  guidedLive,
  guidedDevices,
  recordFleet,
  recordHostEnvironment,
  reportAdaptationNotice,
  reportHomeKitEvent,
  reportLivePreview,
  reportRuntimeNotice,
} from '../../src/diagnostics.js';

const HOUR_MS = 60 * 60 * 1_000;

interface TestSupportArchiveEnvelope {
  format: 'homebridge-eufy-support-archive';
  version: 1;
  keyId: string;
  wrappedKey: string;
  iv: string;
  authTag: string;
  ciphertext: string;
  keyWrapAlgorithm: 'RSA-OAEP-SHA256';
  contentAlgorithm: 'AES-256-GCM';
  contentEncoding: 'gzip+json';
}

function decryptSupportArchive(value: Buffer, privateKey: string): Record<string, unknown> {
  const envelope = JSON.parse(gunzipSync(value).toString('utf8')) as TestSupportArchiveEnvelope;
  const key = privateDecrypt(
    {
      key: privateKey,
      oaepHash: 'sha256',
      padding: constants.RSA_PKCS1_OAEP_PADDING,
    },
    Buffer.from(envelope.wrappedKey, 'base64'),
  );
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
  decipher.setAAD(
    Buffer.from(
      JSON.stringify({
        format: envelope.format,
        version: envelope.version,
        keyId: envelope.keyId,
        keyWrapAlgorithm: envelope.keyWrapAlgorithm,
        contentAlgorithm: envelope.contentAlgorithm,
        contentEncoding: envelope.contentEncoding,
      }),
      'utf8',
    ),
  );
  decipher.setAuthTag(Buffer.from(envelope.authTag, 'base64'));
  const compressed = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]);
  return JSON.parse(gunzipSync(compressed).toString('utf8')) as Record<string, unknown>;
}

function encryptSupportPayload(payload: Record<string, unknown>, publicKey: string, keyId: string): Buffer {
  const metadata = {
    format: 'homebridge-eufy-support-archive',
    version: 1,
    keyId,
    keyWrapAlgorithm: 'RSA-OAEP-SHA256',
    contentAlgorithm: 'AES-256-GCM',
    contentEncoding: 'gzip+json',
  } as const;
  const contentKey = randomBytes(32);
  try {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', contentKey, iv);
    cipher.setAAD(Buffer.from(JSON.stringify(metadata)));
    const ciphertext = Buffer.concat([
      cipher.update(gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'))),
      cipher.final(),
    ]);
    return gzipSync(
      Buffer.from(
        JSON.stringify({
          ...metadata,
          wrappedKey: publicEncrypt(
            {
              key: publicKey,
              oaepHash: 'sha256',
              padding: constants.RSA_PKCS1_OAEP_PADDING,
            },
            contentKey,
          ).toString('base64'),
          iv: iv.toString('base64'),
          authTag: cipher.getAuthTag().toString('base64'),
          ciphertext: ciphertext.toString('base64'),
        }),
      ),
    );
  } finally {
    contentKey.fill(0);
  }
}

describe('guided diagnostics session', () => {
  it('names what a live media window lacks before it is exported', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    const diagnostics = new GuidedDiagnostics(root);

    try {
      await diagnostics.authorize('live-media', 'now');
      await diagnostics.startReproduction();
      const logger = createDiagnosticLogger({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }, root);
      const gap = async () => {
        await logger.flush?.();
        await diagnostics.endReproduction();
        return (await diagnostics.reviewSupportArchive()).gap;
      };
      const resume = async () => {
        await diagnostics.startReproduction();
      };

      expect(await gap()).toBe('diagnosticsNoLiveView');

      await resume();
      reportHomeKitEvent(logger, {
        adapter: 'camera.streaming',
        event: 'live-video-selected',
        operation: 'start',
        profile: 'high',
        level: '4.0',
        width: 1600,
        height: 1200,
        fps: 30,
        mtu: 1378,
        maxBitRate: 299,
        addressVersion: 'ipv4',
      });
      expect(await gap()).toBeUndefined();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('accepts UI events only while a dashboard reproduction is active', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    const diagnostics = new GuidedDiagnostics(root);

    try {
      await expect(diagnostics.recordUiEvent('dashboard-opened')).rejects.toThrow();
      await diagnostics.authorize('control-state', 'now');
      await diagnostics.startReproduction();
      await expect(diagnostics.recordUiEvent('dashboard-opened')).rejects.toThrow('active dashboard');

      await diagnostics.authorize('dashboard-ui', 'now');
      await expect(diagnostics.recordUiEvent('dashboard-opened')).rejects.toThrow('active dashboard');
      await diagnostics.startReproduction();
      await expect(diagnostics.recordUiEvent('dashboard-opened')).resolves.toBeUndefined();
      await expect(diagnostics.recordUiEvent('free-text' as never)).rejects.toThrow('Unknown diagnostics UI event');

      await diagnostics.endReproduction();
      await expect(diagnostics.recordUiEvent('dashboard-opened')).rejects.toThrow('closing');

      await diagnostics.authorize('dashboard-ui', 'intermittent');
      await diagnostics.startReproduction();
      await expect(diagnostics.recordUiEvent('dashboard-opened')).resolves.toBeUndefined();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /** A record is placed only for a device the reproducing capture named, by its position there. */
  it('places records of the named devices only', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    const diagnostics = new GuidedDiagnostics(root);
    const place = guidedDevices(root);

    try {
      await diagnostics.authorize('live-media', 'now', ['T0000000000000A1', 'T0000000000000B2']);
      expect(place('T0000000000000A1'), 'a start before the capture began is not placed').toBeUndefined();
      await diagnostics.startReproduction();
      expect([place('T0000000000000A1'), place('T0000000000000A1')]).toEqual([{ device: 0 }, { device: 0 }]);
      expect(place('T0000000000000B2')).toEqual({ device: 1 });
      expect(place('T0000000000000C3'), 'an unnamed device is not placed').toBeUndefined();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /**
   * The guided repair resumes from what the capture recorded: a seen preview waits for HomeKit, the camera's
   * HomeKit start carries what HomeKit asked for and how long its first output took, and the reporter's picture
   * and a setting's try move it on.
   */
  it('follows the guided repair from its UI events and the camera HomeKit starts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    const diagnostics = new GuidedDiagnostics(root);
    const logger = createDiagnosticLogger({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }, root);
    const start = async () => {
      reportHomeKitEvent(logger, {
        adapter: 'camera.streaming',
        event: 'live-video-selected',
        operation: 'start',
        profile: 'main',
        level: '3.1',
        width: 640,
        height: 360,
        fps: 30,
        mtu: 1378,
        maxBitRate: 132,
        addressVersion: 'ipv4',
        device: 0,
        local: false,
      });
      reportHomeKitEvent(logger, { adapter: 'camera.streaming', event: 'live-session-streaming' });
      await logger.flush?.();
      await new Promise((resolve) => setTimeout(resolve, 5));
    };

    try {
      await diagnostics.authorize('live-media', 'now', ['T0000000000000A1']);
      await diagnostics.startReproduction();
      expect((await diagnostics.status()).guided).toEqual({ step: 'preview', tried: [] });
      await diagnostics.recordUiEvent('live-preview-seen');
      expect((await diagnostics.status()).guided?.step).toBe('home');
      await new Promise((resolve) => setTimeout(resolve, 5));
      await start();
      const answering = (await diagnostics.status()).guided;
      expect(answering).toMatchObject({
        step: 'home-answer',
        measure: { width: 640, height: 360, maxBitRate: 132, local: false, state: 'streaming' },
      });
      expect(answering?.measure?.firstMs).toBeGreaterThanOrEqual(0);
      await diagnostics.recordUiEvent('home-picture-blurry');
      expect((await diagnostics.status()).guided).toMatchObject({ step: 'repair-setting', symptom: 'blurry' });
      await diagnostics.recordUiEvent('repair-ignore-home-bit-rate');
      expect((await diagnostics.status()).guided).toMatchObject({ step: 'repair-wait', applied: 'ignoreHomeBitRate' });
      await start();
      expect((await diagnostics.status()).guided?.step).toBe('repair-answer');
      await diagnostics.recordUiEvent('repair-better');
      expect((await diagnostics.status()).guided).toMatchObject({ step: 'kept', tried: ['ignoreHomeBitRate'] });
      expect((await diagnostics.endReproduction()).missingEvidence).not.toContain('ui-log');
      await diagnostics.cancel();
      await diagnostics.authorize('live-media', 'intermittent', ['T0000000000000A1']);
      await diagnostics.startReproduction();
      expect(
        (await diagnostics.status()).guided,
        'a capture left running for the problem to return guides nothing',
      ).toBe(undefined);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /**
   * The motion test waits for the named device's HomeKit motion: none sends the reporter to eufy's notifications
   * and then to the report, and motion from the named device, not another, sends them to the Home app, whose
   * settings already on end on the report.
   */
  it('follows the motion test from its UI events and the named device HomeKit motion', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    const diagnostics = new GuidedDiagnostics(root);
    const logger = createDiagnosticLogger({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }, root);
    const motion = async (device?: number) => {
      reportHomeKitEvent(logger, {
        adapter: 'motion.sensor',
        event: 'motion-detection',
        observation: 'valid',
        ...(device === undefined ? {} : { device }),
      });
      await logger.flush?.();
      await new Promise((resolve) => setTimeout(resolve, 5));
    };

    try {
      await diagnostics.authorize('control-state', 'now', ['T0000000000000A1']);
      await diagnostics.startReproduction();
      expect((await diagnostics.status()).guided).toEqual({ step: 'motion-walk' });
      await motion();
      expect((await diagnostics.status()).guided, 'motion of an unnamed device').toEqual({ step: 'motion-walk' });
      await diagnostics.recordUiEvent('motion-not-seen');
      expect((await diagnostics.status()).guided).toEqual({ step: 'motion-eufy' });
      await motion(0);
      expect((await diagnostics.status()).guided).toEqual({ step: 'motion-home' });
      await diagnostics.recordUiEvent('motion-not-seen');
      await motion(0);
      expect((await diagnostics.status()).guided, 'Home notifications already on').toEqual({ step: 'report' });
      await diagnostics.cancel();
      await diagnostics.authorize('control-state', 'now', ['T0000000000000A1']);
      await diagnostics.startReproduction();
      await diagnostics.recordUiEvent('motion-not-seen');
      await diagnostics.recordUiEvent('motion-not-seen');
      expect((await diagnostics.status()).guided).toEqual({ step: 'report' });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /** Each answer leads where the repair can still help, and to the report only once nothing is left to try. */
  it('decides each guided repair step from the answers and measures', () => {
    const streamed = { firstMs: 800, state: 'streaming' as const };
    const sleepy = { firstMs: 9000, state: 'streaming' as const };
    const silent = { state: 'ended' as const };
    expect(guidedLive(['update-skipped'])).toEqual({ step: 'preview', tried: [], updateSkipped: true });
    expect(guidedLive(['live-preview-not-seen', 'eufy-picture-seen']).step).toBe('repair-restart');
    expect(
      guidedLive([
        'live-preview-not-seen',
        'eufy-picture-seen',
        'repair-restart',
        'live-preview-not-seen',
        'eufy-picture-seen',
      ]).step,
    ).toBe('repair-access');
    expect(
      guidedLive([
        'live-preview-not-seen',
        'eufy-picture-seen',
        'repair-restart',
        'live-preview-not-seen',
        'eufy-picture-seen',
        'repair-access',
        'live-preview-not-seen',
        'eufy-picture-seen',
      ]).step,
      'two repairs that changed nothing hand over to the report',
    ).toBe('report');
    expect(
      guidedLive([
        'live-preview-not-seen',
        'eufy-picture-not-seen',
        'repair-camera',
        'live-preview-not-seen',
        'eufy-picture-not-seen',
      ]).step,
      'a camera dark in its own app is eufy support, not a report',
    ).toBe('eufy-support');
    expect(guidedLive(['live-preview-seen', 'home-silent']).step).toBe('home-silent');
    expect(guidedLive(['live-preview-seen', 'home-silent', 'home-silent']).step).toBe('report');
    expect(guidedLive(['live-preview-seen', 'home-silent', silent]).step, 'a start after silence is answered').toBe(
      'home-answer',
    );
    expect(guidedLive(['live-preview-seen', streamed, 'home-picture-good']).step).toBe('success');
    const away = ['live-preview-seen', streamed, 'home-picture-away'] as const;
    expect(guidedLive(away).step, 'a picture that fails only away from home is tested on mobile data').toBe('cellular');
    expect(
      guidedLive([...away, 'cellular-picture-not-seen']).step,
      'no start on mobile data is a Home hub that never reached Homebridge',
    ).toBe('remote');
    expect(guidedLive([...away, 'cellular-picture-not-seen', 'home-picture-away']).step).toBe('cellular');
    expect(
      guidedLive([...away, { ...streamed, local: false }]).step,
      'a start from outside the host network is a Home hub on another network',
    ).toBe('remote');
    expect(guidedLive([...away, { ...streamed, local: true }]).step).toBe('cellular-answer');
    expect(guidedLive([...away, { ...streamed, local: true }, 'cellular-picture-not-seen']).step).toBe('report');
    expect(guidedLive([...away, 'cellular-picture-seen']).step, 'a picture seen away from home now works').toBe(
      'success',
    );
    expect(
      guidedLive(['live-preview-seen', streamed, 'home-picture-none', 'cellular-picture-not-seen']).step,
      'no start on mobile data after video that left at home is still reported',
    ).toBe('report');
    expect(guidedLive(['live-preview-seen', streamed, 'home-picture-none', { ...streamed, local: false }]).step).toBe(
      'cellular-answer',
    );
    expect(
      guidedLive(['live-preview-seen', streamed, 'home-picture-none']).step,
      'video that left but was not seen is the network',
    ).toBe('cellular');
    expect(guidedLive(['live-preview-seen', silent, 'home-picture-none']).step).toBe('report');
    expect(
      guidedLive(['live-preview-seen', streamed, 'home-picture-none', 'cellular-picture-seen']).step,
      'a picture seen away from home is still reported',
    ).toBe('report');
    expect(
      guidedLive(['live-preview-seen', sleepy, 'home-picture-slow']).step,
      'a camera waking up is explained, not repaired',
    ).toBe('slow');
    expect(guidedLive(['live-preview-seen', streamed, 'home-picture-slow']).step).toBe('repair-setting');
    const twice = guidedLive([
      'live-preview-seen',
      streamed,
      'home-picture-blocks',
      'repair-small-video-packets',
      streamed,
      'repair-not-better',
      'repair-live-video-passthrough',
      streamed,
      'repair-not-better',
    ]);
    expect(twice, 'two settings that did not help hand over to the report with none left on').toEqual({
      step: 'report',
      symptom: 'blocks',
      tried: ['smallVideoPackets', 'liveVideoPassthrough'],
      measure: streamed,
    });
    expect(guidedLive(['live-preview-seen', streamed, 'home-picture-stutter', 'repair-exhausted']).step).toBe('report');
  });

  it('collects settings-page sign-in steps in a startup-authentication session', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    const diagnostics = new GuidedDiagnostics(root);

    try {
      await diagnostics.authorize('startup-authentication', 'now');
      await diagnostics.startReproduction();
      await diagnostics.recordUiEvent('authentication-submitted');
      await diagnostics.recordUiEvent('authentication-captcha');
      await diagnostics.recordUiEvent('authentication-failed');
      const completed = await diagnostics.endReproduction();

      expect(completed.missingEvidence).not.toContain('ui-log');
      const events = readFileSync(join(root, 'diagnostics', 'ui-events.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => (JSON.parse(line) as { event: string }).event);
      expect(events).toEqual(['authentication-submitted', 'authentication-captcha', 'authentication-failed']);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('starts another dashboard reproduction after completion and accepts UI events again', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    let now = Date.parse('2026-08-17T08:00:00.000Z');
    const diagnostics = new GuidedDiagnostics(root, () => now);

    try {
      await diagnostics.authorize('dashboard-ui', 'now');
      const first = await diagnostics.startReproduction();
      await diagnostics.recordUiEvent('background-started');
      now += 1_000;
      await diagnostics.endReproduction();

      now += 1_000;
      const second = await diagnostics.startReproduction();
      expect(second).toMatchObject({ status: 'reproducing' });
      expect(second.supportCaseId).not.toBe(first.supportCaseId);
      await expect(diagnostics.recordUiEvent('dashboard-opened')).resolves.toBeUndefined();

      const events = readFileSync(join(root, 'diagnostics', 'ui-events.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => (JSON.parse(line) as { event: string }).event);
      expect(events).toEqual(['background-started', 'dashboard-opened']);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('persists fixed-shape UI events without caller-supplied fields', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    const diagnostics = new GuidedDiagnostics(root, () => Date.parse('2026-08-16T08:00:00.000Z'));

    try {
      const authorized = await diagnostics.authorize('dashboard-ui', 'intermittent');
      await diagnostics.startReproduction();
      await diagnostics.recordUiEvent('dashboard-opened');
      await diagnostics.recordUiEvent('authentication-opened');

      const path = join(root, 'diagnostics', 'ui-events.jsonl');
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(join(root, 'diagnostics')).mode & 0o777).toBe(0o700);
      const records = readFileSync(path, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(Object.keys(records[0]!).sort()).toEqual(['event', 'supportCaseId', 'timestamp', 'version']);
      expect(records.at(-1)).toEqual({
        version: 1,
        supportCaseId: authorized.supportCaseId,
        timestamp: '2026-08-16T08:00:00.000Z',
        event: 'authentication-opened',
      });
      expect(JSON.stringify(records)).not.toMatch(/serial|device|account|credential|answer|configuration|url/i);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /**
   * The cap is what stops a support session filling the disk, and it is stated in bytes — so what has to be
   * proven is that crossing it drops the oldest record, not that a thousand appends eventually do.
   *
   * The file is seeded to just under the cap in one write and then one event is recorded. That exercises the
   * same branch as any volume would, and it can assert the thing volume never did: that the oldest record is
   * the one that went.
   */
  it('drops the oldest UI event rather than growing past its byte cap', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    const diagnostics = new GuidedDiagnostics(root, () => Date.parse('2026-08-16T08:00:00.000Z'));

    try {
      const authorized = await diagnostics.authorize('dashboard-ui', 'intermittent');
      await diagnostics.startReproduction();
      await diagnostics.recordUiEvent('dashboard-opened');

      const path = join(root, 'diagnostics', 'ui-events.jsonl');
      const shape = (event: string): string =>
        `${JSON.stringify({
          version: 1,
          supportCaseId: authorized.supportCaseId,
          timestamp: '2026-08-16T08:00:00.000Z',
          event,
        })}\n`;
      const filler = shape('dashboard-opened');
      const oldest = shape('request-failed');
      const seeded = oldest + filler.repeat(Math.floor((64 * 1_024 - oldest.length - 1) / filler.length));
      writeFileSync(path, seeded, { encoding: 'utf8', mode: 0o600 });
      expect(seeded.length, 'seeded just under the cap, so one more record has to cross it').toBeLessThan(64 * 1_024);

      await diagnostics.recordUiEvent('authentication-opened');

      const records = readFileSync(path, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { event: string });
      expect(statSync(path).size, 'the cap is the point').toBeLessThanOrEqual(64 * 1_024);
      expect(records.at(-1)?.event, 'the newest record is kept').toBe('authentication-opened');
      expect(
        records.map(({ event }) => event),
        'and the oldest is the one dropped',
      ).not.toContain('request-failed');
      expect(
        records.every(({ event }) => typeof event === 'string'),
        'every retained line stays valid JSONL',
      ).toBe(true);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('bounds pending UI events and keeps every accepted record as valid JSONL', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    const diagnostics = new GuidedDiagnostics(root);

    try {
      await diagnostics.authorize('dashboard-ui', 'now');
      await diagnostics.startReproduction();
      const results = await Promise.allSettled(
        Array.from({ length: 9 }, () => diagnostics.recordUiEvent('dashboard-opened')),
      );

      expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(8);
      expect(results.filter(({ status }) => status === 'rejected')).toHaveLength(1);
      expect(results.find(({ status }) => status === 'rejected')).toMatchObject({
        reason: expect.objectContaining({ message: 'Diagnostics UI event queue is full' }),
      });
      const lines = readFileSync(join(root, 'diagnostics', 'ui-events.jsonl'), 'utf8')
        .trim()
        .split('\n');
      expect(lines).toHaveLength(8);
      expect(lines.map((line) => JSON.parse(line))).toHaveLength(8);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('authorizes only an allowlisted profile with a random support case identifier', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    let now = Date.parse('2026-08-16T08:00:00.000Z');
    const diagnostics = new GuidedDiagnostics(root, () => now);

    try {
      const first = await diagnostics.authorize('device-representation', 'now');
      now += 1;
      const second = await diagnostics.authorize('device-representation', 'intermittent');

      expect(first).toMatchObject({
        status: 'authorized',
        profile: 'device-representation',
        reproductionMode: 'now',
        expiresAt: '2026-08-19T08:00:00.000Z',
      });
      expect(first.supportCaseId).toMatch(/^support-[0-9a-f-]{36}$/);
      expect(second.supportCaseId).not.toBe(first.supportCaseId);
      expect(second.reproductionMode).toBe('intermittent');
      expect(JSON.parse(readFileSync(join(root, 'diagnostics', 'session.json'), 'utf8')).reproductionMode).toBe(
        'intermittent',
      );
      await expect(diagnostics.authorize('everything' as never, 'now')).rejects.toThrow('Unknown diagnostics profile');
      await expect(diagnostics.authorize('device-representation', 'later' as never)).rejects.toThrow(
        'Unknown diagnostics reproduction mode',
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('preserves the original 72-hour expiry across restart and suppresses debug evidence after expiry', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    let now = Date.parse('2026-08-16T08:00:00.000Z');
    const diagnostics = new GuidedDiagnostics(root, () => now);

    try {
      const authorized = await diagnostics.authorize('startup-authentication', 'intermittent');
      const logger = createDiagnosticLogger({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }, root, () => now);
      logger.debug?.(JSON.stringify({ scope: 'sdk', level: 'debug', subsystem: 'mqtt', event: 'connection-opened' }));
      await logger.flush?.();

      now += 71 * HOUR_MS;
      const restarted = new GuidedDiagnostics(root, () => now);
      expect((await restarted.status()).expiresAt).toBe(authorized.expiresAt);
      expect((await restarted.status()).reproductionMode).toBe('intermittent');

      now += 2 * HOUR_MS;
      logger.debug?.(JSON.stringify({ scope: 'sdk', level: 'debug', subsystem: 'mqtt', event: 'connection-closed' }));
      await logger.flush?.();

      const records = readFileSync(join(root, 'logs', 'homebridge-eufy.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(records.map(({ event }) => event)).toEqual(['connection-opened']);
      expect(await restarted.status()).toMatchObject({ status: 'expired', expiresAt: authorized.expiresAt });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /**
   * A capture still running when its 72 hours end is finished at that end rather than lost: it reviews and exports
   * like one finished by hand until the archive retention has passed, and then starts over.
   */
  it('finishes a capture that outlives its authorization at the moment it ends', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    let now = Date.parse('2026-08-16T08:00:00.000Z');
    const diagnostics = new GuidedDiagnostics(root, () => now);

    try {
      const authorized = await diagnostics.authorize('control-state', 'now');
      await diagnostics.startReproduction();

      now += 73 * HOUR_MS;
      expect(await diagnostics.status()).toMatchObject({
        status: 'complete',
        reproductionEndedAt: authorized.expiresAt,
        partialExportAvailable: true,
      });
      expect((await diagnostics.reviewSupportArchive()).manifest.reproductionEndedAt).toBe(authorized.expiresAt);

      now += 24 * HOUR_MS;
      expect(await diagnostics.status()).toMatchObject({ status: 'expired', partialExportAvailable: false });
      await expect(diagnostics.reviewSupportArchive()).rejects.toThrow('expired');
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('defaults a live version-1 session without a reproduction mode to now', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    const now = Date.parse('2026-08-16T08:00:00.000Z');
    mkdirSync(join(root, 'diagnostics'), { recursive: true });
    writeFileSync(
      join(root, 'diagnostics', 'session.json'),
      `${JSON.stringify({
        version: 1,
        supportCaseId: 'support-00000000-0000-4000-8000-000000000000',
        profile: 'startup-authentication',
        authorizedAt: '2026-08-16T07:00:00.000Z',
        expiresAt: '2026-08-19T07:00:00.000Z',
      })}\n`,
    );

    try {
      expect(await new GuidedDiagnostics(root, () => now).status()).toMatchObject({
        status: 'authorized',
        reproductionMode: 'now',
      });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('reviews, exports, and decrypts a completed legacy version-1 session as now', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const fingerprint = createHash('sha256').update(publicKey.trim()).digest('hex');
    mkdirSync(join(root, 'diagnostics'), { recursive: true });
    writeFileSync(
      join(root, 'diagnostics', 'session.json'),
      `${JSON.stringify({
        version: 1,
        supportCaseId: 'support-00000000-0000-4000-8000-000000000010',
        profile: 'startup-authentication',
        authorizedAt: '2026-08-16T07:00:00.000Z',
        expiresAt: '2026-08-19T07:00:00.000Z',
        reproductionStartedAt: '2026-08-17T07:59:00.000Z',
        reproductionEndedAt: '2026-08-17T08:00:00.000Z',
      })}\n`,
      { mode: 0o600 },
    );
    const diagnostics = new GuidedDiagnostics(root, () => Date.parse('2026-08-17T08:00:05.000Z'), {
      keyId: 'test-support-key',
      publicKey,
      sha256: fingerprint,
    });

    try {
      const review = await diagnostics.reviewSupportArchive();
      expect(review.manifest).toMatchObject({
        version: 2,
        profile: 'startup-authentication',
        reproductionMode: 'now',
      });
      const exported = await diagnostics.exportSupportArchive(review.reviewId);
      expect(
        (decryptSupportArchive(exported.archive, privateKey).manifest as Record<string, unknown>).reproductionMode,
      ).toBe('now');

      const archivePath = join(root, exported.filename);
      const privateKeyPath = join(root, 'test-private.pem');
      writeFileSync(archivePath, exported.archive, { mode: 0o600 });
      writeFileSync(privateKeyPath, privateKey, { mode: 0o600 });
      execFileSync(
        process.execPath,
        [fileURLToPath(new URL('../../scripts/decrypt-diagnostics.mjs', import.meta.url)), archivePath, privateKeyPath],
        {
          stdio: ['ignore', 'ignore', 'ignore'],
          env: { ...process.env, HOMEBRIDGE_EUFY_SUPPORT_KEY_SHA256: fingerprint },
        },
      );
      expect(
        JSON.parse(readFileSync(join(archivePath.replace(/\.eufysupport\.gz$/, ''), 'manifest.json'), 'utf8')),
      ).toMatchObject({ version: 2, reproductionMode: 'now' });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('refuses a renamed archive unless --accept-renamed, which opens it and names the original', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const fingerprint = createHash('sha256').update(publicKey.trim()).digest('hex');
    mkdirSync(join(root, 'diagnostics'), { recursive: true });
    writeFileSync(
      join(root, 'diagnostics', 'session.json'),
      `${JSON.stringify({
        version: 1,
        supportCaseId: 'support-00000000-0000-4000-8000-000000000011',
        profile: 'startup-authentication',
        authorizedAt: '2026-08-16T07:00:00.000Z',
        expiresAt: '2026-08-19T07:00:00.000Z',
        reproductionStartedAt: '2026-08-17T07:59:00.000Z',
        reproductionEndedAt: '2026-08-17T08:00:00.000Z',
      })}\n`,
      { mode: 0o600 },
    );
    const diagnostics = new GuidedDiagnostics(root, () => Date.parse('2026-08-17T08:00:05.000Z'), {
      keyId: 'test-support-key',
      publicKey,
      sha256: fingerprint,
    });

    try {
      const exported = await diagnostics.exportSupportArchive((await diagnostics.reviewSupportArchive()).reviewId);
      // A reporter's own description, the way uploads arrive on issues.
      const archivePath = join(root, 'No.homebase.not.streaming.eufysupport.gz');
      const privateKeyPath = join(root, 'test-private.pem');
      writeFileSync(archivePath, exported.archive, { mode: 0o600 });
      writeFileSync(privateKeyPath, privateKey, { mode: 0o600 });
      const decryptor = fileURLToPath(new URL('../../scripts/decrypt-diagnostics.mjs', import.meta.url));
      const env = { ...process.env, HOMEBRIDGE_EUFY_SUPPORT_KEY_SHA256: fingerprint };

      const refused = spawnSync(process.execPath, [decryptor, archivePath, privateKeyPath], { encoding: 'utf8', env });
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain(`renamed from ${exported.filename}`);
      expect(existsSync(archivePath.replace(/\.eufysupport\.gz$/, ''))).toBe(false);

      const opened = spawnSync(process.execPath, [decryptor, '--accept-renamed', archivePath, privateKeyPath], {
        encoding: 'utf8',
        env,
      });
      expect(opened.status, opened.stderr).toBe(0);
      expect(opened.stderr).toContain(`WARNING: support archive was renamed from ${exported.filename}`);
      expect(
        JSON.parse(readFileSync(join(archivePath.replace(/\.eufysupport\.gz$/, ''), 'manifest.json'), 'utf8')),
      ).toMatchObject({ profile: 'startup-authentication' });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('admits verbose evidence only when the selected profile includes its scope', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    const diagnostics = new GuidedDiagnostics(root);

    try {
      await diagnostics.authorize('dashboard-ui', 'now');
      const logger = createDiagnosticLogger({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }, root);
      logger.debug?.(JSON.stringify({ scope: 'sdk', level: 'debug', subsystem: 'mqtt', event: 'connection-opened' }));
      reportRuntimeNotice(logger, 'status-publication-failed');
      await logger.flush?.();

      const records = readFileSync(join(root, 'logs', 'homebridge-eufy.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(records.map(({ scope }) => scope)).toEqual(['runtime-notice']);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /**
   * The area for a fault that fits no other choice selects every log class another area does, so a wrong pick loses
   * none. The dashboard's UI events are the exception: only a dashboard capture records them.
   */
  it('selects every log class the other areas collect, all but the dashboard UI events', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    const diagnostics = new GuidedDiagnostics(root);
    const profiles: DiagnosticsProfile[] = [
      'startup-authentication',
      'device-representation',
      'control-state',
      'live-media',
      'hksv-recording',
      'dashboard-ui',
    ];

    try {
      const logs = new Set<string>();
      for (const profile of profiles) {
        for (const evidence of (await diagnostics.authorize(profile, 'now')).selectedEvidence) logs.add(evidence);
      }
      logs.delete('ui-log');
      const other = await diagnostics.authorize('other', 'now');

      expect([...other.selectedEvidence].sort()).toEqual([...logs].sort());
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /** Cancelling writes the UI events already queued and refuses the ones that arrive while it deletes the session. */
  it('drains queued UI events before a cancel deletes the session', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    const diagnostics = new GuidedDiagnostics(root);

    try {
      await diagnostics.authorize('dashboard-ui', 'now');
      await diagnostics.startReproduction();
      const queued = diagnostics.recordUiEvent('dashboard-opened');
      const cancelled = diagnostics.cancel();

      await expect(diagnostics.recordUiEvent('dashboard-opened')).rejects.toThrow('closing');
      await expect(queued).resolves.toBeUndefined();
      await expect(cancelled).resolves.toMatchObject({ status: 'inactive' });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /** A cancelled capture leaves no session behind, so nothing is offered for it and its verbose scopes stop being kept. */
  it('deletes a cancelled capture and stops keeping what it admitted', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    const diagnostics = new GuidedDiagnostics(root);

    try {
      await diagnostics.authorize('live-media', 'now');
      await diagnostics.startReproduction();

      await expect(diagnostics.cancel()).resolves.toMatchObject({ status: 'inactive', partialExportAvailable: false });
      expect(existsSync(join(root, 'diagnostics', 'session.json'))).toBe(false);
      await expect(diagnostics.endReproduction()).rejects.toThrow('Diagnostics authorization is inactive or expired');

      const logger = createDiagnosticLogger({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }, root);
      logger.debug?.(JSON.stringify({ scope: 'sdk', level: 'debug', subsystem: 'mqtt', event: 'connection-opened' }));
      reportRuntimeNotice(logger, 'status-publication-failed');
      await logger.flush?.();
      const records = readFileSync(join(root, 'logs', 'homebridge-eufy.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(records.map(({ scope }) => scope)).toEqual(['runtime-notice']);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /**
   * The result of a settings-page live preview is kept with no capture open, as one record of allowlisted labels
   * and bounded numbers per HomeKit run, with the ask and the settings it was coded with; a field outside its
   * allowlist is dropped, and a record whose outcome is not one
   * is dropped whole. A preview the runtime refuses to start is kept the same way, as `unavailable` or `busy`. The preview's FFmpeg records stay gated like a live session's, kept only under a profile
   * that declares FFmpeg evidence.
   */
  it('keeps every live preview result, and its FFmpeg records only inside a live media capture', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    const selection = { profile: 'high', level: '4.0', width: 1280, height: 720, fps: 30, maxBitRate: 299 };
    const recorded = { profile: 'high', levelName: '4.0', width: 1280, height: 720, fps: 30, maxBitRate: 299 };
    const read = () =>
      readFileSync(join(root, 'logs', 'homebridge-eufy.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .map(({ timestamp: _timestamp, ...record }) => record);

    try {
      const logger = createDiagnosticLogger({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }, root);
      const accessory = 'accessory-1a3abd19-1355-416e-a698-ed95767be1cb';
      const tried = {
        ask: 'cellular',
        smallVideoPackets: true,
        liveVideoPassthrough: false,
        hardwareVideoEncoder: true,
        ignoreHomeBitRate: false,
      };
      reportLivePreview(logger, {
        outcome: 'picture',
        selection,
        ...tried,
        encoder: 'libx264',
        source: 'h264',
        kbps: 287,
        accessory,
      });
      const rogue = { ...tried, ask: 'satellite', smallVideoPackets: 'yes' } as never as typeof tried;
      reportLivePreview(logger, { outcome: 'unplayable', selection, ...rogue, encoder: 'h264_rogue', source: 'h264' });
      reportLivePreview(logger, { outcome: 'exploded', selection, ...tried, encoder: 'libx264' });
      reportLivePreview(logger, { outcome: 'busy', selection, ...tried, accessory });
      reportAdaptationNotice(logger, { role: 'preview-encode', event: 'started', encoder: 'libx264' });
      await logger.flush?.();
      expect(read()).toEqual([
        {
          scope: 'live-preview',
          level: 'info',
          ...recorded,
          ...tried,
          encoder: 'libx264',
          source: 'h264',
          kbps: 287,
          outcome: 'picture',
          accessory,
        },
        {
          scope: 'live-preview',
          level: 'info',
          ...recorded,
          liveVideoPassthrough: false,
          hardwareVideoEncoder: true,
          ignoreHomeBitRate: false,
          source: 'h264',
          outcome: 'unplayable',
        },
        { scope: 'live-preview', level: 'info', ...recorded, ...tried, outcome: 'busy', accessory },
      ]);

      const diagnostics = new GuidedDiagnostics(root);
      await diagnostics.authorize('live-media', 'now');
      reportAdaptationNotice(logger, { role: 'preview-encode', event: 'started', encoder: 'libx264' });
      reportAdaptationNotice(logger, { role: 'preview-decode', event: 'output', stderr: ['bitrate= 287.0kbits/s'] });
      await logger.flush?.();
      expect(read().slice(3)).toEqual([
        { scope: 'ffmpeg', level: 'debug', role: 'preview-encode', event: 'started', encoder: 'libx264' },
        { scope: 'ffmpeg', level: 'debug', role: 'preview-decode', event: 'output', stderr: ['bitrate= 287.0kbits/s'] },
      ]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /**
   * A session reports exactly the classes its archive will carry, and authorizing one leaves no
   * `diagnostics/evidence` tree behind for any support case.
   */
  it('reports the evidence an archive will carry and keeps no per-session marker state', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    let now = Date.parse('2026-08-16T08:00:00.000Z');
    const stale = join(root, 'diagnostics', 'evidence', 'support-00000000-0000-4000-8000-000000000000');
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, 'plugin-log'), '{"version":1}\n');
    const diagnostics = new GuidedDiagnostics(root, () => now);

    try {
      await diagnostics.authorize('control-state', 'now');
      expect(() => statSync(join(root, 'diagnostics', 'evidence'))).toThrow();
      await diagnostics.startReproduction();
      const logger = createDiagnosticLogger({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }, root, () => now);
      logger.debug?.(JSON.stringify({ scope: 'sdk', level: 'warn', subsystem: 'p2p', event: 'media-error' }));
      await logger.flush?.();
      now += 5_000;
      const complete = await diagnostics.endReproduction();
      const review = await diagnostics.reviewSupportArchive();

      expect(complete.missingEvidence).toEqual(['plugin-log', 'homekit-log']);
      expect(complete.missingEvidence).toEqual(
        review.manifest.evidence.filter(({ status }) => status === 'missing').map(({ evidence }) => evidence),
      );
      expect(review.manifest.evidence).toContainEqual(
        expect.objectContaining({ evidence: 'sdk-log', status: 'included' }),
      );
      expect(() => statSync(join(root, 'diagnostics', 'evidence'))).toThrow();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /**
   * The reproduction markers on disk are the current support case's own, so no earlier case's interval
   * survives the case it belonged to.
   */
  it('retains reproduction markers for the current support case only', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    let now = Date.parse('2026-08-16T08:00:00.000Z');
    const diagnostics = new GuidedDiagnostics(root, () => now);
    const markers = (): string[] =>
      readFileSync(join(root, 'diagnostics', 'reproduction-markers.jsonl'), 'utf8')
        .trim()
        .split('\n');

    try {
      const first = await diagnostics.authorize('control-state', 'now');
      await diagnostics.startReproduction();
      now += 5_000;
      await diagnostics.endReproduction();

      expect(markers()).toHaveLength(2);
      expect(markers().every((line) => line.includes(first.supportCaseId!))).toBe(true);

      now += 5_000;
      const second = await diagnostics.startReproduction();

      expect(second.supportCaseId).not.toBe(first.supportCaseId);
      expect(markers()).toEqual([expect.stringContaining(second.supportCaseId!)]);
      expect(markers().join('\n')).not.toContain(first.supportCaseId!);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('marks a bounded reproduction and reports exact missing evidence with issue context', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    let now = Date.parse('2026-08-16T08:00:00.000Z');
    const diagnostics = new GuidedDiagnostics(root, () => now);

    try {
      const authorized = await diagnostics.authorize('control-state', 'now');
      await diagnostics.startReproduction();
      rmSync(join(root, 'diagnostics', 'reproduction-markers.jsonl'));
      await diagnostics.startReproduction();
      const logger = createDiagnosticLogger({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }, root, () => now);
      logger.debug?.(
        JSON.stringify({
          scope: 'homekit',
          level: 'debug',
          adapter: 'contact.sensor',
          event: 'contact-state',
          observation: 'valid',
        }),
      );
      await logger.flush?.();
      now += 5_000;
      const prepared = await diagnostics.endReproduction();

      expect(prepared).toMatchObject({
        status: 'complete',
        supportCaseId: authorized.supportCaseId,
        profile: 'control-state',
        missingEvidence: ['plugin-log', 'sdk-log'],
        partialExportAvailable: true,
      });
      const prefilled = new URL(prepared.issueUrl ?? '').searchParams.get('environment') ?? '';
      expect(prefilled).toContain('- **Diagnostics profile**: control-state\n');
      expect(new URL(prepared.issueUrl ?? '').searchParams.get('title')).toBe('[Diagnostics] Device controls: ');
      expect(prefilled).toContain('**Missing evidence**: plugin-log, sdk-log');
      expect((await diagnostics.reviewSupportArchive()).manifest.evidence).toContainEqual({
        evidence: 'sdk-log',
        privacyClass: 'diagnostic',
        status: 'missing',
        missingReason: 'no-allowlisted-record-observed',
      });
      const markers = readFileSync(join(root, 'diagnostics', 'reproduction-markers.jsonl'), 'utf8');
      expect(markers).toContain('"event":"reproduction-started"');
      expect(markers).toContain('"event":"reproduction-ended"');
      expect(markers).not.toMatch(/serial|device|camera/i);

      now += 97 * HOUR_MS;
      expect(await diagnostics.status(), 'an expired session no longer offers its archive').toMatchObject({
        status: 'expired',
        partialExportAvailable: false,
        issueUrl: prepared.issueUrl,
      });
      await expect(diagnostics.reviewSupportArchive()).rejects.toThrow('expired');
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('collects generated UI events as field-classified ui-log archive evidence', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const diagnostics = new GuidedDiagnostics(root, () => Date.parse('2026-08-17T08:00:00.000Z'), {
      keyId: 'test-support-key',
      publicKey,
      sha256: createHash('sha256').update(publicKey.trim()).digest('hex'),
    });

    try {
      await diagnostics.authorize('dashboard-ui', 'intermittent');
      await diagnostics.startReproduction();
      await diagnostics.recordUiEvent('background-started');
      await diagnostics.recordUiEvent('authentication-opened');
      const finalEvent = diagnostics.recordUiEvent('request-failed');
      const ending = diagnostics.endReproduction();
      await expect(diagnostics.recordUiEvent('dashboard-opened')).rejects.toThrow('closing');
      const completed = await ending;
      await expect(finalEvent).resolves.toBeUndefined();

      expect(completed.missingEvidence).not.toContain('ui-log');
      const review = await diagnostics.reviewSupportArchive();
      expect(review.manifest.evidence).toContainEqual(
        expect.objectContaining({
          evidence: 'ui-log',
          privacyClass: 'diagnostic',
          status: 'included',
          fields: [
            { field: 'version', privacyClass: 'operational' },
            { field: 'supportCaseId', privacyClass: 'pseudonymous' },
            { field: 'timestamp', privacyClass: 'operational' },
            { field: 'event', privacyClass: 'diagnostic' },
          ],
        }),
      );

      const exported = await diagnostics.exportSupportArchive(review.reviewId);
      const payload = decryptSupportArchive(exported.archive, privateKey);
      const uiLog = (payload.evidence as Array<{ content?: string; evidence?: string }>).find(
        ({ evidence }) => evidence === 'ui-log',
      )?.content;
      expect(uiLog).toContain('"event":"background-started"');
      expect(uiLog).toContain('"event":"authentication-opened"');
      expect(uiLog).toContain('"event":"request-failed"');
      expect(uiLog).not.toMatch(/serial|device|account|credential|answer|configuration|url/i);

      const archivePath = join(root, exported.filename);
      const privateKeyPath = join(root, 'test-private.pem');
      writeFileSync(archivePath, exported.archive, { mode: 0o600 });
      writeFileSync(privateKeyPath, privateKey, { mode: 0o600 });
      execFileSync(
        process.execPath,
        [fileURLToPath(new URL('../../scripts/decrypt-diagnostics.mjs', import.meta.url)), archivePath, privateKeyPath],
        {
          stdio: ['ignore', 'ignore', 'ignore'],
          env: {
            ...process.env,
            HOMEBRIDGE_EUFY_SUPPORT_KEY_SHA256: createHash('sha256').update(publicKey.trim()).digest('hex'),
          },
        },
      );
      const extractedUiLog = join(archivePath.replace(/\.eufysupport\.gz$/, ''), 'ui-log.jsonl');
      expect(statSync(extractedUiLog).mode & 0o777).toBe(0o600);
      const extractedRecords = readFileSync(extractedUiLog, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(extractedRecords.map(({ event }) => event)).toEqual([
        'background-started',
        'authentication-opened',
        'request-failed',
      ]);
      expect(
        extractedRecords.every(
          (record) => Object.keys(record).sort().join(',') === 'event,supportCaseId,timestamp,version',
        ),
      ).toBe(true);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('exports generated allowlisted evidence only after manifest review and only as an encrypted archive', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const testKeyFingerprint = createHash('sha256').update(publicKey.trim()).digest('hex');
    let now = Date.parse('2026-08-17T08:00:00.000Z');
    const diagnostics = new GuidedDiagnostics(root, () => now, {
      keyId: 'test-support-key',
      publicKey,
      sha256: testKeyFingerprint,
    });

    try {
      await diagnostics.authorize('control-state', 'intermittent');
      await diagnostics.startReproduction();
      const logger = createDiagnosticLogger({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }, root, () => now);
      reportRuntimeNotice(logger, 'status-publication-failed');
      logger.debug?.(
        JSON.stringify({
          scope: 'diagnostic-condition',
          level: 'warn',
          code: 'invalid-contact-observation',
          active: true,
          reason: 'malformed',
          capability: 'contact',
          member: 'open',
          affectedAccessoryCount: 1,
          accessoryAliases: ['accessory-00000000-0000-4000-8000-000000000000'],
        }),
      );
      logger.debug?.(JSON.stringify({ scope: 'sdk', level: 'debug', subsystem: 'mqtt', event: 'connection-opened' }));
      logger.debug?.(
        JSON.stringify({
          scope: 'homekit',
          level: 'debug',
          adapter: 'contact.sensor',
          event: 'contact-state',
          observation: 'valid',
        }),
      );
      await logger.flush?.();
      now += 5_000;
      await diagnostics.endReproduction();

      const forbidden = 'must-never-enter-support-archive';
      for (const path of [
        join(root, 'accounts', 'session.json'),
        join(root, 'keys', 'private.pem'),
        join(root, 'snapshots', 'camera.jpg'),
        join(root, 'captures', 'talkback.aac'),
        join(root, 'captures', 'raw-video.h264'),
      ]) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, forbidden);
      }

      const review = await diagnostics.reviewSupportArchive();
      expect(review.manifest).toMatchObject({
        version: 2,
        archiveFormat: 'homebridge-eufy-support-archive',
        keyId: 'test-support-key',
        profile: 'control-state',
        reproductionMode: 'intermittent',
        evidence: [
          { evidence: 'environment', privacyClass: 'operational', status: 'included' },
          { evidence: 'reproduction-markers', privacyClass: 'operational', status: 'included' },
          { evidence: 'plugin-log', privacyClass: 'diagnostic', status: 'included' },
          { evidence: 'sdk-log', privacyClass: 'diagnostic', status: 'included' },
          { evidence: 'homekit-log', privacyClass: 'diagnostic', status: 'included' },
        ],
      });
      expect(review.manifest.excludedClasses).toContain('credentials-and-authentication');
      expect(review.manifest.archiveExpiresAt).toBe('2026-08-18T08:00:05.000Z');
      expect(review.manifest.evidence[0]).toMatchObject({
        fields: [
          { field: 'version', privacyClass: 'operational' },
          { field: 'plugin', privacyClass: 'operational' },
          { field: 'sdk', privacyClass: 'operational' },
          { field: 'node', privacyClass: 'operational' },
          { field: 'platform', privacyClass: 'operational' },
          { field: 'arch', privacyClass: 'operational' },
        ],
      });
      expect(review.manifest.evidence.find(({ evidence }) => evidence === 'plugin-log')?.fields).toEqual(
        expect.arrayContaining([
          { field: 'accessoryAliases', privacyClass: 'pseudonymous' },
          { field: 'timestamp', privacyClass: 'operational' },
        ]),
      );
      await expect(diagnostics.exportSupportArchive('unreviewed')).rejects.toThrow('review');

      const exported = await diagnostics.exportSupportArchive(review.reviewId);
      expect(exported.filename).toMatch(/^homebridge-eufy-support-[0-9a-f-]{36}\.eufysupport\.gz$/);
      expect(exported.mediaType).toBe('application/gzip');
      expect(exported.archive.toString('utf8')).not.toContain(forbidden);
      expect(exported.archive.toString('utf8')).not.toContain('contact-state');
      await expect(diagnostics.exportSupportArchive(review.reviewId)).rejects.toThrow('review');
      expect(await diagnostics.status(), 'an export proves no delivery, so the file stays on offer').toMatchObject({
        status: 'complete',
        partialExportAvailable: true,
      });
      const again = await diagnostics.exportSupportArchive((await diagnostics.reviewSupportArchive()).reviewId);
      expect(again.filename, 'a fresh review exports the same capture again').toBe(exported.filename);
      await expect(diagnostics.cancel(), 'leaving the file ends the session').resolves.toMatchObject({
        status: 'inactive',
      });

      const payload = decryptSupportArchive(exported.archive, privateKey);
      expect(payload.manifest).toEqual(review.manifest);
      const ownManifest = JSON.parse(
        readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8'),
      ) as { version: string };
      const installedSdk = JSON.parse(
        readFileSync(
          fileURLToPath(new URL('../../node_modules/@mega-yfue/eufy-sdk/package.json', import.meta.url)),
          'utf8',
        ),
      ) as { version: string };
      expect(
        JSON.parse(payload.evidence[0]!.content),
        'an archive names the builds that produced it, so a reader can see a fault is already fixed',
      ).toMatchObject({
        version: 4,
        plugin: ownManifest.version,
        sdk: installedSdk.version,
      });
      expect(payload).toMatchObject({
        evidence: [
          { evidence: 'environment', privacyClass: 'operational', contentType: 'application/json' },
          { evidence: 'reproduction-markers', privacyClass: 'operational', contentType: 'application/x-ndjson' },
          { evidence: 'plugin-log', privacyClass: 'diagnostic', contentType: 'application/x-ndjson' },
          { evidence: 'sdk-log', privacyClass: 'diagnostic', contentType: 'application/x-ndjson' },
          { evidence: 'homekit-log', privacyClass: 'diagnostic', contentType: 'application/x-ndjson' },
        ],
      });
      expect(JSON.stringify(payload)).toContain('contact-state');
      expect(JSON.stringify(payload)).not.toContain(forbidden);

      const archivePath = join(root, exported.filename);
      const privateKeyPath = join(root, 'test-private.pem');
      writeFileSync(archivePath, exported.archive, { mode: 0o600 });
      writeFileSync(privateKeyPath, privateKey, { mode: 0o600 });
      const decryptor = fileURLToPath(new URL('../../scripts/decrypt-diagnostics.mjs', import.meta.url));
      const decryptorSource = readFileSync(decryptor, 'utf8');
      expect(decryptorSource).not.toMatch(/node:(?:http|https|net|tls|dgram|child_process)/);
      expect(decryptorSource).not.toMatch(/\b(?:fetch|eval)\s*\(/);
      expect(() =>
        execFileSync(process.execPath, [decryptor, archivePath, privateKeyPath], {
          stdio: ['ignore', 'ignore', 'ignore'],
        }),
      ).toThrow();
      const decryptOutput = execFileSync(process.execPath, [decryptor, archivePath, privateKeyPath], {
        encoding: 'utf8',
        env: { ...process.env, HOMEBRIDGE_EUFY_SUPPORT_KEY_SHA256: testKeyFingerprint },
      });
      const extracted = archivePath.replace(/\.eufysupport\.gz$/, '');
      expect(decryptOutput).toContain('Authenticated V5 support archive');
      expect(JSON.parse(readFileSync(join(extracted, 'manifest.json'), 'utf8'))).toEqual(review.manifest);
      expect(readFileSync(join(extracted, 'homekit-log.jsonl'), 'utf8')).toContain('contact-state');
      expect(() => readFileSync(join(extracted, 'raw-media.json'), 'utf8')).toThrow();

      const legacyDirectory = join(root, 'legacy');
      mkdirSync(legacyDirectory, { mode: 0o700 });
      const legacyPayload = JSON.parse(JSON.stringify(payload)) as {
        manifest: Record<string, unknown>;
      } & Record<string, unknown>;
      // A genuine version-1 manifest: no reproduction mode, and none of the coverage facts version 2 added.
      legacyPayload.manifest.version = 1;
      delete legacyPayload.manifest.reproductionMode;
      delete legacyPayload.manifest.coversReproduction;
      delete legacyPayload.manifest.retainedFrom;
      const legacyArchivePath = join(legacyDirectory, exported.filename);
      const legacyKeyPath = join(legacyDirectory, 'test-private.pem');
      writeFileSync(legacyArchivePath, encryptSupportPayload(legacyPayload, publicKey, 'test-support-key'), {
        mode: 0o600,
      });
      writeFileSync(legacyKeyPath, privateKey, { mode: 0o600 });
      execFileSync(process.execPath, [decryptor, legacyArchivePath, legacyKeyPath], {
        stdio: ['ignore', 'ignore', 'ignore'],
        env: { ...process.env, HOMEBRIDGE_EUFY_SUPPORT_KEY_SHA256: testKeyFingerprint },
      });
      expect(
        JSON.parse(readFileSync(join(legacyArchivePath.replace(/\.eufysupport\.gz$/, ''), 'manifest.json'), 'utf8')),
      ).toMatchObject({ version: 1, reproductionMode: 'now' });

      const tampered = JSON.parse(gunzipSync(exported.archive).toString('utf8')) as TestSupportArchiveEnvelope;
      tampered.keyId = 'substituted-key';
      expect(() => decryptSupportArchive(gzipSync(JSON.stringify(tampered)), privateKey)).toThrow();

      await diagnostics.authorize('control-state', 'intermittent');
      await diagnostics.startReproduction();
      await diagnostics.endReproduction();
      const expiredReview = await diagnostics.reviewSupportArchive();
      now += 24 * HOUR_MS;
      await expect(diagnostics.exportSupportArchive(expiredReview.reviewId)).rejects.toThrow('stale');

      const invalidKeyDiagnostics = new GuidedDiagnostics(root, () => now - 24 * HOUR_MS, {
        keyId: 'test-support-key',
        publicKey,
        sha256: '0'.repeat(64),
      });
      const invalidKeyReview = await invalidKeyDiagnostics.reviewSupportArchive();
      await expect(invalidKeyDiagnostics.exportSupportArchive(invalidKeyReview.reviewId)).rejects.toThrow(
        'key integrity',
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /**
   * Whether the retained evidence still reaches back to the fault the reproduction marked.
   *
   * The reproduction interval is unbounded and the evidence budget is not, and the read fills that budget
   * newest-first — so exhausting it drops the OLDEST end, which is where the fault a session was opened for
   * is. Every class still reports `included`, because a class is judged on having been observed rather than on
   * still being carried, and a maintainer opening the archive concludes the fault left no trace.
   */
  it('reports that the retained window no longer reaches the reproduction it was opened for', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-coverage-'));
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const fingerprint = createHash('sha256').update(publicKey.trim()).digest('hex');
    const startedAt = Date.parse('2026-08-30T12:00:00.000Z');
    let now = startedAt;
    const diagnostics = new GuidedDiagnostics(root, () => now, {
      keyId: 'coverage-key',
      publicKey,
      sha256: fingerprint,
    });

    try {
      await diagnostics.authorize('startup-authentication', 'now');
      await diagnostics.startReproduction();

      // One record per second from the reproduction's start, past the archive's byte budget.
      const line = (at: number) =>
        JSON.stringify({
          scope: 'sdk',
          level: 'debug',
          subsystem: 'p2p',
          event: 'session-idle',
          timestamp: new Date(at).toISOString(),
        });
      const bytesPerLine = Buffer.byteLength(line(startedAt)) + 1;
      const lines = Math.ceil((17 * 1024 * 1024) / bytesPerLine);
      mkdirSync(join(root, 'logs'), { mode: 0o700, recursive: true });
      writeFileSync(
        join(root, 'logs', 'homebridge-eufy.jsonl'),
        `${Array.from({ length: lines }, (_, index) => line(startedAt + index * 1_000)).join('\n')}\n`,
        { mode: 0o600 },
      );

      now = startedAt + lines * 1_000;
      await diagnostics.endReproduction();
      const review = await diagnostics.reviewSupportArchive();

      const sdk = review.manifest.evidence.find(({ evidence }) => evidence === 'sdk-log')!;
      expect(review.manifest.version).toBe(2);
      expect(sdk).toMatchObject({ status: 'included', truncated: true, coversReproduction: false });
      expect(sdk.retainedFrom).toEqual(expect.any(String));
      expect(Date.parse(sdk.retainedFrom!)).toBeGreaterThan(Date.parse(review.manifest.reproductionStartedAt));

      // The maintainer reading the archive is told, rather than left to compare two timestamps themselves.
      const exported = await diagnostics.exportSupportArchive(review.reviewId);
      const archivePath = join(root, exported.filename);
      const keyPath = join(root, 'private.pem');
      writeFileSync(archivePath, exported.archive, { mode: 0o600 });
      writeFileSync(keyPath, privateKey, { mode: 0o600 });
      const run = spawnSync(
        process.execPath,
        [fileURLToPath(new URL('../../scripts/decrypt-diagnostics.mjs', import.meta.url)), archivePath, keyPath],
        { encoding: 'utf8', env: { ...process.env, HOMEBRIDGE_EUFY_SUPPORT_KEY_SHA256: fingerprint } },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain('Authenticated V5 support archive');
      expect(run.stderr).toContain(`sdk-log: evidence older than ${sdk.retainedFrom} was dropped`);
      expect(run.stderr).toContain('does not cover the reproduction');
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  }, 30_000);

  /**
   * One evidence class cannot spend another's budget.
   *
   * The classes a fault is diagnosed from are small and the SDK's is not: a measured 46-hour archive held
   * 146,905 SDK records against 61 across the other three, so a single shared budget meant the noisiest class
   * decided how far back any of them reached. A class whose own records fit is carried whole.
   */
  it('carries a quiet class whole while the noisiest one is truncated', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-starve-'));
    const startedAt = Date.parse('2026-08-30T12:00:00.000Z');
    let now = startedAt;
    const diagnostics = new GuidedDiagnostics(root, () => now);

    try {
      await diagnostics.authorize('live-media', 'now');
      await diagnostics.startReproduction();

      const at = (offsetMs: number) => new Date(startedAt + offsetMs).toISOString();
      // The three diagnostic classes report at the very start of the window, where a shared budget lost them.
      const quiet = [
        { scope: 'runtime', level: 'info', event: 'ready', messageKey: 'log.runtime.state', timestamp: at(0) },
        {
          scope: 'homekit',
          level: 'debug',
          adapter: 'camera.streaming',
          event: 'live-request-refused',
          reason: 'at-capacity',
          timestamp: at(1_000),
        },
        {
          scope: 'ffmpeg',
          level: 'debug',
          role: 'recording',
          event: 'output',
          code: 183,
          sourceFragments: 0,
          timestamp: at(2_000),
        },
      ];
      const noisy = (index: number) => ({
        scope: 'sdk',
        level: 'debug',
        subsystem: 'p2p',
        event: 'session-idle',
        timestamp: at(10_000 + index * 1_000),
      });
      const noisyLines = Math.ceil((17 * 1024 * 1024) / (Buffer.byteLength(JSON.stringify(noisy(0))) + 1));
      mkdirSync(join(root, 'logs'), { mode: 0o700, recursive: true });
      writeFileSync(
        join(root, 'logs', 'homebridge-eufy.jsonl'),
        `${[...quiet, ...Array.from({ length: noisyLines }, (_, index) => noisy(index))]
          .map((record) => JSON.stringify(record))
          .join('\n')}\n`,
        { mode: 0o600 },
      );

      now = startedAt + 20_000 + noisyLines * 1_000;
      await diagnostics.endReproduction();
      const review = await diagnostics.reviewSupportArchive();
      const row = (evidence: string) => review.manifest.evidence.find((item) => item.evidence === evidence)!;

      // Only the noisy class loses its oldest end.
      expect(row('sdk-log')).toMatchObject({ truncated: true, coversReproduction: false });
      for (const evidence of ['plugin-log', 'homekit-log', 'ffmpeg-log']) {
        expect({ evidence, ...row(evidence) }).toMatchObject({ evidence, status: 'included' });
        expect(row(evidence).truncated, evidence).toBeUndefined();
        expect(row(evidence).retainedFrom, evidence).toBeUndefined();
        expect(row(evidence).coversReproduction ?? true, evidence).toBe(true);
      }
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  }, 30_000);

  /**
   * A window that fits its budget covers the reproduction, and says so rather than staying silent.
   */
  it('reports full coverage where nothing was dropped, quiet minutes not being a gap', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-coverage-ok-'));
    let now = Date.parse('2026-08-30T12:00:00.000Z');
    const diagnostics = new GuidedDiagnostics(root, () => now);

    try {
      await diagnostics.authorize('startup-authentication', 'now');
      await diagnostics.startReproduction();
      const logger = createDiagnosticLogger({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }, root, () => now);
      now += 60_000;
      reportRuntimeNotice(logger, 'status-publication-failed');
      await logger.flush?.();
      now += 60_000;
      await diagnostics.endReproduction();

      const review = await diagnostics.reviewSupportArchive();
      for (const row of review.manifest.evidence) {
        expect({ evidence: row.evidence, retainedFrom: row.retainedFrom }).toEqual({
          evidence: row.evidence,
          retainedFrom: undefined,
        });
        expect(row.coversReproduction ?? true).toBe(true);
      }
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /**
   * A record a reporter emitted reaches the decrypted archive, not merely the log.
   *
   * A record crosses two allowlists: the reporter builds it and the file sink rebuilds it. An event only one
   * half names is dropped between them, and because the loss is per record rather than per class the manifest
   * still reports the containing evidence class as `included`. Asserting at the log proves the sink; only the
   * decrypted archive proves what a maintainer receives.
   */
  it('carries a refusal, an unaccounted request, a camera-native geometry and a media notice into the archive', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    let now = Date.parse('2026-08-17T08:00:00.000Z');
    const diagnostics = new GuidedDiagnostics(root, () => now, {
      keyId: 'test-support-key',
      publicKey,
      sha256: createHash('sha256').update(publicKey.trim()).digest('hex'),
    });

    try {
      await diagnostics.authorize('live-media', 'now');
      await diagnostics.startReproduction();
      const logger = createDiagnosticLogger({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }, root, () => now);

      reportHomeKitEvent(logger, {
        adapter: 'camera.streaming',
        event: 'live-video-selected',
        operation: 'start',
        profile: 'high',
        level: '4.0',
        width: 1600,
        height: 1200,
        fps: 30,
        mtu: 1378,
        addressVersion: 'ipv4',
      });
      reportHomeKitEvent(logger, { adapter: 'camera.streaming', event: 'live-request-refused', reason: 'at-capacity' });
      reportHomeKitEvent(logger, {
        adapter: 'camera.streaming',
        event: 'live-request-unaccounted',
        afterMs: 30_000,
      });
      reportRuntimeNotice(logger, 'camera-snapshot-cache-invalid');
      await logger.flush?.();
      now += 5_000;
      await diagnostics.endReproduction();

      const review = await diagnostics.reviewSupportArchive();
      const homekitRow = review.manifest.evidence.find(({ evidence }) => evidence === 'homekit-log');
      const pluginRow = review.manifest.evidence.find(({ evidence }) => evidence === 'plugin-log');
      expect(homekitRow).toMatchObject({ status: 'included', contentType: 'application/x-ndjson' });
      expect(pluginRow).toMatchObject({ status: 'included', contentType: 'application/x-ndjson' });
      expect(homekitRow?.fields?.map(({ field }) => field)).toEqual(
        expect.arrayContaining([
          'event',
          'operation',
          'profile',
          'levelName',
          'width',
          'height',
          'fps',
          'reason',
          'afterMs',
        ]),
      );
      expect(pluginRow?.fields?.map(({ field }) => field)).toEqual(expect.arrayContaining(['code', 'messageKey']));

      const exported = await diagnostics.exportSupportArchive(review.reviewId);
      const payload = decryptSupportArchive(exported.archive, privateKey) as {
        evidence: readonly { evidence: string; content: string }[];
      };
      const retained = (evidence: string) =>
        (payload.evidence.find((row) => row.evidence === evidence)?.content ?? '')
          .trim()
          .split('\n')
          .filter((line) => line !== '')
          .map((line) => {
            const { timestamp, ...rest } = JSON.parse(line) as Record<string, unknown>;
            expect(timestamp).toEqual(expect.any(String));
            return rest;
          });

      expect(retained('homekit-log')).toEqual([
        { scope: 'homekit', level: 'info', event: 'build-loaded', plugin: expect.any(String), sdk: expect.any(String) },
        {
          scope: 'homekit',
          level: 'debug',
          adapter: 'camera.streaming',
          event: 'live-video-selected',
          operation: 'start',
          profile: 'high',
          levelName: '4.0',
          width: 1600,
          height: 1200,
          fps: 30,
          mtu: 1378,
          addressVersion: 'ipv4',
        },
        {
          scope: 'homekit',
          level: 'debug',
          adapter: 'camera.streaming',
          event: 'live-request-refused',
          reason: 'at-capacity',
        },
        {
          scope: 'homekit',
          level: 'debug',
          adapter: 'camera.streaming',
          event: 'live-request-unaccounted',
          afterMs: 30_000,
        },
      ]);
      expect(retained('plugin-log')).toContainEqual({
        scope: 'media-notice',
        level: 'warn',
        code: 'camera-snapshot-cache-invalid',
        messageKey: 'log.snapshotCacheInvalid',
      });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /**
   * The whole point of a profile is that a maintainer receives what it declares. `live-media` declared FFmpeg
   * output and had no producer for it, so a live-media archive arrived a third short of itself and the one
   * line naming the missing encoder was never in it.
   */
  it('collects every evidence class the live-media profile declares, including FFmpeg output', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    let now = Date.parse('2026-08-17T08:00:00.000Z');
    const diagnostics = new GuidedDiagnostics(root, () => now);

    try {
      await diagnostics.authorize('live-media', 'now');
      await diagnostics.startReproduction();
      const logger = createDiagnosticLogger({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }, root, () => now);
      reportRuntimeNotice(logger, 'status-publication-failed');
      logger.debug?.(JSON.stringify({ scope: 'sdk', level: 'warn', subsystem: 'p2p', event: 'media-error' }));
      logger.debug?.(
        JSON.stringify({
          scope: 'homekit',
          level: 'debug',
          adapter: 'camera.streaming',
          event: 'live-session-failed',
          outcome: 'failed',
          reason: 'adaptation-exited-before-output',
          stage: 'first-adapted-output',
        }),
      );
      reportAdaptationNotice(logger, {
        role: 'live-video',
        event: 'exited-before-output',
        code: 234,
        stderr: ["Unknown encoder 'libx264'"],
      });
      await logger.flush?.();
      now += 5_000;
      const complete = await diagnostics.endReproduction();

      expect(complete).toMatchObject({ status: 'complete', missingEvidence: [] });
      const review = await diagnostics.reviewSupportArchive();
      expect(review.manifest.evidence.map(({ evidence }) => evidence)).toEqual([
        'environment',
        'reproduction-markers',
        'plugin-log',
        'sdk-log',
        'homekit-log',
        'ffmpeg-log',
      ]);
      expect(review.manifest.evidence.every(({ status }) => status === 'included')).toBe(true);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /**
   * The class has to be present for a session that worked as well as for one that failed, because a report of
   * unwatchable live video is a working session. A process reported for what it wrote rather than for how it
   * ended supplies it, so an archive is complete without anything having gone wrong.
   */
  it('collects FFmpeg output for a live session that streamed rather than failed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    let now = Date.parse('2026-08-17T08:00:00.000Z');
    const diagnostics = new GuidedDiagnostics(root, () => now);

    try {
      await diagnostics.authorize('live-media', 'now');
      await diagnostics.startReproduction();
      const logger = createDiagnosticLogger({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }, root, () => now);
      reportAdaptationNotice(logger, {
        role: 'live-video',
        event: 'output',
        code: 0,
        signal: 'SIGTERM',
        stderr: ['Past duration 0.799995 too large'],
      });
      await logger.flush?.();
      now += 5_000;
      await diagnostics.endReproduction();

      expect(
        (await diagnostics.reviewSupportArchive()).manifest.evidence,
        'nothing failed, and the profile still received the class it declares',
      ).toContainEqual(
        expect.objectContaining({ evidence: 'ffmpeg-log', status: 'included', privacyClass: 'diagnostic' }),
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /**
   * A bundled static build and a distribution build on the same host have entirely different encoder sets, so
   * without the resolved binary in the record an adaptation failure can be attributed to FFmpeg in general
   * and to nothing more precise. A path that names nothing runnable answers with no version at all, which is
   * what tells a missing or wrong `ffmpegPath` apart from an encoder the build does not have.
   *
   * The host's own version sits beside it, because this plugin requires Homebridge 2 and a host that predates
   * it loads the plugin and then fails in ways a media fault cannot be told from. The two facts are
   * independent: a malformed binary identity does not withhold the host version.
   */
  it('reports the host and the resolved FFmpeg identity as environment evidence, each declared', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    let now = Date.parse('2026-08-17T08:00:00.000Z');
    const diagnostics = new GuidedDiagnostics(root, () => now);

    try {
      recordHostEnvironment(root, {
        homebridge: '2.4.0',
        ffmpeg: {
          path: '/synthetic/bin/ffmpeg',
          source: 'configured',
          version: 'ffmpeg version 8.0 Copyright (c) 2000-2026 the FFmpeg developers',
        },
      });
      await diagnostics.authorize('live-media', 'now');
      await diagnostics.startReproduction();
      now += 5_000;
      await diagnostics.endReproduction();
      const environment = (await diagnostics.reviewSupportArchive()).manifest.evidence[0]!;

      expect(environment).toMatchObject({
        evidence: 'environment',
        privacyClass: 'operational',
        status: 'included',
        fields: [
          { field: 'version', privacyClass: 'operational' },
          { field: 'plugin', privacyClass: 'operational' },
          { field: 'sdk', privacyClass: 'operational' },
          { field: 'node', privacyClass: 'operational' },
          { field: 'platform', privacyClass: 'operational' },
          { field: 'arch', privacyClass: 'operational' },
          { field: 'homebridge', privacyClass: 'operational' },
          { field: 'ffmpeg', privacyClass: 'diagnostic' },
        ],
      });
      expect(statSync(join(root, 'diagnostics', 'host.json')).mode & 0o777).toBe(0o600);

      recordHostEnvironment(root, {
        homebridge: '2.4.0',
        ffmpeg: { path: '/synthetic/bin/ffmpeg', source: 'bundled' },
      });
      const rerecorded = (await diagnostics.reviewSupportArchive()).manifest.evidence[0]!;
      expect(
        rerecorded.fields,
        'a binary that answered no version banner is reported without one rather than with a guess',
      ).toHaveLength(8);

      writeFileSync(
        join(root, 'diagnostics', 'host.json'),
        '{"version":2,"homebridge":"2.4.0","ffmpeg":{"source":"invented"}}\n',
      );
      expect(
        (await diagnostics.reviewSupportArchive()).manifest.evidence[0]!.fields,
        'a binary identity that does not narrow is dropped without withholding the host version',
      ).toHaveLength(7);

      writeFileSync(join(root, 'diagnostics', 'host.json'), '{"version":2,"ffmpeg":{"source":"invented"}}\n');
      expect(
        (await diagnostics.reviewSupportArchive()).manifest.evidence[0]!.fields,
        'a record stating neither fact is no record at all',
      ).toHaveLength(6);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('states the install, its network and the switches in effect, and nothing that names the host', async () => {
    const machine = (files: Record<string, string>, addresses: Record<string, string>) => ({
      read: (path: string) => files[path],
      interfaces: () =>
        Object.fromEntries(
          Object.entries(addresses).map(([name, address]) => [
            name,
            [{ address, family: 'IPv4' as const, internal: name === 'lo', netmask: '', mac: '', cidr: null }],
          ]),
        ),
    });
    const config = { hdLiveVideo: true, ignoreHomeBitRate: false, smoothLiveVideo: true, password: 'synthetic-secret' };
    const settings = { hdLiveVideo: true, ignoreHomeBitRate: false, smoothLiveVideo: true };
    const lan = { lo: '127.0.0.1', eth0: '192.0.2.10', docker0: '172.17.0.1' };

    expect(describeHostInstall(config, machine({ '/.dockerenv': '' }, lan))).toEqual({
      install: 'docker',
      network: 'host',
      interfaces: 1,
      settings,
    });
    expect(describeHostInstall(config, machine({ '/.dockerenv': '' }, { eth0: '172.18.0.2' }))).toMatchObject({
      network: 'bridge',
    });
    expect(describeHostInstall({}, machine({ '/sys/class/dmi/id/sys_vendor': 'QEMU\n' }, lan))).toEqual({
      install: 'bare',
      virtual: 'QEMU',
      interfaces: 1,
    });
    expect(describeHostInstall({}, machine({ '/run/systemd/container': 'lxc\n' }, lan))).toMatchObject({
      install: 'lxc',
    });

    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    let now = Date.parse('2026-08-17T08:00:00.000Z');
    const diagnostics = new GuidedDiagnostics(root, () => now, {
      keyId: 'test-support-key',
      publicKey,
      sha256: createHash('sha256').update(publicKey.trim()).digest('hex'),
    });
    try {
      mkdirSync(join(root, 'diagnostics'), { recursive: true });
      writeFileSync(
        join(root, 'diagnostics', 'host.json'),
        `${JSON.stringify({
          version: 2,
          install: 'podman',
          network: 'synthetic-network',
          virtual: 'synthetic-vendor',
          interfaces: 1_000,
          settings: { hdLiveVideo: true, smallVideoPackets: 'yes', synthetic: true },
        })}\n`,
      );
      await diagnostics.authorize('live-media', 'now');
      await diagnostics.startReproduction();
      now += 5_000;
      await diagnostics.endReproduction();
      const review = await diagnostics.reviewSupportArchive();
      const exported = await diagnostics.exportSupportArchive(review.reviewId);
      const payload = decryptSupportArchive(exported.archive, privateKey) as {
        evidence: readonly { evidence: string; content: string }[];
      };
      const environment = JSON.parse(payload.evidence.find((row) => row.evidence === 'environment')!.content);

      expect(environment).toMatchObject({ version: 4, install: 'podman', settings: { hdLiveVideo: true } });
      expect(Object.keys(environment.settings)).toEqual(['hdLiveVideo']);
      expect(environment).not.toHaveProperty('network');
      expect(environment).not.toHaveProperty('virtual');
      expect(environment).not.toHaveProperty('interfaces');
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /**
   * Each hardware encoder's qualification travels with the binary that ran it, bounded by three closed sets: an
   * encoder this build names, a profile and level a controller can negotiate, and an outcome qualification
   * reports. Anything else in the record is dropped rather than carried into an archive.
   */
  it('keeps the encoder qualification this build names, and nothing else', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-guided-'));
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    let now = Date.parse('2026-08-17T08:00:00.000Z');
    const diagnostics = new GuidedDiagnostics(root, () => now, {
      keyId: 'test-support-key',
      publicKey,
      sha256: createHash('sha256').update(publicKey.trim()).digest('hex'),
    });

    try {
      mkdirSync(join(root, 'diagnostics'), { recursive: true });
      writeFileSync(
        join(root, 'diagnostics', 'host.json'),
        `${JSON.stringify({
          version: 2,
          ffmpeg: {
            path: '/synthetic/bin/ffmpeg',
            source: 'bundled',
            encoders: {
              h264_videotoolbox: {
                'main@3.1': 'qualified',
                'high@4.0': ['bytes', 442_368, 336_375],
                'high@3.1': 'bytes',
                'high@3.2': ['bytes', 'over', 336_375],
                'main@3.2': 'invented',
                'main@5.1': 'qualified',
                'main@3.1@x': 'qualified',
                ['x'.repeat(4096)]: 'qualified',
              },
              h264_amf: {},
              h264_invented: { 'main@3.1': 'qualified' },
              ['y'.repeat(4096)]: { 'main@3.1': 'qualified' },
            },
          },
        })}\n`,
      );
      await diagnostics.authorize('live-media', 'now');
      await diagnostics.startReproduction();
      now += 5_000;
      await diagnostics.endReproduction();
      const review = await diagnostics.reviewSupportArchive();
      const exported = await diagnostics.exportSupportArchive(review.reviewId);
      const payload = decryptSupportArchive(exported.archive, privateKey) as {
        evidence: readonly { evidence: string; content: string }[];
      };
      const environment = JSON.parse(payload.evidence.find((row) => row.evidence === 'environment')!.content);

      expect(environment.ffmpeg).toEqual({
        path: '/synthetic/bin/ffmpeg',
        source: 'bundled',
        encoders: {
          h264_videotoolbox: { 'main@3.1': 'qualified', 'high@4.0': ['bytes', 442_368, 336_375] },
          h264_amf: {},
        },
      });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
});

describe('a diagnostics authorization the runtime is notified of', () => {
  /**
   * The runtime's pickup is the file, read when it is notified rather than whenever an unrelated record next
   * arrives. It writes one operational record every profile declares, so a support archive states when the
   * process the evidence comes from began retaining it.
   */
  it('reads the file and records the window it opened', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-armed-'));
    const info = vi.fn();
    const logger = createDiagnosticLogger({ debug: vi.fn(), error: vi.fn(), info, warn: vi.fn() }, root);

    try {
      const authorized = await new GuidedDiagnostics(root).authorize('startup-authentication', 'now');

      expect(armDiagnosticsAuthorization(logger, root, authorized.supportCaseId!)).toBe(true);
      await logger.flush?.();

      expect(info).toHaveBeenCalledExactlyOnceWith(
        `[diagnostics-authorization-armed] A diagnostics capture started; finish it from the plugin settings before ${new Date(authorized.expiresAt!).toLocaleString()}.`,
      );
      const records = readFileSync(join(root, 'logs', 'homebridge-eufy.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(records).toEqual([
        expect.objectContaining({
          scope: 'runtime-notice',
          level: 'info',
          code: 'diagnostics-authorization-armed',
          messageKey: 'log.notice.diagnosticsAuthorizationArmed',
        }),
      ]);
      expect(JSON.stringify(records)).not.toContain(authorized.supportCaseId!);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /**
   * The file is the authority and the notification is only a prompt to read it: a session it does not hold, a
   * session that has expired, and a root with no session at all each change nothing and say nothing.
   */
  it('changes nothing for a session the file does not confirm', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-unconfirmed-'));
    let now = Date.parse('2026-08-16T08:00:00.000Z');
    const info = vi.fn();
    const logger = createDiagnosticLogger({ debug: vi.fn(), error: vi.fn(), info, warn: vi.fn() }, root, () => now);

    try {
      expect(armDiagnosticsAuthorization(logger, root, 'support-00000000-0000-4000-8000-000000000000')).toBe(false);
      const authorized = await new GuidedDiagnostics(root, () => now).authorize('startup-authentication', 'now');
      expect(armDiagnosticsAuthorization(logger, root, 'support-00000000-0000-4000-8000-000000000000')).toBe(false);
      expect(armDiagnosticsAuthorization(logger, root, 'not-a-support-case-id')).toBe(false);

      now += 73 * HOUR_MS;
      expect(armDiagnosticsAuthorization(logger, root, authorized.supportCaseId!, () => now)).toBe(false);
      await logger.flush?.();

      expect(info).not.toHaveBeenCalled();
      expect(existsSync(join(root, 'logs', 'homebridge-eufy.jsonl'))).toBe(false);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
});

/** This checkout's root, which is what the committed issue form and manifest are read relative to. */
function repositoryRoot(): string {
  return fileURLToPath(new URL('../..', import.meta.url));
}

/**
 * One finished support session, and the report it prepares.
 *
 * The session is disposed before the assertions run, because every contract below reads the prepared URL and
 * none of them reads the evidence tree it was built from.
 */
async function preparedReport(
  profile: DiagnosticsProfile,
  homebridge?: string,
): Promise<{ url: URL; supportCaseId: string }> {
  const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-issue-'));
  const diagnostics = new GuidedDiagnostics(root, () => Date.parse('2026-09-11T08:00:00.000Z'));

  try {
    if (homebridge !== undefined) recordHostEnvironment(root, { homebridge });
    await diagnostics.authorize(profile, 'now');
    await diagnostics.startReproduction();
    const complete = await diagnostics.endReproduction();

    return { url: new URL(complete.issueUrl ?? ''), supportCaseId: complete.supportCaseId ?? '' };
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

/** Every profile the flow can select, exhaustive against the union rather than a list kept by hand. */
const EVERY_PROFILE = {
  'startup-authentication': true,
  'device-representation': true,
  'control-state': true,
  'live-media': true,
  'hksv-recording': true,
  'dashboard-ui': true,
  other: true,
} satisfies Record<DiagnosticsProfile, true>;

describe('guided diagnostics issue handoff', () => {
  /**
   * The report addresses the committed bug report form by filename. A prefill is honoured only against a
   * named template, so nothing else survives the click.
   */
  it('addresses the bug report form rather than a blank issue body', async () => {
    const { url } = await preparedReport('live-media');

    expect(url.origin + url.pathname).toBe('https://github.com/homebridge-plugins/homebridge-eufy/issues/new');
    expect(url.searchParams.get('template')).toBe('bug_report.yml');
    expect(url.searchParams.has('body')).toBe(false);
  });

  /**
   * The environment block carries every line the plugin holds an answer for, because a line left blank is
   * charged to the reporter by the form's own triage: a report made the intended way would arrive incomplete.
   * The host version is answered from the record a run writes, and keeps its prompt where no run has written
   * one. The support case id is not on the block at all — it sits above the operational class, and the
   * archive's filename carries it to any report that attaches one.
   */
  it('fills the environment block it can answer and prompts for the rest', async () => {
    const repository = repositoryRoot();
    const declaredVersion = (JSON.parse(readFileSync(join(repository, 'package.json'), 'utf8')) as { version: string })
      .version;
    const { url, supportCaseId } = await preparedReport('live-media');
    const environment = url.searchParams.get('environment') ?? '';

    expect(environment).toContain(declaredVersion);
    expect(environment).toContain(process.version);
    expect(environment).toContain(process.platform);
    expect(environment).toContain(process.arch);
    expect(environment, 'no run has recorded a host, so the prompt survives').toContain('**Homebridge Version**: \n');
    expect(environment, 'the archive filename carries it, and a query string must not').not.toContain(
      '**Support Case ID**',
    );
    expect(environment).not.toContain(supportCaseId);

    const recorded = (await preparedReport('live-media', '2.4.0')).url.searchParams.get('environment') ?? '';
    expect(recorded, 'the host version is the one fact triage asked for that a run already recorded').toContain(
      '**Homebridge Version**: 2.4.0',
    );
  });

  /**
   * The archive field is never addressed. A query string cannot carry a file, and any text placed there
   * satisfies the field's own `required` validation, so a prefill would answer it on the reporter's behalf.
   * The form states the file it wants, and this holds it to the extension the export produces.
   */
  it('addresses no archive field, and the form names the extension the export produces', async () => {
    const form = readFileSync(join(repositoryRoot(), '.github', 'ISSUE_TEMPLATE', 'bug_report.yml'), 'utf8');
    const { url } = await preparedReport('control-state');

    expect(url.searchParams.has('diagnostics')).toBe(false);
    expect(form.slice(form.indexOf('id: diagnostics'), form.indexOf('id: description'))).toContain('.eufysupport.gz');
  });

  /**
   * A dropdown prefill is honoured only when it equals one of the committed options, so every profile resolves
   * to an option the form declares. The form file is the expected value: renaming an option without remapping
   * fails this rather than silently leaving the dropdown unset.
   */
  it('selects an area the committed form declares, for every profile', async () => {
    const repository = repositoryRoot();
    const form = readFileSync(join(repository, '.github', 'ISSUE_TEMPLATE', 'bug_report.yml'), 'utf8');
    const declared = form
      .slice(form.indexOf('id: area'), form.indexOf('id: diagnostics'))
      .split('\n')
      .map((line) => /^\s{8}- (.+)$/.exec(line)?.[1])
      .filter((option): option is string => Boolean(option));

    expect(declared.length).toBeGreaterThan(1);

    for (const profile of Object.keys(EVERY_PROFILE) as readonly DiagnosticsProfile[]) {
      const { url } = await preparedReport(profile);

      expect(declared, profile).toContain(url.searchParams.get('area'));
    }
  });

  /**
   * Only the operational class travels in a query string, because one lands in browser history and in every
   * proxy between the reporter and GitHub. The manifest names what sits above that class, and the values the
   * session can resolve are checked against the URL; the resolvable set must cover the manifest's, so a field
   * promoted above operational extends this rather than passing unexamined.
   */
  it('keeps every field classified above operational out of the query string', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-issue-'));
    const diagnostics = new GuidedDiagnostics(root, () => Date.parse('2026-09-11T08:00:00.000Z'));
    const ffmpegPath = '/home/synthetic-operator/.local/bin/ffmpeg';

    try {
      recordHostEnvironment(root, { homebridge: '2.4.0', ffmpeg: { path: ffmpegPath, source: 'configured' } });
      await diagnostics.authorize('live-media', 'now', ['T8410P0000000000']);
      await diagnostics.startReproduction();
      const complete = await diagnostics.endReproduction();
      const { manifest } = await diagnostics.reviewSupportArchive();
      const url = complete.issueUrl ?? '';
      const values = [...new URL(url).searchParams.values()].join('\n');
      const resolvable: Readonly<Record<string, string>> = {
        supportCaseId: complete.supportCaseId ?? '',
        ffmpeg: ffmpegPath,
      };
      const abovePlain = [
        ...new Set(
          manifest.evidence.flatMap((entry) =>
            (entry.fields ?? []).filter((field) => field.privacyClass !== 'operational').map((field) => field.field),
          ),
        ),
      ].sort();

      expect(abovePlain.length).toBeGreaterThan(0);
      expect(abovePlain, 'every field above operational has a value this contract can check').toEqual(
        Object.keys(resolvable).sort(),
      );
      for (const [field, value] of Object.entries(resolvable)) {
        expect(values, field).not.toContain(value);
        expect(url, field).not.toContain(encodeURIComponent(value));
      }
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /**
   * Every field the prefill addresses is declared by the committed form. GitHub drops a parameter naming a
   * field that does not exist, silently, so renaming an id in the YAML has to fail here rather than produce an
   * empty box nobody notices.
   */
  it('addresses only field ids the committed form declares', async () => {
    const repository = repositoryRoot();
    const form = readFileSync(join(repository, '.github', 'ISSUE_TEMPLATE', 'bug_report.yml'), 'utf8');
    const declared = [...form.matchAll(/^\s{4}id: (\S+)$/gm)].map(([, id]) => id);
    const { url } = await preparedReport('live-media');
    // `template` and `title` are GitHub's own parameters rather than fields of the form.
    const addressed = [...url.searchParams.keys()].filter((key) => key !== 'template' && key !== 'title');

    expect(declared).toContain('environment');
    expect(addressed.length).toBeGreaterThan(0);
    for (const field of addressed) {
      expect(declared, field).toContain(field);
    }
  });

  /**
   * The prepared URL stays well inside what a browser and GitHub carry intact. A query string past their limit
   * is truncated rather than refused, so the tail of a prefill disappears without saying so.
   */
  it('stays within a length a browser carries intact', async () => {
    const { url } = await preparedReport('device-representation');

    expect(url.toString().length).toBeLessThan(2_000);
  });

  /**
   * The devices a reporter names are recorded once, with the session, so nobody has to ask again in the issue.
   * They do not select what is collected — every log is read either way.
   *
   * A serial is a device identity, and no evidence class in an archive carries one. The answer therefore travels
   * as its scope: every device, or how many were named. The serials stay on the host, where the owner's own
   * session holds them.
   */
  it('records the scope a reporter named, without carrying the devices', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-affected-'));
    const diagnostics = new GuidedDiagnostics(root, () => Date.parse('2026-09-11T08:00:00.000Z'));
    const named = ['T8410P0000000000', 'T8010P0000000000'];

    try {
      const authorized = await diagnostics.authorize('live-media', 'now', named);
      await diagnostics.startReproduction();
      await diagnostics.endReproduction();
      const { manifest } = await diagnostics.reviewSupportArchive();
      const record = manifest.evidence.find((entry) => entry.evidence === 'reporter-statement');

      expect(authorized.affectedDevices, 'the host keeps the answer it was given').toEqual(named);
      expect(record, 'the statement is an evidence class of its own').toBeDefined();
      expect(record?.fields).toContainEqual({ field: 'affectedDevices', privacyClass: 'operational' });
      expect(manifest.evidence.map((entry) => entry.evidence)).toContain('plugin-log');
      expect(record?.bytes, 'the statement carries the scope and no serial, which its declared size is what pins').toBe(
        Buffer.byteLength(`${JSON.stringify({ version: 2, affectedDevices: named.length })}\n`),
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /**
   * A report about a camera nothing represents reads exactly like a report about one that fails to stream.
   *
   * Neither the reporter nor a reader can tell them apart without the fleet: an investigation was spent twice
   * over on a device the plugin does not fully support, which its reporter found by chance in the interface.
   * Each entry carries the alias every other record about that accessory carries, so a failing session is
   * attributable to what the device actually is — and `station`, the base's alias, is what decides what a media
   * failure means, because a camera behind a HomeBase reaches its media over that base and a standalone one does
   * not. The plugin and SDK that wrote the fleet, and when, travel with it, so a fleet left by an older build reads as one.
   *
   * The entries are narrowed one by one: an entry that does not carry a support-case alias names a device
   * rather than standing for one, so it is dropped while its siblings are kept.
   */
  it('states what each device is and becomes, against the alias its other records carry', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-fleet-'));
    const diagnostics = new GuidedDiagnostics(root, () => Date.parse('2026-09-13T08:00:00.000Z'));
    const alias = 'accessory-1a3abd19-1355-416e-a698-ed95767be1cb';
    const base = 'accessory-2b4bce2a-2466-427f-b7a9-fe06878cf2dc';

    try {
      recordFleet(
        root,
        [
          {
            accessory: alias,
            model: 'T8410',
            firmware: '1.2.3.4',
            represented: true,
            station: base,
            services: ['camera.streaming'],
          },
          { accessory: 'T8410P0000000000', model: 'T8410', represented: true, services: [] },
          { accessory: base, model: 'T8410', represented: true, station: 'T8010P0000000000', services: [] },
        ],
        Date.parse('2026-09-13T07:59:00.000Z'),
      );
      await diagnostics.authorize('live-media', 'now');
      await diagnostics.startReproduction();
      await diagnostics.endReproduction();
      const record = (await diagnostics.reviewSupportArchive()).manifest.evidence.find(
        (entry) => entry.evidence === 'fleet',
      );

      expect(record, 'the fleet is an evidence class of its own').toMatchObject({
        privacyClass: 'operational',
        status: 'included',
        fields: [
          { field: 'version', privacyClass: 'operational' },
          { field: 'plugin', privacyClass: 'operational' },
          { field: 'sdk', privacyClass: 'operational' },
          { field: 'recordedAt', privacyClass: 'operational' },
          { field: 'devices', privacyClass: 'pseudonymous' },
        ],
      });
      const written = JSON.parse(readFileSync(join(root, 'diagnostics', 'fleet.json'), 'utf8')) as Record<
        string,
        unknown
      >;
      expect(
        record?.bytes,
        'an entry naming a device, as itself or as its station, is dropped, and its siblings are kept',
      ).toBe(
        Buffer.byteLength(
          `${JSON.stringify({
            version: 2,
            plugin: written.plugin,
            sdk: written.sdk,
            recordedAt: '2026-09-13T07:59:00.000Z',
            devices: [
              {
                accessory: alias,
                model: 'T8410',
                firmware: '1.2.3.4',
                represented: true,
                station: base,
                services: ['camera.streaming'],
              },
            ],
          })}\n`,
        ),
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /** An account past the alias pool records its extra devices unaliased; the fleet says it was cut rather than passing as whole. */
  it('marks the fleet truncated where a device past the alias pool was dropped', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-fleet-cut-'));
    const diagnostics = new GuidedDiagnostics(root, () => Date.parse('2026-09-13T08:00:00.000Z'));

    try {
      recordFleet(
        root,
        [
          ...Array.from({ length: 32 }, (_, index) => ({
            accessory: `accessory-1a3abd19-1355-416e-a698-${index.toString(16).padStart(12, '0')}`,
            represented: true,
            services: [],
          })),
          { accessory: 'accessory-unaliased', represented: true, services: [] },
        ],
        Date.parse('2026-09-13T07:59:00.000Z'),
      );
      await diagnostics.authorize('live-media', 'now');
      await diagnostics.startReproduction();
      await diagnostics.endReproduction();
      const record = (await diagnostics.reviewSupportArchive()).manifest.evidence.find(
        (entry) => entry.evidence === 'fleet',
      );

      expect(record).toMatchObject({ status: 'included', truncated: true });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /**
   * An archive from a host that published no inventory declares no fleet, rather than an empty one; so does one
   * holding a fleet that names no build, as an older plugin left it, since it cannot say it is current.
   */
  it('declares no fleet where none was recorded, or none this build can date', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-fleetless-'));
    const diagnostics = new GuidedDiagnostics(root, () => Date.parse('2026-09-13T08:00:00.000Z'));

    try {
      mkdirSync(join(root, 'diagnostics'), { recursive: true });
      writeFileSync(
        join(root, 'diagnostics', 'fleet.json'),
        `${JSON.stringify({ version: 1, devices: [{ accessory: 'accessory-1a3abd19-1355-416e-a698-ed95767be1cb', represented: true, attached: false, services: [] }] })}\n`,
      );
      await diagnostics.authorize('live-media', 'now');
      await diagnostics.startReproduction();
      await diagnostics.endReproduction();
      const { manifest } = await diagnostics.reviewSupportArchive();

      expect(manifest.evidence.map((entry) => entry.evidence)).not.toContain('fleet');
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  /**
   * Saying every device is affected is a statement about the fault, so it is recorded as one rather than as an
   * empty list that reads the same as having been asked nothing.
   */
  it('records that every device is affected, distinctly from naming none', async () => {
    const root = mkdtempSync(join(tmpdir(), 'homebridge-eufy-affected-'));
    const diagnostics = new GuidedDiagnostics(root, () => Date.parse('2026-09-11T08:00:00.000Z'));

    try {
      expect((await diagnostics.authorize('control-state', 'now', 'all')).affectedDevices).toBe('all');
      await diagnostics.authorize('startup-authentication', 'now');
      expect((await diagnostics.status()).affectedDevices).toBeUndefined();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
});
