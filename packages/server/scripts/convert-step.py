#!/usr/bin/env python3
"""Board-neutral STEP/IGES to GLB conversion using cadquery-ocp.

The caller owns artifact storage, authorization, budgets, and durable provenance.
This process verifies its immutable source checksum, preserves XCAF names/colors,
tessellates imported shapes, converts millimetres to metres and Z-up to Y-up,
and emits one bounded JSON receipt beside the GLB and on stdout.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import sys
import time
from pathlib import Path
from typing import Any

CONVERTER_ID = "btc-python-ocp-step-glb"
CONVERTER_VERSION = "1.1.0"
PARAMETER_VERSION = "2.0"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Convert one STEP/IGES artifact to binary glTF")
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--input-format", required=True, choices=("step", "stp", "iges", "igs"))
    parser.add_argument("--expected-source-sha256", required=True)
    parser.add_argument("--receipt", required=True)
    parser.add_argument("--linear-deflection-mm", type=float, default=0.10)
    parser.add_argument("--angular-deflection-rad", type=float, default=0.35)
    return parser.parse_args()


def require_safe_paths(input_path: Path, output_path: Path, receipt_path: Path) -> None:
    if not input_path.is_file():
        raise ValueError("input is not a regular file")
    if output_path == input_path or receipt_path in (input_path, output_path):
        raise ValueError("input, output, and receipt paths must be distinct")
    if output_path.suffix.lower() != ".glb" or receipt_path.suffix.lower() != ".json":
        raise ValueError("output must be .glb and receipt must be .json")
    if output_path.parent != receipt_path.parent:
        raise ValueError("output and receipt must share the private working directory")


def ocp_version() -> str:
    import OCP  # type: ignore[import-not-found]

    return str(getattr(OCP, "__version__", "7.9.3.1"))


def new_document() -> Any:
    from OCP.TCollection import TCollection_ExtendedString  # type: ignore[import-not-found]
    from OCP.TDocStd import TDocStd_Document  # type: ignore[import-not-found]
    from OCP.XCAFApp import XCAFApp_Application  # type: ignore[import-not-found]

    document = TDocStd_Document(TCollection_ExtendedString("btc-cad-document"))
    application = XCAFApp_Application.GetApplication_s()
    application.NewDocument(TCollection_ExtendedString("BinXCAF"), document)
    return document


def read_xcaf(path: Path, input_format: str, document: Any) -> None:
    if input_format in ("step", "stp"):
        from OCP.STEPCAFControl import STEPCAFControl_Reader  # type: ignore[import-not-found]

        reader = STEPCAFControl_Reader()
    else:
        from OCP.IGESCAFControl import IGESCAFControl_Reader  # type: ignore[import-not-found]

        reader = IGESCAFControl_Reader()
    for mode in ("SetColorMode", "SetNameMode", "SetLayerMode"):
        setter = getattr(reader, mode, None)
        if setter is not None:
            setter(True)
    status = reader.ReadFile(os.fspath(path))
    from OCP.IFSelect import IFSelect_RetDone  # type: ignore[import-not-found]

    if status != IFSelect_RetDone:
        raise ValueError("OpenCascade could not read the CAD source")
    if not reader.Transfer(document):
        raise ValueError("OpenCascade could not transfer the CAD source into XCAF")


def label_name(label: Any) -> str | None:
    from OCP.TDataStd import TDataStd_Name  # type: ignore[import-not-found]

    attribute = TDataStd_Name()
    if label.FindAttribute(TDataStd_Name.GetID_s(), attribute):
        value = attribute.Get().ToExtString().strip()
        return value or None
    return None


def mesh_and_diagnose(document: Any, linear: float, angular: float) -> dict[str, Any]:
    from OCP.BRep import BRep_Tool  # type: ignore[import-not-found]
    from OCP.BRepMesh import BRepMesh_IncrementalMesh  # type: ignore[import-not-found]
    from OCP.TDF import TDF_LabelSequence  # type: ignore[import-not-found]
    from OCP.TopAbs import TopAbs_FACE  # type: ignore[import-not-found]
    from OCP.TopExp import TopExp_Explorer  # type: ignore[import-not-found]
    from OCP.TopoDS import TopoDS
    from OCP.TopLoc import TopLoc_Location  # type: ignore[import-not-found]
    from OCP.XCAFDoc import XCAFDoc_DocumentTool  # type: ignore[import-not-found]

    shape_tool = XCAFDoc_DocumentTool.ShapeTool_s(document.Main())
    labels = TDF_LabelSequence()
    shape_tool.GetFreeShapes(labels)
    if labels.Length() == 0:
        raise ValueError("CAD source contains no free XCAF shapes")

    face_count = 0
    missing_face_count = 0
    native_triangle_count = 0
    names: list[str] = []
    for index in range(1, labels.Length() + 1):
        label = labels.Value(index)
        name = label_name(label)
        if name is not None:
            names.append(name)
        shape = shape_tool.GetShape_s(label)
        if shape.IsNull():
            continue
        mesh = BRepMesh_IncrementalMesh(shape, linear, False, angular, True)
        mesh.Perform()
        if not mesh.IsDone():
            raise ValueError(f"tessellation failed for free shape {index}")
        explorer = TopExp_Explorer(shape, TopAbs_FACE)
        while explorer.More():
            face_count += 1
            triangulation = BRep_Tool.Triangulation_s(TopoDS.Face_s(explorer.Current()), TopLoc_Location())
            if triangulation is None or triangulation.NbTriangles() == 0:
                missing_face_count += 1
            else:
                native_triangle_count += triangulation.NbTriangles()
            explorer.Next()

    if face_count == 0:
        raise ValueError("CAD source contains no faces")
    return {
        "free_shape_count": labels.Length(),
        "face_count": face_count,
        "missing_triangulated_face_count": missing_face_count,
        "native_triangle_count": native_triangle_count,
        "named_free_shapes": sorted(set(names))[:256],
    }


def write_glb(document: Any, output_path: Path) -> None:
    from OCP.Message import Message_ProgressRange  # type: ignore[import-not-found]
    from OCP.RWGltf import RWGltf_CafWriter  # type: ignore[import-not-found]
    from OCP.RWMesh import (  # type: ignore[import-not-found]
        RWMesh_CoordinateSystem_Yup,
        RWMesh_CoordinateSystem_Zup,
        RWMesh_NameFormat_Product,
    )
    from OCP.TColStd import TColStd_IndexedDataMapOfStringString  # type: ignore[import-not-found]

    from OCP.TCollection import TCollection_AsciiString
    writer = RWGltf_CafWriter(TCollection_AsciiString(os.fspath(output_path)), True)
    writer.SetMergeFaces(True)
    writer.SetNodeNameFormat(RWMesh_NameFormat_Product)
    writer.SetMeshNameFormat(RWMesh_NameFormat_Product)
    converter = writer.ChangeCoordinateSystemConverter()
    converter.SetInputCoordinateSystem(RWMesh_CoordinateSystem_Zup)
    converter.SetOutputCoordinateSystem(RWMesh_CoordinateSystem_Yup)
    converter.SetInputLengthUnit(0.001)  # source millimetres expressed in metres
    converter.SetOutputLengthUnit(1.0)
    metadata = TColStd_IndexedDataMapOfStringString()
    if not writer.Perform(document, metadata, Message_ProgressRange()):
        raise ValueError("OpenCascade GLB export failed")


def glb_metrics(path: Path) -> dict[str, int]:
    payload = path.read_bytes()
    if len(payload) < 20 or payload[0:4] != b"glTF" or int.from_bytes(payload[4:8], "little") != 2:
        raise ValueError("converter output is not a GLB 2 container")
    if int.from_bytes(payload[8:12], "little") != len(payload):
        raise ValueError("converter output GLB length is inconsistent")
    json_length = int.from_bytes(payload[12:16], "little")
    if payload[16:20] != b"JSON" or 20 + json_length > len(payload):
        raise ValueError("converter output has no valid leading JSON chunk")
    document = json.loads(payload[20:20 + json_length].decode("utf-8").rstrip("\x00 "))
    nodes = document.get("nodes", [])
    meshes = document.get("meshes", [])
    accessors = document.get("accessors", [])
    primitive_counts = [len(mesh.get("primitives", [])) for mesh in meshes]
    primitives = 0
    triangles = 0
    for mesh in meshes:
        for primitive in mesh.get("primitives", []):
            primitives += 1
            accessor_index = primitive.get("indices")
            if not isinstance(accessor_index, int):
                accessor_index = primitive.get("attributes", {}).get("POSITION")
            element_count = 0
            if isinstance(accessor_index, int) and 0 <= accessor_index < len(accessors):
                count = accessors[accessor_index].get("count")
                if isinstance(count, int) and count >= 0:
                    element_count = count
            mode = primitive.get("mode", 4)
            if mode == 4:
                triangles += element_count // 3
            elif mode in (5, 6):
                triangles += max(0, element_count - 2)
    draw_calls = 0
    for node in nodes:
        mesh_index = node.get("mesh")
        if isinstance(mesh_index, int) and 0 <= mesh_index < len(primitive_counts):
            draw_calls += primitive_counts[mesh_index]
    return {
        "file_bytes": len(payload),
        "nodes": len(nodes),
        "meshes": len(meshes),
        "primitives": primitives,
        "accessor_derived_triangles": triangles,
        "materials": len(document.get("materials", [])),
        "textures": len(document.get("textures", [])),
        "images": len(document.get("images", [])),
        "buffers": len(document.get("buffers", [])),
        "animations": len(document.get("animations", [])),
        "estimated_draw_calls": draw_calls,
    }


def main() -> int:
    args = parse_args()
    started = time.monotonic()
    input_path = Path(args.input).resolve(strict=True)
    output_path = Path(args.output).resolve(strict=False)
    receipt_path = Path(args.receipt).resolve(strict=False)
    require_safe_paths(input_path, output_path, receipt_path)
    if not math.isfinite(args.linear_deflection_mm) or args.linear_deflection_mm <= 0:
        raise ValueError("linear deflection must be positive and finite")
    if not math.isfinite(args.angular_deflection_rad) or not 0 < args.angular_deflection_rad <= math.pi:
        raise ValueError("angular deflection must be in (0, pi]")
    expected = args.expected_source_sha256.lower()
    if len(expected) != 64 or any(character not in "0123456789abcdef" for character in expected):
        raise ValueError("expected source checksum must be lowercase SHA-256")
    source_sha256 = sha256_file(input_path)
    if source_sha256 != expected:
        raise ValueError("source SHA-256 does not match the artifact contract")

    output_path.parent.mkdir(parents=True, exist_ok=True)
    document = new_document()
    import_started = time.monotonic()
    read_xcaf(input_path, args.input_format, document)
    import_duration_ms = max(0, round((time.monotonic() - import_started) * 1000))
    tessellation_started = time.monotonic()
    diagnostics = mesh_and_diagnose(document, args.linear_deflection_mm, args.angular_deflection_rad)
    tessellation_duration_ms = max(0, round((time.monotonic() - tessellation_started) * 1000))
    export_started = time.monotonic()
    write_glb(document, output_path)
    export_duration_ms = max(0, round((time.monotonic() - export_started) * 1000))
    if not output_path.is_file() or output_path.stat().st_size == 0:
        raise ValueError("converter did not produce a non-empty GLB")
    output_metrics = glb_metrics(output_path)

    receipt = {
        "schema_version": "btc-python-ocp-conversion-receipt/1.1",
        "converter": {"id": CONVERTER_ID, "version": CONVERTER_VERSION},
        "engine": {"id": "cadquery-ocp", "version": ocp_version()},
        "input": {"format": args.input_format, "sha256": source_sha256, "bytes": input_path.stat().st_size},
        "output": {"format": "glb", "sha256": sha256_file(output_path), "bytes": output_path.stat().st_size},
        "coordinates": {"input_length_unit": "mm", "output_length_unit": "m", "input_up_axis": "Z", "output_up_axis": "Y"},
        "parameters": {
            "version": PARAMETER_VERSION,
            "merge_faces": True,
            "node_name_format": "product",
            "mesh_name_format": "product",
            "preserve_xcaf_names": True,
            "preserve_xcaf_colors": True,
            "linear_deflection_mm": args.linear_deflection_mm,
            "angular_deflection_rad": args.angular_deflection_rad,
        },
        "diagnostics": diagnostics,
        "glb_metrics": output_metrics,
        "timing_ms": {
            "import": import_duration_ms,
            "tessellation": tessellation_duration_ms,
            "export": export_duration_ms,
            "total": max(0, round((time.monotonic() - started) * 1000)),
        },
    }
    receipt_path.write_text(json.dumps(receipt, sort_keys=True, separators=(",", ":")) + "\n", encoding="utf-8")
    print(json.dumps(receipt, sort_keys=True, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:  # bounded process adapter captures this diagnostic
        print(f"CAD conversion failed: {error}", file=sys.stderr)
        raise SystemExit(1)
