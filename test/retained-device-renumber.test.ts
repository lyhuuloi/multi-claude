import assert from 'node:assert/strict';
import test from 'node:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lifecycleFixture } from './lifecycle-support.js';
import { installProfile, profileFixture, save } from './support.js';
import { approveTree } from '../src/approved-tree.js';
import { ChangeRecord } from '../src/change-records.js';
import type { OperationRecord } from '../src/change-records.js';
import { sameVolumeDevice, validVolume, volumeUuidForPath } from '../src/machine-services.js';
import { Exit } from '../src/outcomes.js';
import { CatalogSession } from '../src/profile-actions.js';
import { PrivateIO, cleanSealedTree, sameDeviceField, sameImage, sameSnapshot, sameSnapshotManifest, sameTreeManifest, treeManifest } from '../src/private-io.js';
import type { TreeEntry } from '../src/private-io.js';
import { readCatalog, validateCatalog, verifyRoot } from '../src/profile-catalog.js';
import type { RootEvidence } from '../src/profile-catalog.js';

const sandbox = () => profileFixture().home;

function transformOperation(raw: string, fn: (rec: Record<string, unknown>) => void): string {
  const parsed = JSON.parse(raw);
  const walk = (obj: unknown): void => {
    if (!obj || typeof obj !== 'object') return;
    if (Array.isArray(obj)) { obj.forEach(walk); return; }
    const rec = obj as Record<string, unknown>;
    fn(rec);
    for (const v of Object.values(rec)) walk(v);
  };
  walk(parsed);
  return JSON.stringify(parsed, null, 2) + '\n';
}

const withRenumberedDevice = (raw: string): string => transformOperation(raw, rec => {
  if (typeof rec.device === 'string' && /^\d+$/.test(rec.device)) rec.device = String(BigInt(rec.device) + 2n);
});

const withoutVolume = (raw: string): string => transformOperation(raw, rec => {
  if ('volume' in rec) delete rec.volume;
});

type Roots = Parameters<typeof save>[0];
const editRoots = (f: Roots, edit: (r: RootEvidence) => void) => {
  const c = readCatalog(join(f.control, 'catalog.json'), f.io).catalog;
  c.profiles.flatMap(p => p.rootEvidence).forEach(edit);
  save(f, c);
};
const bump = (r: { device: string }) => { r.device = String(BigInt(r.device) + 2n); };
const legacy = ({ volume: _v, ...r }: RootEvidence): RootEvidence => r;
const identity = (e: { kind?: string }) => e.kind === 'root-identity';

test('P1-1: sameVolumeDevice enforces recorded volume UUID even when st_dev is numerically equal', () => {
  const uuidA = '11111111-1111-4111-8111-111111111111';
  const uuidB = '22222222-2222-4222-8222-222222222222';
  assert.equal(sameVolumeDevice('/synthetic/root', '7', '7', uuidA, () => uuidB), false);
  assert.equal(sameVolumeDevice('/synthetic/root', '7', '7', uuidA, () => null), false);
  assert.equal(sameVolumeDevice('/synthetic/root', '7', '7', uuidA, () => uuidA), true);
  assert.equal(sameVolumeDevice('/synthetic/root', '9', '7', uuidA, () => uuidA), true);
  assert.equal(sameVolumeDevice('/synthetic/root', '7', '7', undefined, () => uuidB), true);
  assert.equal(sameVolumeDevice('/synthetic/root', '9', '7', undefined, () => uuidB), false);
  assert.equal(sameDeviceField({ device: '7', volume: uuidB }, { device: '7', volume: uuidA }), false);
});

test('r1 P1s: a present recorded volume never falls back to st_dev, and a missing live volume is refused', () => {
  const uuidA = '11111111-1111-4111-8111-111111111111';
  let calls = 0;
  const counted = (value: string | null) => () => { calls++; return value; };
  for (const bad of ['', null, 'not-a-uuid', 'ABCDEF01-1111-4111-8111-111111111111']) {
    assert.equal(sameVolumeDevice('/synthetic/root', '7', '7', bad as string | null, counted(uuidA)), false, `recorded volume ${String(bad)}`);
    assert.equal(sameDeviceField({ device: '7', volume: uuidA }, { device: '7', volume: bad as string | null }), false);
  }
  assert.equal(calls, 0, 'a malformed recorded volume is refused before any live lookup');
  // Live volume unavailable (df/diskutil failed) while the record holds a UUID: refuse even on equal st_dev.
  assert.equal(sameDeviceField({ device: '7' }, { device: '7', volume: uuidA }), false);
  const base = { inode: '9', uid: 501, mode: 0o600, size: '1', modified: '1', changed: '1', digest: 'd' };
  assert.equal(sameImage({ ...base, device: '7' }, { ...base, device: '7', volume: uuidA }), false);
  const entry = { name: '', kind: 'directory' as const, inode: '9', uid: '501', mode: '16832', size: '0', modified: '1', changed: '1', digest: '' };
  assert.equal(sameTreeManifest([{ ...entry, device: '7' }], [{ ...entry, device: '7', volume: uuidA }]), false);
  assert.equal(sameDeviceField({ device: '7', volume: '' }, { device: '7', volume: '' }), false, 'equal but malformed volumes are refused');
  // Two snapshots from this process compare st_dev; a failed volume lookup on one of them is no evidence.
  assert.equal(sameSnapshot({ ...base, device: '7' }, { ...base, device: '7', volume: uuidA }), true);
  assert.equal(sameSnapshot({ ...base, device: '8', volume: uuidA }, { ...base, device: '7', volume: uuidA }), false);
  // Volume is ignored only when one side lacks it: two valid differing volumes are evidence.
  const uuidB = '22222222-2222-4222-8222-222222222222', e7 = { ...entry, device: '7' };
  assert.equal(sameSnapshot({ ...base, device: '7', volume: uuidA }, { ...base, device: '7' }), true);
  assert.equal(sameSnapshot({ ...base, device: '7', volume: uuidB }, { ...base, device: '7', volume: uuidA }), false);
  assert.equal(sameSnapshotManifest([e7], [{ ...e7, volume: uuidA }]), true);
  assert.equal(sameSnapshotManifest([{ ...e7, volume: uuidA }], [e7]), true);
  assert.equal(sameSnapshotManifest([{ ...e7, volume: uuidB }], [{ ...e7, volume: uuidA }]), false);
  assert.equal(sameSnapshotManifest([{ ...e7, device: '8' }], [e7]), false);
  assert.equal(sameSnapshotManifest([e7], [e7, { ...e7, name: 'z' }]), false, 'a dropped trailing entry is a change');
  const body = { digest: 'x', inode: '99', mode: '1', kind: 'link', uid: '99', size: '99', modified: '99', changed: '99', name: 'z' };
  for (const [field, value] of Object.entries(body)) assert.equal(sameSnapshotManifest([{ ...e7, [field]: value }], [e7]), false, field);
  // Legacy record (volume omitted) still compares st_dev only.
  assert.equal(sameDeviceField({ device: '7', volume: uuidA }, { device: '7' }), true);
  assert.equal(sameDeviceField({ device: '9', volume: uuidA }, { device: '7' }), false);
});

test('r1 P1: a cached volume UUID expires, so a reused st_dev is looked up again', () => {
  const dir = sandbox(), device = String(lstatSync(dir).dev), gone = '/nonexistent/path';
  const live = volumeUuidForPath(dir, device, () => 1_000);
  assert.ok(live, 'live lookup works in the test boundary');
  assert.equal(volumeUuidForPath(gone, device, () => 2_999), live, 'served from cache inside the TTL');
  assert.equal(volumeUuidForPath(gone, device, () => 3_000), null, 'expired: looked up again, not reused');
  assert.equal(volumeUuidForPath(dir, device, () => 10_000), live);
  assert.equal(volumeUuidForPath(gone, device, () => 9_000), null, 'a clock that went back is not trusted');
  assert.equal(volumeUuidForPath(gone, device, () => 50_000), null);
  assert.equal(volumeUuidForPath(dir, device, () => 50_001), live, 'a failed lookup is not cached');
});

test('T2 T-P21a real lookup: link entries carry the volume that holds the link, on the live volume', () => {
  const dir = sandbox(), io = new PrivateIO(), tree = join(dir, 'stage');
  mkdirSync(tree, { mode: 0o700 });
  io.write(join(tree, 'c.txt'), Buffer.from('c\n'), null);
  symlinkSync('/System/Library', join(tree, 'b-link'));
  const live = volumeUuidForPath(tree, String(lstatSync(tree).dev), () => 70_001);
  assert.ok(validVolume(live), 'the real df/diskutil lookup answers a valid volume UUID');
  const manifest = treeManifest(tree, io);
  assert.deepEqual([...new Set(manifest.map(e => e.volume))], [live], 'link entries carry the volume that holds the link');
});

const cannedRun = (plist: string, counter: { diskutil: number }, df = 0, diskutil = 0) => (file: string, args: string[]) => {
  if (file === '/bin/df') {
    assert.deepEqual(args, ['-P', '/any'], 'df is asked about the looked-up path');
    return { status: df, stdout: 'Filesystem 512-blocks Used Available Capacity Mounted on\n/dev/disk9s1 1 1 1 1% /fake\n' };
  }
  assert.equal(file, '/usr/sbin/diskutil');
  assert.deepEqual(args, ['info', '-plist', '/dev/disk9s1'], 'diskutil is asked about the df device');
  counter.diskutil++;
  return { status: diskutil, stdout: plist };
};

test('T0 T-P21a: a df mount on another st_dev answers null without asking diskutil, and stats the df mount, not the path', () => {
  const counter = { diskutil: 0 }, stats: string[] = [];
  const plist = '<key>VolumeUUID</key>\n<string>ABCDEF01-2345-4678-89AB-CDEF01234567</string>';
  const result = volumeUuidForPath('/any', '900000000001', () => 1e12, cannedRun(plist, counter), m => { stats.push(m); return '424242'; });
  assert.equal(result, null);
  assert.equal(counter.diskutil, 0, 'diskutil is never asked before the onDevice gate');
  assert.deepEqual(stats, ['/fake'], 'the df mount is statted, not the looked-up path');
});

test('T1 T-P21a positive control: a df mount on the same st_dev answers the lower-cased diskutil UUID', () => {
  const counter = { diskutil: 0 };
  const plist = '<dict>\n<key>VolumeUUID</key>\n<string>ABCDEF01-2345-4678-89AB-CDEF01234567</string>\n</dict>';
  const result = volumeUuidForPath('/any', '900000000002', () => 1e12, cannedRun(plist, counter), () => '900000000002');
  assert.equal(result, 'abcdef01-2345-4678-89ab-cdef01234567');
  assert.equal(counter.diskutil, 1);
});

test('T11 T-P21a: a throwing mount stat, a failed df, or a failed diskutil answers null', () => {
  const plist = '<key>VolumeUUID</key>\n<string>ABCDEF01-2345-4678-89AB-CDEF01234567</string>', c = { diskutil: 0 };
  assert.equal(volumeUuidForPath('/any', '900000000003', () => 1e12, cannedRun(plist, c), () => { throw new Error('gone'); }), null);
  assert.equal(c.diskutil, 0, 'a throwing mount stat never reaches diskutil');
  assert.equal(volumeUuidForPath('/any', '900000000004', () => 1e12, cannedRun(plist, c, 1), () => '900000000004'), null);
  assert.equal(c.diskutil, 0, 'a failed df never reaches diskutil');
  assert.equal(volumeUuidForPath('/any', '900000000005', () => 1e12, cannedRun(plist, c, 0, 1), () => '900000000005'), null);
  assert.equal(c.diskutil, 1);
});

test('T3 T-P21b: treeManifest looks up a link entry by its directory through io.volume', () => {
  const dir = sandbox(), tree = join(dir, 'stage'), seen: string[] = [];
  const uuid = '11111111-1111-4111-8111-111111111111';
  const io = new PrivateIO(undefined, { volume: p => { seen.push(p); return uuid; } });
  mkdirSync(tree, { mode: 0o700 });
  new PrivateIO().write(join(tree, 'c.txt'), Buffer.from('c\n'), null);
  symlinkSync('/nonexistent', join(tree, 'b-link'));
  seen.length = 0;
  const manifest = treeManifest(tree, io);
  assert.ok(seen.includes(tree), 'the link entry is looked up by the directory that holds it');
  assert.ok(!seen.includes(join(tree, 'b-link')), 'the link path itself is never looked up');
  assert.equal(manifest.length, 3);
  assert.ok(manifest.every(e => e.volume === uuid), 'every entry carries the io.volume answer');
  const sub = join(tree, 'sub');
  mkdirSync(sub, { mode: 0o700 });
  symlinkSync('/nonexistent', join(sub, 'n-link'));
  seen.length = 0;
  treeManifest(tree, io);
  assert.equal(seen.filter(p => p === sub).length, 2, 'a nested link is looked up by tree/sub (plus sub itself), not the root');
  assert.equal(seen.filter(p => p === tree).length, 2, 'the root answers for itself and its own link only');
});

// Same-process fixture: every lookup answers UUID until flipped (or until budget runs out), then null (df/diskutil failed).
function flipFixture() {
  const dir = sandbox(), work = join(dir, 'work'), recovery = join(dir, 'recovery');
  [work, recovery].forEach(d => mkdirSync(d, { mode: 0o700 }));
  const uuid = '33333333-3333-4333-8333-333333333333', state: { flipped: boolean; budget: number; on?: ((p: string) => void) | undefined } = { flipped: false, budget: Infinity };
  const io = new PrivateIO(undefined, { volume: p => { state.on?.(p); return !state.flipped && state.budget-- > 0 ? uuid : null; } });
  const op = (scope: string[]) => ChangeRecord.begin(io, recovery, scope, () => {}, null);
  const put = (dir: string) => io.write(join(dir, 'item.txt'), Buffer.from('payload\n'), null);
  const sealed = (o: ChangeRecord, stage: string) => {
    o.createStaging(stage); put(stage); o.sealStaging(stage);
    assert.ok(treeManifest(stage, io).every(e => e.volume === uuid));
  };
  const once = (path: string, fn: () => void) => { state.on = p => { if (p === path) { state.on = undefined; fn(); } }; };
  return { work, io, state, op, put, sealed, once, stage: join(work, 'stage'), dest: join(work, 'dest') };
}
const rec = (o: ChangeRecord) => (o as unknown as { record: OperationRecord }).record;

// Each change reaches its compare with the lookup failing. A removed trailing entry is cut from the recorded side when that is in memory
// (on disk the parent directory's ctime would also change and hide a dropped length check).
type Fixture = ReturnType<typeof flipFixture>;
type Mutate = (tree: string, recorded?: TreeEntry[]) => void;
const mutations: [string, Mutate][] = [
  ['content', t => writeFileSync(join(t, 'item.txt'), 'PAYLOAD\n')],
  ['removed trailing entry', (t, r) => r ? void r.push({ ...r.at(-1)!, name: 'zz' }) : unlinkSync(join(t, 'item.txt'))],
  ['mode', t => chmodSync(join(t, 'item.txt'), 0o400)],
];
const moved = (f: Fixture, file = join(f.dest, 'x.json')) => {
  const o = f.op([f.stage, f.dest, file]);
  f.sealed(o, f.stage); o.moveTree(f.stage, f.dest); f.state.flipped = true;
  return { o, write: () => o.write(file, '{}\n'), file };
};
const sites: [string, (f: Fixture, m: Mutate) => [() => void, RegExp]][] = [
  [':426 enclosing stage', (f, m) => {
    const sub = join(f.stage, 'sub'), o = f.op([f.stage, sub, f.dest]);
    o.createStaging(f.stage); mkdirSync(sub, { mode: 0o700 }); f.put(sub); o.sealStaging(f.stage);
    f.state.flipped = true; m(sub, rec(o).trees[0]!.manifest);
    return [() => o.moveTree(sub, f.dest), /enclosing staging tree changed/];
  }],
  [':432 sealed stage', (f, m) => {
    const o = f.op([f.stage, f.dest]);
    f.sealed(o, f.stage); f.state.flipped = true; m(f.stage, rec(o).trees[0]!.manifest);
    return [() => o.moveTree(f.stage, f.dest), /sealed staging tree changed/];
  }],
  [':461 source', (f, m) => {
    const o = f.op([f.stage, f.dest]);
    f.sealed(o, f.stage); f.state.budget = treeManifest(f.stage, f.io).length; f.once(f.dest, () => m(f.stage));
    return [() => o.moveTree(f.stage, f.dest), /source tree changed/];
  }],
  ['approved-tree :34', (f, m) => {
    const o = f.op([f.stage, f.dest]);
    mkdirSync(f.stage, { mode: 0o700 }); f.put(f.stage);
    const approval = approveTree(f.stage, f.io);
    f.state.flipped = true; m(f.stage, approval.manifest);
    return [() => o.moveTree(f.stage, f.dest, true, approval), /approved directory changed/];
  }],
  [':284 assertMoved', (f, m) => {
    const { o, write } = moved(f);
    m(f.dest, rec(o).moves[0]!.expected);
    return [write, /moved tree changed outside/];
  }],
  ['refreshMoved sibling', (f, m) => {
    const { write, file } = moved(f);
    f.once(file, () => m(f.dest));
    return [write, /cannot become operation-owned/];
  }],
];

test('T4-T7 T-P23a-d: each same-process compare accepts an unchanged tree while the volume lookup fails everywhere; st_dev stays exact', () => {
  for (const [site, arrange] of sites) {
    const f = flipFixture(), [act] = arrange(f, () => {});
    act();
    assert.ok(existsSync(join(f.dest, 'item.txt')) && (f.state.flipped || f.state.budget < 0), site);
  }
  const f = flipFixture(), item = join(f.dest, 'item.txt'), { o } = moved(f, item);
  o.remove(item);
  assert.equal(existsSync(item), false, 'remove under a moved tree');
  const g = flipFixture(), staged = g.op([g.stage, g.dest]);
  g.sealed(staged, g.stage);
  const entry = rec(staged).trees[0]!.manifest.at(-1)!; entry.device = String(BigInt(entry.device) + 1n);
  assert.throws(() => staged.moveTree(g.stage, g.dest), /sealed staging tree changed/, 'st_dev is exact');
});

test('T9 T-P23f: an in-process tree change is still rejected at every same-process compare while the volume lookup fails', () => {
  for (const [site, arrange] of sites) {
    for (const [kind, mutate] of mutations) {
      const f = flipFixture(), [act, message] = arrange(f, mutate);
      assert.throws(act, message, `${site} / ${kind}`);
      assert.ok(f.state.flipped || f.state.budget < 0, `${site} / ${kind}: the lookup failed`);
    }
  }
  const f = flipFixture(), { o, write, file } = moved(f);
  f.once(file, () => { const root = rec(o).moves[0]!.expected[0]!; root.device = String(BigInt(root.device) + 1n); });
  assert.throws(write, /cannot become operation-owned/, 'refreshMoved ancestor device');
  const g = flipFixture(), m = moved(g);
  g.once(m.file, () => { const item = rec(m.o).moves[0]!.expected.find(e => e.name === 'item.txt')!; item.device = String(BigInt(item.device) + 1n); });
  assert.throws(m.write, /cannot become operation-owned/, 'refreshMoved non-ancestor device');
});

test('P2-1: file images captured before the volume lookup fails still allow write, remove, and finish (own snapshots)', () => {
  const f = flipFixture(), file = join(f.work, 'f.json');
  f.io.write(file, '{"a":0}\n', null);
  const o = f.op([file]);
  o.capture(file);
  f.state.flipped = true;
  o.write(file, '{"a":1}\n');
  o.remove(file);
  assert.equal(existsSync(file), false);
  assert.equal(o.rollback(), Exit.ok);
  assert.equal(readFileSync(file, 'utf8'), '{"a":0}\n');
  const g = flipFixture(), out = join(g.work, 'g.json'), p = g.op([out]);
  p.write(out, '{}\n');
  const remove = g.io.remove.bind(g.io);
  g.io.remove = (path, expected, same) => { if (path.endsWith('operation.json')) g.state.flipped = true; remove(path, expected, same); };
  assert.equal(p.finish(), Exit.ok);
  assert.ok(g.state.flipped && !existsSync(p.directory), 'operation.json removed under a failing lookup');
});

test('T10 T-P21c: every volume lookup routes through io.volume, and cleanSealedTree looks up a link by its directory', () => {
  const dir = sandbox(), seen: string[] = [], uuid = '44444444-4444-4444-8444-444444444444';
  const io = new PrivateIO(undefined, { volume: p => { seen.push(p); return uuid; } });
  const via = (fn: () => unknown) => { seen.length = 0; fn(); return [...seen]; };
  const recovery = join(dir, 'recovery'), root = join(dir, 'root'), sub = join(root, 'sub'), excl = join(root, 'excl'), file = join(root, 'f.json');
  [recovery, root].forEach(d => mkdirSync(d, { mode: 0o700 }));
  const o = ChangeRecord.begin(io, recovery, [sub, excl, file], () => {}, null), s = lstatSync(root, { bigint: true });
  assert.ok(via(() => o.pinRoot({ location: root, device: String(s.dev), inode: String(s.ino) })).includes(root), 'pinRoot');
  assert.ok(via(() => o.createDirectory(sub)).includes(sub), 'createDirectory');
  assert.ok(via(() => o.createExclusiveDirectory(excl)).includes(excl), 'createExclusiveDirectory');
  assert.ok(via(() => o.write(file, '{}\n')).includes(root), 'checkGuards');
  assert.deepEqual(via(() => assert.equal(o.rollback(), Exit.ok)).filter(p => p === sub || p === excl), [excl, sub], 'rollback directory check');
  const tree = join(dir, 'stage'), link = join(tree, 'b-link'), nested = join(tree, 'sub'), c = join(tree, 'c.txt');
  mkdirSync(tree, { mode: 0o700 });
  // FileImage volume comes from io.volume (a fake UUID no real lookup answers), through read and snapshot alike.
  assert.equal(io.write(c, Buffer.from('c\n'), null).volume, uuid, 'write');
  assert.ok(via(() => assert.equal(io.read(c)!.image.volume, uuid, 'read')).includes(c));
  assert.ok(via(() => assert.equal(io.snapshot(c)!.volume, uuid, 'snapshot')).includes(c));
  symlinkSync('/nonexistent', link);
  mkdirSync(nested, { mode: 0o700 });
  symlinkSync('/nonexistent', join(nested, 'n-link'));
  const manifest = treeManifest(tree, io), looked = via(() => cleanSealedTree(tree, manifest, io));
  assert.equal(looked.filter(p => p === c).length, 2, 'treeManifest and the entry check both use io.volume');
  assert.ok(!looked.includes(link) && !looked.includes(join(nested, 'n-link')), 'a link entry is looked up by the directory that holds it');
  assert.equal(looked.filter(p => p === nested).length, 4, 'a nested link is looked up by tree/sub, not the root, in both passes');
  assert.equal(existsSync(tree), false);
});

test('T8 T-P23e: a loaded record stays directional, so a renumbered st_dev with the same volume rolls back', async () => {
  const dir = sandbox(), io = new PrivateIO(), recovery = join(dir, 'recovery'), nd = join(dir, 'nd'), ex = join(dir, 'ex');
  const stage = join(dir, 'stage'), dest = join(dir, 'dest'), file = join(dest, 'produced.json');
  mkdirSync(recovery, { mode: 0o700 });
  const op = ChangeRecord.begin(io, recovery, [stage, dest, file, nd, ex], () => {}, null);
  op.createStaging(stage);
  io.write(join(stage, 'item.txt'), Buffer.from('payload\n'), null);
  op.sealStaging(stage);
  op.moveTree(stage, dest);
  op.write(file, '{"produced":true}\n');
  const opFile = join(op.directory, 'operation.json'), raw = readFileSync(opFile, 'utf8');
  assert.ok(validVolume(JSON.parse(raw).moves[0].expected[0].volume), 'the record holds the live volume');
  io.write(opFile, Buffer.from(withRenumberedDevice(raw)), io.snapshot(opFile));
  const loaded = ChangeRecord.loadApplication(io, op.directory, null, p => p.startsWith(dir), () => {});
  // A loaded record may only pin, roll back or finish: same-process compares never meet a retained manifest.
  const ro = (e: { kind?: string }) => e.kind === 'recovery-only';
  for (const act of [() => loaded.write(file, '{}'), () => loaded.remove(file), () => loaded.createDirectory(nd), () => loaded.createExclusiveDirectory(ex),
    () => loaded.createStaging(join(dir, 's2')), () => loaded.sealStaging(stage), () => loaded.moveTree(dest, stage)]) assert.throws(act, ro);
  await assert.rejects(loaded.externalFile(file, async () => {}), ro);
  assert.equal(existsSync(nd) || existsSync(ex), false, 'a refused entry changes nothing');
  assert.equal(loaded.rollback(), Exit.ok);
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(dest), false);
  assert.equal(existsSync(stage), false);
});

test('T8b: a loaded record can still pin its root and finish', () => {
  const dir = sandbox(), io = new PrivateIO(), recovery = join(dir, 'recovery'), file = join(dir, 'f.json');
  mkdirSync(recovery, { mode: 0o700 });
  const op = ChangeRecord.begin(io, recovery, [file], () => {}, null);
  op.write(file, '{}\n');
  const loaded = ChangeRecord.loadApplication(io, op.directory, null, p => p.startsWith(dir), () => {});
  loaded.pinRoot({ location: dir, device: '1', inode: '1' });
  assert.equal(loaded.finish(), Exit.ok);
  assert.equal(existsSync(op.directory), false);
});

test('retained FileImage survives reboot st_dev renumbering when volume UUID matches and refuses mismatch or missing volume on identical content', () => {
  const dir = sandbox();
  const io = new PrivateIO();
  const file = join(dir, 'settings.json');
  io.write(file, Buffer.from('{"ok":true}\n'), null);
  const recorded = io.snapshot(file)!;
  assert.ok(recorded.volume, 'FileImage must record persistent APFS volume UUID');

  const renumbered = { ...recorded, device: String(BigInt(recorded.device) + 2n) };
  assert.equal(sameImage(io.snapshot(file), renumbered), true);
  assert.doesNotThrow(() => io.assertImage(file, renumbered));
  io.write(file, Buffer.from('{"ok":2}\n'), renumbered);
  assert.equal(readFileSync(file, 'utf8'), '{"ok":2}\n');

  // Capture fresh snapshot after write so only device/volume differ (inode, size, timestamps, and digest match).
  const current = io.snapshot(file)!;
  const currentRenumbered = { ...current, device: String(BigInt(current.device) + 2n) };
  const wrongVolSameDev = { ...current, volume: '00000000-0000-4000-8000-000000000000' };
  const wrongVolDiffDev = { ...currentRenumbered, volume: '00000000-0000-4000-8000-000000000000' };
  const noVolDiffDev = { ...currentRenumbered }; delete noVolDiffDev.volume;
  assert.equal(sameImage(current, wrongVolSameDev), false);
  assert.equal(sameImage(current, wrongVolDiffDev), false);
  assert.equal(sameImage(current, noVolDiffDev), false);
  assert.throws(() => io.assertImage(file, wrongVolSameDev), /expected image/i);
  assert.throws(() => io.assertImage(file, wrongVolDiffDev), /expected image/i);
  assert.throws(() => io.assertImage(file, noVolDiffDev), /expected image/i);
});

test('retained TreeManifest and cleanSealedTree survive reboot st_dev renumbering when volume UUID matches and refuse mismatch/missing volume', () => {
  const dir = sandbox();
  const io = new PrivateIO();
  const tree = join(dir, 'stage');
  mkdirSync(tree, { mode: 0o700 });
  io.write(join(tree, 'a.txt'), Buffer.from('hello\n'), null);
  const manifest = treeManifest(tree, io);
  assert.ok(manifest.every(e => Boolean(e.volume)), 'TreeEntry must record persistent volume UUID');

  const renumbered = manifest.map(e => ({ ...e, device: String(BigInt(e.device) + 2n) }));
  assert.equal(sameTreeManifest(treeManifest(tree, io), renumbered), true);

  const wrongVol = renumbered.map(e => ({ ...e, volume: '00000000-0000-4000-8000-000000000000' }));
  const noVol = renumbered.map(({ volume: _v, ...rest }) => rest);
  assert.throws(() => cleanSealedTree(tree, wrongVol, io, false), /changed|substituted/i);
  assert.throws(() => cleanSealedTree(tree, noVol, io, false), /changed|substituted/i);
  assert.throws(() => cleanSealedTree(tree, wrongVol, io, true), /changed|conflict|unrecognized/i);

  cleanSealedTree(tree, renumbered, io, false);
  assert.equal(existsSync(tree), false);
});

test('retained ChangeRecord guards, directories, files, and moved trees recover cleanly after reboot st_dev renumbering', () => {
  const dir = sandbox();
  const io = new PrivateIO();
  const recovery = join(dir, 'recovery');
  const root = join(dir, 'code-root');
  const sub = join(root, 'nested');
  const targetFile = join(sub, 'settings.json');
  const stage = join(dir, 'stage');
  const dest = join(dir, 'moved-dest');
  mkdirSync(recovery, { mode: 0o700 });
  mkdirSync(root, { mode: 0o700 });
  const rootStat = lstatSync(root, { bigint: true });
  const rootVol = volumeUuidForPath(root, String(rootStat.dev));
  assert.ok(rootVol);
  assert.equal(sameVolumeDevice(root, String(rootStat.dev), String(rootStat.dev + 2n), rootVol!), true);
  assert.equal(sameVolumeDevice(root, String(rootStat.dev), String(rootStat.dev + 2n), undefined), false);
  assert.equal(sameVolumeDevice(root, String(rootStat.dev), String(rootStat.dev + 2n), '00000000-0000-4000-8000-000000000000'), false);

  const destFile = join(dest, 'nested-edit.json');
  const op = ChangeRecord.begin(io, recovery, [targetFile, stage, dest, destFile, sub], () => {}, null);
  op.pinRoot({ location: root, device: String(rootStat.dev), inode: String(rootStat.ino), volume: rootVol! });
  op.createDirectory(sub);
  op.write(targetFile, Buffer.from('{"a":1}\n'));
  op.createStaging(stage);
  io.write(join(stage, 'item.txt'), Buffer.from('payload\n'), null);
  op.sealStaging(stage);
  op.moveTree(stage, dest);
  op.write(destFile, Buffer.from('{"moved":true}\n'));

  const opFile = join(op.directory, 'operation.json');
  const raw = readFileSync(opFile, 'utf8');
  io.write(opFile, Buffer.from(withRenumberedDevice(raw)), io.snapshot(opFile));

  const loaded = ChangeRecord.loadApplication(io, op.directory, null, p => p.startsWith(dir), () => {});
  const code = loaded.rollback();
  assert.equal(code, 0);
  assert.equal(existsSync(targetFile), false);
  assert.equal(existsSync(sub), false);
  assert.equal(existsSync(dest), false);
  assert.equal(existsSync(stage), false);
});

test('P1-2: RecoveryActions recovers a pre-upgrade base-format moved Code tree whose move.expected lacks volume', async () => {
  const f = lifecycleFixture();
  installProfile(f, 'first');
  editRoots(f, r => { delete r.volume; }); // registered before the upgrade too
  const first = f.profile('first'), root = first.rootEvidence.find(value => value.role === 'code')!;
  const origSettings = join(first.code!.location, 'settings.json');
  f.put(origSettings, '{"clean":true}\n');
  const movedTo = join(f.data, 'renamed/code');
  const movedSettings = join(movedTo, 'settings.json');
  const renamed = { ...first, label: 'renamed', code: { ...first.code!, location: movedTo }, rootEvidence: first.rootEvidence.map(r => r.role === 'code' ? { ...r, location: movedTo } : r) };
  const session = new CatalogSession(f.io, f.control);
  const transaction = ChangeRecord.begin(f.io, join(f.control, 'recovery'), [root.location, movedTo, origSettings, movedSettings], session.inventory, first.id);
  transaction.bind(first, renamed);
  transaction.createDirectory(join(f.data, 'renamed'));
  transaction.pinRoot(root);
  transaction.moveTree(root.location, movedTo, true, approveTree(root.location, f.io));
  transaction.write(movedSettings, '{"interrupted":"partial"}');

  // Strip volume fields from operation.json to match a base-format retained record created before upgrading.
  const opFile = join(transaction.directory, 'operation.json');
  f.io.write(opFile, Buffer.from(withoutVolume(readFileSync(opFile, 'utf8'))), f.io.snapshot(opFile));

  const id = transaction.directory.split('/').at(-1)!;
  const result = await f.invoke(['doctor', '--recover', id], ['y']);
  assert.equal(result.code, 0, result.text);
  assert.equal(existsSync(movedTo), false);
  assert.equal(existsSync(transaction.directory), false);
  const restored = JSON.parse(readFileSync(origSettings, 'utf8'));
  assert.equal(restored.clean, true);
  assert.equal(restored.interrupted, undefined);
});

// PR 2b: RootEvidence.volume.
test('T-R1 T-R2: every registration site records the volume of its root; doctor is clean after a renumber', async () => {
  const f = lifecycleFixture();
  assert.equal((await f.addPaired()).code, 0);
  const roots = f.profile().rootEvidence;
  assert.deepEqual(roots.map(r => r.role).sort(), ['code', 'copy', 'desktop', 'launcher', 'policy']);
  for (const r of roots) assert.ok(validVolume(r.volume) && r.volume === f.io.volume(r.location, r.device), r.role);
  editRoots(f, bump);
  const doctor = await f.invoke(['doctor'], null);
  for (const role of ['code', 'desktop', 'launcher', 'copy']) assert.match(doctor.text, new RegExp(`studio: ${role} identity, parent trust`));
  assert.doesNotMatch(doctor.text, /does not match its registration|replaced outside/);
});

test('T-R1 T-R3: a root records its volume, verifies after st_dev is renumbered, and otherwise fails closed', () => {
  const f = profileFixture(), root = installProfile(f).rootEvidence[0]!, other = '11111111-1111-4111-8111-111111111111';
  assert.ok(validVolume(root.volume) && root.volume === f.io.volume(root.location, root.device), 'recordRoot');
  const moved = { ...root, device: String(BigInt(root.device) + 2n) };
  assert.throws(() => verifyRoot(legacy(moved), f.io), identity, 'legacy still compares st_dev');
  verifyRoot(legacy(root), f.io);
  verifyRoot(moved, f.io);
  assert.throws(() => verifyRoot({ ...root, volume: other }, f.io), identity, 'another volume on the same st_dev');
  assert.throws(() => verifyRoot(root, new PrivateIO(f.io.guard, { volume: () => null })), identity, 'failed live lookup');
  renameSync(root.location, root.location + '-old');
  mkdirSync(root.location, { mode: 0o700 });
  writeFileSync(join(root.location, '.bcm-root.json'), readFileSync(join(root.location + '-old', '.bcm-root.json')), { mode: 0o600 });
  assert.throws(() => verifyRoot(root, f.io), identity, 'substituted directory with a copied receipt');
  const c = readCatalog(join(f.control, 'catalog.json'), f.io).catalog;
  for (const bad of ['', 'ABCDEF01-1111-4111-8111-111111111111', 'not-a-uuid']) {
    c.profiles[0]!.rootEvidence[0]!.volume = bad;
    assert.throws(() => validateCatalog(c), (e: { kind?: string }) => e.kind === 'catalog-schema', bad);
  }
});
