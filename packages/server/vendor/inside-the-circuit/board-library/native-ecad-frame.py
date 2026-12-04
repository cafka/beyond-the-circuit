"""Coordinate contract for KiCad GLB exported with --user-origin 0x0mm.
Native PCB XY is Y-down; GLB maps it to XZ (metres), with +Y towards
front. Surface elevations come from exported mask/body, never guessed heights.
"""
import importlib.util,math
from pathlib import Path
import numpy as np
from ecad_coordinates import footprint_world
HERE=Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location('native_frame_geometry',HERE/'ecad-geometry.py');geo=importlib.util.module_from_spec(spec);spec.loader.exec_module(geo)

def native_frame(file,g,geometry):
 if geometry.get('units')!='mm':raise ValueError('native_source_units_not_mm')
 if not str(g.get('asset',{}).get('extras',{}).get('generator','')).startswith('KiCad '):raise ValueError('native_export_frame_not_declared')
 nodes=geo.read_glb(file);body=[];surfaces=[]
 for n in nodes:
  name=g['meshes'][g['nodes'][n['index']]['mesh']].get('name','').lower()
  if name.endswith('_pcb'):body.append(n)
  if name.endswith('_soldermask') and abs(n['max'][1]-n['min'][1])<1e-5:surfaces.append(n['min'][1])
 if not body:raise ValueError('native_export_substrate_missing')
 lo=np.min([n['min'] for n in body],axis=0);hi=np.max([n['max'] for n in body],axis=0)
 if not np.isfinite([lo,hi]).all() or hi[1]<=lo[1]:raise ValueError('native_export_stackup_invalid')
 top=max(surfaces) if len(surfaces)>=2 else hi[1];bottom=min(surfaces) if len(surfaces)>=2 else lo[1]
 if top<hi[1] or bottom>lo[1]:raise ValueError('native_mask_stackup_inconsistent')
 nominal=geometry.get('thicknessMm')
 if nominal is None or not math.isfinite(nominal) or nominal<=0:raise ValueError('native_source_thickness_missing')
 return {'kind':'kicad_zero_origin_XY_down_to_glTF_XZ','unitsIn':'mm','unitsOut':'m','scale':.001,'topMm':float(top),'bottomMm':float(bottom),'exportedBodyThicknessMm':float(hi[1]-lo[1]),'sourceNominalThicknessMm':nominal,'surfaceBasis':'exported_soldermask' if len(surfaces)>=2 else 'exported_substrate','originMm':[0,0],'heightInvented':False}

def project(points,side,height,frame,render_offset=0):
 sign=1 if side=='TOP' else -1
 surface=frame['topMm'] if side=='TOP' else frame['bottomMm']
 return [[x*.001,(surface+sign*(height+render_offset))*.001,(y if frame['kind'].startswith('kicad_') else -y)*.001] for x,y in points]


def footprint_points(points,component):
 return footprint_world(points,component)
