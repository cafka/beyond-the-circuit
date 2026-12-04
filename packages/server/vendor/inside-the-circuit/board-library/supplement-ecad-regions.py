"""Add source-dimensional bodies or flat source envelopes; never assign heights.
Native KiCad uses its exported stackup and explicit coordinate contract.
"""
import json,sys,math,hashlib,struct,copy,importlib.util
from pathlib import Path
import numpy as np
HERE=Path(__file__).resolve().parent
sys.path.insert(0,str(HERE/'ecad-readers'))
from compose import read,write
import package_compatibility as compatibility
spec=importlib.util.spec_from_file_location('native_frame',HERE/'native-ecad-frame.py');frames=importlib.util.module_from_spec(spec);spec.loader.exec_module(frames)

def hull(points):
 pts=sorted(set(tuple(p) for p in points));cross=lambda a,b,c:(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0])
 def half(ps):
  out=[]
  for p in ps:
   while len(out)>1 and cross(out[-2],out[-1],p)<=0:out.pop()
   out.append(p)
  return out
 return half(pts)[:-1]+half(pts[::-1])[:-1]

def supplement(base,source,matches,output,thickness,frame,photo_file=None):
 doc=json.loads(Path(source).read_text(encoding='utf-8'));d=doc['geometry'];report=json.loads(Path(matches).read_text(encoding='utf-8'));audit=[];g,b=read(base);g=copy.deepcopy(g);b=bytearray(b)
 present=set()
 def visit(i,owners=()):
  node=g['nodes'][i];chain=owners+(node.get('name'),)
  if 'mesh' in node:present.update(chain)
  for child in node.get('children',[]):visit(child,chain)
 for i in g['scenes'][g.get('scene',0)]['nodes']:visit(i)
 known={c.get('designator'):c for c in report['components'] if c.get('designator')};original=hashlib.sha256(Path(base).read_bytes()).hexdigest()
 coordinate=frames.native_frame(base,g,d) if frame=='native' else {'kind':'delivered_engineering_XY_up','topMm':0,'bottomMm':-float(thickness),'unitsIn':'mm','unitsOut':'m','scale':.001,'sourceNominalThicknessMm':float(thickness)}
 photo=json.loads(Path(photo_file).read_text(encoding='utf-8')) if photo_file and Path(photo_file).is_file() else None
 # Accepted image contours remain observations, not coordinates in the PCB plane.
 # Transfer them only through an existing independently validated registration.
 registration=(photo or {}).get('ecadRegistration') or {};photo_audit={'available':bool(photo),'applied':[],'pending':[]}
 registered=registration.get('status')=='verified' and registration.get('sourceSHA256')==d['sha256'] and registration.get('captureSHA256')==(photo or {}).get('sha256') and registration.get('independentVerification',{}).get('passed') is True
 def accessor(values,kind,ctype,dtype):
  raw=np.array(values,dtype=dtype);offset=len(b)
  while offset%4:b.append(0);offset+=1
  data=raw.tobytes();b.extend(data);views=g.setdefault('bufferViews',[]);vi=len(views);views.append({'buffer':0,'byteOffset':offset,'byteLength':len(data)});acc={'bufferView':vi,'componentType':ctype,'count':len(raw),'type':kind}
  if kind=='VEC3':acc.update(min=raw.min(0).tolist(),max=raw.max(0).tolist())
  g.setdefault('accessors',[]).append(acc);return len(g['accessors'])-1
 for c in d.get('components',[]):
  row={'component':c['index'],'designator':c.get('designator'),'status':'pending'};audit.append(row);r=known.get(c.get('designator'),{})
  if c.get('designator') in present or r.get('status')=='excluded' or compatibility.evidence(c,[p for p in d.get('pads',[]) if p.get('component')==c['index']])['excluded']:row.update(status='preserved',reason='existing_geometry_or_bodyless_reference');continue
  if c.get('side') not in ('TOP','BOTTOM'):row['reason']='physical_side_missing';continue
  bodies=[v for v in d.get('bodies',[]) if v.get('component')==c['index'] and len(v.get('polygon',[]))>=3]
  body=bodies[0] if len(bodies)==1 else None
  if body:
   area=lambda ps:abs(sum(p[0]*ps[(i+1)%len(ps)][1]-p[1]*ps[(i+1)%len(ps)][0] for i,p in enumerate(ps)))/2
   if abs(area(body['polygon'])-area(hull(body['polygon'])))>1e-5:
    row.setdefault('tierRejections',[]).append('nonconvex_source_body_requires_supported_tessellation');body=None
  points=body.get('polygon') if body else None;basis='source_body_contour' if body else 'source_terminal_envelope_not_package_boundary'
  candidate=r.get('geometryCandidate') or (r if r.get('status')=='compatible' else None)
  if not points and candidate and all(v>0 for v in candidate.get('bodySizeMm',[])) and len(candidate.get('bodySizeMm',[]))==2:
   size=np.array(candidate['bodySizeMm']);center=np.array(candidate['bodyCenterMm']);M=np.array(candidate['placement'])
   points=( (np.array([[-1,-1],[-1,1],[1,1],[1,-1]])*size/2+center)@M[:2,:2].T+M[:2,3]*1000 ).tolist()
   if frame=='native':
    L=np.array(candidate.get('nativeLocalPlacement'))
    if L.shape!=(4,4):points=None
    else:
     local=(np.array([[-1,-1],[-1,1],[1,1],[1,-1]])*size/2+center)@L[:2,:2].T+L[:2,3]*1000
     points=frames.footprint_points([[x,-y] for x,y in local],c)
   basis='verified_terminals_and_library_fabrication_envelope';row['footprintSHA256']=candidate['footprintSHA256']
  if not points and registered:
   bindings=[v for v in registration.get('bindings',[]) if v.get('designator')==c.get('designator') and v.get('status')=='verified']
   if len(bindings)==1:
    v=bindings[0];H=np.array(registration.get('imageToECAD'));polygon=v.get('acceptedContour')
    if v.get('side')==c['side'] and v.get('contourVerified') is True and H.shape==(3,3) and polygon and len(polygon)>=3:
     q=np.c_[polygon,np.ones(len(polygon))]@H.T
     if np.isfinite(q).all() and np.all(np.abs(q[:,2])>1e-9):points=(q[:,:2]/q[:,2:]).tolist();basis='independently_registered_accepted_photo_contour';photo_audit['applied'].append(c.get('designator'))
  if not points:
   points=[]
   for pad in d.get('pads',[]):
    if pad.get('component')!=c['index'] or len(pad.get('size',[]))!=2 or min(pad['size'])<=0:continue
    center=pad['center'];angle=pad.get('rotation',0)
    if frame=='native':
     at=next((r[1:] for r in pad.get('nativeRecord',[]) if isinstance(r,list) and r[0]=='at'),None)
     if at is None:continue
     center=frames.footprint_points([[float(at[0]),float(at[1])]],c)[0];angle=-float(at[2]) if len(at)>2 else 0
    a=math.radians(angle);R=np.array([[math.cos(a),-math.sin(a)],[math.sin(a),math.cos(a)]])
    points.extend((np.array([[-1,-1],[-1,1],[1,1],[1,-1]])*np.array(pad['size'])/2@R.T+center).tolist())
  if not points or not np.isfinite(points).all():row['reason']='documented_contour_missing';continue
  polygon=hull(points)
  if len(polygon)<3:row['reason']='degenerate_source_contour';continue
  lo=float(body.get('minZ',0)) if body else 0;hi=float(body.get('maxZ',0)) if body else 0
  volumetric=bool(body and math.isfinite(lo) and math.isfinite(hi) and hi>lo>=0);height=hi-lo if volumetric else 0
  if not volumetric:lo=0
  # Five micrometres is a rendering separation only, explicitly not a height.
  render_offset=0 if volumetric else .005
  vertices=frames.project(polygon,c['side'],lo,coordinate,render_offset);indices=[];n=len(vertices)
  if volumetric:
   vertices += frames.project(polygon,c['side'],hi,coordinate)
   for i in range(1,n-1):indices += [0,i+1,i,n,n+i,n+i+1]
   for i in range(n):j=(i+1)%n;indices += [i,j,n+j,i,n+j,n+i]
  else:
   for i in range(1,n-1):indices += [0,i,i+1]
  material=len(g.setdefault('materials',[]));g['materials'].append({'name':'documented_envelope' if volumetric else 'selectable_ECAD_region','doubleSided':True,'alphaMode':'OPAQUE' if volumetric else 'BLEND','pbrMetallicRoughness':{'baseColorFactor':[.08,.09,.1,1] if volumetric else [.25,.6,.7,.035],'metallicFactor':0,'roughnessFactor':.6},'extras':{'appearance':'representative_not_material_measurement'}})
  mesh=len(g.setdefault('meshes',[]));g['meshes'].append({'primitives':[{'attributes':{'POSITION':accessor(vertices,'VEC3',5126,'<f4')},'indices':accessor(indices,'SCALAR',5125,'<u4'),'material':material}]})
  extras={'designator':c.get('designator'),'ecadComponentIndex':c['index'],'sourceSHA256':d['sha256'],'geometryEvidence':basis,'dimensionEvidence':{'heightMm':height if volumetric else None,'heightBasis':'source_ECAD_extruded_extent' if volumetric else 'unknown_flat_contour'},'exactManufacturerModel':False,'coordinateFrame':coordinate,'sourceSide':c['side'],'sourceRotationDegrees':c.get('rotation'),'renderOffsetMm':render_offset,'electricalIdentityBasis':'source_designator_only','representationKind':'documented_volume' if volumetric else 'flat_selectable_evidence'}
  node=len(g['nodes']);g['nodes'].append({'name':c.get('designator') or 'source-region-'+str(c['index']),'mesh':mesh,'extras':extras});g['scenes'][g.get('scene',0)]['nodes'].append(node)
  row.update(status='simplified_volume' if volumetric else 'flat_selectable_region',basis=basis,dimensionEvidence=extras['dimensionEvidence'])
 if photo and not registered:photo_audit['pending'].append({'reason':'accepted_image_contours_require_independent_photo_ECAD_registration','captureSHA256':photo.get('sha256')})
 write(Path(output),g,b);result={'sourceSHA256':original,'outputSHA256':hashlib.sha256(Path(output).read_bytes()).hexdigest(),'components':audit,'volumes':sum(r['status']=='simplified_volume' for r in audit),'flatRegions':sum(r['status']=='flat_selectable_region' for r in audit),'originalGeometryPreserved':True,'coordinateFrame':coordinate,'photoEvidence':photo_audit}
 Path(output).with_suffix('.regions.json').write_text(json.dumps(result,indent=2),encoding='utf-8');return result
if __name__=='__main__':supplement(*sys.argv[1:8])
