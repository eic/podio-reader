"""Same content as make_files.py, for podio 0.17 / EDM4hep 0.10: the event is
built in C++ (podio 0.17's Python bindings cannot pass Mutable objects to
relation setters under current cppyy); Associations replace Links."""
import sys
import ROOT
import podio
from podio.root_io import Writer

ROOT.gInterpreter.Declare('''
#include "podio/Frame.h"
#include "edm4hep/MCParticleCollection.h"
#include "edm4hep/TrackCollection.h"
#include "edm4hep/ReconstructedParticleCollection.h"
#include "edm4hep/SimTrackerHitCollection.h"
#include "edm4hep/ClusterCollection.h"
#include "edm4hep/MCRecoParticleAssociationCollection.h"
#include <vector>

podio::Frame mf_event(int i) {
  podio::Frame frame;
  edm4hep::MCParticleCollection mcs;
  std::vector<edm4hep::MutableMCParticle> mc;
  const int pdg[] = {23, 11, -11, 22, 22};
  const float charge[] = {0, -1, 1, 0, 0};
  for (int k = 0; k < 5; ++k) {
    auto p = mcs.create();
    p.setPDG(pdg[k]);
    p.setGeneratorStatus(1 + (k == 0));
    p.setSimulatorStatus(k);
    p.setCharge(charge[k]);
    p.setMass(0.1 * k + i);
    p.setTime(0.5 * k);
    p.setVertex({double(k), 2. * k, 3. * k + i});
    p.setMomentum({float(0.1 * k), float(0.2 * k), float(10. + k)});
    mc.push_back(p);
  }
  for (auto [parent, kid] : std::vector<std::pair<int,int>>{{0, 1}, {0, 2}, {2, 3}, {2, 4}}) {
    mc[parent].addToDaughters(mc[kid]);
    mc[kid].addToParents(mc[parent]);
  }

  edm4hep::SimTrackerHitCollection hits;
  for (int k = 0; k < 3; ++k) {
    auto h = hits.create();
    h.setCellID(k == 2 ? (1ULL << 62) + 1000 + k : 1000 + k);  // k == 2: above 2^53
    h.setEDep(0.01 * (k + 1));
    h.setPosition({double(k), double(k), double(k)});
    h.setMCParticle(mc[1 + k]);
  }

  edm4hep::TrackCollection trks;
  std::vector<edm4hep::MutableTrack> tr;
  for (int k = 0; k < 2; ++k) {
    auto t = trks.create();
    t.setType(k);
    t.setChi2(1.5 * k);
    t.setNdf(3);
    for (int j = 0; j <= k; ++j) {
      edm4hep::TrackState ts;
      ts.location = j;
      ts.D0 = 0.1 * j;
      t.addToTrackStates(ts);
    }
    t.addToSubdetectorHitNumbers(k + 2);
    tr.push_back(t);
  }
  tr[1].addToTracks(tr[0]);

  edm4hep::ReconstructedParticleCollection recos;
  std::vector<edm4hep::MutableReconstructedParticle> rp;
  for (int k = 0; k < 2; ++k) {
    auto r = recos.create();
    r.setType(11 * (1 - 2 * k));
    r.setEnergy(5. + k);
    r.setMomentum({1.f, 2.f, 3.f + k});
    r.addToTracks(tr[k]);
    rp.push_back(r);
  }

  edm4hep::MCRecoParticleAssociationCollection links;
  for (int k = 0; k < 2; ++k) {
    auto l = links.create();
    l.setRec(rp[k]);
    l.setSim(mc[1 + k]);
    l.setWeight(0.5 + 0.25 * k);
  }

  edm4hep::MCParticleCollection subset;
  subset.setSubsetCollection();
  subset.push_back(mc[3]);
  subset.push_back(mc[4]);

  frame.put(std::move(mcs), "MCParticles");
  frame.put(std::move(hits), "TrackerHits");
  frame.put(std::move(trks), "Tracks");
  frame.put(std::move(recos), "ReconstructedParticles");
  frame.put(std::move(links), "RecoMCLinks");
  frame.put(std::move(subset), "Photons");
  frame.put(edm4hep::ClusterCollection(), "EmptyClusters");
  frame.putParameter("eventNumber", 100 + i);
  frame.putParameter("weight", 0.25 * i);
  frame.putParameter("generator", std::string("make_files.py"));
  return frame;
}

podio::Frame mf_run() {
  podio::Frame run;
  run.putParameter("runNumber", 42);
  return run;
}
''')


def write(path, collections=None, n=3, runs=True):
    w = ROOT.podio.ROOTFrameWriter(path)
    for i in range(n):
        f = ROOT.mf_event(i)
        if collections is None:
            w.writeFrame(f, "events")
        else:
            w.writeFrame(f, "events", collections)
    if runs:
        w.writeFrame(ROOT.mf_run(), "runs")
    w.finish()


if __name__ == "__main__":
    out = sys.argv[1]
    write(f"{out}/edm4hep_ttree.root")
    write(f"{out}/edm4hep_dangling.root",
          ["TrackerHits", "ReconstructedParticles", "RecoMCLinks", "Photons"], n=2, runs=False)
