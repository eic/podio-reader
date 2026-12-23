/**
 * The object API (readFrame), metadata, collection IDs, member parsing,
 * metadata-less files and partial reading. JSON parity with podio itself is
 * pinned separately in parity.spec.ts.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { rangeSource } from './range-source.js';
import { collectionIdFromName } from './collection-id.js';
import { parseMember } from './datamodel.js';
import { ObjectID } from './frame.js';
import { PodioFile } from './podio-file.js';

const DATA = resolve(import.meta.dirname, '..', 'test-data');
const quiet = { onWarning: () => {} };

type Obj = Record<string, unknown>;

describe('podio 1.10 TTree file', () => {
  let file: PodioFile;
  beforeAll(async () => {
    file = await PodioFile.open(resolve(DATA, 'podio-1.10_ttree.edm4hep.root'), quiet);
  });

  it('reads versions, datamodels and categories from podio_metadata', () => {
    expect(file.podioVersion).toEqual({ major: 1, minor: 10, patch: 0 });
    expect(file.metadata.datamodelVersions.get('edm4hep')).toEqual({ major: 1, minor: 3, patch: 1 });
    expect(file.metadata.datamodels.has('edm4hep')).toBe(true);
    expect(file.categories.sort()).toEqual(['events', 'runs']);
    expect(file.datatype('edm4hep::Track')?.vectorMembers.map(m => m.name)).toEqual([
      'subdetectorHitNumbers', 'subdetectorHoleNumbers', 'trackStates',
    ]);
  });

  it('lists collection IDs that are podio\'s name hashes', () => {
    const infos = file.collections();
    expect(infos.map(c => c.name)).toContain('MCParticles');
    for (const info of infos) expect(info.id).toBe(collectionIdFromName(info.name));
    expect(infos.find(c => c.name === 'Photons')?.isSubset).toBe(true);
    expect(infos.find(c => c.name === 'RecoMCLinks')?.type).toBe(
      'podio::LinkCollection<edm4hep::ReconstructedParticle,edm4hep::MCParticle>',
    );
  });

  it('builds objects with members, vector members and relations', async () => {
    const frame = await file.readFrame(0);
    const mc = frame.collections.get('MCParticles')!;
    expect(mc.kind).toBe('datatype');
    expect(mc.relations).toEqual([
      { name: 'parents', many: true },
      { name: 'daughters', many: true },
    ]);
    const electronPair = mc.elements[2] as Obj;
    expect(electronPair['PDG']).toBe(-11);
    expect(electronPair).not.toHaveProperty('parents_begin');
    expect(electronPair).not.toHaveProperty('_typename');
    expect(electronPair['daughters']).toEqual([
      { index: 3, collectionID: mc.id },
      { index: 4, collectionID: mc.id },
    ]);
    // relations resolve to the objects
    const parent = frame.resolve((electronPair['parents'] as ObjectID[])[0])!;
    expect(parent.collection.name).toBe('MCParticles');
    expect((parent.object as Obj)['PDG']).toBe(23);

    const track = frame.collections.get('Tracks')!.elements[1] as Obj;
    expect((track['trackStates'] as Obj[]).map(s => s['location'])).toEqual([0, 1]);
    expect(track['subdetectorHitNumbers']).toEqual([3]);

    const hit = frame.collections.get('TrackerHits')!.elements[0] as Obj;
    expect(hit['particle']).toEqual({ index: 1, collectionID: mc.id }); // OneToOne: one ObjectID
  });

  it('keeps unset OneToOne relations as podio stores them', async () => {
    const frame = await file.readFrame(0, { collections: ['ReconstructedParticles'] });
    const reco = frame.collections.get('ReconstructedParticles')!.elements[0] as Obj;
    expect(reco['decayVertex']).toEqual({ index: -2, collectionID: 0 });
    expect(frame.resolve(reco['decayVertex'] as ObjectID)).toBeUndefined();
  });

  it('reads links, subset and empty collections', async () => {
    const frame = await file.readFrame(1);
    const link = frame.collections.get('RecoMCLinks')!;
    expect(link.kind).toBe('link');
    expect(link.valueType).toBe('podio::Link<edm4hep::ReconstructedParticle,edm4hep::MCParticle>');
    const first = link.elements[0] as Obj;
    expect(first['weight']).toBe(0.5);
    expect((frame.resolve(first['to'] as ObjectID)!.object as Obj)['PDG']).toBe(11);

    const photons = frame.collections.get('Photons')!;
    expect(photons.kind).toBe('subset');
    expect(photons.elements.map(id => (frame.resolve(id as ObjectID)!.object as Obj)['PDG'])).toEqual([22, 22]);

    expect(frame.collections.get('EmptyClusters')!.elements).toEqual([]);
  });

  it('reads frame parameters of every category', async () => {
    const event = await file.readFrame(2);
    expect(event.parameters.int['eventNumber']).toEqual([102]);
    expect(event.parameters.double['weight']).toEqual([0.5]);
    expect(event.parameters.string['generator']).toEqual(['make_files.py']);
    const run = await file.readFrame(0, { category: 'runs' });
    expect(run.collections.size).toBe(0);
    expect(run.parameters.int['runNumber']).toEqual([42]);
  });

  it('reads only the requested collections, yet resolves JSON relations to the others', async () => {
    const json = await file.readEventJson(0, { collections: ['TrackerHits'] });
    expect(Object.keys(json).sort()).toEqual(['TrackerHits', 'edm4hepVersion', 'podioVersion']);
    const hits = (json['TrackerHits'] as { collection: Obj[] }).collection;
    expect(hits[0]['particle']).toEqual([{ collectionID: collectionIdFromName('MCParticles'), index: 1 }]);
  });

  it("renders unresolvable relations as podio's invalid ID, or raw on request", async () => {
    const podioStyle = await file.readEventJson(0, { collections: ['ReconstructedParticles'] });
    const raw = await file.readEventJson(0, { collections: ['ReconstructedParticles'], relationIds: 'raw' });
    const first = (j: typeof raw) => (j['ReconstructedParticles'] as { collection: Obj[] }).collection[0];
    expect(first(podioStyle)['decayVertex']).toEqual([{ collectionID: 4294967295, index: -1 }]);
    expect(first(raw)['decayVertex']).toEqual([{ collectionID: 0, index: -2 }]);
  });

  it('writes edm4hep2json file layout for several events', async () => {
    const all = await file.readEventsJson(undefined, { collections: ['MCParticles'] });
    expect(Object.keys(all)).toEqual(['Event 0', 'Event 1', 'Event 2']);
  });

  it("writes podio <= 1.0's JSON layout on request", async () => {
    expect(file.edm4hep2jsonLayout).toBe('current');
    const current = await file.readEventJson(0);
    expect(await file.readEventJson(0, { layout: 'auto' })).toEqual(current);
    const legacy = await file.readEventJson(0, { layout: 'legacy' });
    type Coll = { collection: Record<string, unknown>[] };
    const reco = (e: typeof legacy) => (e['ReconstructedParticles'] as unknown as Coll).collection[0]!;
    // OneToOne: a bare ObjectID instead of an array of one; OneToMany unchanged
    expect(reco(legacy)['decayVertex']).toEqual((reco(current)['decayVertex'] as unknown[])[0]);
    expect(reco(legacy)['tracks']).toEqual(reco(current)['tracks']);
    // subset: the referenced objects themselves
    const particles = (legacy['MCParticles'] as unknown as Coll).collection;
    expect((legacy['Photons'] as unknown as Coll).collection).toEqual([particles[3], particles[4]]);
    // ... or the ObjectIDs where the referenced collection was not read
    const photonsOnly = await file.readEventJson(0, { layout: 'legacy', collections: ['Photons'] });
    expect((photonsOnly['Photons'] as unknown as Coll).collection).toEqual((current['Photons'] as unknown as Coll).collection);
  });

  it('rejects entries and categories the file does not have', async () => {
    await expect(file.readFrame(3)).rejects.toThrow(/holds 3 entries/);
    await expect(file.readFrame(0, { category: 'nope' })).rejects.toThrow(/No frame category 'nope'/);
  });
});

describe('podio 0.17 TTree file', () => {
  it("takes podio <= 1.0's JSON layout for 'auto'", async () => {
    const file = await PodioFile.open(resolve(DATA, 'podio-0.17_ttree.edm4hep.root'), quiet);
    expect(file.edm4hep2jsonLayout).toBe('legacy');
    expect(await file.readEventJson(0, { layout: 'auto' })).toEqual(await file.readEventJson(0, { layout: 'legacy' }));
  });

  it('reads frame parameters from the PARAMETERS branch (podio < 0.99.99)', async () => {
    const file = await PodioFile.open(resolve(DATA, 'podio-0.17_ttree.edm4hep.root'), quiet);
    expect(file.podioVersion).toEqual({ major: 0, minor: 17, patch: 4 });
    expect(file.metadata.datamodelVersions.size).toBe(0);
    const event = await file.readFrame(2);
    expect(event.parameters).toEqual({
      int: { eventNumber: [102] },
      float: {},
      double: { weight: [0.5] },
      string: { generator: ['make_files.py'] },
    });
    const run = await file.readFrame(0, { category: 'runs' });
    expect(run.parameters.int['runNumber']).toEqual([42]);
  });
});

describe('only the bytes of the requested entry and collections are read', () => {
  // podio-1.10_bulk: 4 events of the usual content plus 3000 SimCalorimeterHits each
  const path = resolve(DATA, 'podio-1.10_bulk.edm4hep.root');

  function countingSource(file = path) {
    const bytes = readFileSync(file);
    const counter = { bytes: 0, calls: 0 };
    const source = rangeSource({
      name: 'bulk.root',
      size: bytes.length,
      async fetchRanges(ranges) {
        counter.calls++;
        return ranges.map(({ offset, length }) => {
          counter.bytes += length;
          return bytes.subarray(offset, offset + length);
        });
      },
    });
    return { source, counter, size: bytes.length };
  }

  // without the read cache: the bytes of each read are counted
  const uncached = { ...quiet, cacheBytes: 0 };

  it('reads one small collection with a small fraction of the frame', async () => {
    const one = countingSource();
    const file = await PodioFile.open(one.source, uncached);
    await file.readFrame(0, { collections: ['MCParticles'] }); // reads the events tree header once
    const opened = one.counter.bytes;
    const calls = one.counter.calls;
    const frame = await file.readFrame(2, { collections: ['MCParticles'] });
    const oneCollection = one.counter.bytes - opened;
    expect(frame.collections.get('MCParticles')!.elements).toHaveLength(5);
    expect(one.counter.calls - calls).toBeLessThanOrEqual(2); // one batched request per pass

    const all = countingSource();
    const whole = await PodioFile.open(all.source, uncached);
    await whole.readFrame(0, { collections: ['MCParticles'] });
    const opened2 = all.counter.bytes;
    expect((await whole.readFrame(2)).collections.get('CaloHits')!.elements).toHaveLength(3000);
    const wholeFrame = all.counter.bytes - opened2;

    expect(oneCollection).toBeGreaterThan(0);
    expect(oneCollection).toBeLessThan(wholeFrame / 10);
    expect(opened + oneCollection).toBeLessThan(one.size / 4);
  });

  it.each([
    ['TTree', path],
    ['RNTuple', resolve(DATA, 'podio-1.10_rntuple.edm4hep.root')],
  ])('%s: fetches bytes once for several entries, with the same result', async (_, file) => {
    const cached = countingSource(file);
    const plain = countingSource(file);
    const withCache = await PodioFile.open(cached.source, quiet);
    const without = await PodioFile.open(plain.source, uncached);
    const entries = await withCache.entries();
    for (let entry = 0; entry < entries; entry++) {
      expect(await withCache.readEventJson(entry)).toEqual(await without.readEventJson(entry));
    }
    const fetched = cached.counter.bytes;
    expect(fetched).toBeLessThan(plain.counter.bytes);
    // again: nothing new is fetched
    for (let entry = 0; entry < entries; entry++) await withCache.readEventJson(entry);
    expect(cached.counter.bytes).toBe(fetched);
    expect(withCache.cacheStats.hits).toBeGreaterThan(0);
    expect(without.cacheStats).toEqual({ hits: 0, misses: 0, bytes: 0 });
  });

  it('keeps the cache within its size', async () => {
    const small = countingSource();
    const file = await PodioFile.open(small.source, { ...quiet, cacheBytes: 64 * 1024 });
    for (let entry = 0; entry < 4; entry++) await file.readFrame(entry);
    expect(file.cacheStats.bytes).toBeLessThanOrEqual(64 * 1024);
  });

  it('rejects a transport that returns the wrong number of bytes', async () => {
    const source = rangeSource({
      name: 'short.root',
      size: 1000,
      fetchRanges: async ranges => ranges.map(r => new Uint8Array(Math.max(0, r.length - 1))),
    });
    await expect(PodioFile.open(source, quiet)).rejects.toThrow();
  });
});

describe('a file without podio_metadata (podio-1.10_no-metadata: the trees of podio-1.10_ttree alone)', () => {
  let file: PodioFile;
  beforeAll(async () => {
    file = await PodioFile.open(resolve(DATA, 'podio-1.10_no-metadata.edm4hep.root'), quiet);
  });

  it('infers categories, collections and their IDs', async () => {
    expect(file.metadata.hasMetadata).toBe(false);
    expect(file.podioVersion).toBeUndefined();
    expect(file.categories.sort()).toEqual(['events', 'runs']);
    expect(await file.entries()).toBe(3);
    const infos = new Map(file.collections().map(c => [c.name, c]));
    expect(infos.get('MCParticles')).toMatchObject({ id: 2714477136, type: 'edm4hep::MCParticleCollection', isSubset: false });
    expect(infos.get('Photons')?.isSubset).toBe(true);
    // the branches do not record a link's From and To types
    expect(infos.get('RecoMCLinks')?.type).toBe('podio::LinkCollection');
  });

  it('uses supplied datamodel definitions, and rejects ones that do not match the branches', async () => {
    const stored = await PodioFile.open(resolve(DATA, 'podio-1.10_ttree.edm4hep.root'), quiet);
    const edm4hep = stored.metadata.datamodels.get('edm4hep')!.raw as {
      datatypes: Record<string, { OneToManyRelations?: string[] }>;
    };
    const supplied = await PodioFile.open(resolve(DATA, 'podio-1.10_no-metadata.edm4hep.root'), {
      ...quiet,
      datamodels: { edm4hep },
    });
    expect(supplied.datatype('edm4hep::MCParticle')?.oneToManyRelations.map(r => r.name)).toEqual(['parents', 'daughters']);
    expect((await supplied.readFrame(0)).collections.get('MCParticles')!.elements).toHaveLength(5);

    const altered = structuredClone(edm4hep);
    altered.datatypes['edm4hep::MCParticle'].OneToManyRelations!.push('edm4hep::MCParticle grandparents // not in the file');
    const wrong = await PodioFile.open(resolve(DATA, 'podio-1.10_no-metadata.edm4hep.root'), {
      ...quiet,
      datamodels: { edm4hep: altered },
    });
    await expect(wrong.readFrame(0)).rejects.toThrow(/does not match the branches of 'MCParticles'.*_MCParticles_grandparents/);
  });

  it('resolves every relation whose target was written', async () => {
    const frame = await file.readFrame(1);
    let resolved = 0;
    for (const collection of frame.collections.values()) {
      for (const relation of collection.relations) {
        for (const element of collection.elements) {
          const value = (element as Obj)[relation.name];
          for (const id of (relation.many ? value : [value]) as ObjectID[]) {
            if (id.collectionID === 0) continue; // unset
            expect(frame.resolve(id), `${collection.name}.${relation.name}`).toBeDefined();
            resolved++;
          }
        }
      }
    }
    expect(resolved).toBeGreaterThan(10);
  });
});

describe('collectionIdFromName', () => {
  it('is MurmurHash3_x86_32 with seed 0, as podio computes IDs', () => {
    expect(collectionIdFromName('MCParticles')).toBe(2714477136);
    expect(collectionIdFromName('Tracks')).toBe(1178900965);
    expect(collectionIdFromName('EmptyClusters')).toBe(4281900576);
  });
});

describe('parseMember', () => {
  it.each([
    ['std::int32_t PDG // PDG code', { type: 'std::int32_t', name: 'PDG', description: 'PDG code' }],
    ['float charge[e] // particle charge', { type: 'float', name: 'charge', unit: 'e', description: 'particle charge' }],
    ['std::int32_t helicity{9} // helicity', { type: 'std::int32_t', name: 'helicity', description: 'helicity' }],
    ['std::array<float, 21> values // cov', { type: 'std::array<float, 21>', name: 'values', description: 'cov' }],
    ['edm4hep::Vector3d vertex [mm]', { type: 'edm4hep::Vector3d', name: 'vertex', unit: 'mm' }],
  ])('%s', (text, expected) => {
    expect(parseMember(text)).toEqual({ unit: undefined, description: undefined, ...expected });
  });
});
