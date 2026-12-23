/**
 * Renders a frame the way podio's JSON output does (`to_json` of the generated
 * collections, as written by EDM4hep's `edm4hep2json`), so that consumers of
 * those JSON files - eede, Phoenix's Edm4hepJsonLoader - can take events
 * straight from a ROOT file:
 *
 *   { "<collection>": { collID, collType, collSchemaVersion, isSubsetColl, collection: [...] },
 *     "podioVersion": "1.10.0", "edm4hepVersion": "1.3.1" }
 *
 * Element rules, as in podio:
 *   - OneToOne relation -> `[ObjectID]` (an array of one)
 *   - OneToMany relation -> `ObjectID[]`
 *   - `podio::Link` from/to -> `ObjectID` (no array)
 *   - subset collection -> `ObjectID[]` of the referenced objects
 *   - an ID that resolves to no collection of the frame (unset relation,
 *     collection not written) -> `{collectionID: 4294967295, index: -1}`
 *
 * `layout: 'legacy'` gives the output of edm4hep2json built with podio <= 1.0
 * instead (podio 1.1 changed both rules in its to_json templates):
 *   - OneToOne relation -> `ObjectID` (no array)
 *   - subset collection -> the referenced objects themselves, as rendered in
 *     their own collection; an ObjectID where that collection is not in the
 *     frame or the ID does not resolve (edm4hep2json crashes there)
 *
 * Differences from edm4hep2json: every collection type is converted (it skips
 * types outside EDM4hep, e.g. EDM4eic); `edm4hepVersion` is the version the
 * file records (edm4hep2json prints its own build version); 64-bit integers
 * above 2^53 are BigInt values, which `JSON.stringify` needs a replacer for.
 */

import { INVALID_OBJECT_ID, ObjectID, PodioCollection, PodioFrame } from './frame.js';

export interface PodioJsonCollection {
  collID: number;
  collType: string;
  /** Left out when the file does not record it (no podio_metadata, RNTuple). */
  collSchemaVersion?: number;
  isSubsetColl: boolean;
  collection: unknown[];
}

export type PodioJsonEvent = Record<string, PodioJsonCollection | string>;

export interface PodioJsonOptions {
  /** `podioVersion` entry; omitted when undefined. */
  readonly podioVersion?: string;
  /** `edm4hepVersion` entry; omitted when undefined. */
  readonly edm4hepVersion?: string;
  /**
   * IDs and element counts of every collection of the frame's category, read
   * or not: an ObjectID resolves when its collection is in here. Defaults to
   * the collections of the frame.
   */
  readonly knownCollections?: ReadonlyMap<number, number | undefined>;
  /**
   * 'podio' (default): unresolvable IDs become podio's invalid ID, as in
   * podio's JSON. 'raw': keep the IDs stored in the file.
   */
  readonly relationIds?: 'podio' | 'raw';
  /**
   * 'current' (default): podio >= 1.1's JSON. 'legacy': podio <= 1.0's (see
   * above).
   */
  readonly layout?: 'current' | 'legacy';
}

/** One frame as an edm4hep2json event object. */
export function toPodioJson(frame: PodioFrame, options: PodioJsonOptions = {}): PodioJsonEvent {
  const known = options.knownCollections ?? new Map([...frame.collections.values()].map(c => [c.id, c.elements.length]));
  const raw = options.relationIds === 'raw';
  const id = (value: unknown): ObjectID => {
    const oid = value as ObjectID;
    if (raw) return { collectionID: oid.collectionID, index: oid.index };
    const size = known.get(oid.collectionID);
    const resolves = known.has(oid.collectionID) && oid.index >= 0 && (size === undefined || oid.index < size);
    return resolves ? { collectionID: oid.collectionID, index: oid.index } : { ...INVALID_OBJECT_ID };
  };

  const legacy = options.layout === 'legacy';
  const rendered = new Map<PodioCollection, unknown[]>();
  for (const collection of frame.collections.values()) {
    if (!(legacy && collection.kind === 'subset')) rendered.set(collection, renderElements(collection, id, legacy));
  }
  if (legacy) {
    // podio <= 1.0 writes a subset as the objects it references
    const byId = new Map([...rendered].map(([c, elements]) => [c.id, elements]));
    for (const collection of frame.collections.values()) {
      if (collection.kind !== 'subset') continue;
      rendered.set(collection, collection.elements.map(value => {
        const oid = value as ObjectID;
        return byId.get(oid.collectionID)?.[oid.index] ?? id(value);
      }));
    }
  }

  const event: PodioJsonEvent = {};
  for (const collection of frame.collections.values()) {
    event[collection.name] = {
      collID: collection.id,
      collType: collection.type,
      ...(collection.schemaVersion === undefined ? {} : { collSchemaVersion: collection.schemaVersion }),
      isSubsetColl: collection.isSubset,
      collection: rendered.get(collection)!,
    };
  }
  if (options.podioVersion !== undefined) event['podioVersion'] = options.podioVersion;
  if (options.edm4hepVersion !== undefined) event['edm4hepVersion'] = options.edm4hepVersion;
  return event;
}

function renderElements(collection: PodioCollection, id: (value: unknown) => ObjectID, legacy: boolean): unknown[] {
  switch (collection.kind) {
    case 'subset':
      return collection.elements.map(id);
    case 'userdata':
      return [...collection.elements];
    case 'link':
      return collection.elements.map(element => {
        const obj = { ...(element as Record<string, unknown>) };
        for (const { name } of collection.relations) obj[name] = id(obj[name]);
        return obj;
      });
    default:
      return collection.elements.map(element => {
        const obj = { ...(element as Record<string, unknown>) };
        for (const { name, many } of collection.relations) {
          obj[name] = many ? (obj[name] as unknown[]).map(id) : legacy ? id(obj[name]) : [id(obj[name])];
        }
        return obj;
      });
  }
}

/**
 * A `JSON.stringify` replacer for BigInt values: writes the exact integer
 * where the runtime has `JSON.rawJSON` (Node >= 21, current browsers), a
 * string of its digits elsewhere.
 */
export function bigintReplacer(_key: string, value: unknown): unknown {
  if (typeof value !== 'bigint') return value;
  const rawJSON = (JSON as unknown as { rawJSON?: (text: string) => unknown }).rawJSON;
  return rawJSON ? rawJSON(value.toString()) : value.toString();
}
