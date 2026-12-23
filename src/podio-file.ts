/**
 * `PodioFile`: a podio Frame file (TTree or RNTuple backend) opened through
 * JSROOT. Opening reads the key list, the streamer info and `podio_metadata`;
 * each `readFrame` then reads only the columns of the requested collections
 * for that one entry.
 *
 *   const file = await PodioFile.open(fileOrUrl);
 *   file.collections('events');             // names, IDs, types
 *   const frame = await file.readFrame(0);  // objects, relations as ObjectIDs
 *   const json = await file.readEventJson(0); // edm4hep2json's event format
 */

import { Dataset, JsrootFile, RootSource, openDataset, openRootFile, streamedClassVersions } from './backend.js';
import { DatamodelDefinition, DatatypeDef, parseDatamodelDefinition } from './datamodel.js';
import { ObjectID, PARAMETER_COLUMNS, PodioCollection, PodioFrame, buildCollection, buildParameters, makeFrame } from './frame.js';
import { PodioJsonEvent, PodioJsonOptions, toPodioJson } from './json.js';
import { CollectionLayout, findDatatype, layoutCollections } from './layout.js';
import { CollectionInfo, FileMetadata, inferCollections, readMetadata } from './metadata.js';
import { Version, isOlderThan, versionString } from './version.js';
import { ReadCacheStats, cacheReads } from './read-cache.js';

export interface PodioFileOptions {
  /** Where recoverable problems are reported; default `console.warn`. */
  readonly onWarning?: (message: string) => void;
  /**
   * Lay collections out from the datamodel definitions stored in the file
   * (default true). false infers relations and vector members from the branch
   * names alone, as for datamodels that store no definition; files written by
   * podio < 0.16.99 need the definitions.
   */
  readonly useStoredDefinitions?: boolean;
  /**
   * Datamodel definitions to use where the file stores none, by datamodel
   * name: the JSON podio stores in `EDMDefinitions` (as text or parsed).
   * Files written by podio before 0.16.03 store no definitions, and those
   * before 0.16.99 need them to name their relations.
   */
  readonly datamodels?: Readonly<Record<string, string | object>>;
  /**
   * Bytes of the file kept in memory between reads (default 256 MiB; 0: none),
   * so that neighbouring entries do not fetch the same baskets or pages again.
   * Not used for an `ArrayBuffer` source, which is in memory already.
   */
  readonly cacheBytes?: number;
}

export interface ReadFrameOptions {
  /** Frame category; default `events`. */
  readonly category?: string;
  /** Collections to read; default all. Unknown names are ignored. */
  readonly collections?: Iterable<string>;
}

export interface ReadJsonOptions extends ReadFrameOptions {
  /** See PodioJsonOptions.relationIds; default 'podio'. */
  readonly relationIds?: 'podio' | 'raw';
  /**
   * See PodioJsonOptions.layout; default 'current'. 'auto': the layout of the
   * edm4hep2json of the podio that wrote the file ('legacy' below podio 1.1).
   */
  readonly layout?: 'current' | 'legacy' | 'auto';
}

interface CategoryState {
  readonly dataset: Dataset;
  readonly infos: readonly CollectionInfo[];
  readonly layouts: ReadonlyMap<string, CollectionLayout>;
}

export class PodioFile {
  private readonly categoryStates = new Map<string, Promise<CategoryState>>();

  private constructor(
    /** The JSROOT file; exposed for reading non-podio content of the same file. */
    readonly rootFile: JsrootFile,
    readonly metadata: FileMetadata,
    /** Name of the source: the URL/path or the File name. */
    readonly sourceName: string,
    private readonly warn: (message: string) => void,
    private readonly useDefinitions: boolean,
    private readonly supplied: ReadonlyMap<string, DatamodelDefinition>,
    /** How the read cache (PodioFileOptions.cacheBytes) is used. */
    readonly cacheStats: Readonly<ReadCacheStats>,
  ) {}

  /** Opens a podio file: a URL or path, a `File`/`Blob`, an `ArrayBuffer` or a JSROOT `FileProxy`. */
  static async open(source: RootSource, options: PodioFileOptions = {}): Promise<PodioFile> {
    const warn = options.onWarning ?? ((message: string) => console.warn(message));
    const rootFile = await openRootFile(source);
    const cacheStats = cacheReads(
      rootFile as unknown as Parameters<typeof cacheReads>[0],
      source instanceof ArrayBuffer ? 0 : (options.cacheBytes ?? 256 * 1024 * 1024),
    );
    const metadata = await readMetadata(rootFile, warn);
    const name =
      typeof source === 'string'
        ? source
        : ((source as { name?: string }).name ?? rootFile.getFileName?.() ?? 'unknown.root');
    const supplied = new Map(
      Object.entries(options.datamodels ?? {}).map(([model, definition]) => [
        model,
        parseDatamodelDefinition(model, typeof definition === 'string' ? definition : JSON.stringify(definition)),
      ]),
    );
    return new PodioFile(rootFile, metadata, name, warn, options.useStoredDefinitions ?? true, supplied, cacheStats);
  }

  /**
   * The JSON layout of the edm4hep2json built with the podio that wrote this
   * file: 'legacy' for podio < 1.1. Files without a podio version (no
   * podio_metadata) count as current.
   */
  get edm4hep2jsonLayout(): 'current' | 'legacy' {
    const v = this.metadata.podioVersion;
    return v && isOlderThan(v, 1, 1, 0) ? 'legacy' : 'current';
  }

  /** podio version that wrote the file (undefined for files without metadata). */
  get podioVersion(): Version | undefined {
    return this.metadata.podioVersion;
  }

  /** Frame categories: `events`, `runs`, ... */
  get categories(): string[] {
    return [...this.metadata.categories.keys()];
  }

  /** The collections of a category as its metadata lists them. */
  collections(category = 'events'): readonly CollectionInfo[] {
    return this.metadata.categories.get(category) ?? [];
  }

  /** The definition of a datatype from the file's stored datamodels, e.g. `edm4hep::MCParticle`. */
  datatype(type: string): DatatypeDef | undefined {
    return findDatatype(this.metadata.datamodels, type) ?? findDatatype(this.supplied, type);
  }

  /** Number of entries (frames) of a category. */
  async entries(category = 'events'): Promise<number> {
    return (await this.category(category)).dataset.entries;
  }

  /** Storage backend of a category. */
  async backend(category = 'events'): Promise<'ttree' | 'rntuple'> {
    return (await this.category(category)).dataset.kind;
  }

  /** How a collection is laid out on disk (column names, relations, vector members). */
  async layout(name: string, category = 'events'): Promise<CollectionLayout | undefined> {
    return (await this.category(category)).layouts.get(name);
  }

  /**
   * Without podio_metadata a subset collection's type is unknown until its
   * ObjectIDs are read: take it from the collection they point into.
   */
  private typeSubsetsFromTargets(
    collections: Map<string, PodioCollection>,
    layouts: ReadonlyMap<string, CollectionLayout>,
  ): void {
    const byId = new Map([...layouts.values()].map(l => [l.info.id, l.info]));
    for (const [name, collection] of collections) {
      if (!collection.isSubset || collection.type) continue;
      const first = collection.elements[0] as ObjectID | undefined;
      const target = first && byId.get(first.collectionID);
      if (!target || target.isSubset) continue;
      collections.set(name, {
        ...collection,
        type: target.type,
        valueType: target.type.replace(/Collection$/, ''),
        schemaVersion: target.schemaVersion,
      });
    }
  }

  /** Reads one frame: the requested collections and the frame parameters. */
  async readFrame(entry: number, options: ReadFrameOptions = {}): Promise<PodioFrame> {
    const categoryName = options.category ?? 'events';
    const state = await this.category(categoryName);
    if (!Number.isInteger(entry) || entry < 0 || entry >= state.dataset.entries) {
      throw new RangeError(
        `Entry ${entry} is outside of '${categoryName}': it holds ${state.dataset.entries} entries`,
      );
    }
    const wanted = options.collections ? new Set(options.collections) : undefined;
    const layouts = [...state.layouts.values()].filter(l => !wanted || wanted.has(l.info.name));

    const columns = new Set<string>(PARAMETER_COLUMNS);
    for (const layout of layouts) {
      columns.add(layout.dataColumn);
      for (const r of layout.relations) columns.add(r.column);
      for (const v of layout.vectorMembers) columns.add(v.column);
    }
    const values = await state.dataset.read(columns, entry);

    const collections = new Map<string, PodioCollection>();
    for (const layout of layouts) {
      // a collection listed in the metadata but absent from this tree (e.g.
      // empty categories of some writers) reads as empty
      collections.set(layout.info.name, buildCollection(layout, values));
    }
    this.typeSubsetsFromTargets(collections, state.layouts);
    return makeFrame(categoryName, entry, collections, buildParameters(values));
  }

  /**
   * Reads one frame and renders it as edm4hep2json does (see toPodioJson).
   * Relations to collections that exist in the category but were not
   * requested stay resolvable, as they would in podio.
   */
  async readEventJson(entry: number, options: ReadJsonOptions = {}): Promise<PodioJsonEvent> {
    const categoryName = options.category ?? 'events';
    const frame = await this.readFrame(entry, options);
    const known = new Map<number, number | undefined>();
    for (const info of this.collections(categoryName)) known.set(info.id, undefined);
    for (const c of frame.collections.values()) known.set(c.id, c.elements.length);
    const edm4hep = this.metadata.datamodelVersions.get('edm4hep');
    const jsonOptions: PodioJsonOptions = {
      podioVersion: this.podioVersion && versionString(this.podioVersion),
      edm4hepVersion: edm4hep && versionString(edm4hep),
      knownCollections: known,
      relationIds: options.relationIds,
      layout: options.layout === 'auto' ? this.edm4hep2jsonLayout : options.layout,
    };
    return toPodioJson(frame, jsonOptions);
  }

  /**
   * Several events in edm4hep2json's file format: `{"Event <entry>": {...}}`.
   * Default: every entry of the category.
   */
  async readEventsJson(entries?: Iterable<number>, options: ReadJsonOptions = {}): Promise<Record<string, PodioJsonEvent>> {
    const list = entries ? [...entries] : [...Array(await this.entries(options.category)).keys()];
    const out: Record<string, PodioJsonEvent> = {};
    for (const entry of list) out[`Event ${entry}`] = await this.readEventJson(entry, options);
    return out;
  }

  private category(name: string): Promise<CategoryState> {
    let state = this.categoryStates.get(name);
    if (!state) {
      state = this.openCategory(name);
      this.categoryStates.set(name, state);
      state.catch(() => this.categoryStates.delete(name));
    }
    return state;
  }

  private async openCategory(name: string): Promise<CategoryState> {
    const dataset = await openDataset(this.rootFile, name, this.warn);
    if (!dataset) {
      throw new Error(`No frame category '${name}' in ${this.sourceName}; it has: ${this.categories.join(', ') || 'none'}`);
    }
    const infos = this.metadata.categories.get(name) ?? inferCollections(dataset, streamedClassVersions(this.rootFile));
    const definitions = new Map(this.supplied);
    if (this.useDefinitions) for (const [n, d] of this.metadata.datamodels) definitions.set(n, d);
    const layouts = layoutCollections(infos, dataset.columns, definitions, this.metadata.podioVersion);
    return { dataset, infos, layouts: new Map(layouts.map(l => [l.info.name, l])) };
  }
}
