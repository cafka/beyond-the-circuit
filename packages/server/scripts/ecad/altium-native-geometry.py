"""Altium PcbDoc for registration, as Inside the Circuit does (board-library/enrichment.mjs -> prepare-board-surfaces.py).

ITC passes a ZIP holding exactly one PcbDoc to its registration scripts; ecad-geometry.py read_ecad reads the native
records there, and a curved board outline is used only through its vertices as registration landmarks. This wrapper
(no vendored file is modified) packs the given PcbDoc into such a ZIP and writes the geometry in the reader-geometry
shape the server expects (outline, components, pads, bodies).

Usage: python altium-native-geometry.py <design.pcbdoc> <vendor-board-library-dir> <output-dir>
Writes <output-dir>/design.zip and <output-dir>/geometry.json.
"""
import importlib.util, json, sys, zipfile
from pathlib import Path

source, library, out = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
out.mkdir(parents=True, exist_ok=True)
archive = out / "design.zip"
with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as z:
    z.write(source, "design.PcbDoc")
sys.path.insert(0, str(library))
spec = importlib.util.spec_from_file_location("ecad_geometry", library / "ecad-geometry.py")
ec = importlib.util.module_from_spec(spec); spec.loader.exec_module(ec)
data = ec.read_ecad(str(archive))
if len(data.get("outline") or []) < 3:
    raise SystemExit("ValueError: source_outline_missing_or_invalid")
geometry = {
    "sourceFormat": "altium_pcbdoc",
    "outline": data["outline"],
    "cutouts": [],
    "drillSlots": [],
    "components": [
        {"index": c["index"], "designator": c.get("designator"), "description": c.get("description"), "value": c.get("value"),
         "footprint": c.get("footprint"), "side": c.get("side"), "center": c["center"], "rotation": c.get("rotation")}
        for c in data["components"]
    ],
    "pads": [
        {"component": p.get("component"), "center": p["center"], "size": p.get("size"), "rotation": p.get("rotation"), "hole": p.get("hole")}
        for p in data["pads"]
    ],
    "thicknessMm": None,
    "thicknessBasis": None,
    "omissions": (["curved_outline_vertices_used_as_registration_landmarks"] if data.get("curvedOutline") else []),
    "bodies": [{"component": b["component"], "modelType": b.get("modelType")} for b in data["bodies"]],
    "curvedOutline": bool(data.get("curvedOutline")),
}
(out / "geometry.json").write_text(json.dumps(geometry), encoding="utf-8")
