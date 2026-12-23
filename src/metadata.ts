/**
 * Reads `podio_metadata`: the podio version that wrote the file, the stored
 * datamodel definitions and versions, the frame categories and, per category,
 * the collections (name, ID, type, subset flag, schema version).
 *
 * Every on-disk form podio has used for Frame files is handled:
 *
 * | podio writing the file | TTree                                         | RNTuple                                   |
 * |------------------------|-----------------------------------------------|-------------------------------------------|
 * | >= 1.2.999             | `<cat>___CollectionTypeInfo`: vector of structs (with names)  | same                       |
 * | 0.16.4 .. 1.2.x        | `...CollectionTypeInfo`: vector<tuple<id,type,subset,schema>> + `<cat>___idTable` | `<cat>___idTable`, `<cat>_collectionNames`, `<cat>___CollectionTypeInfo` (types), `<cat>_isSubsetCollections`, `schemaVersion_<cat>` |
 * | < 0.16.4               | vector<tuple<id,type,subset>> (schema 1) + `<cat>___idTable` | -                             |
 *
 * A file without `podio_metadata` (trimmed copies, some test files) still
 * opens: collections are inferred from the category's branches and their IDs
 * recomputed from the names, as podio computes them.
 */

import { collectionIdFromName } from './collection-id.js';
import { DatamodelDefinition, parseDatamodelDefinition } from './datamodel.js';
import { Dataset, JsrootFile, keyClass, openDataset, streamedClassVersions } from './backend.js';
import { Version, toVersion } from './version.js';

/** One collection as the metadata of its category describes it. */
export interface CollectionInfo {
  readonly name: string;
  /** podio collection ID (unsigned 32 bit). */
  readonly id: number;
  /** Collection type, e.g. `edm4hep::MCParticleCollection` or `podio::LinkCollection<A,B>`. */
  readonly type: string;
  readonly isSubset: boolean;
  /** Undefined when the file has no podio_metadata and no class version gives it. */
  readonly schemaVersion: number | undefined;
  /** On-disk storage type when recorded (podio >= 1.3), e.g. `std::vector<edm4hep::MCParticleData>`. */
  readonly storageType?: string;
}

export interface FileMetadata {
  /** podio version that wrote the file; undefined only for files without metadata. */
  readonly podioVersion?: Version;
  /** Datamodel name -> version, e.g. `edm4hep -> 1.3.1`, when recorded. */
  readonly datamodelVersions: ReadonlyMap<string, Version>;
  /** Datamodel name -> parsed definition. */
  readonly datamodels: ReadonlyMap<string, DatamodelDefinition>;
  /** Category name -> collections, in file order. */
  readonly categories: ReadonlyMap<string, readonly CollectionInfo[]>;
  /** False when the file has no `podio_metadata` and everything was inferred. */
  readonly hasMetadata: boolean;
}

export const METADATA_NAME = 'podio_metadata';
const COLL_INFO_SUFFIX = '___CollectionTypeInfo';
const ID_TABLE_SUFFIX = '___idTable';
const VERSION_SUFFIX = '___Version';

function asArray<T = unknown>(value: unknown): T[] {
  if (value == null) return [];
  if (Array.isArray(value)) return value as T[];
  if (typeof (value as ArrayLike<T>).length === 'number') return Array.from(value as ArrayLike<T>);
  return [];
}

/** First and second element of a `std::tuple`/`std::pair` as JSROOT returns them. */
function tupleItem(value: unknown, index: number): unknown {
  if (Array.isArray(value)) return value[index];
  const obj = value as Record<string, unknown>;
  return obj[`_${index}`] ?? obj[index === 0 ? 'first' : 'second'];
}

/** Reads `podio_metadata` and the category list. */
export async function readMetadata(
  file: JsrootFile,
  warn: (message: string) => void = message => console.warn(message),
): Promise<FileMetadata> {
  const meta = await openDataset(file, METADATA_NAME, warn);
  if (!meta) return inferMetadata(file, warn);

  const names = [...meta.columns.keys()];
  const values = await meta.read(names, 0);

  const podioVersion = toVersion(values['PodioBuildVersion']);

  const datamodelVersions = new Map<string, Version>();
  for (const name of names) {
    if (!name.endsWith(VERSION_SUFFIX)) continue;
    const version = toVersion(values[name]);
    if (version) datamodelVersions.set(name.slice(0, -VERSION_SUFFIX.length), version);
  }

  const datamodels = new Map<string, DatamodelDefinition>();
  for (const entry of asArray(values['EDMDefinitions'])) {
    const name = String(tupleItem(entry, 0));
    try {
      datamodels.set(name, parseDatamodelDefinition(name, String(tupleItem(entry, 1))));
    } catch (error) {
      // costs only the definition-based layout of this datamodel's types;
      // current-format files infer it from the branch names
      warn(`Ignoring the stored definition of datamodel '${name}': ${String(error)}`);
    }
  }

  const categoryNames = new Set<string>();
  for (const name of asArray<string>(values['availableCategories'])) categoryNames.add(String(name));
  for (const name of names) {
    if (name.endsWith(COLL_INFO_SUFFIX)) categoryNames.add(name.slice(0, -COLL_INFO_SUFFIX.length));
  }

  const categories = new Map<string, CollectionInfo[]>();
  for (const category of categoryNames) {
    categories.set(category, collectionInfos(category, values));
  }

  return { podioVersion, datamodelVersions, datamodels, categories, hasMetadata: true };
}

/** One category's collections from whichever metadata form the file has. */
function collectionInfos(category: string, values: Record<string, unknown>): CollectionInfo[] {
  const info = asArray<unknown>(values[category + COLL_INFO_SUFFIX]);
  const idTable = values[category + ID_TABLE_SUFFIX];

  // RNTuple, podio <= 1.2: parallel vectors
  if (info.length > 0 && typeof info[0] === 'string') {
    const ids = asArray<number>(idTable).map(Number);
    const names = asArray<string>(values[`${category}_collectionNames`]).map(String);
    const subset = asArray<number>(values[`${category}_isSubsetCollections`]);
    const schema = asArray<number>(values[`schemaVersion_${category}`]);
    return info.map((type, i) => ({
      name: names[i],
      id: ids[i] >>> 0,
      type: String(type),
      isSubset: Boolean(subset[i]),
      schemaVersion: Number(schema[i] ?? 1),
    }));
  }

  // TTree, podio <= 1.2: names come from the CollectionIDTable
  const tableNames = new Map<number, string>();
  if (idTable && typeof idTable === 'object') {
    const table = idTable as { m_collectionIDs?: unknown; m_names?: unknown };
    const ids = asArray<number>(table.m_collectionIDs);
    const names = asArray<string>(table.m_names);
    ids.forEach((id, i) => tableNames.set(Number(id) >>> 0, String(names[i])));
  }

  return info.map(raw => {
    const item = raw as Record<string, unknown>;
    if ('collectionID' in item) {
      // podio >= 1.3: CollectionWriteInfo struct
      return {
        name: String(item['name']),
        id: Number(item['collectionID']) >>> 0,
        type: String(item['dataType']),
        isSubset: Boolean(item['isSubset']),
        schemaVersion: Number(item['schemaVersion'] ?? 1),
        storageType: item['storageType'] ? String(item['storageType']) : undefined,
      };
    }
    // tuple<id, type, isSubset[, schemaVersion]>
    const id = Number(tupleItem(item, 0)) >>> 0;
    const schema = item['_3'];
    return {
      name: tableNames.get(id) ?? `collection_${id}`,
      id,
      type: String(tupleItem(item, 1)),
      isSubset: Boolean(item['_2']),
      schemaVersion: schema === undefined ? 1 : Number(schema),
    };
  });
}

/**
 * Builds metadata for a file without `podio_metadata`: every TTree/RNTuple
 * except known non-podio keys is a category; its collections are the
 * `vector<...Data>` / `vector<podio::LinkData>` / subset (`X_objIdx`) columns.
 */
async function inferMetadata(file: JsrootFile, warn: (message: string) => void): Promise<FileMetadata> {
  const categories = new Map<string, CollectionInfo[]>();
  for (const key of file.fKeys) {
    const cls = keyClass(file, key.fName);
    if (cls !== 'TTree' && cls !== 'ROOT::RNTuple') continue;
    if (categories.has(key.fName)) continue;
    const dataset = await openDataset(file, key.fName, warn);
    if (dataset) categories.set(key.fName, inferCollections(dataset, streamedClassVersions(file)));
  }
  if (categories.size === 0) {
    throw new Error('No podio_metadata and no TTree or RNTuple in this file - it is not a podio file');
  }
  if (!categories.has('events') && categories.has('metadata')) {
    throw new Error('This looks like a pre-Frame podio file (podio < 0.16), which this reader does not support');
  }
  return {
    podioVersion: undefined,
    datamodelVersions: new Map(),
    datamodels: new Map(),
    categories,
    hasMetadata: false,
  };
}

export function inferCollections(dataset: Dataset, classVersions: ReadonlyMap<string, number> = new Map()): CollectionInfo[] {
  const infos: CollectionInfo[] = [];
  for (const [name, type] of dataset.columns) {
    if (name.startsWith('_')) continue;
    const data = type.match(/^vector<(.+)Data>$/);
    if (data) {
      const valueType = data[1];
      const collType = valueType === 'podio::Link' ? 'podio::LinkCollection' : `${valueType}Collection`;
      const schemaVersion = classVersions.get(`${valueType}Data`);
      infos.push({ name, id: collectionIdFromName(name), type: collType, isSubset: false, schemaVersion });
      continue;
    }
    if (name.endsWith('_objIdx') && /podio::ObjectID/.test(type)) {
      const collName = name.slice(0, -'_objIdx'.length);
      // type and schema version: those of the collection it points into, once read
      infos.push({ name: collName, id: collectionIdFromName(collName), type: '', isSubset: true, schemaVersion: undefined });
    }
  }
  return infos;
}
