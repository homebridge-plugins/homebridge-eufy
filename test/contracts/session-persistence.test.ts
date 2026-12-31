import { mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PersistedPush, PersistedSession } from '@mega-yfue/eufy-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { reapAbandonedTemporaryFiles } from '../../src/account/ownership.js';
import { AccountSessionPersistence } from '../../src/account/persistence.js';

const roots: string[] = [];

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'homebridge-eufy-sessions-'));
  roots.push(root);
  return root;
}

function session(userId: string): PersistedSession {
  return {
    userId,
    authToken: `token-${userId}`,
    region: 'US',
    openudid: `openudid-${userId}`,
    shareKey: '00112233445566778899aabbccddeeff',
    keyIdent: `key-${userId}`,
    tokenExpiresAt: 0,
    savedAt: 1,
    rtc: { T9000P0000000000: { aes: '00'.repeat(16), contactId: 'contact', addr: '192.0.2.1:8080', authTimestamp: 1 } },
  } as PersistedSession;
}

function push(id: string): PersistedPush {
  return { creds: { synthetic: id }, persistentIds: [id] } as unknown as PersistedPush;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

describe('install openudid', () => {
  it('generates one id for the install and keeps it', async () => {
    const persistence = new AccountSessionPersistence(await temporaryRoot());
    const openudid = await persistence.installOpenudid();
    expect(openudid).toMatch(/^[0-9a-f]{32}$/);
    expect(await persistence.installOpenudid()).toBe(openudid);
  });

  it('adopts the id an earlier session was made with, and keeps it once that session is gone', async () => {
    const root = await temporaryRoot();
    const persistence = new AccountSessionPersistence(root);
    const staging = await persistence.stage('first@example.invalid');
    staging.session.save({ ...session('first'), openudid: '0123456789abcdef' });
    await staging.commit();

    expect(await persistence.installOpenudid()).toBe('0123456789abcdef');
    (await persistence.active())?.session.clear();
    expect(await persistence.installOpenudid()).toBe('0123456789abcdef');
  });

  it('replaces an id that is not one', async () => {
    const root = await temporaryRoot();
    await writeFile(join(root, 'openudid.json'), JSON.stringify('not-an-id'));
    expect(await new AccountSessionPersistence(root).installOpenudid()).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('account session persistence', () => {
  it('publishes staged account, session, and push state as one active generation', async () => {
    const persistence = new AccountSessionPersistence(await temporaryRoot());
    expect(await persistence.active()).toBeNull();

    const staging = await persistence.stage('first@example.invalid');
    staging.session.save(session('first'));
    staging.push.save(push('first'));
    await staging.commit();

    const active = await persistence.active();
    expect(active?.account).toBe('first@example.invalid');
    expect(active?.session.load()).toEqual(session('first'));
    expect(active?.push.load()).toEqual(push('first'));
  });

  it('leaves the active account and stores unchanged when staging is discarded', async () => {
    const persistence = new AccountSessionPersistence(await temporaryRoot());
    const first = await persistence.stage('first@example.invalid');
    first.session.save(session('first'));
    first.push.save(push('first'));
    await first.commit();

    const replacement = await persistence.stage('replacement@example.invalid');
    replacement.session.save(session('replacement'));
    replacement.push.save(push('replacement'));
    await replacement.discard();

    const active = await persistence.active();
    expect(active?.account).toBe('first@example.invalid');
    expect(active?.session.load()).toEqual(session('first'));
    expect(active?.push.load()).toEqual(push('first'));
  });

  it('atomically replaces the active account and both SDK stores after staging succeeds', async () => {
    const persistence = new AccountSessionPersistence(await temporaryRoot());
    const first = await persistence.stage('first@example.invalid');
    first.session.save(session('first'));
    first.push.save(push('first'));
    await first.commit();

    const replacement = await persistence.stage('replacement@example.invalid');
    replacement.session.save(session('replacement'));
    replacement.push.save(push('replacement'));
    await replacement.commit();

    const active = await persistence.active();
    expect(active?.account).toBe('replacement@example.invalid');
    expect(active?.session.load()).toEqual(session('replacement'));
    expect(active?.push.load()).toEqual(push('replacement'));
  });

  it('announces an account replacement only after the new active generation is published', async () => {
    const replaced = vi.fn();
    const persistence = new AccountSessionPersistence(await temporaryRoot(), undefined, replaced);
    const first = await persistence.stage('first@example.invalid');
    await first.commit();
    expect(replaced).not.toHaveBeenCalled();

    const sameAccount = await persistence.stage('first@example.invalid');
    await sameAccount.commit();
    expect(replaced).not.toHaveBeenCalled();

    const replacement = await persistence.stage('replacement@example.invalid');
    await replacement.commit();

    expect(replaced).toHaveBeenCalledOnce();
    expect((await persistence.active())?.account).toBe('replacement@example.invalid');
  });

  it('does not publish a staged account when commit is cancelled', async () => {
    const persistence = new AccountSessionPersistence(await temporaryRoot());
    const first = await persistence.stage('first@example.invalid');
    first.session.save(session('first'));
    await first.commit();
    const replacement = await persistence.stage('replacement@example.invalid');
    replacement.session.save(session('replacement'));
    const controller = new AbortController();
    controller.abort();

    await expect(replacement.commit(controller.signal)).rejects.toThrow();
    const active = await persistence.active();
    expect(active?.account).toBe('first@example.invalid');
    expect(active?.session.load()).toEqual(session('first'));
  });

  it('bounds records and atomically preserves the previous record after a failed save', async () => {
    const persistence = new AccountSessionPersistence(await temporaryRoot());
    const staging = await persistence.stage('first@example.invalid');
    staging.session.save(session('first'));

    expect(() => staging.session.save(session('x'.repeat(1024 * 1024)))).toThrowError(
      'session record exceeds 1048576 bytes',
    );
    expect(staging.session.load()).toEqual(session('first'));

    await writeFile(join(staging.directory, 'session.json'), 'x'.repeat(1024 * 1024 + 1), { mode: 0o600 });
    expect(staging.session.load()).toBeNull();
    await staging.discard();
  });

  it('keeps session storage owner-only', async () => {
    const root = await temporaryRoot();
    const persistence = new AccountSessionPersistence(root);
    const staging = await persistence.stage('first@example.invalid');
    staging.session.save(session('first'));
    staging.push.save(push('first'));
    await staging.commit();

    const entries = await readdir(root, { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      const mode = (await stat(join(entry.parentPath, entry.name))).mode & 0o777;
      expect(mode).toBe(entry.isDirectory() ? 0o700 : 0o600);
    }
  });
});

describe('abandoned atomic-write residue', () => {
  it('removes only temporary files old enough to have outlived their writer', async () => {
    const root = await temporaryRoot();
    const now = Date.parse('2026-08-25T12:00:00.000Z');

    await writeFile(join(root, 'owner.json'), '{}');
    await writeFile(join(root, 'owner.json.4242.abandoned.tmp'), '');
    await writeFile(join(root, 'tracker.json.4243.also-abandoned.tmp'), '{"partial":');
    await writeFile(join(root, 'owner.json.4244.in-flight.tmp'), '');
    await utimes(
      join(root, 'owner.json.4242.abandoned.tmp'),
      new Date(now - 7 * 86_400_000),
      new Date(now - 7 * 86_400_000),
    );
    await utimes(join(root, 'tracker.json.4243.also-abandoned.tmp'), new Date(now - 120_000), new Date(now - 120_000));
    await utimes(join(root, 'owner.json.4244.in-flight.tmp'), new Date(now - 500), new Date(now - 500));

    expect(reapAbandonedTemporaryFiles(root, () => now)).toBe(2);
    expect((await readdir(root)).sort()).toEqual(['owner.json', 'owner.json.4244.in-flight.tmp']);

    expect(reapAbandonedTemporaryFiles(root, () => now)).toBe(0);
  });

  it('never removes a published record and tolerates a missing directory', async () => {
    const root = await temporaryRoot();
    await writeFile(join(root, 'owner.json'), '{}');
    await writeFile(join(root, 'guard.json'), '{}');

    expect(reapAbandonedTemporaryFiles(root, () => Date.parse('2030-01-01T00:00:00.000Z'))).toBe(0);
    expect((await readdir(root)).sort()).toEqual(['guard.json', 'owner.json']);
    expect(reapAbandonedTemporaryFiles(join(root, 'absent'))).toBe(0);
  });
});
