# podio-reader

Reads [podio](https://github.com/AIDASoft/podio) Frame files: EDM4hep or any other podio datamodel, stored as TTree or RNTuple. Works in the
browser and in node, through the [JSROOT](https://github.com/root-project/jsroot)
API. Plain worker-safe TypeScript, with no ROOT and no C++ dictionaries.

```ts
import { PodioFile } from 'podio-reader';   // peer dependency: jsroot >= 7.11

const file = await PodioFile.open(fileOrUrl);   // File, http(s) URL, node path, or rangeSource(...)
file.categories;                                  // ['events', 'runs']
file.collections('events');                       // [{ name, id, type, isSubset, schemaVersion }, ...]
await file.entries();                             // number of events

const frame = await file.readFrame(0, { collections: ['MCParticles'] });
const mc = frame.collections.get('MCParticles')!;
const p = mc.elements[2];                         // { PDG, momentum: {x,y,z}, ..., parents: ObjectID[], daughters: ObjectID[] }
frame.resolve(p.parents[0]);                      // { collection, object }
frame.parameters.int.eventNumber;                 // frame parameters

const event = await file.readEventJson(0);        // edm4hep2json's event format
const events = await file.readEventsJson([0, 1]); // { "Event 0": ..., "Event 1": ... }
```

## In the browser without a bundler

The package is plain ES modules. An import map is enough, for instance with
unpkg:

```html
<script type="importmap">
{ "imports": {
  "podio-reader":   "https://unpkg.com/podio-reader@0.1.0/dist/index.js",
  "jsroot/io":      "https://unpkg.com/jsroot@7.11.2/modules/io.mjs",
  "jsroot/tree":    "https://unpkg.com/jsroot@7.11.2/modules/tree.mjs",
  "jsroot/rntuple": "https://unpkg.com/jsroot@7.11.2/modules/rntuple.mjs"
} }
</script>
<script type="module">
  import { PodioFile } from 'podio-reader';
  const file = await PodioFile.open(pickedFile);   // a File from <input type="file">
  console.log(await file.readEventJson(0));
</script>
```

## Objects

`readFrame` returns plain objects:

| podio            | element field                                          |
|------------------|--------------------------------------------------------|
| member           | the value; components are nested objects               |
| vector member    | array                                                  |
| OneToOne relation  | `ObjectID` `{ index, collectionID }`                 |
| OneToMany relation | `ObjectID[]`                                         |
| `podio::Link`    | `{ weight, from: ObjectID, to: ObjectID }`             |
| subset collection | its elements are the `ObjectID`s of the referenced objects |
| `podio::UserDataCollection<T>` | its elements are the values              |

- Relations keep the IDs stored in the file. An unset relation is
  `{ index: -2, collectionID: 0 }`.
- `frame.resolve(id)` returns the referenced object. It returns `undefined`
  for an unset relation or for a collection that was not written or not read.
- 64-bit integers up to 2^53 are numbers. Above that, TTree files give
  `BigInt`. Use `bigintReplacer` with `JSON.stringify`.

## edm4hep2json output

`readEventJson` / `readEventsJson` produce the JSON that podio's `to_json`
writes and EDM4hep's `edm4hep2json` saves. Consumers of those files, such as
eede and Phoenix's `Edm4hepJsonLoader`, can therefore read events straight
from ROOT files. As in podio's JSON:

- a OneToOne relation is an array of one `ObjectID`;
- a link's `from`/`to` is a single `ObjectID`;
- an ID that resolves to no written collection becomes
  `{collectionID: 4294967295, index: -1}`. Pass `relationIds: 'raw'` to keep
  the stored IDs instead.

`src/parity.spec.ts` compares every event of the test files against real
`edm4hep2json` output, value by value. There are three deliberate
differences:

- Every collection type is converted. `edm4hep2json` skips types outside
  EDM4hep, such as EDM4eic.
- `edm4hepVersion` is the version recorded in the file, not the converter's
  build version.
- `collSchemaVersion` and `isSubsetColl` are always written. Older
  `edm4hep2json` versions omit them.

### Older layout: `layout: 'legacy'`

podio 1.1 changed two rules in its `to_json` templates. The `edm4hep2json`
built with podio <= 1.0 writes:
- a OneToOne relation as a bare `ObjectID`, not an array of one;
- a subset collection as the referenced objects themselves, not their IDs.

| `layout` | output |
|---|---|
| `'current'` (default) | podio >= 1.1's layout, whatever podio wrote the file |
| `'legacy'` | podio <= 1.0's layout. Where a subset's target collection was not read or an ID does not resolve, the entry stays an `ObjectID` (that `edm4hep2json` crashes there) |
| `'auto'` | the layout of the `edm4hep2json` of the podio that wrote the file: `'legacy'` below podio 1.1 (`file.edm4hep2jsonLayout`) |

```ts
const event = await file.readEventJson(0, { layout: 'auto' });
```

The parity spec reads the podio 0.17 file with `'auto'` and compares it with
that podio's `edm4hep2json` output. One more difference there:
`edm4hepVersion` is that converter's own build version. podio < 1.0 records
no datamodel version in the file, so this package omits the field.

## Only the requested bytes are read

Opening a file reads:
- the key list;
- the streamer info;
- `podio_metadata`;
- the TTree or RNTuple header of a category, on first use.

`readFrame` then reads only the baskets or pages of the requested entry and
collections, in a single JSROOT pass, so multi-GB files work from a local file
or over HTTP. Measured on `test-data/podio-1.10_bulk.edm4hep.root` (325 kB;
4 events of 8 collections, one of them 3000 SimCalorimeterHits per event):

| step | bytes read |
|---|---|
| open (keys, streamer info, `podio_metadata`) | 33 kB |
| first read: `events` tree header | 21 kB |
| one event, `MCParticles` only | 5 kB |
| one event, all collections | 132 kB |

### RNTuple pages, and the read cache

For RNTuple files, JSROOT (7.11–7.12) reads **every page of the cluster** for
the columns of vectors - all of podio's collections - whichever entry is
wanted. Writers often put all entries of a file in one cluster: then one
event's `MCParticles` costs the whole column. In an ePIC DIS reconstruction
file (100 events, 35 MB) that is 15.9 MB.

So `PodioFile` keeps the bytes it fetched, up to `cacheBytes` (default 256 MiB,
least recently used out first; `0` turns it off). Reading the next entries of
a cluster or a TTree basket then fetches nothing; JSROOT still decompresses
them on each read. `file.cacheStats` counts hits, misses and bytes held.

Measured on that DIS file, `MCParticles` only, over HTTP with 100 ms per
request:

| | event 0 | each next event |
|---|---|---|
| podio-reader 0.2.0 | 15.9 MB, 0.7 s | 31.6 MB, 1.4 s |
| with the cache, nested fields read apart | 15.9 MB, 0.8 s | 0 MB, 0.2 s |

### Other transports

`rangeSource({ name, size, fetchRanges, close? })` turns any transport that
returns byte ranges into a source for `PodioFile.open`: an XRootD-over-HTTP
gateway, a cache, an authenticated fetch. `fetchRanges` receives every range
one read needs at once, so a multi-range transport can serve them in one
round trip.

## What is supported

| on disk | status |
|---|---|
| TTree, podio >= 1.3 (struct `CollectionTypeInfo`) | tested (podio 1.10, EDM4hep 1.3) |
| TTree, podio 0.16.4–1.2 (tuple `CollectionTypeInfo` + `idTable`) | tested (podio 1.2, EDM4hep 0.99.1) |
| RNTuple (ROOT >= 6.34 format), podio >= 1.3 | tested (podio 1.10). See limitations. |
| RNTuple, podio 1.3–1.6 | checked (EDM4hep 0.99.1–0.99.4 official files) |
| RNTuple, podio <= 1.2 metadata layout | implemented, untested |
| Frame parameters, `GP*` branches (podio >= 0.99.99) | tested |
| TTree, podio 0.16.4–0.17 (tuple metadata, `PARAMETERS`, no datamodel versions) | tested (podio 0.17.4, EDM4hep 0.10.5) |
| Frame parameters, `PARAMETERS` object (podio < 0.99.99) | tested (podio 0.17.4) |
| Index-based branch names (`Coll#0`, podio < 0.16.99) | checked (podio 0.16–0.16.06 official files) |
| No stored datamodel definition (podio < 0.16.03) | pass `datamodels` to `open`; checked against the branches |
| Files without `podio_metadata` (trimmed copies) | tested. See below. |
| Datamodels that store no definition | tested. Relations and vector members are inferred from branch names. |
| Pre-Frame podio files (< 0.16), pre-release RNTuple | not supported (clear error) |

### Files without `podio_metadata`

Collections are inferred from the branches:
- collection IDs are recomputed from the names, as podio does (MurmurHash3);
- TTree schema versions come from the `<Type>Data` class versions in the
  streamer info;
- a subset collection's type comes from the collection its ObjectIDs point
  into.

What the branches do not record is left out rather than guessed:
- `podioVersion` and `edm4hepVersion`;
- a link collection's From/To types (`collType` is `podio::LinkCollection`);
- RNTuple schema versions.

Otherwise the JSON equals `edm4hep2json`'s for the same file. This is pinned
by `podio-1.10_no-metadata` in `parity.spec.ts`.

### Supplying datamodel definitions

```ts
const file = await PodioFile.open(source, { datamodels: { edm4hep: definitionJson } });
```

The definitions are the JSON that podio stores in `EDMDefinitions`, as text
or parsed. They are used for the datamodels the file does not store.

- Files from podio < 0.16.03 store none. Their index-based branch names cannot
  be read without one.
- The reader checks a definition against the branches. A definition from
  another version of the datamodel is rejected instead of mislabelling
  relations.

## Known limitations

These come from JSROOT 7.11.2–7.12 and its master branch as of 2026-12.

- **RNTuple 64-bit integers lose precision above 2^53.** JSROOT's RNTuple
  reader converts them with `Number()`. TTree reading returns the exact
  `BigInt`. Detector `cellID`s with high bits set are affected. This is pinned
  in `parity.spec.ts`.
- **RNTuple nested fields with no values.** Fields such as `vector<string>` or
  `vector<vector<T>>` (for example podio's `GPFloatKeys` when no event has
  float parameters) make JSROOT throw from entry 1 on. The reader reads these
  fields in a pass of their own, alongside the other columns, so their failure
  doesn't cost a second read of the rest. If that pass fails, it reads them
  one by one. Fields that still fail read as empty, and the reader warns once
  per field.
- **RNTuple pages of vector columns.** JSROOT reads all pages of a cluster for
  them, whichever entry is wanted (see above).

## Tests

```bash
npm ci
npm run fetch-official-test-files   # optional: podio's and EDM4hep's own test files; their specs skip without them
                                    # (behind an HTTPS proxy: NODE_USE_ENV_PROXY=1, Node >= 22.21)
npm test
npm run build                       # tsc -> dist/
```

`test-data/README.md` explains how the test files and reference JSON were
produced: podio and EDM4hep built against the `ROOT` wheel from PyPI, with
`make_files.py` and `edm4hep2json`. The official files are listed, with
their MD5s, in `test-data/official-files.json`. They come from
`key4hep.web.cern.ch/testFiles`, where podio's and EDM4hep's CMake
`ExternalData` fetch them.

## Releasing

1. Set `"version"` in `package.json`. Commit it and push.
2. Tag it and push the tag. For example, for version 0.1.0:

   ```bash
   git tag v0.1.0
   git push origin v0.1.0
   ```

`.github/workflows/release.yaml` does the rest:
- checks that the tag matches the version;
- runs the typecheck and the tests;
- publishes the tarball to npm with provenance (dist-tag `next` for
  prerelease versions);
- creates a GitHub Release with the same tarball attached.

npm authentication:
- The first release needs an npm automation token in the repository secret
  `NPM_TOKEN`.
- Afterwards, configure npm trusted publishing for `eic/podio-reader` with
  workflow `release.yaml`. Then remove the secret.
