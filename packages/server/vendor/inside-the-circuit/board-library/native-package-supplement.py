"""Let KiCad place supplementary packages using its own stackup/side conventions.
Only new verified component subtrees are merged; the original GLB stays intact.
"""
import copy,hashlib,importlib.util,json,math,sys
from pathlib import Path
import numpy as np
HERE=Path(__file__).resolve().parent
def module(name,file):
 s=importlib.util.spec_from_file_location(name,HERE/file);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);return m
n=module('native_data','kicad-data.py');assembly=module('part_assembly','assemble-local-components.py')
read,write=assembly.read,assembly.write

def prepare(source,matches,output):
 tree=n.parse(Path(source).read_text(encoding='utf-8'));report=json.loads(Path(matches).read_text());out=Path(output);rows=[]
 for fp in n.children(tree,'footprint')+n.children(tree,'module'):
  for m in list(n.children(fp,'model')):fp.remove(m)
  props={p[1]:p[2] for p in n.children(fp,'property') if len(p)>2};texts=n.children(fp,'fp_text');ref=props.get('Reference',next((p[2] for p in texts if p[1]=='reference'),None))
  candidates=[c for c in report['components'] if c.get('designator')==ref and c['status']=='compatible' and c.get('nativeLocalPlacement')]
  if len(candidates)!=1:continue
  c=candidates[0];F=np.array(c['nativeLocalPlacement']);theta=math.degrees(math.atan2(F[1,0],F[0,0]));models=[]
  for m in c['models']:
   if assembly.sha(m['file'])!=m['sha256']:raise ValueError('native_package_source_changed')
   dest=out.parent/'m'/(m['sha256'][:24]+'.step');dest.parent.mkdir(parents=True,exist_ok=True);dest.write_bytes(Path(m['file']).read_bytes())
   offset=F[:3,:3]@np.array(m['offsetMm'])+1000*F[:3,3];rotate=list(m['rotationDegrees']);rotate[2]-=theta
   xyz=lambda key,v:[n.Atom(key),[n.Atom('xyz'),*[n.Atom(str(float(a))) for a in v]]]
   fp.append([n.Atom('model'),str(dest.resolve()),xyz('offset',offset),xyz('scale',m['scale']),xyz('rotate',rotate)])
   models.append(m['sha256'])
  rows.append({'designator':ref,'component':c['component'],'sourceModelSHA256':models,'modelFidelity':c.get('modelFidelity','compatible'),'heightBasis':c.get('heightBasis','library_package_representative_not_measured'),'padVerification':c.get('nativeLocalPadVerification') or c['padVerification'],'padFrame':'native_footprint_local','footprint':c['footprint'],'footprintSHA256':c['footprintSHA256']})
 out.write_text(n.dump(tree),encoding='utf-8');assembly.atomic_json(out.with_suffix('.packages.json'),{'components':rows,'sourceSHA256':assembly.sha(source),'placement':'native_KiCad_stackup_side_and_footprint_transform','originalSourceModified':False})

def matrix(node):
 if 'matrix' in node:return np.array(node['matrix']).reshape(4,4).T
 M=np.eye(4);x,y,z,w=node.get('rotation',[0,0,0,1]);M[:3,:3]=np.array([[1-2*(y*y+z*z),2*(x*y-z*w),2*(x*z+y*w)],[2*(x*y+z*w),1-2*(x*x+z*z),2*(y*z-x*w)],[2*(x*z-y*w),2*(y*z+x*w),1-2*(x*x+y*y)]])@np.diag(node.get('scale',[1,1,1]));M[:3,3]=node.get('translation',[0,0,0]);return M

def subset(g,b,root,world):
 nodes=[]
 def visit(i):
  nodes.append(i)
  for j in g['nodes'][i].get('children',[]):visit(j)
 visit(root);meshes=sorted({g['nodes'][i]['mesh'] for i in nodes if 'mesh' in g['nodes'][i]})
 accessors=set()
 for i in meshes:
  for p in g['meshes'][i]['primitives']:
   accessors.update(p['attributes'].values())
   if 'indices' in p:accessors.add(p['indices'])
 accessors=sorted(accessors);views={g['accessors'][i]['bufferView'] for i in accessors}
 views.update(i['bufferView'] for i in g.get('images',[]) if 'bufferView' in i);views=sorted(views)
 maps={k:{old:new for new,old in enumerate(ids)} for k,ids in [('nodes',nodes),('meshes',meshes),('accessors',accessors),('bufferViews',views)]}
 h={'asset':copy.deepcopy(g['asset']),'scene':0,'scenes':[{'nodes':[0]}],'buffers':[{}]};hb=bytearray()
 for key in ['materials','images','textures','samplers']:h[key]=copy.deepcopy(g.get(key,[]))
 for key,ids in [('nodes',nodes),('meshes',meshes),('accessors',accessors),('bufferViews',views)]:h[key]=[copy.deepcopy(g[key][i]) for i in ids]
 for node in h['nodes']:
  if 'children' in node:node['children']=[maps['nodes'][i] for i in node['children']]
  if 'mesh' in node:node['mesh']=maps['meshes'][node['mesh']]
 for key in ['translation','rotation','scale']:h['nodes'][0].pop(key,None)
 h['nodes'][0]['matrix']=world.T.flatten().tolist()
 for mesh in h['meshes']:
  for p in mesh['primitives']:
   p['attributes']={k:maps['accessors'][v] for k,v in p['attributes'].items()}
   if 'indices' in p:p['indices']=maps['accessors'][p['indices']]
 for a in h['accessors']:a['bufferView']=maps['bufferViews'][a['bufferView']]
 for image in h['images']:
  if 'bufferView' in image:image['bufferView']=maps['bufferViews'][image['bufferView']]
 for v in h['bufferViews']:
  while len(hb)%4:hb.append(0)
  start=v.get('byteOffset',0);v['byteOffset']=len(hb);hb.extend(b[start:start+v['byteLength']]);v['buffer']=0
 return h,hb

def merge(base,exported,prepared,output):
 original,bb=read(base);g=copy.deepcopy(original);b=bytearray(bb);extra,eb=read(exported);report=json.loads(Path(prepared).with_suffix('.packages.json').read_text());roots={};worlds={}
 def visit(i,parent):
  world=parent@matrix(extra['nodes'][i]);name=extra['nodes'][i].get('name');roots.setdefault(name,[]).append(i);worlds[i]=world
  for j in extra['nodes'][i].get('children',[]):visit(j,world)
 for i in extra['scenes'][extra.get('scene',0)]['nodes']:visit(i,np.eye(4))
 existing={v.get('name') for v in g['nodes']};audit=[]
 for c in report['components']:
  row={**c,'status':'pending'};audit.append(row);ids=roots.get(c['designator'],[])
  if c['designator'] in existing:row['reason']='native_component_already_present';continue
  if len(ids)!=1:row['reason']='native_export_component_missing_or_ambiguous';continue
  try:
   h,hb=subset(extra,eb,ids[0],worlds[ids[0]])
   if not h['meshes']:raise ValueError('native_export_component_has_no_geometry')
   extras={**c,'geometryEvidence':'compatible_KiCad_library_pad_registered','exactManufacturerModel':False}
   trial=copy.deepcopy(g);tb=bytearray(b);assembly.append_scene(trial,tb,h,hb,np.eye(4),extras);g,b=trial,tb;row['status']='assembled'
  except (ValueError,KeyError,IndexError) as e:row['reason']=str(e)
 # Original buffers/nodes/materials survive byte-for-byte/in the same order.
 assert bytes(b[:len(bb)])==bytes(bb)
 for key in ['nodes','meshes','materials']:assert g[key][:len(original.get(key,[]))]==original.get(key,[])
 write(Path(output),g,b);result={'components':audit,'assembled':sum(r['status']=='assembled' for r in audit),'substrateGeometryUnchanged':True,'nativeOriginalPreserved':True,'sourceSHA256':assembly.sha(base),'outputFile':Path(output).name,'outputSHA256':assembly.sha(output),'status':'finished_partial','frame':'native_KiCad_exported_component_subtrees'}
 assembly.atomic_json(Path(output).with_suffix('.components.json'),result)

if __name__=='__main__':
 if sys.argv[1]=='prepare':prepare(*sys.argv[2:5])
 elif sys.argv[1]=='merge':merge(*sys.argv[2:6])
