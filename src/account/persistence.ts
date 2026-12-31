import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { FcmStore, PersistedPush, PersistedSession, SessionStore } from '@mega-yfue/eufy-sdk';

import { parseConfig, serializeConfig, type EufyConfig } from '../configuration.js';
import { parseCompleteDeviceSnapshot, type CompleteDeviceSnapshot } from '../device/snapshot.js';
import { reapAbandonedTemporaryFiles } from './ownership.js';

const MAX_RECORD_BYTES = 1024 * 1024;

interface ActiveGenerationRecord {
  account: string;
  generation: string;
  version: 1;
}

export interface ActiveAccountStores {
  account: string;
  generation: string;
  configuration: AtomicJsonStore<EufyConfig>;
  push: FcmStore;
  session: SessionStore;
  snapshot: AtomicJsonStore<CompleteDeviceSnapshot>;
}

export type AccountPersistenceBoundary =
  | 'session-record'
  | 'push-record'
  | 'configuration-record'
  | 'device-snapshot-record'
  | 'generation-publication'
  | 'active-generation-record'
  | 'active-generation-publication';

export interface AccountPersistenceHooks {
  before(boundary: AccountPersistenceBoundary): void;
}

/** Writes `value` as JSON through a temporary file renamed over `path`, refusing more than `maxBytes`. */
export function writeJsonAtomically(
  path: string,
  value: unknown,
  label: string,
  maxBytes: number,
  beforePublish?: () => void,
): void {
  const serialized = JSON.stringify(value);
  const bytes = Buffer.byteLength(serialized);
  if (bytes > maxBytes) {
    throw new Error(`${label} record exceeds ${maxBytes} bytes`);
  }

  const directory = dirname(path);
  mkdirSync(directory, { mode: 0o700, recursive: true });
  chmodSync(directory, 0o700);
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporaryPath, serialized, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    beforePublish?.();
    renameSync(temporaryPath, path);
  } catch (error) {
    try {
      rmSync(temporaryPath, { force: true });
    } catch {}
    throw error;
  }
}

/** Reads JSON of at most `maxBytes` from `path`, or null where it is absent, larger, or unreadable. */
export function readJsonBounded(path: string, maxBytes: number): unknown | null {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, 'r');
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    const bytesRead = readSync(descriptor, buffer, 0, buffer.length, 0);
    if (bytesRead > maxBytes) {
      return null;
    }
    return JSON.parse(buffer.toString('utf8', 0, bytesRead)) as unknown;
  } catch {
    return null;
  } finally {
    if (descriptor !== undefined) {
      closeSync(descriptor);
    }
  }
}

export class AtomicJsonStore<T> {
  constructor(
    private readonly path: string,
    private readonly label: string,
    private readonly boundary: AccountPersistenceBoundary,
    private readonly hooks?: AccountPersistenceHooks,
    private readonly parse: (value: unknown) => T = (value) => value as T,
    private readonly serialize: (value: T) => unknown = (value) => value,
  ) {}

  load(): T | null {
    const value = readJsonBounded(this.path, MAX_RECORD_BYTES);
    if (value === null) {
      return null;
    }
    try {
      return this.parse(value);
    } catch {
      return null;
    }
  }

  save(value: T): void {
    this.hooks?.before(this.boundary);
    writeJsonAtomically(this.path, this.serialize(value), this.label, MAX_RECORD_BYTES);
  }

  clear(): void {
    rmSync(this.path, { force: true });
  }
}

/** Isolated session and push stores for one pending authentication result. */
export class StagedAccountStores implements ActiveAccountStores {
  readonly configuration: AtomicJsonStore<EufyConfig>;
  readonly push: FcmStore;
  readonly session: SessionStore;
  readonly snapshot: AtomicJsonStore<CompleteDeviceSnapshot>;
  private settled = false;

  constructor(
    readonly account: string,
    private readonly persistence: AccountSessionPersistence,
    readonly generation: string,
    readonly directory: string,
    hooks?: AccountPersistenceHooks,
  ) {
    this.session = new AtomicJsonStore<PersistedSession>(
      join(directory, 'session.json'),
      'session',
      'session-record',
      hooks,
    );
    this.push = new AtomicJsonStore<PersistedPush>(join(directory, 'push.json'), 'push', 'push-record', hooks);
    this.configuration = new AtomicJsonStore<EufyConfig>(
      join(directory, 'configuration.json'),
      'configuration',
      'configuration-record',
      hooks,
      parseConfig,
      serializeConfig,
    );
    this.snapshot = new AtomicJsonStore<CompleteDeviceSnapshot>(
      join(directory, 'device-snapshot.json'),
      'device snapshot',
      'device-snapshot-record',
      hooks,
      parseCompleteDeviceSnapshot,
    );
  }

  async commit(signal?: AbortSignal): Promise<void> {
    if (this.settled) {
      throw new Error('staged account stores are already settled');
    }
    await this.persistence.commit(this, signal);
    this.settled = true;
  }

  async discard(): Promise<void> {
    if (!this.settled) {
      await rm(this.directory, { force: true, recursive: true });
      this.settled = true;
    }
  }
}

/**
 * Owns bounded active and staging stores used by SDK owners before any runtime connection exists.
 *
 * `onAccountReplacement` is awaited, because it removes data bound to the account being replaced: reporting a
 * replacement complete while that removal is still in flight would leave the previous account's images on disk
 * for a restart to interrupt.
 */
export class AccountSessionPersistence {
  constructor(
    private readonly root: string,
    private readonly hooks?: AccountPersistenceHooks,
    private readonly onAccountReplacement?: () => void | Promise<void>,
  ) {}

  /**
   * The device id this install signs in as, generated once and kept across sign-ins and account changes, as the
   * eufy app keeps one per phone. Several installs on one account then hold a session each instead of signing each
   * other out. An install that predates it adopts the id its active session was made with, so updating signs in as
   * the device eufy already trusts.
   */
  async installOpenudid(): Promise<string> {
    const path = join(this.root, 'openudid.json');
    const kept = readJsonBounded(path, MAX_RECORD_BYTES);
    if (typeof kept === 'string' && /^(?:[0-9a-f]{16}|[0-9a-f]{32})$/.test(kept)) {
      return kept;
    }
    const openudid = (await this.active())?.session.load()?.openudid ?? randomBytes(16).toString('hex');
    writeJsonAtomically(path, openudid, 'install openudid', MAX_RECORD_BYTES);
    return openudid;
  }

  async active(): Promise<ActiveAccountStores | null> {
    await this.prepareRoot();
    const active = await this.readActiveGeneration();
    if (!active) {
      return null;
    }
    const directory = join(this.root, 'generations', active.generation);
    return this.stores(active.account, active.generation, directory);
  }

  async stage(account: string): Promise<StagedAccountStores> {
    if (account.length === 0 || Buffer.byteLength(account) > MAX_RECORD_BYTES / 2) {
      throw new Error('account identifier is empty or too large');
    }
    await this.prepareRoot();
    const stagingRoot = join(this.root, 'staging');
    await rm(stagingRoot, { force: true, recursive: true });
    await mkdir(stagingRoot, { mode: 0o700, recursive: true });
    await chmod(stagingRoot, 0o700);
    const generation = randomUUID();
    const directory = join(stagingRoot, generation);
    await mkdir(directory, { mode: 0o700 });
    return new StagedAccountStores(account, this, generation, directory, this.hooks);
  }

  async commit(staging: StagedAccountStores, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const previous = await this.readActiveGeneration();
    const generationsRoot = join(this.root, 'generations');
    await mkdir(generationsRoot, { mode: 0o700, recursive: true });
    await chmod(generationsRoot, 0o700);
    const obsoleteGenerations = await readdir(generationsRoot);
    const generation = staging.generation;
    const destination = join(generationsRoot, generation);
    this.hooks?.before('generation-publication');
    await rename(staging.directory, destination);

    if (signal?.aborted) {
      await rm(destination, { force: true, recursive: true });
      signal.throwIfAborted();
    }

    try {
      this.hooks?.before('active-generation-record');
      await this.writeActiveGeneration({ version: 1, account: staging.account, generation });
    } catch (error) {
      await rm(destination, { force: true, recursive: true });
      throw error;
    }

    if (previous && previous.account !== staging.account) {
      try {
        await this.onAccountReplacement?.();
      } catch {}
    }

    void Promise.allSettled(
      obsoleteGenerations.map((candidate) => rm(join(generationsRoot, candidate), { force: true, recursive: true })),
    );
  }

  private stores(account: string, generation: string, directory: string): ActiveAccountStores {
    return {
      account,
      generation,
      session: new AtomicJsonStore<PersistedSession>(join(directory, 'session.json'), 'session', 'session-record'),
      push: new AtomicJsonStore<PersistedPush>(join(directory, 'push.json'), 'push', 'push-record'),
      configuration: new AtomicJsonStore<EufyConfig>(
        join(directory, 'configuration.json'),
        'configuration',
        'configuration-record',
        undefined,
        parseConfig,
        serializeConfig,
      ),
      snapshot: new AtomicJsonStore<CompleteDeviceSnapshot>(
        join(directory, 'device-snapshot.json'),
        'device snapshot',
        'device-snapshot-record',
        undefined,
        parseCompleteDeviceSnapshot,
      ),
    };
  }

  private async prepareRoot(): Promise<void> {
    await mkdir(this.root, { mode: 0o700, recursive: true });
    await chmod(this.root, 0o700);
    reapAbandonedTemporaryFiles(this.root);
  }

  private async readActiveGeneration(): Promise<ActiveGenerationRecord | null> {
    const value = readJsonBounded(join(this.root, 'active.json'), MAX_RECORD_BYTES) as Partial<ActiveGenerationRecord>;
    if (
      value === null ||
      value.version !== 1 ||
      typeof value.account !== 'string' ||
      typeof value.generation !== 'string' ||
      !/^[0-9a-f-]{36}$/.test(value.generation)
    ) {
      return null;
    }
    return value as ActiveGenerationRecord;
  }

  private async writeActiveGeneration(record: ActiveGenerationRecord): Promise<void> {
    writeJsonAtomically(join(this.root, 'active.json'), record, 'active account', MAX_RECORD_BYTES, () =>
      this.hooks?.before('active-generation-publication'),
    );
  }
}
