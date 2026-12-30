/**
 * fec-with-moq: the FEC stage on real publisher output. The vectors (six 12-frame blocks of a
 * 120-frame GOP: source-symbol and repair datagram payloads, and the LOC frames they carry) and the
 * Reed-Solomon decoder come from a checkout of the fec-with-moq repository: FEC_DECODER_SRC,
 * otherwise the sibling checkout under the repository's name or its old one (fecing-with-moq), the
 * first with web/fec-decoder/src. Without one these tests skip, with a warning naming FEC_DECODER_SRC.
 * The codec 3 (RFC 8681) tests also need the checkout's coder.ts and test/swif-vectors.json.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { MoqtObject, MoqtObjectData } from '@openmoq/transport';
import { ObjectStatus, varint } from '@openmoq/transport';
import {
  FecStage, fecInfoFromCatalog, fecRecover, parseFecInfo, parsePackagingMetadata, type FecDecoder, type FecInfo,
} from './fec-stage.js';
import { SubscriptionManager } from './subscription-manager.js';

const SIBLINGS = ['fec-with-moq', 'fecing-with-moq']
  .map((d) => resolve(__dirname, '../../../..', d, 'web/fec-decoder/src'));
const SRC = process.env.FEC_DECODER_SRC ?? SIBLINGS.find((p) => existsSync(p)) ?? SIBLINGS[0];
const VECTORS = resolve(SRC, '../test/media-vectors-gop120.json');
const HAVE = existsSync(resolve(SRC, 'decoder.ts')) && existsSync(VECTORS);
if (!HAVE) {
  console.warn(`fec-stage.test.ts: FEC decoder tests skipped: no decoder at ${SRC}. `
    + 'Clone foucast/fec-with-moq beside this repository, or set FEC_DECODER_SRC to its web/fec-decoder/src.');
}
const SWIF_VECTORS = resolve(SRC, '../test/swif-vectors.json');
const HAVE_SWIF = HAVE && existsSync(resolve(SRC, 'coder.ts')) && existsSync(SWIF_VECTORS);
if (HAVE && !HAVE_SWIF) {
  console.warn(`fec-stage.test.ts: codec 3 tests skipped: the decoder at ${SRC} has no coder.ts or test/swif-vectors.json. `
    + 'Update the fec-with-moq checkout.');
}

interface Block { block: number; k: number; m: number; sizes: number[]; objects: string[];
  source_objects: string[]; repair_objects: string[] }

const b64 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64'));

/** As the publisher's catalog: a group is a 120-frame GOP, 10 blocks of 12 frames. */
const INFO: FecInfo = { codec: 2, symbolSize: 1100, blockObjects: 12, blocksPerGroup: 10, objectStride: 256, rungs: ['rep1', 'rep2'] };

function datagram(group: number, object: number, payload: Uint8Array): MoqtObjectData {
  return {
    kind: 'data', trackAlias: varint(7n), groupId: varint(BigInt(group)), subgroupId: varint(0n),
    objectId: varint(BigInt(object)), publisherPriority: undefined, payload,
  } as MoqtObjectData;
}

describe.skipIf(!HAVE)('FecStage (real publisher vectors)', () => {
  let decoder: FecDecoder;
  let blocks: Block[];

  beforeAll(async () => {
    const dec = await import('fec-decoder/decoder.ts');
    const lay = await import('fec-decoder/layout.ts');
    const wire = await import('fec-decoder/wire.ts');
    decoder = {
      parseRepairObject: wire.parseRepairObject, layoutBlock: lay.layoutBlock,
      symbolsForObject: lay.symbolsForObject, recoverSymbols: dec.recoverSymbols,
    } as FecDecoder;
    blocks = (JSON.parse(readFileSync(VECTORS, 'utf8')) as { blocks: Block[] }).blocks;
  });

  function setup(deadlineMs = 600) {
    let t = 1_000;
    const out: MoqtObject[] = [];
    const stage = new FecStage(INFO, { decoder, deliver: (o) => out.push(o), deadlineMs, now: () => t, tickMs: 0 });
    return { stage, out, advance: (ms: number) => { t += ms; }, };
  }

  /** Push block q of group g: source symbols except `lostSource`, and the given repair indices. */
  function push(stage: FecStage, g: number, q: number, b: Block, lostSource: number[] = [], repair: number[] = []) {
    b.source_objects.forEach((p, j) => {
      if (!lostSource.includes(j)) stage.pushSource(datagram(g, q * INFO.objectStride + j, b64(p)));
    });
    for (const j of repair) stage.pushRepair(j < 6 ? 'rep1' : 'rep2', datagram(g, q * INFO.objectStride + j, b64(b.repair_objects[j]!)));
  }

  const data = (out: MoqtObject[]) => out.filter((o): o is MoqtObjectData => o.kind === 'data');
  const ends = (out: MoqtObject[]) => out.filter((o) => o.kind === 'gap');

  it('releases whole blocks frame by frame, in order, as the original LOC objects', () => {
    const { stage, out } = setup();
    blocks.forEach((b, q) => push(stage, 0, q, b));
    const frames = data(out);
    expect(frames).toHaveLength(72);
    frames.forEach((f, n) => {
      const q = Math.floor(n / 12), i = n % 12;
      expect(f.groupId).toBe(0n);
      expect(f.objectId).toBe(BigInt(q * 12 + i));
      const want = b64(blocks[q]!.objects[i]!);
      const propsLen = (want[0]! << 8) | want[1]!;
      expect(Buffer.from(f.payload)).toEqual(Buffer.from(want.subarray(2 + propsLen)));
      expect(Buffer.from(f.extensions!)).toEqual(Buffer.from(want.subarray(2, 2 + propsLen)));
      expect(f.properties).toBe(f.extensions);
    });
    expect(stage.stats.blocksWhole).toBe(6);
    expect(stage.stats.decodeCount).toBe(0);
    expect(ends(out)).toHaveLength(0); // group 0 not finished (10 blocks)
  });

  it('decodes lost source symbols, including the key frame, and timestamps the decode', () => {
    const { stage, out } = setup();
    const b = blocks[0]!;
    push(stage, 0, 0, b, [0, 1, 2], [0, 1, 7]);
    const frames = data(out);
    expect(frames).toHaveLength(12);
    frames.forEach((f, i) => {
      const want = b64(b.objects[i]!);
      expect(Buffer.from(f.payload)).toEqual(Buffer.from(want.subarray(2 + ((want[0]! << 8) | want[1]!))));
    });
    expect(stage.stats.blocksRecovered).toBe(1);
    expect(stage.stats.decodeCount).toBe(1);
    expect(stage.stats.decodeLog[0]![0]).toBe(1_000);
    expect(stage.stats.repairBytes).toEqual({ rep1: 2 * 1126, rep2: 1126 });
    expect(stage.blockLog[0]).toMatchObject({ id: 0, outcome: 'recovered', k: 37, received: 34, repair: 3 });
  });

  it('ends a group with END_OF_GROUP after its last block', () => {
    const { stage, out } = setup();
    for (let q = 0; q < 10; q++) push(stage, 0, q, blocks[q % 6]!);
    const last = out[out.length - 1]!;
    expect(last.kind).toBe('gap');
    expect(last.groupId).toBe(0n);
    expect((last as { status: bigint }).status).toBe(ObjectStatus.END_OF_GROUP);
    expect(last.objectId).toBe(120n);
    expect(data(out)).toHaveLength(120);
  });

  it('gives a block up at the deadline once a later block arrives, ends its group, resumes at the next key frame', () => {
    const { stage, out, advance } = setup(600);
    push(stage, 0, 0, blocks[0]!);
    push(stage, 0, 1, blocks[1]!, [5, 6, 7], [0]); // 3 lost, 1 repair: can't decode
    push(stage, 0, 2, blocks[2]!);
    advance(599);
    stage.tick();
    expect(stage.stats.blocksAbandoned).toBe(0);
    advance(1);
    stage.tick();
    expect(stage.stats.blocksAbandoned).toBe(1);
    // Frames of block 1 before its first lost symbol were released; the rest are dropped.
    const g0 = data(out).filter((f) => f.groupId === 0n);
    expect(g0.length).toBeGreaterThanOrEqual(12);
    expect(g0.length).toBeLessThan(24);
    expect(ends(out).map((e) => e.groupId)).toEqual([0n]);
    // Blocks 2.. of group 0 are skipped; group 1 starts at Object 0.
    push(stage, 0, 3, blocks[3]!);
    push(stage, 1, 0, blocks[0]!);
    const g1 = data(out).filter((f) => f.groupId === 1n);
    expect(g1).toHaveLength(12);
    expect(g1[0]!.objectId).toBe(0n);
    expect(stage.stats.blocksSkipped).toBeGreaterThanOrEqual(2);
    expect(stage.stats.decodeFailures).toHaveLength(0);
  });

  it('tries a failed decode again only once another symbol arrives', () => {
    let calls = 0;
    const failingOnce: FecDecoder = { ...decoder, recoverSymbols: (k, source, repair) => (
      ++calls === 1 ? { ok: false, reason: 'not determined' } : decoder.recoverSymbols(k, source, repair)) };
    let t = 1_000;
    const out: MoqtObject[] = [];
    const stage = new FecStage(INFO, { decoder: failingOnce, deliver: (o) => out.push(o), now: () => t, tickMs: 0 });
    const b = blocks[0]!;
    push(stage, 0, 0, b, [0, 1, 2], [0, 1, 7]);
    for (let n = 0; n < 5; n++) { t += 50; stage.tick(); }
    expect(calls).toBe(1);
    expect(stage.stats.decodeFailures).toEqual(['block 0: not determined']);
    push(stage, 0, 0, b, [...Array(b.k).keys()], [8]);
    expect(calls).toBe(2);
    expect(stage.stats.blocksRecovered).toBe(1);
    expect(data(out)).toHaveLength(12);
  });

  it('a recovery that throws is a failed decode', () => {
    const throwing: FecDecoder = { ...decoder, recoverSymbols: () => { throw new RangeError('symbols must have equal length'); } };
    let t = 1_000;
    const out: MoqtObject[] = [];
    const stage = new FecStage(INFO, { decoder: throwing, deliver: (o) => out.push(o), now: () => t, tickMs: 0 });
    expect(() => push(stage, 0, 0, blocks[0]!, [0, 1, 2], [0, 1, 7])).not.toThrow();
    expect(stage.stats.decodeFailures).toEqual(['block 0: RangeError: symbols must have equal length']);
    push(stage, 0, 1, blocks[1]!);
    t += 600;
    stage.tick();
    expect(stage.stats.blocksAbandoned).toBe(1);
    expect(stage.blockLog[0]).toMatchObject({ id: 0, outcome: 'abandoned' });
    expect(data(out).filter((f) => f.objectId < 12n)).toHaveLength(0);
  });

  it('waits for the next group when it joins mid-group', () => {
    const { stage, out } = setup();
    push(stage, 3, 4, blocks[4]!);
    push(stage, 3, 5, blocks[5]!);
    expect(data(out)).toHaveLength(0);
    push(stage, 4, 0, blocks[0]!);
    expect(data(out).map((f) => f.groupId)).toEqual(new Array(12).fill(4n));
    expect(stage.stats.blocksSkipped).toBe(0); // joining isn't loss
  });

  it('accepts repair before any source without releasing or throwing', () => {
    const { stage, out } = setup();
    const b = blocks[3]!;
    for (let j = 0; j < b.m; j++) stage.pushRepair('rep1', datagram(0, 3 * 256 + j, b64(b.repair_objects[j]!)));
    expect(out).toHaveLength(0);
    expect(stage.stats.repairSymbols).toBe(b.m);
  });

  it('withdraws on release', () => {
    const { stage } = setup();
    let released = 0;
    stage.onRelease(() => released++);
    stage.release();
    stage.release();
    expect(released).toBe(1);
    stage.pushSource(datagram(0, 0, b64(blocks[0]!.source_objects[0]!)));
    expect(stage.stats.sourceSymbols).toBe(0);
  });
});

describe('parseFecInfo', () => {
  it('reads the publisher catalog entry', () => {
    expect(parseFecInfo({
      scheme: 'rs-cauchy-gf256', codec: 2, symbolSize: 1100, blockObjects: 12, blockSeconds: 0.2,
      rungs: ['rep1', 'rep2', 'rep3'], rungFractions: [0.25, 0.25, 0.25], blocksPerGroup: 10, objectStride: 256,
    })).toEqual({ codec: 2, symbolSize: 1100, blockObjects: 12, blocksPerGroup: 10, objectStride: 256, rungs: ['rep1', 'rep2', 'rep3'] });
  });
  it('refuses anything else', () => {
    expect(parseFecInfo(undefined)).toBeNull();
    expect(parseFecInfo({ scheme: 'other' })).toBeNull();
    expect(parseFecInfo({ scheme: 'rs-cauchy-gf256', codec: 1 })).toBeNull(); // zfec: not this decoder
  });
});

describe('fecInfoFromCatalog (packagingMetadata)', () => {
  const src = { name: 'src', packaging: 'x-fec-source', isLive: true,
    packagingMetadata: 'scheme=rs-cauchy-gf256;symbolSize=1100;blockObjects=12;blockSeconds=0.2;'
      + 'blocksPerGroup=10;objectStride=256;rungs=3;plainTrack=video' };
  const rep = (r: number, source = 'src') => ({ name: `rep${r}`, packaging: 'x-fec-repair', isLive: true,
    packagingMetadata: `source=${source};rung=${r};fraction=0.15` });
  it('finds the source for the plain track and its rungs in rung order', () => {
    expect(fecInfoFromCatalog('video', [rep(3), src, rep(1), rep(2), rep(1, 'other')])).toEqual({
      source: 'src', codec: 2, symbolSize: 1100, blockObjects: 12, blocksPerGroup: 10, objectStride: 256,
      rungs: ['rep1', 'rep2', 'rep3'] });
  });
  it('null for another plain track, no source, or another scheme', () => {
    expect(fecInfoFromCatalog('audio', [src, rep(1)])).toBeNull();
    expect(fecInfoFromCatalog('video', [rep(1)])).toBeNull();
    expect(fecInfoFromCatalog('video', [{ ...src, packagingMetadata: 'scheme=zfec;plainTrack=video' }])).toBeNull();
  });
  it('takes the code from x-fec: a missing codec is 2, rlc-gf256 needs the number 3', () => {
    const codec = (scheme: string, xfec?: unknown) => fecInfoFromCatalog('video', [{
      ...src, packagingMetadata: src.packagingMetadata.replace('rs-cauchy-gf256', scheme),
      ...(xfec === undefined ? {} : { 'x-fec': xfec }),
    }])?.codec ?? null;
    expect(codec('rs-cauchy-gf256')).toBe(2);
    expect(codec('rs-cauchy-gf256', {})).toBe(2);
    expect(codec('rs-cauchy-gf256', { codec: null })).toBe(2);
    expect(codec('rs-cauchy-gf256', 'x')).toBe(2);
    expect(codec('rs-cauchy-gf256', null)).toBe(2);
    expect(codec('rs-cauchy-gf256', { codec: 2 })).toBe(2);
    expect(codec('rlc-gf256', { scheme: 'rlc-gf256', codec: 3 })).toBe(3);
    for (const xfec of [undefined, {}, { codec: null }, { codec: '3' }, { codec: 2 }, { codec: 4 }, 'x', null]) {
      expect(codec('rlc-gf256', xfec)).toBeNull();
    }
    for (const c of ['2', 3, 1]) expect(codec('rs-cauchy-gf256', { codec: c })).toBeNull();
    expect(codec('other', { codec: 2 })).toBeNull();
  });
  it('parses packagingMetadata: first occurrence wins, junk skipped', () => {
    expect(parsePackagingMetadata('a=1;a=2;;junk;=x;b=')).toEqual({ a: '1', b: '' });
    expect(parsePackagingMetadata(undefined)).toEqual({});
  });
});

describe('fecRecover', () => {
  it('codec 2 is recoverSymbols; codec 3 comes from coderFor; null without it', () => {
    const recoverSymbols: FecDecoder['recoverSymbols'] = () => ({ ok: false, reason: 'rs' });
    const recover: FecDecoder['recoverSymbols'] = () => ({ ok: false, reason: 'rlc' });
    const base: FecDecoder = {
      parseRepairObject: () => { throw new RangeError('unused'); },
      layoutBlock: () => { throw new RangeError('unused'); },
      symbolsForObject: () => [],
      recoverSymbols,
    };
    const withCoder: FecDecoder = { ...base, coderFor: (c) => {
      if (c !== 3) throw new RangeError(`no coder for repair codec id ${c}`);
      return { recover };
    } };
    expect(fecRecover(base, 2)).toBe(recoverSymbols);
    expect(fecRecover(withCoder, 2)).toBe(recoverSymbols);
    expect(fecRecover(withCoder, 3)?.(1, new Map(), new Map())).toEqual({ ok: false, reason: 'rlc' });
    expect(fecRecover(base, 3)).toBeNull();
    expect(fecRecover(withCoder, 4)).toBeNull();
    const coder = { reason: 'method', recover(this: { reason: string }) { return { ok: false as const, reason: this.reason }; } };
    expect(fecRecover({ ...base, coderFor: () => coder }, 3)?.(1, new Map(), new Map())).toEqual({ ok: false, reason: 'method' });
    const info3: FecInfo = { ...INFO, codec: 3 };
    expect(() => new FecStage(info3, { decoder: base, deliver: () => {}, tickMs: 0 })).toThrow(RangeError);
    new FecStage(info3, { decoder: withCoder, deliver: () => {}, tickMs: 0 }).release();
  });
});

interface SwifBlock { k: number; sizes: number[]; objects: string[]; repair_objects: string[];
  cases: Array<{ name: string; missing_symbols: number[]; repair_available: number[] }> }

describe.skipIf(!HAVE_SWIF)('FecStage (codec 3)', () => {
  /** As the swif vectors' block: one 12-object block per group. */
  const INFO3: FecInfo = { codec: 3, symbolSize: 1100, blockObjects: 12, blocksPerGroup: 1, objectStride: 256, rungs: ['rep1', 'rep2', 'rep3'] };
  let decoder: FecDecoder;
  let pack: (sizes: number[], symbol: Uint8Array, codec: number) => Uint8Array;
  let toSymbols: (layout: ReturnType<FecDecoder['layoutBlock']>, objects: Uint8Array[]) => Uint8Array[];
  let armB: SwifBlock[];
  let rs: Block;

  beforeAll(async () => {
    const dec = await import('fec-decoder/decoder.ts');
    const lay = await import('fec-decoder/layout.ts');
    const wire = await import('fec-decoder/wire.ts');
    const coder = await import('fec-decoder/coder.ts');
    decoder = {
      parseRepairObject: wire.parseRepairObject, layoutBlock: lay.layoutBlock,
      symbolsForObject: lay.symbolsForObject, recoverSymbols: dec.recoverSymbols, coderFor: coder.coderFor,
    } as FecDecoder;
    pack = wire.packRepairObject;
    toSymbols = lay.toSymbols;
    armB = (JSON.parse(readFileSync(SWIF_VECTORS, 'utf8')) as { blocks: Array<SwifBlock & { name: string }> }).blocks
      .filter((b) => b.name.startsWith('arm-B'));
    rs = (JSON.parse(readFileSync(VECTORS, 'utf8')) as { blocks: Block[] }).blocks[0]!;
  });

  function setup(info = INFO3) {
    let t = 1_000;
    const out: MoqtObject[] = [];
    const stage = new FecStage(info, { decoder, deliver: (o) => out.push(o), now: () => t, tickMs: 0 });
    return { stage, out, advance: (ms: number) => { t += ms; } };
  }

  /** Group g carries block b: its source symbols except `missing`, as codec 3 datagrams, and repair `repair`. */
  function push(stage: FecStage, g: number, b: SwifBlock, missing: number[] = [], repair: number[] = []) {
    const symbols = toSymbols(decoder.layoutBlock(b.sizes, 1100), b.objects.map(b64));
    symbols.forEach((s, j) => { if (!missing.includes(j)) stage.pushSource(datagram(g, j, pack(b.sizes, s, 3))); });
    for (const j of repair) stage.pushRepair(`rep${1 + Math.floor(j / 19)}`, datagram(g, j, b64(b.repair_objects[j]!)));
  }

  /** A released frame against its object: properties then payload are the object after props_len. */
  const frameBytes = (f: MoqtObjectData) => Buffer.concat([f.properties ?? new Uint8Array(0), f.payload]);
  const data = (out: MoqtObject[]) => out.filter((o): o is MoqtObjectData => o.kind === 'data');

  it('recovers lost objects with the RFC 8681 code', () => {
    const { stage, out } = setup();
    const b = armB[0]!;
    const c = b.cases.find((x) => x.name === 'lost objects 3,7; rungs 1-3')!;
    push(stage, 0, b, c.missing_symbols, c.repair_available);
    const frames = data(out);
    expect(frames).toHaveLength(12);
    frames.forEach((f, i) => expect(frameBytes(f)).toEqual(Buffer.from(b64(b.objects[i]!).subarray(2))));
    expect(stage.stats.blocksRecovered).toBe(1);
    expect(stage.stats.wrongCodec).toBe(0);
  });

  it('gives up a block with too few symbols', () => {
    const { stage, out, advance } = setup();
    const c = armB[0]!.cases.find((x) => x.name === 'lost object 0 (I-frame); rung 1 only')!;
    push(stage, 0, armB[0]!, c.missing_symbols, c.repair_available);
    push(stage, 1, armB[1]!);
    advance(600);
    stage.tick();
    expect(stage.stats.blocksAbandoned).toBe(1);
    expect(stage.stats.decodeCount).toBe(0);
    expect(data(out).filter((f) => f.groupId === 0n)).toHaveLength(0);
    expect(data(out).filter((f) => f.groupId === 1n)).toHaveLength(12);
  });

  it('drops a symbol whose codec is not the catalog\'s, counted only as wrongCodec', () => {
    const { stage } = setup(INFO);
    const source = b64(rs.source_objects[0]!);
    source[0] = 3;
    stage.pushSource(datagram(0, 0, source));
    stage.pushRepair('rep1', datagram(0, 0, b64(armB[0]!.repair_objects[0]!)));
    expect(stage.stats).toMatchObject({ wrongCodec: 2, sourceSymbols: 0, repairSymbols: 0, blocksSeen: 0 });
    expect(stage.stats.repairBytes).toEqual({});

    const swif = setup().stage;
    swif.pushRepair('rep1', datagram(0, 0, b64(rs.repair_objects[0]!)));
    expect(swif.stats).toMatchObject({ wrongCodec: 1, repairSymbols: 0, blocksSeen: 0 });
    expect(swif.stats.repairBytes).toEqual({});
  });
});

describe('SubscriptionManager FEC routing', () => {
  const obj = (alias: bigint, object = 0n): MoqtObject => ({
    kind: 'data', trackAlias: varint(alias), groupId: varint(0n), subgroupId: varint(0n),
    objectId: varint(object), publisherPriority: undefined, payload: new Uint8Array([1, 2, 3]),
  } as MoqtObject);

  it('routes as upstream when nothing is registered', async () => {
    const sm = new SubscriptionManager();
    sm.registerTrack(1n, 'src', 'video', 'loc');
    const seen: string[] = [];
    sm.onObject = (_m, name) => seen.push(name);
    await sm.routeObject(0n, obj(1n));
    await sm.routeObject(0n, obj(2n));
    expect(seen).toEqual(['src']);
  });

  it('diverts the source track to the stage, and passes the stage\'s frames through', async () => {
    const sm = new SubscriptionManager();
    sm.registerTrack(1n, 'src', 'video', 'loc');
    const toStage: MoqtObject[] = [];
    const toPipeline: MoqtObject[] = [];
    sm.fecSources.set('src', (o) => toStage.push(o));
    sm.onObject = (_m, _n, o) => toPipeline.push(o);
    await sm.routeObject(0n, obj(1n));
    expect(toStage).toHaveLength(1);
    expect(toPipeline).toHaveLength(0);
    await sm.routeObject(0n, obj(1n, 5n), undefined, undefined, undefined, undefined, true);
    expect(toPipeline.map((o) => o.objectId)).toEqual([5n]);
  });

  it('sends repair aliases only to the stage: never to onObject (stats, bandwidth estimator)', async () => {
    const sm = new SubscriptionManager();
    sm.registerTrack(1n, 'src', 'video', 'loc');
    const repair: MoqtObject[] = [];
    let onObject = 0;
    sm.fecRepair.set(9n, (o) => repair.push(o));
    sm.onObject = () => { onObject++; };
    await sm.routeObject(0n, obj(9n));
    expect(repair).toHaveLength(1);
    expect(onObject).toBe(0);
  });
});
