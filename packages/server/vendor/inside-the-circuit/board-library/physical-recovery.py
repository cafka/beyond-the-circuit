"""Production adapter for the supplied geometry lab and its external evidence registry.
Append documented envelopes only to flat, source-owned nodes. Original binary,
meshes, surface artwork and materials remain intact. No electrical identity inferred.
"""
import sys,json,hashlib,copy,importlib.util,time
from pathlib import Path
import numpy as np
from PIL import Image,ImageOps
from shapely.geometry import Polygon,Point,MultiPoint
from physical_recovery.registration import register,corrected_pads,outline,association,project,POLICY_VERSION
from physical_recovery.outline_alternative import register_outline
from physical_recovery.boundary import local_boundary
from physical_recovery.dimension_candidates import candidate
from ecad_coordinates import footprint_world
HERE=Path(__file__).parent
sys.path.insert(0,str(HERE/'ecad-readers'))
from compose import read,write
spec=importlib.util.spec_from_file_location('frames',HERE/'native-ecad-frame.py');frames=importlib.util.module_from_spec(spec);spec.loader.exec_module(frames)

def quantity(d,name):
 v=d.get(name) or {};number=v.get('nominalMm')
 return (number,'nominal') if number is not None else (v.get('maxMm'),'maximum_envelope')

def dimensional_body(c,g,evidence,source_footprints=None):
 from shapely.affinity import rotate,translate
 dims=evidence['dimensions'];length,lb=quantity(dims,'bodyLength');width,wb=quantity(dims,'bodyWidth');gap,gb=quantity(dims,'standoff');mounted,hb=quantity(dims,'mountedHeight');body,bb=quantity(dims,'bodyHeight')
 if None in (length,width) or mounted is None and body is None:raise ValueError('documented_body_dimensions_missing')
 full_installed_envelope=gap is None and mounted is not None
 if full_installed_envelope:gap=0;gb='unknown_clearance_envelope_includes_entire_documented_installed_height'
 if gap is None:raise ValueError('body_height_available_installed_height_or_mounting_gap_missing')
 height=mounted-gap if mounted is not None else body
 if min(length,width,height)<=0 or gap<0:raise ValueError('invalid_documented_body_extent')
 # Exactly one physical FAB outline, never pad/courtyard or text rectangles.
 shapes=[Polygon(b['polygon']) for b in g.get('bodies',[]) if b.get('component')==c['index'] and b.get('basis')=='source_closed_fabrication_outline']
 contourBasis='source_closed_fabrication_outline'
 if not shapes and source_footprints:
  bounds=source_footprints.get(c.get('designator'))
  if bounds is not None:
   lo,hi=bounds;corners=[[lo[0],lo[1]],[hi[0],lo[1]],[hi[0],hi[1]],[lo[0],hi[1]]];shapes=[Polygon(footprint_world(corners,c))];contourBasis='source_silkscreen_extent_requires_photo_confirmation'
 if len(shapes)!=1:raise ValueError('unique_source_fabrication_or_silkscreen_outline_missing')
 source=shapes[0];local=rotate(translate(source,-c['center'][0],-c['center'][1]),c.get('rotation') or 0,origin=(0,0))
 lo=np.array(local.bounds[:2]);hi=np.array(local.bounds[2:]);extent=hi-lo
 size=min((np.array([length,width]),np.array([width,length])),key=lambda q:np.linalg.norm((q-extent)/np.maximum(q,.1)))
 if np.any(np.abs(extent-size)>np.maximum(.40,size*.25)):raise ValueError('documented_body_disagrees_with_source_outline')
 center=(lo+hi)/2;corners=np.array([[-1,-1],[1,-1],[1,1],[-1,1]])*size/2+center
 return Polygon(footprint_world(corners,c)),gap,height,{'lengthBasis':lb,'widthBasis':wb,'heightBasis':hb if mounted is not None else bb,'standoffBasis':gb,'physicalMountingGapMm':None if full_installed_envelope else gap,'fullInstalledEnvelope':full_installed_envelope,'dimensions':dims,'source':evidence['source'],'outlineBasis':contourBasis,'sourceContourMm':list(source.exterior.coords)}

def source_bounds(file,raw=False):
 # Adapted from the supplied local_silk_bounds; names/text are never extents.
 if not file or not Path(file).is_file():return {}
 spec=importlib.util.spec_from_file_location('kd',HERE/'kicad-data.py');kd=importlib.util.module_from_spec(spec);spec.loader.exec_module(kd)
 tree=kd.parse(Path(file).read_text(encoding='utf-8'));result={};seen=set()
 for fp in kd.children(tree,'footprint')+kd.children(tree,'module'):
  props={p[1]:p[2] for p in kd.children(fp,'property') if len(p)>2};ref=props.get('Reference') or next((t[2] for t in kd.children(fp,'fp_text') if t[1]=='reference'),None)
  if ref in seen:result.pop(ref,None);continue
  seen.add(ref);side=kd.val(fp,'layer');layer='F.SilkS' if side=='F.Cu' else 'B.SilkS' if side=='B.Cu' else None;pts=[]
  for r in fp:
   if not isinstance(r,list) or not r or r[0] not in ('fp_line','fp_rect','fp_arc') or kd.val(r,'layer')!=layer:continue
   for tag in ('start','mid','end'):
    p=kd.nums(r,tag)
    if len(p)>=2:pts.append(p[:2])
  if ref and raw:result[ref]=fp
  elif ref and len(pts)>=4:result[ref]=(np.min(pts,axis=0),np.max(pts,axis=0))
 return result

def add_body(g,b,polygon,y0,y1,material):
 # Adapted from reconstruir.py: explicit oriented rectangular envelope, no dependency on trimesh.
 p=np.array(polygon.exterior.coords)[:-1]
 if not polygon.exterior.is_ccw:p=p[::-1]
 if len(p)!=4:raise ValueError('documented_envelope_not_quadrilateral')
 vertices=np.array([[x,y,z] for y in (y0,y1) for x,z in p])*.001
 faces=np.array([[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]])
 triangles=vertices[faces[:,[0,2,1]]];normals=np.cross(triangles[:,1]-triangles[:,0],triangles[:,2]-triangles[:,0]);normals/=np.linalg.norm(normals,axis=1)[:,None]
 def array(data,kind):
  data=np.asarray(data,dtype='<f4')
  while len(b)%4:b.append(0)
  offset=len(b);b.extend(data.tobytes());vi=len(g['bufferViews']);g['bufferViews'].append({'buffer':0,'byteOffset':offset,'byteLength':data.nbytes});a={'bufferView':vi,'componentType':5126,'count':len(data),'type':kind,'min':data.min(0).tolist(),'max':data.max(0).tolist()};g['accessors'].append(a);return len(g['accessors'])-1
 mi=len(g['meshes']);g['meshes'].append({'primitives':[{'attributes':{'POSITION':array(triangles.reshape(-1,3),'VEC3'),'NORMAL':array(np.repeat(normals,3,axis=0),'VEC3')},'material':material}]});return mi

def recover(request_file,output):
 start=time.perf_counter();request=json.loads(Path(request_file).read_text(encoding='utf-8'));source=json.loads(Path(request['ecad']).read_text(encoding='utf-8'));g=source['geometry'];doc,raw=read(request['base']);doc=copy.deepcopy(doc);raw0=bytes(raw);raw=bytearray(raw)
 audit={'schema':'physical-photo-ECAD-recovery/1','policy':POLICY_VERSION,'sourceSHA256':hashlib.sha256(Path(request['base']).read_bytes()).hexdigest(),'ecadSHA256':g['sha256'],'registration':{'status':'pending'},'associations':[],'bodies':[],'pending':[],'timingsMs':{},'inferences':0,'limitations':['Documented simplified envelopes, not original manufacturer solids.','Near-normal registration; strong perspective abstains.','No-hole alternative and second real board await functional validation.']}
 if request.get('frame')!='native':raise ValueError('photo_recovery_requires_declared_native_coordinate_contract')
 frame=frames.native_frame(request['base'],doc,g);pads=corrected_pads(g);board=outline(g);source_footprints=source_bounds(request.get('nativeSource'));native_footprints=source_bounds(request.get('nativeSource'),raw=True)
 registry_file=Path(request.get('dimensionRegistry') or HERE/'physical_recovery'/'dimensiones.json')
 registry=json.loads(registry_file.read_text(encoding='utf-8'));registry_sha=hashlib.sha256(registry_file.read_bytes()).hexdigest()
 native_sha=hashlib.sha256(Path(request['nativeSource']).read_bytes()).hexdigest() if native_footprints else None
 audit['dimensionRegistry']={'sha256':registry_sha,'entries':len(registry),'origin':'supplied_lab_external_documentary_evidence','historicalAssociationsUsed':False}
 flat_groups={}
 for n in doc['nodes']:
  if n.get('extras',{}).get('representationKind')=='flat_selectable_evidence':flat_groups.setdefault(n.get('name'),[]).append(n)
 flat={name:nodes[0] for name,nodes in flat_groups.items() if name and len(nodes)==1}
 audit['pending'].extend({'node':name,'reason':'ambiguous_flat_geometry_owner'} for name,nodes in flat_groups.items() if not name or len(nodes)!=1)
 photo=None;im=None;A=None;face=None;byref={};at=time.perf_counter()
 if request.get('photo') and Path(request['photo']).is_file():
  photo=json.loads(Path(request['photo']).read_text(encoding='utf-8'));image=Path(request['directory'])/photo['file']
  if not image.resolve().is_relative_to(Path(request['directory']).resolve()):raise ValueError('photo_path_outside_operation')
  if hashlib.sha256(image.read_bytes()).hexdigest()!=photo['sha256']:raise ValueError('capture_hash_mismatch')
  im=np.asarray(ImageOps.exif_transpose(Image.open(image)).convert('RGB'))[:,:,::-1].copy()
  verification=photo.get('verification') or {}
  if verification and (verification.get('inputSHA256')!=photo['sha256'] or verification.get('width')!=im.shape[1] or verification.get('height')!=im.shape[0]):raise ValueError('photo_contour_coordinate_contract_mismatch')
  candidates=[];failures=[]
  for side in ('TOP','BOTTOM'):
   try:T,r=register(im,g,pads,side);candidates.append((T,r,side))
   except ValueError as e:
    failures.append({'strategy':'mechanical_holes','face':side,'reason':str(e)})
    try:T,r=register_outline(im,g,pads,side);candidates.append((T,r,side))
    except ValueError as e:failures.append({'strategy':'outline_with_withheld_terminals','face':side,'reason':str(e)})
  # Hole geometry alone cannot disambiguate a symmetric front/back layout.
  if len(candidates)>1:
   ranked=[]
   allrefs={c.get('designator') for c in g['components']}
   for T,r,side in candidates:
    relations=association(g,pads,{'verification':{'components':verification.get('components',[])}},T,allrefs,side)
    accepted=[a for a in relations if a['accepted']];centers=[Polygon(a['polygonMm']).centroid.coords[0] for a in accepted if a.get('polygonMm')]
    spread=MultiPoint(centers).convex_hull.area/board.area if len(centers)>2 else 0
    r['withheldObjectEvidence']={'accepted':len(accepted),'spreadFraction':spread,'associations':relations}
    ranked.append((len(accepted) if spread>=.1 else 0,T,r,side))
   ranked.sort(key=lambda v:v[0],reverse=True)
   if ranked[0][0]>=3 and ranked[0][0]-ranked[1][0]>=2:candidates=[ranked[0][1:]]
  if len(candidates)==1:
   A,r,face=candidates[0];H=np.vstack([A.T,[0,0,1]]);audit['registration']={'status':'verified',**r,'sourceSHA256':g['sha256'],'captureSHA256':photo['sha256'],'imageToECAD':np.linalg.inv(H).tolist(),'independentVerification':{'passed':True,'basis':'withheld_terminal_pixels' if 'withheldTerminalCount' in r else 'perimeter_pixels_not_used_in_fit_and_leave_one_out'},'failures':failures}
   audit['associations']=association(g,pads,{'verification':{'components':verification.get('components',[])}},A,set(flat),face)
   byref={r['best']['reference']:r for r in audit['associations'] if r['accepted']}
  else:audit['registration']={'status':'pending','reason':'front_back_ambiguity' if len(candidates)>1 else 'no_independently_supported_registration','alternatives':[r for _,r,_ in candidates],'failures':failures}
 audit['timingsMs']['registrationAndAssociation']=(time.perf_counter()-at)*1000;at=time.perf_counter()
 dimensions=json.loads(Path(request['dimensions']).read_text(encoding='utf-8')) if request.get('dimensions') and Path(request['dimensions']).is_file() else {'components':[]}
 # All current solid envelopes are obstacles, including bodies not created here.
 obstacles=[]
 for n in frames.geo.read_glb(request['base']):
  original=doc['nodes'][n['index']]
  if original.get('extras',{}).get('representationKind')=='flat_selectable_evidence':continue
  if n['max'][1]-n['min'][1]<.01:continue
  obstacles.append((MultiPoint(n['points'][:,[0,2]]).convex_hull,n['min'][1],n['max'][1],n['index']))
 for c in g.get('components',[]):
  n=flat.get(c.get('designator'))
  if n is None:continue
  row={'component':c['index'],'designator':c.get('designator')}
  try:
   component_side=c.get('side')
   if component_side not in ('TOP','BOTTOM'):raise ValueError('component_side_not_documented')
   photo_registered=A is not None and component_side==face
   if c.get('notPopulated'):raise ValueError('not_populated')
   ps=[p for p in pads if p['component']==c['index']]
   found=[d for d in dimensions['components'] if d['component']==c['index'] and d['status']=='documented_candidate']
   if len(found)>1:raise ValueError('ambiguous_documented_mechanical_dimensions')
   selected=None;lab_reason='missing_unique_source_footprint'
   if ps and c.get('designator') in native_footprints:selected,lab_reason=candidate(c,ps,native_footprints[c['designator']],registry,native_sha)
   if found:
    polygon,gap,height,evidence=dimensional_body(c,g,found[0]['evidence'],source_footprints)
    evidence['selectionMethod']='automatic_documentary_extraction';evidence['labCandidateReason']=lab_reason
   elif selected:
    ev,local,size,polygon=selected;gap=float(ev['gapMm']);height=float(ev['heightMm'])-gap
    if gap<0 or height<=0:raise ValueError('invalid_documented_installed_height_or_gap')
    evidence={**ev,'selectionMethod':'supplied_lab_candidate','registrySHA256':registry_sha,'sourceSHA256':native_sha,'installedHeightMm':float(ev['heightMm']),'bodyHeightMm':height,'physicalMountingGapMm':gap,'outlineBasis':'source_silkscreen_extent_checked_against_documented_dimensions','sourceContourMm':list(polygon.exterior.coords),'dimensionAccuracy':'representative_family' if 'representative_family' in ev['heightBasis'] else 'documented_package_envelope','individualPhotoRequired':False}
   else:raise ValueError(lab_reason or 'documented_mechanical_dimensions_missing')
   if not polygon.is_valid or polygon.area<=0 or not np.isfinite([gap,height]).all():raise ValueError('invalid_documented_body_or_height')
   if not ps or not all(board.buffer(.05).covers(Point(p['center'])) for p in ps):raise ValueError('terminals_outside_physical_substrate')
   # Only a source FAB outline that itself overhangs can justify an overhang.
   sourcePolygon=Polygon(evidence['sourceContourMm']);sourceSupport=sourcePolygon.intersection(board).area/sourcePolygon.area;support=polygon.intersection(board).area/polygon.area
   if support<(.5 if sourceSupport<.98 and evidence.get('allowOverhang',True) else .98):raise ValueError('unsupported_body_overhang')
   observation=byref.get(c.get('designator')) if photo_registered else None
   boundary=local_boundary(im,polygon,A) if photo_registered else {'accepted':False,'reason':'no_registered_photo_for_component_side'}
   documentary_footprint=evidence.get('selectionMethod')=='supplied_lab_candidate' or evidence.get('outlineBasis')=='source_closed_fabrication_outline'
   if observation:
    q=Polygon(observation['polygonMm']);coverage=polygon.intersection(q).area/polygon.area
    if coverage<.60:raise ValueError('accepted_photo_conflicts_with_documented_body')
   elif not boundary['accepted'] and not documentary_footprint:raise ValueError('silkscreen_extent_requires_independent_photo_boundary')
   if not observation:evidence['individualPhotoEvidence']='not_available';evidence['independentSupport']='validated_native_ECAD_frame_source_footprint_documented_dimensions_and_terminal_geometry' if documentary_footprint else 'local_boundary'
   evidence['photoRegistrationAvailable']=photo_registered
   y0,y1=(frame['topMm']+gap,frame['topMm']+gap+height) if component_side=='TOP' else (frame['bottomMm']-gap-height,frame['bottomMm']-gap)
   collisions=[i for p,lo,hi,i in obstacles if min(y1,hi)-max(y0,lo)>.01 and not p.is_empty and p.area>0 and polygon.intersection(p).area/min(polygon.area,p.area)>.05]
   if collisions:raise ValueError('collision_with_preserved_geometry:'+','.join(map(str,collisions)))
   if any(k in n for k in ('matrix','translation','rotation','scale')):raise ValueError('non_identity_flat_node_transform')
   oldmesh=n['mesh'];material=doc['meshes'][oldmesh]['primitives'][0].get('material')
   # A transparent selection surface is not a measured material. The new envelope
   # uses a declared neutral presentation finish; original materials are untouched.
   material=len(doc.setdefault('materials',[]));doc['materials'].append({'name':'documented_body_representative_finish','pbrMetallicRoughness':{'baseColorFactor':[.12,.13,.14,1],'metallicFactor':0,'roughnessFactor':.55},'extras':{'appearance':'representative_not_material_measurement'}})
   n['mesh']=add_body(doc,raw,polygon,y0,y1,material);n['extras'].update(representationKind='documented_dimensional_envelope',geometryEvidence='source_footprint_documented_dimensions_native_ECAD_frame'+('_photo_association' if observation else '_photo_boundary' if boundary['accepted'] else '_without_individual_photo_observation'),dimensionEvidence=evidence,exactManufacturerModel=False)
   obstacles.append((polygon,y0,y1,len(doc['nodes'])+len(audit['bodies'])))
   audit['bodies'].append({**row,'evidence':evidence,'polygonMm':list(polygon.exterior.coords),'mountingYmm':[y0,y1],'supportFraction':support,'overhangBasis':evidence['outlineBasis'] if support<.98 else 'inside_substrate','photoAssociation':observation,'localBoundary':boundary,'oldMeshPreserved':oldmesh})
  except (ValueError,KeyError,StopIteration) as e:audit['pending'].append({**row,'reason':str(e)})
 audit['timingsMs']['bodyValidation']=(time.perf_counter()-at)*1000
 if raw[:len(raw0)]!=raw0:raise ValueError('original_mesh_bytes_changed')
 write(output,doc,raw);audit.update(outputSHA256=hashlib.sha256(Path(output).read_bytes()).hexdigest(),preservedOriginalBinary=True,elapsedMs=(time.perf_counter()-start)*1000)
 Path(output).with_suffix('.physical.json').write_text(json.dumps(audit,ensure_ascii=False,indent=2),encoding='utf-8')
 if im is not None:
  import cv2
  canvas=im.copy()
  if A is not None:
   cv2.polylines(canvas,[np.round(project(np.array(board.exterior.coords),A)).astype(np.int32)],True,(0,200,200),2)
   for b in audit['bodies']:cv2.polylines(canvas,[np.round(project(np.array(b['polygonMm']),A)).astype(np.int32)],True,(70,210,70),2)
  cv2.imwrite(str(Path(output).with_suffix('.physical.jpg')),canvas)
 return audit

if __name__=='__main__':recover(*sys.argv[1:3])
