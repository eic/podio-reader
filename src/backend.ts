/**
 * The JSROOT access layer: one interface over podio's two ROOT backends.
 *
 * podio writes every frame category ('events', 'runs', ...) and its
 * 'podio_metadata' either as TTrees or as RNTuples, with the same top-level
 * names in both. `Dataset` hides the difference: list the top-level columns,
 * then read any subset of them for ONE entry in ONE pass. A single pass lets
 * JSROOT batch the baskets/pages of all requested columns into as few byte
 * range requests as possible; only those bytes are read, so multi-GB files
 * work from a local `File`, an http(s) URL or any JSROOT `FileProxy`.
 */

import { openFile } from 'jsroot/io';
import { TSelector, treeProcess } from 'jsroot/tree';

/** Anything JSROOT's `openFile` accepts: a URL or path, a `File`/`Blob`, an `ArrayBuffer`, a `FileProxy`. */
export type RootSource = string | Blob | ArrayBuffer | object;

/** One TTree or RNTuple of a podio file. */
export interface Dataset {
  readonly name: string;
  readonly kind: 'ttree' | 'rntuple';
  readonly entries: number;
  /** Top-level branch/field name -> its C++ type, `std::` prefixes removed. */
  readonly columns: ReadonlyMap<string, string>;
  /**
   * Reads the named columns of one entry in one pass. Names the dataset does
   * not have are left out of the result.
   */
  read(names: Iterable<string>, entry: number): Promise<Record<string, unknown>>;
}

/** The parts of a JSROOT file object this package uses. */
export interface JsrootFile {
  fKeys: Array<{ fName: string; fClassName: string; fCycle?: number }>;
  readObject(name: string): Promise<unknown>;
  getFileName?(): string;
  /** Read by JSROOT when the file is opened. */
  fStreamerInfos?: { arr?: Array<{ fName?: string; fClassVersion?: number } | null> };
}

/**
 * Class name -> class version, from the file's streamer infos (TTree files).
 * podio gives each `<Type>Data` struct its datatype's schema version as class
 * version, which stands in for the schema version when podio_metadata is missing.
 */
export function streamedClassVersions(file: JsrootFile): Map<string, number> {
  const versions = new Map<string, number>();
  for (const info of file.fStreamerInfos?.arr ?? []) {
    // the list also holds schema rules (TList) without a class name
    if (typeof info?.fName === 'string' && typeof info.fClassVersion === 'number') {
      versions.set(normalizeTypeName(info.fName), info.fClassVersion);
    }
  }
  return versions;
}

interface JsrootBranch {
  fName: string;
  fClassName?: string;
  fLeaves?: { arr?: Array<{ fTypeName?: string; _typename?: string }> };
}

interface JsrootTree {
  fEntries: number;
  fBranches?: { arr?: JsrootBranch[] };
}

interface RNTupleFieldDescriptor {
  fieldName: string;
  typeName: string;
  parentFieldId: number;
}

interface JsrootRNTuple {
  builder?: {
    fieldDescriptors?: RNTupleFieldDescriptor[];
    clusterGroups?: Array<{ minEntry: number | bigint; entrySpan: number | bigint }>;
    clusterSummaries?: Array<{ numEntries: number | bigint }>;
  };
}

/** `std::vector<std::int32_t>` -> `vector<int32_t>`: one spelling for both backends. */
export function normalizeTypeName(type: string): string {
  return type.replace(/std::/g, '').replace(/\s+/g, ' ').replace(/> >/g, '>>').trim();
}

/** ROOT basic-type leaves have no class name; map the common leaf types. */
function leafTypeName(branch: JsrootBranch): string {
  const leaf = branch.fLeaves?.arr?.[0];
  return leaf?.fTypeName ?? leaf?._typename ?? '';
}

/** Opens `source` with JSROOT. */
export async function openRootFile(source: RootSource): Promise<JsrootFile> {
  return (await openFile(source as never)) as JsrootFile;
}

/** The ROOT class of a top-level key, or undefined when the file has no such key. */
export function keyClass(file: JsrootFile, name: string): string | undefined {
  let best: { fClassName: string; fCycle?: number } | undefined;
  for (const key of file.fKeys) {
    if (key.fName === name && (!best || (key.fCycle ?? 0) > (best.fCycle ?? 0))) best = key;
  }
  return best?.fClassName;
}

/** Opens one TTree or RNTuple by name, or returns null when the file has neither under that name. */
export async function openDataset(
  file: JsrootFile,
  name: string,
  warn: (message: string) => void = message => console.warn(message),
): Promise<Dataset | null> {
  const cls = keyClass(file, name);
  if (cls === 'TTree' || cls === 'TNtuple') return openTTree(file, name);
  if (cls === 'ROOT::RNTuple') return openRNTuple(file, name, warn);
  if (cls === 'ROOT::Experimental::RNTuple') {
    throw new Error(
      `'${name}' is a pre-release (ROOT < 6.34) RNTuple, which JSROOT cannot read; ` +
        `convert the file with a current ROOT or write it as a TTree`,
    );
  }
  return null;
}

async function openTTree(file: JsrootFile, name: string): Promise<Dataset> {
  const tree = (await file.readObject(name)) as JsrootTree;
  const branches = tree.fBranches?.arr ?? [];
  const columns = new Map(
    branches.map(b => [b.fName, normalizeTypeName(b.fClassName || leafTypeName(b))] as [string, string]),
  );
  return {
    name,
    kind: 'ttree',
    entries: Number(tree.fEntries),
    columns,
    read: (names, entry) =>
      readWithSelector(columns, names, entry, selector =>
        treeProcess(tree, selector, { firstentry: entry, numentries: 1 }),
      ),
  };
}

async function openRNTuple(file: JsrootFile, name: string, warn: (message: string) => void): Promise<Dataset> {
  // loaded on demand: TTree-only users never fetch the RNTuple reader
  const { readHeaderFooter, rntupleProcess } = await import('jsroot/rntuple');
  const tuple = (await file.readObject(name)) as JsrootRNTuple;
  if (!tuple.builder?.fieldDescriptors) await readHeaderFooter(tuple);
  const descriptors = tuple.builder?.fieldDescriptors ?? [];
  const columns = new Map<string, string>();
  descriptors.forEach((field, index) => {
    if (field.parentFieldId === index) columns.set(field.fieldName, normalizeTypeName(field.typeName));
  });
  // The footer's cluster groups give the entry count; cluster summaries come
  // from the page lists, which newer JSROOT reads only when processing
  const groups = tuple.builder?.clusterGroups ?? [];
  const warned = new Set<string>();
  const warnOnce = (key: string, message: string) => {
    if (!warned.has(key)) {
      warned.add(key);
      warn(message);
    }
  };
  const entries = groups.length
    ? Math.max(...groups.map(g => Number(g.minEntry) + Number(g.entrySpan)))
    : (tuple.builder?.clusterSummaries ?? []).reduce((sum, c) => sum + Number(c.numEntries), 0);
  return {
    name,
    kind: 'rntuple',
    entries,
    columns,
    read: async (names, entry) => {
      const process = (selector: InstanceType<typeof TSelector>) =>
        rntupleProcess(tuple, selector, { firstentry: entry, numentries: 1 });
      return readNestedApart(columns, names, entry, process, warnOnce);
    },
  };
}

/**
 * Reads an RNTuple entry with its nested variable-length fields -
 * `vector<string>`, `vector<vector<T>>` - in a pass of their own. JSROOT
 * (7.11 to 7.12) throws reading such a field whose inner column holds no
 * elements: podio's `GPFloatKeys`/`GPFloatValues` when no event has float
 * parameters, for instance (seen from entry 1 on). Reading them apart, and
 * at the same time as the other columns, keeps that failure from costing a
 * second read of the other columns, which can be tens of MB. If their pass
 * fails, each is read alone; one that still fails is reported and reads as
 * empty. A failure of any other column is thrown.
 */
const NESTED_VARIABLE = /^vector<(vector<|string>)/;

async function readNestedApart(
  columns: ReadonlyMap<string, string>,
  names: Iterable<string>,
  entry: number,
  process: (selector: InstanceType<typeof TSelector>) => Promise<unknown>,
  warn: (key: string, message: string) => void,
): Promise<Record<string, unknown>> {
  const wanted = [...new Set(names)].filter(name => columns.has(name));
  const nested = wanted.filter(name => NESTED_VARIABLE.test(columns.get(name) ?? ''));
  const plain = wanted.filter(name => !nested.includes(name));
  const readNested = async (): Promise<Record<string, unknown>> => {
    if (nested.length === 0) return {};
    try {
      return await readWithSelector(columns, nested, entry, process);
    } catch {
      const each = await Promise.all(
        nested.map(name =>
          readWithSelector(columns, [name], entry, process).catch(error => {
            warn(name, `JSROOT cannot read RNTuple field '${name}' (entry ${entry}: ${String(error)}); ` +
              `it reads as empty where this happens - expected when the field holds no values`);
            return {};
          }),
        ),
      );
      return Object.assign({}, ...each);
    }
  };
  const [values, nestedValues] = await Promise.all([readWithSelector(columns, plain, entry, process), readNested()]);
  return Object.assign(values, nestedValues);
}

/**
 * Runs one JSROOT selector pass over a single entry and returns the requested
 * columns. Each column is read into a slot named by position, because JSROOT
 * would take dots in a column name as a path into the object.
 */
async function readWithSelector(
  columns: ReadonlyMap<string, string>,
  names: Iterable<string>,
  _entry: number,
  process: (selector: InstanceType<typeof TSelector>) => Promise<unknown>,
): Promise<Record<string, unknown>> {
  const slots = [...new Set(names)]
    .filter(name => columns.has(name))
    .map((name, i) => ({ name, slot: `v${i}` }));
  if (slots.length === 0) return {};
  const selector = new TSelector();
  for (const { name, slot } of slots) selector.addBranch(name, slot);
  let row: Record<string, unknown> = {};
  selector.Process = function (this: { tgtobj: Record<string, unknown> }) {
    row = Object.fromEntries(slots.map(({ name, slot }) => [name, this.tgtobj[slot]]));
  };
  await process(selector);
  return row;
}
