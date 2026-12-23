/**
 * Parity with podio's own JSON output: every event of every test file is read
 * with this package and compared, value by value, with what EDM4hep's
 * `edm4hep2json` wrote for the same file (test-data/README.md says how the
 * files were made). Covered: TTree and RNTuple; podio 1.10 (struct
 * CollectionTypeInfo) and podio 1.2 (tuple CollectionTypeInfo + idTable);
 * podio 0.17 (`PARAMETERS` branch, no per-datamodel version); OneToOne/OneToMany
 * relations, vector members, links/associations, subset and empty
 * collections, relations into collections that were not written, and a
 * 64-bit cellID above 2^53.
 */

import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { PodioFile } from './podio-file.js';

const DATA = resolve(import.meta.dirname, '..', 'test-data');

/** JSON.parse keeping integers beyond 2^53 exact (as BigInt), like the reader returns them. */
function parseExact(text: string): Record<string, Record<string, unknown>> {
  return JSON.parse(text, (_key, value, context?: { source?: string }) =>
    typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value) && context?.source
      ? BigInt(context.source)
      : value,
  );
}

/**
 * JSROOT's RNTuple reader converts 64-bit integers with Number() (TTree gives
 * BigInt above 2^53), so RNTuple values above 2^53 are rounded: compare
 * those against the rounded reference. Pinned by the test below.
 */
function lossy64(value: unknown): unknown {
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) return value.map(lossy64);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, lossy64(v)]));
  }
  return value;
}

type Json = Record<string, unknown>;

/**
 * edm4hep2json of EDM4hep 0.10 / podio 0.17 wrote two things differently
 * from current podio, which this package follows: a OneToOne relation is a
 * bare ObjectID (now an array of one), and a subset collection lists the
 * referenced objects themselves (now their ObjectIDs). Bring our event to the
 * old convention, so the values are still compared one by one.
 */
function toLegacyJson(ours: Json, file: PodioFile): Json {
  const byId = new Map<unknown, Json[]>();
  for (const c of Object.values(ours)) {
    if (c && typeof c === 'object' && !(c as Json)['isSubsetColl']) {
      byId.set((c as Json)['collID'], (c as Json)['collection'] as Json[]);
    }
  }
  const out: Json = {};
  for (const [name, c] of Object.entries(ours)) {
    if (!c || typeof c !== 'object') { out[name] = c; continue; }
    const coll = c as Json;
    const valueType = String(coll['collType']).replace(/Collection$/, '');
    const oneToOne = new Set(file.datatype(valueType)?.oneToOneRelations.map(r => r.name));
    const elements = (coll['collection'] as Json[]).map(e =>
      coll['isSubsetColl']
        ? byId.get(e['collectionID'])![e['index'] as number]
        : Object.fromEntries(Object.entries(e).map(([k, v]) =>
            [k, oneToOne.has(k) ? (v as unknown[])[0] : v])),
    );
    out[name] = { ...coll, collection: elements };
  }
  return out;
}

const FILES = [
  { file: 'podio-1.10_ttree', backend: 'ttree' },
  { file: 'podio-1.10_rntuple', backend: 'rntuple' },
  { file: 'podio-1.10_dangling', backend: 'ttree' },
  { file: 'podio-1.2_ttree', backend: 'ttree' },
  { file: 'podio-1.2_dangling', backend: 'ttree' },
  // no dangling variant: that edm4hep2json crashes on relations into unwritten collections
  { file: 'podio-0.17_ttree', backend: 'ttree', legacyJson: true },
  // podio-1.10_ttree with podio_metadata removed: everything inferred from the branches
  { file: 'podio-1.10_no-metadata', reference: 'podio-1.10_ttree', backend: 'ttree', noMetadata: true },
];
// each file twice: laid out from the stored definitions, and inferred from
// the branch names alone (the path for datamodels without a definition)
const CASES = FILES.flatMap(c => [
  { ...c, layout: 'definitions', useStoredDefinitions: true },
  { ...c, layout: 'branch names', useStoredDefinitions: false },
]);

describe.each(CASES)('$file ($layout) matches edm4hep2json', ({ file, reference: referenceFile, backend, useStoredDefinitions, legacyJson, noMetadata }) => {
  const reference = parseExact(readFileSync(resolve(DATA, `${referenceFile ?? file}.edm4hep2json.json`), 'utf8'));
  let podio: PodioFile;

  beforeAll(async () => {
    podio = await PodioFile.open(resolve(DATA, `${file}.edm4hep.root`), { useStoredDefinitions, onWarning: () => {} });
  });

  it(`is read through the ${backend} backend with every event`, async () => {
    expect(await podio.backend()).toBe(backend);
    expect(await podio.entries()).toBe(Object.keys(reference).length);
  });

  it.each(Object.keys(reference))('%s', async eventKey => {
    const entry = Number(eventKey.replace('Event ', ''));
    const read = await podio.readEventJson(entry);
    const ours = legacyJson ? toLegacyJson(read as unknown as Json, podio) : read;
    const theirs = reference[eventKey];

    if (noMetadata) {
      // no versions without podio_metadata
      expect(Object.keys(ours).sort()).toEqual(
        Object.keys(theirs).filter(k => k !== 'podioVersion' && k !== 'edm4hepVersion').sort(),
      );
    } else if (podio.metadata.datamodelVersions.has('edm4hep')) {
      expect(ours['podioVersion']).toBe(theirs['podioVersion']);
      expect(ours['edm4hepVersion']).toBe(theirs['edm4hepVersion']);
      expect(Object.keys(ours).sort()).toEqual(Object.keys(theirs).sort());
    } else {
      expect(ours['podioVersion']).toBe(theirs['podioVersion']);
      // podio < 1.0 records no datamodel version: edm4hep2json writes its own
      // build's, which the file does not know
      expect(ours).not.toHaveProperty('edm4hepVersion');
      expect(Object.keys(ours).sort()).toEqual(Object.keys(theirs).filter(k => k !== 'edm4hepVersion').sort());
    }

    for (const [name, refCollection] of Object.entries(theirs)) {
      if (typeof refCollection !== 'object') continue;
      const ourCollection = ours[name] as unknown as Record<string, unknown>;
      // older edm4hep2json writes only collID and collType: compare what it has
      for (const [key, value] of Object.entries(refCollection as Record<string, unknown>)) {
        let expected = backend === 'rntuple' ? lossy64(value) : value;
        // without metadata a link collection's From/To types are unknown
        if (noMetadata && key === 'collType') expected = String(value).replace(/^(podio::LinkCollection)<.*>$/, '$1');
        expect(ourCollection[key], `${name}.${key}`).toEqual(expected);
      }
    }
  });
});

describe('64-bit integers above 2^53', () => {
  const cellID = 2n ** 62n + 1002n; // TrackerHits[2].cellID in every test event

  it('come back exact (BigInt) from a TTree', async () => {
    const file = await PodioFile.open(resolve(DATA, 'podio-1.10_ttree.edm4hep.root'));
    const frame = await file.readFrame(0, { collections: ['TrackerHits'] });
    const hit = frame.collections.get('TrackerHits')!.elements[2] as { cellID: unknown };
    expect(hit.cellID).toBe(cellID);
  });

  it('come back rounded (number) from an RNTuple - a JSROOT limitation', async () => {
    const file = await PodioFile.open(resolve(DATA, 'podio-1.10_rntuple.edm4hep.root'));
    const frame = await file.readFrame(0, { collections: ['TrackerHits'] });
    const hit = frame.collections.get('TrackerHits')!.elements[2] as { cellID: unknown };
    expect(hit.cellID).toBe(Number(cellID));
  });
});
