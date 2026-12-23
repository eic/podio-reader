# podio-reader test files

Each `*.edm4hep.root` here was written by `make_files.py` with real podio and
EDM4hep. Its `*.edm4hep2json.json` was produced from the ROOT file by that
EDM4hep's `edm4hep2json`. `src/parity.spec.ts` compares the reader's JSON
against those references, value by value.

| file | podio | EDM4hep | backend | content |
|---|---|---|---|---|
| `podio-1.10_ttree` | 1.10.0 | 1.3.1 | TTree | 3 events + 1 `runs` frame |
| `podio-1.10_rntuple` | 1.10.0 | 1.3.1 | RNTuple | same content |
| `podio-1.10_dangling` | 1.10.0 | 1.3.1 | TTree | 2 events written without `MCParticles` and `Tracks` |
| `podio-1.2_ttree` | 1.2.0 | 0.99.1 | TTree | 3 events + 1 `runs` frame |
| `podio-1.2_dangling` | 1.2.0 | 0.99.1 | TTree | as above |
| `podio-0.17_ttree` | 0.17.4 | 0.10.5 | TTree | 3 events + 1 `runs` frame, from `make_files_017.py` |
| `podio-1.10_no-metadata` | 1.10.0 | 1.3.1 | TTree | `podio-1.10_ttree` without `podio_metadata` (`strip_metadata.py`); compared against that file's reference |
| `podio-1.10_bulk` | 1.10.0 | 1.3.1 | TTree | 4 events, the usual content plus 3000 SimCalorimeterHits each; no reference JSON (3.3 MB), used for the partial-read test |

`podio-0.17_ttree` has an MCRecoParticleAssociation collection instead of the
link collection, and its ReconstructedParticles have `type` instead of `PDG`.
Its event is built in C++ through cling, because podio 0.17's Python bindings
cannot pass Mutable objects to relation setters under current cppyy. There is
no 0.17 dangling file, because that version of `edm4hep2json` segfaults on
relations into unwritten collections.

Each event contains:
- an MCParticle decay tree (OneToMany `parents`/`daughters`);
- SimTrackerHits with a OneToOne `particle`, where hit 2 has a `cellID` above 2^53;
- Tracks with the vector members `trackStates` and `subdetectorHitNumbers`, and a OneToMany to the same collection;
- ReconstructedParticles with a OneToMany to Tracks and an unset OneToOne `decayVertex`;
- a RecoMCParticleLink collection;
- a subset collection `Photons`;
- an empty `ClusterCollection`;
- int, double and string frame parameters.

## Regenerating

These files were made in a Linux container:

1. ROOT from PyPI (`pip install ROOT`, 6.42). Its cling looks for a compiler
   named `manylinux-gcc-wrapper`; a script on `PATH` that runs `g++ "$@"` is
   enough.
2. podio and EDM4hep built from their git tags against it, with
   `-DCMAKE_CXX_STANDARD=20`. podio 1.10 needs fmt >= 10.
   - The 1.2 stack is podio `v01-02` (with `ENABLE_RNTUPLE=OFF`) and EDM4hep
     `v00-99-01`.
   - The 0.17 stack is podio `v00-17-04` (with `ENABLE_RNTUPLE=OFF`) and
     EDM4hep `v00-10-05`.
   - The scratch installs of podio 1.2 and 0.17 also needed the type check in
     `podio/frame.py` (`_is_collection_base`) relaxed, because current cppyy
     changed `repr`.
3. Then:

   ```bash
   python make_files.py <outdir>              # edm4hep_ttree.root, edm4hep_rntuple.root (podio >= 1.3)
   python make_files.py <outdir> dangling     # edm4hep_dangling.root
   python make_files.py <outdir> bulk         # edm4hep_bulk.root
   python make_files_017.py <outdir>          # podio 0.17: edm4hep_ttree.root
   python strip_metadata.py podio-1.10_ttree.edm4hep.root podio-1.10_no-metadata.edm4hep.root
   edm4hep2json -o <name>.edm4hep2json.json <name>.edm4hep.root
   ```
