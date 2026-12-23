"""Copies the frame trees of a podio file without podio_metadata, as trimmed
copies of production files often are: `python strip_metadata.py in.root out.root`."""
import sys
import ROOT

source = ROOT.TFile.Open(sys.argv[1])
target = ROOT.TFile.Open(sys.argv[2], "RECREATE")
for key in source.GetListOfKeys():
    if key.GetClassName() == "TTree" and key.GetName() != "podio_metadata":
        tree = source.Get(key.GetName())
        target.cd()
        tree.CloneTree(-1, "fast").Write()
target.Close()
