"""Tag native ECAD ownership and style only source PCB layers. Geometry untouched."""
import copy,importlib.util,json,re,sys
from pathlib import Path
import numpy as np
HERE=Path(__file__).resolve().parent
sys.path.insert(0,str(HERE/'ecad-readers'))
from compose import read,write
spec=importlib.util.spec_from_file_location('copper_frame',HERE/'native-ecad-frame.py');frames=importlib.util.module_from_spec(spec);spec.loader.exec_module(frames)
spec=importlib.util.spec_from_file_location('ecad_geometry',HERE/'ecad-geometry.py');geo=importlib.util.module_from_spec(spec);spec.loader.exec_module(geo)


def reveal_copper(file,g,b,d,report):
 """Display exported outer copper through a coated tonal relief, not a see-through PCB.
 Only copied outward planar faces of KiCad's copper mesh are displayed. This
 retains their exact XZ paths, including zones/holes already tessellated by KiCad.
 """
 counters={'original':d.get('originalCopperPrimitives',{'counts':None,'reason':'not_recorded'}),'imported':{'segments':sum(p[0]=='segment' for p in d.get('copperPrimitives',[])),'arcs':sum(p[0]=='arc' for p in d.get('copperPrimitives',[])),'vias':sum(p[0]=='via' for p in d.get('copperPrimitives',[])),'zones':len(d.get('zones',[]))},'exported':{'gltfCopperPrimitives':0,'triangles':0},'visible':{'frontTriangles':0,'backTriangles':0},'meaning':'ECAD source records, imported records and GLB primitives are different units; visible means exterior display geometry, not a camera visibility measurement','renderSeparationMm':.001}
 report['copper']=counters
 try:frame=frames.native_frame(file,g,d)
 except ValueError as e:counters['pendingReason']=str(e);return b
 data=bytearray(b)
 def attribute(values,kind,ctype,dtype):
  a=np.asarray(values,dtype=dtype)
  while len(data)%4:data.append(0)
  offset=len(data);raw=a.tobytes();data.extend(raw);vi=len(g['bufferViews']);g['bufferViews'].append({'buffer':0,'byteOffset':offset,'byteLength':len(raw)})
  idx=len(g['accessors']);entry={'bufferView':vi,'componentType':ctype,'count':len(a),'type':kind}
  if kind=='VEC3':entry.update(min=a.min(0).tolist(),max=a.max(0).tolist())
  g['accessors'].append(entry);return idx
 masks=[m['pbrMetallicRoughness']['baseColorFactor'][:3] for m in g['materials'] if m.get('name')=='pcb_soldermask']
 if not masks:counters['pendingReason']='source_mask_colour_unavailable';return b
 # Coated copper is slightly darker/more reflective, not exposed copper/gold.
 colour=np.mean(masks,axis=0);mi=len(g['materials']);g['materials'].append({'name':'source_copper_under_soldermask','doubleSided':False,'pbrMetallicRoughness':{'baseColorFactor':(colour*.82).tolist()+[1],'metallicFactor':.12,'roughnessFactor':.32},'extras':{'role':'pcb_layer','finish':'coated_copper_visualization','sourceSHA256':d['sha256'],'connectionEvidence':'native_ECAD_export_no_invented_paths'}})
 for n in geo.read_glb(file):
  source_mesh=g['meshes'][g['nodes'][n['index']]['mesh']]
  if not source_mesh.get('name','').lower().endswith('_copper'):continue
  counters['exported']['gltfCopperPrimitives']+=len(source_mesh['primitives']);counters['exported']['triangles']+=len(n['triangles'])
  triangles=n['points'][n['triangles']]
  for side,key,elevation,sign in [('TOP','frontTriangles',n['max'][1],1),('BOTTOM','backTriangles',n['min'][1],-1)]:
   selected=triangles[np.all(np.abs(triangles[:,:,1]-elevation)<1e-5,axis=1)].copy()
   if not len(selected):continue
   # Preserve outward winding; reject degenerate triangles.
   normals=np.cross(selected[:,1]-selected[:,0],selected[:,2]-selected[:,0]);selected=selected[np.abs(normals[:,1])>1e-12]
   normals=np.cross(selected[:,1]-selected[:,0],selected[:,2]-selected[:,0]);flip=normals[:,1]*sign<0;selected[flip]=selected[flip][:,[0,2,1]]
   if not len(selected):continue
   selected[:,:,1]=(frame['topMm'] if side=='TOP' else frame['bottomMm'])+sign*.001
   vertices=selected.reshape(-1,3)*.001;normals=np.tile([0,sign,0],(len(vertices),1));mesh=len(g['meshes'])
   g['meshes'].append({'name':'documented_coated_copper_'+side,'primitives':[{'attributes':{'POSITION':attribute(vertices,'VEC3',5126,'<f4'),'NORMAL':attribute(normals,'VEC3',5126,'<f4')},'material':mi}]})
   node=len(g['nodes']);g['nodes'].append({'name':'documented_coated_copper_'+side,'mesh':mesh,'extras':{'role':'pcb_layer','sourceSide':side,'renderSeparationMm':.001,'sourceSHA256':d['sha256']}});g['scenes'][g.get('scene',0)]['nodes'].append(node);counters['visible'][key]+=len(selected)
 return data

def apply(file,source,colour):
 g,b=read(file);original=copy.deepcopy(g);doc=json.loads(Path(source).read_text(encoding='utf-8'));d=doc['geometry'];proposal=json.loads(Path(colour).read_text(encoding='utf-8')) or {}
 local=(proposal.get('inferenceSource')=='on_device' or proposal.get('source')=='local_photo_pixel_sampling' and proposal.get('status')=='observed') and re.fullmatch(r'#[a-fA-F0-9]{6}',proposal.get('hex','')) and proposal.get('evidence') and proposal.get('captureSHA256')
 rgb=[int(proposal['hex'][i:i+2],16)/255 for i in (1,3,5)] if local else None
 linear=[x/12.92 if x<=.04045 else ((x+.055)/1.055)**2.4 for x in rgb] if rgb else None
 material_map={}
 refs={c['designator'] for c in d['components'] if c.get('designator')};nodes=geo.read_glb(file)
 board=[n for n in nodes if not any(name in refs for _,name in n['chain'])]
 report={'source':proposal if local else {'source':'existing_finish_preserved','reason':proposal.get('localObservation',{}).get('reason',proposal.get('reason','no_local_colour_evidence'))},'composition':'undetermined','srgb':rgb,'geometryChanged':False,'sourceModified':False,'layers':[]}
 if board:
  lo=np.min([n['min'] for n in board],axis=0);hi=np.max([n['max'] for n in board],axis=0);axes=np.argsort(hi-lo);normal=int(axes[0]);plane=axes[1:];area=float(np.prod((hi-lo)[plane]))
  for n in nodes:
   node=g['nodes'][n['index']];owned=next((name for _,name in n['chain'] if name in refs),None)
   if owned:node.setdefault('extras',{}).update(ecadDesignator=owned,componentId='ecad:'+owned,ecadSourceSHA256=d['sha256']);continue
   node.setdefault('extras',{}).update(role='pcb_layer',ecadSourceSHA256=d['sha256'])
   points=n['points'][n['triangles']];projected=float(np.abs(np.cross(points[:,1]-points[:,0],points[:,2]-points[:,0])[:,normal]).sum()/2)
   broad=area>0 and projected/area>.4;extent=np.array(n['max'])-n['min']
   roles=set();primitives=g['meshes'][node['mesh']]['primitives']
   for primitive in primitives:
    old=g['materials'][primitive['material']];m=copy.deepcopy(old);p=m.setdefault('pbrMetallicRoughness',{});metal=p.get('metallicFactor',0)>=.5
    if metal:role='source_copper' if g['meshes'][node['mesh']].get('name','').lower().endswith('_copper') else 'metal_contact';p['roughnessFactor']=.32
    elif broad:role='pcb_soldermask';p.update(**({'baseColorFactor':linear+[1]} if linear else {}),metallicFactor=0,roughnessFactor=.42);m['alphaMode']='OPAQUE';m['extensions']={**m.get('extensions',{}),'KHR_materials_clearcoat':{'clearcoatFactor':.45,'clearcoatRoughnessFactor':.28}}
    else:role='source_silkscreen_or_dielectric_detail'
    m['name']=role;m.setdefault('extras',{})['finish']=role
    key=(primitive['material'],role)
    if key not in material_map:material_map[key]=len(g['materials']);g['materials'].append(m)
    primitive['material']=material_map[key];roles.add(role)
   report['layers'].append({'node':n['index'],'roles':sorted(roles),'primitives':len(primitives),'projectedCoverage':projected/area if area else None,'extentMm':extent.tolist()})
 if any('pcb_soldermask' in r['roles'] for r in report['layers']):g['extensionsUsed']=list(dict.fromkeys(g.get('extensionsUsed',[])+['KHR_materials_clearcoat']))
 g['asset'].setdefault('extras',{}).update(nativeECADSourceSHA256=d['sha256'],substrateAppearance=report)
 b=reveal_copper(file,g,b,d,report)
 # Original positions/topology/transforms remain; new coated faces are explicit.
 assert g['accessors'][:len(original['accessors'])]==original['accessors'] and g['bufferViews'][:len(original['bufferViews'])]==original['bufferViews']
 for a,o in zip(g['nodes'],original['nodes']):assert {k:v for k,v in a.items() if k!='extras'}=={k:v for k,v in o.items() if k!='extras'}
 write(Path(file),g,b);Path(file).with_name('appearance-report.json').write_text(json.dumps(report,indent=2),encoding='utf-8');return report

if __name__=='__main__':apply(*sys.argv[1:4])
