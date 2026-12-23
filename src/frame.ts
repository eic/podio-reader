/**
 * Assembles podio objects from the columns of one entry.
 *
 * Elements of a datatype collection are plain objects: the members of the
 * `...Data` struct (without the `X_begin`/`X_end` bookkeeping), each vector
 * member as an array, each OneToOne relation as one `ObjectID` and each
 * OneToMany relation as an `ObjectID[]`. Relations keep the IDs stored in the
 * file; `PodioFrame.resolve` looks them up, and toPodioJson() renders them the
 * way podio's JSON output does.
 */

import { CollectionKind, CollectionLayout } from './layout.js';

/** A podio ObjectID: index of an element in the collection with that ID. */
export interface ObjectID {
  readonly index: number;
  readonly collectionID: number;
}

/** One element of a datatype or link collection. */
export type PodioObject = Record<string, unknown>;

export interface PodioCollection {
  readonly name: string;
  readonly id: number;
  /** e.g. `edm4hep::MCParticleCollection` */
  readonly type: string;
  /** e.g. `edm4hep::MCParticle` */
  readonly valueType: string;
  readonly kind: CollectionKind;
  readonly isSubset: boolean;
  readonly schemaVersion: number | undefined;
  /** Relation names with their multiplicity (one: ObjectID, many: ObjectID[]). */
  readonly relations: ReadonlyArray<{ readonly name: string; readonly many: boolean }>;
  readonly vectorMembers: readonly string[];
  /**
   * datatype/link: objects; subset: the ObjectIDs of the referenced objects;
   * userdata: the values.
   */
  readonly elements: readonly unknown[];
}

/** Frame parameters by value type, as podio's GenericParameters holds them. */
export interface FrameParameters {
  readonly int: Record<string, number[]>;
  readonly float: Record<string, number[]>;
  readonly double: Record<string, number[]>;
  readonly string: Record<string, string[]>;
}

export interface PodioFrame {
  readonly category: string;
  readonly entry: number;
  /** The collections read, by name, in file order. */
  readonly collections: ReadonlyMap<string, PodioCollection>;
  readonly parameters: FrameParameters;
  /**
   * The element an ObjectID points to, or undefined when it points to no
   * collection of this frame (unset relation, or a collection that was not
   * written or not read).
   */
  resolve(id: ObjectID): { collection: PodioCollection; object: unknown } | undefined;
}

/** podio's "no object" id as its JSON output writes it. */
export const INVALID_OBJECT_ID: ObjectID = Object.freeze({ index: -1, collectionID: 0xffffffff });

/**
 * JSROOT objects -> plain data: drops `_typename`, turns typed arrays into
 * arrays. 64-bit integers stay as JSROOT gives them: numbers up to 2^53,
 * BigInt above.
 */
export function plain(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (ArrayBuffer.isView(value)) return Array.from(value as unknown as ArrayLike<number | bigint>);
  if (Array.isArray(value)) return value.map(plain);
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (key === '_typename') continue;
    out[key] = plain(v);
  }
  return out;
}

export function toObjectID(value: unknown): ObjectID {
  const v = value as { index?: unknown; collectionID?: unknown } | undefined;
  return { index: Number(v?.index ?? -2), collectionID: Number(v?.collectionID ?? 0) >>> 0 };
}

function list(value: unknown): unknown[] {
  if (value == null) return [];
  if (Array.isArray(value)) return value;
  if (typeof (value as ArrayLike<unknown>).length === 'number') return Array.from(value as ArrayLike<unknown>);
  return [];
}

/** Builds one collection from the columns read for it. */
export function buildCollection(layout: CollectionLayout, columns: Record<string, unknown>): PodioCollection {
  const { info, kind, valueType } = layout;
  const base = {
    name: info.name,
    id: info.id,
    type: info.type,
    valueType,
    kind,
    isSubset: info.isSubset,
    schemaVersion: info.schemaVersion,
    vectorMembers: layout.vectorMembers.map(v => v.name),
  };

  if (kind === 'subset') {
    return { ...base, relations: [], elements: list(columns[layout.dataColumn]).map(toObjectID) };
  }
  if (kind === 'userdata') {
    return { ...base, relations: [], elements: list(plain(columns[layout.dataColumn])) };
  }

  const data = list(columns[layout.dataColumn]);
  // Settle inferred multiplicities: a OneToMany relation has `<name>_begin`
  for (const relation of layout.relations) {
    if (relation.many === undefined) {
      const first = data[0] as Record<string, unknown> | undefined;
      relation.many = first ? `${relation.name}_begin` in first : false;
    }
  }
  const ranged = new Set<string>();
  for (const r of layout.relations) if (r.many) ranged.add(r.name);
  for (const v of layout.vectorMembers) ranged.add(v.name);
  const hidden = new Set<string>(['_typename']);
  for (const name of ranged) {
    hidden.add(`${name}_begin`);
    hidden.add(`${name}_end`);
  }

  const relationColumns = layout.relations.map(r => list(columns[r.column]));
  const vectorColumns = layout.vectorMembers.map(v => list(columns[v.column]));

  const elements = data.map((raw, i) => {
    const struct = raw as Record<string, unknown>;
    const obj: PodioObject = {};
    for (const [key, value] of Object.entries(struct)) {
      if (!hidden.has(key)) obj[key] = plain(value);
    }
    layout.vectorMembers.forEach((vm, k) => {
      const begin = Number(struct[`${vm.name}_begin`] ?? 0);
      const end = Number(struct[`${vm.name}_end`] ?? 0);
      obj[vm.name] = vectorColumns[k].slice(begin, end).map(plain);
    });
    layout.relations.forEach((rel, k) => {
      if (rel.many) {
        const begin = Number(struct[`${rel.name}_begin`] ?? 0);
        const end = Number(struct[`${rel.name}_end`] ?? 0);
        obj[rel.name] = relationColumns[k].slice(begin, end).map(toObjectID);
      } else {
        obj[rel.name] = toObjectID(relationColumns[k][i]);
      }
    });
    return obj;
  });

  return {
    ...base,
    relations: layout.relations.map(r => ({ name: r.name, many: Boolean(r.many) })),
    elements,
  };
}

const GP_TYPES = ['Int', 'Float', 'Double', 'String'] as const;

/** Column names holding the frame parameters (both podio layouts). */
export const PARAMETER_COLUMNS = [...GP_TYPES.flatMap(t => [`GP${t}Keys`, `GP${t}Values`]), 'PARAMETERS'];

/** Frame parameters from either the GP* columns (podio >= 0.99.99) or the `PARAMETERS` object. */
export function buildParameters(columns: Record<string, unknown>): FrameParameters {
  const params: FrameParameters = { int: {}, float: {}, double: {}, string: {} };
  const targets = [params.int, params.float, params.double, params.string] as Record<string, unknown[]>[];
  GP_TYPES.forEach((t, k) => {
    const keys = list(columns[`GP${t}Keys`]);
    const values = list(columns[`GP${t}Values`]);
    keys.forEach((key, i) => {
      targets[k][String(key)] = list(plain(values[i]));
    });
  });
  // podio < 0.99.99: podio::GenericParameters with std::map members
  const legacy = columns['PARAMETERS'] as Record<string, unknown> | undefined;
  if (legacy && typeof legacy === 'object') {
    const maps = ['_intMap', '_floatMap', '_doubleMap', '_stringMap'];
    maps.forEach((member, k) => {
      for (const pair of list(legacy[member])) {
        const p = pair as Record<string, unknown>;
        const key = p['first'] ?? p['_0'];
        if (key !== undefined) targets[k][String(key)] = list(plain(p['second'] ?? p['_1']));
      }
    });
  }
  return params;
}

/** Creates the frame object with its ObjectID resolver. */
export function makeFrame(
  category: string,
  entry: number,
  collections: Map<string, PodioCollection>,
  parameters: FrameParameters,
): PodioFrame {
  const byId = new Map<number, PodioCollection>();
  for (const collection of collections.values()) byId.set(collection.id, collection);
  return {
    category,
    entry,
    collections,
    parameters,
    resolve(id: ObjectID) {
      const collection = byId.get(id.collectionID >>> 0);
      if (!collection || id.index < 0 || id.index >= collection.elements.length) return undefined;
      return { collection, object: collection.elements[id.index] };
    },
  };
}
