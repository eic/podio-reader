"""Writes small EDM4hep podio files that exercise every feature a generic reader needs:
OneToMany / OneToOne relations, VectorMembers, Links, subset collections, empty
collections, frame parameters, several events and a second category."""
import sys
import podio, edm4hep
from podio.root_io import Writer as RootWriter
try:
    from podio.root_io import RNTupleWriter
except ImportError:
    RNTupleWriter = None

def make_event(i):
    frame = podio.Frame()
    mcs = edm4hep.MCParticleCollection()
    mc = []
    # a small decay tree: 0 -> 1,2 ; 2 -> 3,4
    for k in range(5):
        p = mcs.create()
        mc.append(p)
        p.setPDG([23, 11, -11, 22, 22][k])
        p.setGeneratorStatus(1 + (k == 0))
        p.setSimulatorStatus(k)
        p.setCharge([0., -1., 1., 0., 0.][k])
        p.setMass(0.1 * k + i)
        p.setTime(0.5 * k)
        p.setVertex(edm4hep.Vector3d(k, 2 * k, 3 * k + i))
        p.setMomentum(edm4hep.Vector3d(0.1 * k, 0.2 * k, 10. + k))
    for parent, kids in [(0, [1, 2]), (2, [3, 4])]:
        for kid in kids:
            mc[parent].addToDaughters(mc[kid])
            mc[kid].addToParents(mc[parent])

    hits = edm4hep.SimTrackerHitCollection()
    for k in range(3):
        h = hits.create()
        h.setCellID((1 << 62) + 1000 + k if k == 2 else 1000 + k)  # k == 2: above 2^53
        h.setEDep(0.01 * (k + 1))
        h.setPosition(edm4hep.Vector3d(k, k, k))
        h.setParticle(mcs[1 + k])          # OneToOne relation

    trks = edm4hep.TrackCollection()
    tr = []
    for k in range(2):
        t = trks.create()
        tr.append(t)
        t.setType(k)
        t.setChi2(1.5 * k)
        t.setNdf(3)
        for j in range(k + 1):
            ts = edm4hep.TrackState()
            ts.location = j
            ts.D0 = 0.1 * j
            t.addToTrackStates(ts)           # VectorMember
        t.addToSubdetectorHitNumbers(k + 2)  # VectorMember
    tr[1].addToTracks(tr[0])             # OneToMany to the same collection

    recos = edm4hep.ReconstructedParticleCollection()
    for k in range(2):
        r = recos.create()
        rp = r
        r.setPDG(11 * (1 - 2 * k))
        r.setEnergy(5. + k)
        r.setMomentum(edm4hep.Vector3f(1., 2., 3. + k))
        r.addToTracks(trks[k])               # OneToMany to another collection

    links = edm4hep.RecoMCParticleLinkCollection()
    for k in range(2):
        l = links.create()
        l.setFrom(recos[k])
        l.setTo(mcs[1 + k])
        l.setWeight(0.5 + 0.25 * k)

    subset = edm4hep.MCParticleCollection()
    subset.setSubsetCollection()
    subset.push_back(mcs[3])
    subset.push_back(mcs[4])

    frame.put(mcs, "MCParticles")
    frame.put(hits, "TrackerHits")
    frame.put(trks, "Tracks")
    frame.put(recos, "ReconstructedParticles")
    frame.put(links, "RecoMCLinks")
    frame.put(subset, "Photons")
    frame.put(edm4hep.ClusterCollection(), "EmptyClusters")
    frame.put_parameter("eventNumber", 100 + i)
    frame.put_parameter("weight", 0.25 * i)
    frame.put_parameter("generator", "make_files.py")
    return frame

def write(writer_cls, path, n=3):
    w = writer_cls(path)
    for i in range(n):
        w.write_frame(make_event(i), "events")
    run = podio.Frame()
    run.put_parameter("runNumber", 42)
    w.write_frame(run, "runs")
    del w

if __name__ == "__main__":
    out = sys.argv[1]
    if len(sys.argv) <= 2:
        write(RootWriter, f"{out}/edm4hep_ttree.root")
    if len(sys.argv) <= 2:
        try:
            write(RNTupleWriter, f"{out}/edm4hep_rntuple.root")
        except Exception as e:
            print("no RNTuple:", type(e).__name__)

def write_dangling(path):
    """Relations into a collection that is NOT written (MCParticles dropped)."""
    w = RootWriter(path)
    for i in range(2):
        f = make_event(i)
        w.write_frame(f, "events", ["TrackerHits", "ReconstructedParticles", "RecoMCLinks", "Photons"])
    del w

if __name__ == "__main__" and len(sys.argv) > 2 and sys.argv[2] == "dangling":
    write_dangling(f"{sys.argv[1]}/edm4hep_dangling.root")


def write_bulk(path, n=4, hits_per_event=3000):
    """The make_event content plus a large calorimeter-hit collection, so that
    reading one small collection is visibly cheaper than reading the frame."""
    import random
    rng = random.Random(1)
    w = RootWriter(path)
    for i in range(n):
        frame = make_event(i)
        calo = edm4hep.SimCalorimeterHitCollection()
        for _ in range(hits_per_event):
            h = calo.create()
            h.setCellID(rng.getrandbits(48))
            h.setEnergy(rng.random())
            h.setPosition(edm4hep.Vector3f(rng.uniform(-1e3, 1e3), rng.uniform(-1e3, 1e3), rng.uniform(-3e3, 3e3)))
        frame.put(calo, "CaloHits")
        w.write_frame(frame, "events")
    del w


if __name__ == "__main__" and len(sys.argv) > 2 and sys.argv[2] == "bulk":
    write_bulk(f"{sys.argv[1]}/edm4hep_bulk.root")
