import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { lifecycleFixture } from './lifecycle-support.js';
import { healthFixture } from './health-support.js';
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { installProfile, repo, save } from './support.js';
import { validVolume } from '../src/machine-services.js';
import { readCatalog, sameRootIdentity, verifyRoot } from '../src/profile-catalog.js';
import type { Catalog, RootEvidence } from '../src/profile-catalog.js';
import type { PrivateIO } from '../src/private-io.js';

type Fixture = ReturnType<typeof lifecycleFixture>;
const file = (f: Fixture) => join(f.control, 'catalog.json');
const load = (f: Fixture): Catalog => readCatalog(file(f), f.io).catalog;
const roots = (f: Fixture) => load(f).profiles.flatMap(p => p.rootEvidence);
const editRoots = (f: Fixture, edit: (r: RootEvidence) => void) => {
  const c = load(f);
  c.profiles.flatMap(p => p.rootEvidence).forEach(edit);
  save(f, c);
};
// Simulates the APFS st_dev renumbering a reboot causes; inode, receipt and volume stay.
const renumber = (r: RootEvidence) => { r.device = String(BigInt(r.device) + 2n); };
const strip = (r: RootEvidence) => { delete r.volume; };
const failLookups = (io: PrivateIO, under = '/') => {
  const live = io.volume;
  (io as { volume: PrivateIO['volume'] }).volume = (path, device) => path.startsWith(under) ? null : live(path, device);
};
const throwsIdentity = (fn: () => void) => assert.throws(fn, (e: { kind?: string }) => e.kind === 'root-identity');
const MISMATCH = /does not match its registration/;
const OTHER = '22222222-2222-4222-8222-222222222222';

test('T-R1: a registered root records its volume and verifies after st_dev renumbering', async () => {
  const f = lifecycleFixture();
  installProfile(f, 'first');
  const [root] = roots(f);
  assert.ok(validVolume(root!.volume), 'recordRoot records the live volume');
  assert.equal(root!.volume, f.io.volume(root!.location, root!.device));
  editRoots(f, renumber);
  verifyRoot(roots(f)[0]!, f.io);
  const result = await f.invoke(['doctor'], null);
  assert.doesNotMatch(result.text, MISMATCH, result.text);
  assert.match(result.text, /code identity, parent trust and receipt match/);
});

test('T-R3: the root identity stays fail closed', () => {
  const f = lifecycleFixture();
  installProfile(f, 'first');
  const root = roots(f)[0]!;
  const { volume: _volume, ...legacy } = root;
  verifyRoot(legacy, f.io); // (b) a legacy record on an unchanged st_dev passes
  throwsIdentity(() => verifyRoot({ ...legacy, device: String(BigInt(root.device) + 2n) }, f.io)); // (a)
  throwsIdentity(() => verifyRoot({ ...root, volume: OTHER }, f.io)); // (c) equal st_dev, other volume
  throwsIdentity(() => verifyRoot({ ...root, inode: String(BigInt(root.inode) + 1n) }, f.io)); // (e)
  const c = load(f);
  c.profiles[0]!.rootEvidence[0]!.volume = 'NOT-A-UUID';
  assert.throws(() => save(f, c), (e: { kind?: string }) => e.kind === 'catalog-schema'); // (f)
  failLookups(f.io);
  throwsIdentity(() => verifyRoot(root, f.io)); // (d) a failed live lookup never passes
});

test('T-C1: sameRootIdentity is directional and always compares device and nonce', () => {
  const base: RootEvidence = {
    location: '/synthetic/root', role: 'code', uid: 501, device: '7', inode: '9', profileId: 'p',
    installationKey: 'k', nonce: 'n', volume: '11111111-1111-4111-8111-111111111111',
  };
  const { volume: _volume, ...bare } = base;
  assert.equal(sameRootIdentity(base, base), true);
  assert.equal(sameRootIdentity(base, bare), true, 'a pre-upgrade journal matches a backfilled root');
  assert.equal(sameRootIdentity(bare, base), false);
  assert.equal(sameRootIdentity({ ...base, volume: OTHER }, base), false);
  assert.equal(sameRootIdentity({ ...base, device: '8' }, base), false);
  assert.equal(sameRootIdentity({ ...base, nonce: 'm' }, base), false);
  assert.equal(sameRootIdentity({ ...base, inode: '10' }, base), false);
  assert.equal(sameRootIdentity(undefined, base), false);
  assert.equal(sameRootIdentity(base, undefined), false);
});

test('T-B1 T-B6 T-B7: doctor --apply backfills legacy roots once; a later reboot needs no edit', async () => {
  const f = lifecycleFixture();
  installProfile(f, 'first');
  installProfile(f, 'second');
  editRoots(f, strip);
  const before = readFileSync(file(f));
  const audit = await f.invoke(['doctor'], null);
  assert.deepEqual(readFileSync(file(f)), before, 'read-only doctor never backfills');
  assert.doesNotMatch(audit.text, /Recorded volume identity/);
  const applied = await f.invoke(['doctor', '--apply'], null);
  assert.match(applied.text, /Recorded volume identity for 2 root\(s\)\./, applied.text);
  for (const root of roots(f)) {
    assert.equal(root.volume, f.io.volume(root.location, root.device));
  }
  const settled = JSON.stringify(roots(f));
  const again = await f.invoke(['doctor', '--apply'], null);
  assert.doesNotMatch(again.text, /Recorded volume identity/);
  assert.equal(JSON.stringify(roots(f)), settled);
  editRoots(f, renumber);
  const rebooted = await f.invoke(['doctor'], null);
  assert.doesNotMatch(rebooted.text, MISMATCH, rebooted.text);
});

test('T-B2: a root renumbered before the backfill is never re-registered', async () => {
  const f = lifecycleFixture();
  installProfile(f, 'first');
  editRoots(f, r => { strip(r); renumber(r); });
  const applied = await f.invoke(['doctor', '--apply'], null);
  assert.doesNotMatch(applied.text, /Recorded volume identity/);
  assert.equal(roots(f)[0]!.volume, undefined);
  assert.match((await f.invoke(['doctor'], null)).text, MISMATCH);
});

test('T-B3: a substituted root with a copied receipt gains no volume', async () => {
  const f = lifecycleFixture();
  installProfile(f, 'first');
  editRoots(f, strip);
  const location = roots(f)[0]!.location;
  renameSync(location, location + '-moved');
  mkdirSync(location, { mode: 0o700 });
  cpSync(join(location + '-moved', '.bcm-root.json'), join(location, '.bcm-root.json'));
  await f.invoke(['doctor', '--apply'], null);
  assert.equal(roots(f)[0]!.volume, undefined);
});

test('T-B5: a failed volume lookup records nothing', async () => {
  const f = lifecycleFixture();
  installProfile(f, 'first');
  editRoots(f, strip);
  failLookups(f.io);
  const applied = await f.invoke(['doctor', '--apply'], null);
  assert.doesNotMatch(applied.text, /Recorded volume identity/);
  assert.match(applied.text, /Volume identity unavailable for 1 root\(s\)/);
  assert.notEqual(applied.code, 0, 'the upgrade is not recorded as fully applied');
  assert.match(applied.text, /Maintenance was not recorded as fully applied/);
  assert.equal(readFileSync(file(f), 'utf8').includes('"volume"'), false);
});

test('T-B4: a pending recovery claim blocks the whole backfill', async () => {
  const f = lifecycleFixture();
  const own = installProfile(f, 'first');
  installProfile(f, 'second');
  const c = load(f);
  c.profiles.flatMap(p => p.rootEvidence).forEach(strip);
  c.recoveryClaims.push({ operationId: randomUUID(), profileId: own.id, location: '/Users/synthetic/new' });
  save(f, c);
  await f.invoke(['doctor', '--apply'], null);
  assert.deepEqual(roots(f).map(r => r.volume), [undefined, undefined]);
});

test('T-P22: after a renumber, doctor --apply still writes under a pinned volume-recorded root', async () => {
  const f = healthFixture();
  assert.equal((await f.addPaired()).code, 0);
  editRoots(f, renumber);
  const root = f.profile().code!.location, baseline = join(f.home, '.claude'), path = join(root, 'settings.json');
  f.put(join(root, 'hook'), 'copied setup');
  f.put(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), hooks: { command: baseline + '/hook' } }));
  const result = await f.invoke(['doctor', '--apply'], null);
  assert.doesNotMatch(result.text, /skipped Code repair/, result.text);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).hooks.command, root + '/hook');
});

test('T-K1: a volume-recorded copy whose live lookup fails is refused, never displaced', async () => {
  const f = healthFixture();
  assert.equal((await f.addDesktop()).code, 0);
  const copy = f.application();
  assert.ok(validVolume(f.profile().rootEvidence.find(r => r.role === 'copy')!.volume));
  editRoots(f, renumber);
  failLookups(f.io, copy);
  const applied = await f.invoke(['doctor', '--apply'], []);
  assert.match(applied.text, /does not match its registration/, 'the copy reaches the classifier and is refused');
  const recovery = join(f.control, 'recovery');
  const displaced = existsSync(recovery) ? readdirSync(recovery).filter(n => n.startsWith('displaced-')) : [];
  assert.deepEqual(displaced, []);
  assert.ok(existsSync(join(copy, 'Contents/Info.plist')), 'the copy stays in place');
});

test('T-K1b: a replaced copy (new inode) whose volume lookup fails is refused, never displaced', async () => {
  const f = healthFixture();
  assert.equal((await f.addDesktop()).code, 0);
  const copy = f.application();
  renameSync(copy, join(f.home, 'original-Claude.app'));
  cpSync(f.source, copy, { recursive: true });
  failLookups(f.io, copy);
  await f.invoke(['doctor', '--apply'], []);
  const recovery = join(f.control, 'recovery');
  const displaced = existsSync(recovery) ? readdirSync(recovery).filter(n => n.startsWith('displaced-')) : [];
  assert.deepEqual(displaced, []);
  assert.ok(existsSync(join(copy, 'Contents/Info.plist')), 'the replacement stays for review');
});

test('T-C2: committed refresh recovery verifies the backfilled catalog copy, not the legacy journal', async () => {
  const f = healthFixture();
  assert.equal((await f.addPaired()).code, 0);
  f.put(join(f.source, 'Contents/Info.plist'), '4.30.0');
  const child = spawnSync(process.execPath, [join(repo, 'dist/test/lifecycle-crash-worker.js'), f.home, 'open',
    'copy-cleaned'], { env: f.env, encoding: 'utf8', timeout: 30000, maxBuffer: 65536 });
  assert.equal(child.status, 89, child.stderr);
  const inspect = f.services.identities.inspect;
  f.services.identities.inspect = async pid => pid === child.pid ? { state: 'dead' } : inspect(pid);
  const journal = join(dirname(f.application()), 'refresh.json');
  const record = JSON.parse(readFileSync(journal, 'utf8')) as { evidence?: RootEvidence };
  assert.ok(record.evidence?.volume, 'the interrupted refresh left committed evidence');
  delete record.evidence!.volume; // as written by a pre-upgrade build
  f.put(journal, JSON.stringify(record));
  failLookups(f.io, f.application());
  await f.invoke(['open-profile', 'studio'], null);
  assert.ok(existsSync(journal), 'an unverifiable copy keeps its journal');
});
