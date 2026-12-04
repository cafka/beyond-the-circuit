"""Registered substrate replacement using Codex's existing registration contract.
Keep every original component mesh, material, buffer and transform unchanged.
New adapter merges the source-derived substrate and maps the two 2D textures.
No fixed board name, dimensions, node index or component designator.
"""
import argparse,copy,hashlib,json,struct
from pathlib import Path
import numpy as np

def read(path):
 raw=Path(path).read_bytes();n=struct.unpack_from('<I',raw,12)[0];g=json.loads(raw[20:20+n]);return g,raw[28+n:28+n+g['buffers'][0]['byteLength']]
def digest(b):return hashlib.sha256(b).hexdigest()
def arr(g,b,idx):
 a=g['accessors'][idx];v=g['bufferViews'][a['bufferView']];dtype={5126:'<f4',5125:'<u4',5123:'<u2',5121:'u1'}[a['componentType']];dim={'SCALAR':1,'VEC2':2,'VEC3':3,'VEC4':4}[a['type']];stride=v.get('byteStride',np.dtype(dtype).itemsize*dim)
 return np.ndarray((a['count'],dim),dtype=dtype,buffer=b,offset=v.get('byteOffset',0)+a.get('byteOffset',0),strides=(stride,np.dtype(dtype).itemsize)).copy()
def write(path,g,b):
 g['buffers'][0]['byteLength']=len(b);s=json.dumps(g,separators=(',',':')).encode();s+=b' '*((-len(s))%4);b=bytes(b)+b'\0'*((-len(b))%4)
 Path(path).write_bytes(struct.pack('<III',0x46546c67,2,28+len(s)+len(b))+struct.pack('<II',len(s),0x4e4f534a)+s+struct.pack('<II',len(b),0x004e4942)+b)
def compose(original,substrate,registration,geometry,top,bottom,out):
 g,ob=read(original);sg,sb=read(substrate);reg=json.loads(Path(registration).read_text());data=json.loads(Path(geometry).read_text());assert reg['status']=='verified','registration must be verified';assert len(g['buffers'])==len(sg['buffers'])==1;assert not sg.get('extensionsUsed'),'unsupported extensions in substrate'
 old=copy.deepcopy(g);b=bytearray(ob);N=len(g['nodes']);mi=len(g['meshes']);ai=len(g['accessors']);vi=len(g['bufferViews']);ma=len(g['materials']);target=reg['boardNode'];assert 'mesh' in g['nodes'][target] and not g['nodes'][target].get('children'),'replacement only for substrate leaf'
 # Merge second GLB with offset indices; the original binary prefix remains byte-identical.
 while len(b)%4:b.append(0)
 bo=len(b);b.extend(sb)
 for v in sg['bufferViews']:
  v=copy.deepcopy(v);v['byteOffset']=v.get('byteOffset',0)+bo;g['bufferViews'].append(v)
 for a in sg['accessors']:
  a=copy.deepcopy(a);a['bufferView']+=vi;g['accessors'].append(a)
 g['materials'].extend(copy.deepcopy(sg['materials']))
 for m in sg['meshes']:
  m=copy.deepcopy(m)
  for p in m['primitives']:
   p['attributes']={k:v+ai for k,v in p['attributes'].items()};p['indices']+=ai;p['material']+=ma
  g['meshes'].append(m)
 for n in sg['nodes']:
  n=copy.deepcopy(n)
  if 'mesh' in n:n['mesh']+=mi
  if 'children' in n:n['children']=[i+N for i in n['children']]
  g['nodes'].append(n)
 def view(raw,target=None):
  while len(b)%4:b.append(0)
  v={'buffer':0,'byteOffset':len(b),'byteLength':len(raw)}
  if target:v['target']=target
  g['bufferViews'].append(v);b.extend(raw);return len(g['bufferViews'])-1
 def accessor(array,typ,component,target):
  a={'bufferView':view(array.tobytes(),target),'componentType':component,'count':len(array),'type':typ};g['accessors'].append(a);return len(g['accessors'])-1
 def material(image,name):
  g.setdefault('images',[]).append({'bufferView':view(Path(image).read_bytes()),'mimeType':'image/png','name':name});g.setdefault('textures',[]).append({'source':len(g['images'])-1});g['materials'].append({'name':name,'pbrMetallicRoughness':{'baseColorFactor':[1,1,1,1],'baseColorTexture':{'index':len(g['textures'])-1},'metallicFactor':0,'roughnessFactor':.65},'doubleSided':True});return len(g['materials'])-1
 # Use actual triangulated substrate faces, not a rectangle across holes.
 matches=[n for n in sg['nodes'] if n.get('name')=='substrate' and 'mesh' in n];assert len(matches)==1
 mesh=matches[0]['mesh'];assert len(sg['meshes'][mesh]['primitives'])==1
 prim=sg['meshes'][mesh]['primitives'][0];p=arr(sg,sb,prim['attributes']['POSITION']);ix=arr(sg,sb,prim['indices']).reshape(-1,3)
 outline=np.array(data['outline']);low=outline.min(0)/1000;high=outline.max(0)/1000;w,h=high-low;assert w>0 and h>0
 assert np.allclose(p[:,0].min(),low[0],atol=1e-7) and np.allclose(p[:,0].max(),high[0],atol=1e-7);assert np.allclose(p[:,2].min(),-high[1],atol=1e-7) and np.allclose(p[:,2].max(),-low[1],atol=1e-7)
 assert abs((p[:,1].max()-p[:,1].min())*1000-reg['thickness'])<.001
 top_sel=np.all(abs(p[ix,1]-p[:,1].max())<1e-8,axis=1);bot_sel=np.all(abs(p[ix,1]-p[:,1].min())<1e-8,axis=1);assert not np.any(top_sel&bot_sel) and top_sel.any() and bot_sel.any()
 u=(p[:,0]-low[0])/w;v=(p[:,2]+high[1])/h
 newprims=[]
 for mask,name,image,uv in [(top_sel,'ECAD top',top,np.c_[u,v]),(bot_sel,'ECAD bottom',bottom,np.c_[1-u,v]),(~(top_sel|bot_sel),'substrate walls',None,None)]:
  pnew=copy.deepcopy(g['meshes'][mesh+mi]['primitives'][0]);pnew['indices']=accessor(ix[mask].reshape(-1).astype('<u4'),'SCALAR',5125,34963)
  if image:
   pnew['attributes']['TEXCOORD_0']=accessor(uv.astype('<f4'),'VEC2',5126,34962);pnew['material']=material(image,name)
  newprims.append(pnew)
 g['meshes'][mesh+mi]['primitives']=newprims
 # Same rigid frame formula as Codex prepare-physical-details.py.
 T=np.array(reg['transform']);R=np.zeros((3,3));R[:,:2]=T[:,:2];R[reg['normal'],2]=reg['topSign'];G=np.array([[1,0,0],[0,0,1],[0,-1,0]]);A=np.eye(4);A[:3,:3]=R@G.T;A[:3,3]=T[:,2]/1000;assert np.allclose(A[:3,:3].T@A[:3,:3],np.eye(3)) and abs(np.linalg.det(A[:3,:3])-1)<1e-9
 roots=[N+i for i in sg['scenes'][sg.get('scene',0)]['nodes']];g['nodes'].append({'name':'documented-substrate-frame','matrix':A.T.flatten().tolist(),'children':roots});root=len(g['nodes'])-1
 # Hide exactly the source leaf by detaching it; leave all original node records otherwise unchanged.
 changed=[]
 for i,n in enumerate(g['nodes'][:N]):
  if target in n.get('children',[]):n['children']=[x for x in n['children'] if x!=target];changed.append(i)
 scene=g['scenes'][g.get('scene',0)];scene['nodes']=[x for x in scene['nodes'] if x!=target]+[root]
 assert len(changed)<=1
 assert g['meshes'][:mi]==old['meshes'] and g['materials'][:ma]==old['materials'] and g['accessors'][:ai]==old['accessors'] and g['bufferViews'][:vi]==old['bufferViews'] and b[:len(ob)]==ob
 assert all(n==old['nodes'][i] for i,n in enumerate(g['nodes'][:N]) if i not in changed)
 def visible(doc):
  out=set()
  def walk(i):
   n=doc['nodes'][i]
   if 'mesh' in n:out.add(i)
   for c in n.get('children',[]):walk(c)
  for i in doc['scenes'][doc.get('scene',0)]['nodes']:walk(i)
  return out
 assert visible(old)-{target}=={i for i in visible(g) if i<N}
 write(out,g,b)
 report={'source_glb_sha256':digest(Path(original).read_bytes()),'result_sha256':digest(Path(out).read_bytes()),'registration_status':reg['status'],'replacement_node':target,'component_mesh_nodes_preserved':len(visible(old)-{target}),'original_mesh_buffer_material_accessors_preserved':True,'components_moved_or_rescaled':False,'texture_triangles':{'top':int(top_sel.sum()),'bottom':int(bot_sel.sum()),'walls':int((~(top_sel|bot_sel)).sum())},'thickness_mm':reg['thickness'],'texture_source':{'top':digest(Path(top).read_bytes()),'bottom':digest(Path(bottom).read_bytes())},'limitations':['Existing substrate GLB must be in ECAD source frame and registered thickness.','Generic bridge in local experiment, not original application integration.','Partial Altium renderer: fills, vias and exact pad stacks remain incomplete.','Texture colors illustrative. No model of unsupported components added.']}
 Path(out).with_suffix('.report.json').write_text(json.dumps(report,indent=2));print(json.dumps(report,indent=2))
if __name__=='__main__':
 p=argparse.ArgumentParser(description=__doc__)
 for name in ['original','substrate','registration','geometry','top','bottom','out']:p.add_argument(name)
 a=p.parse_args();compose(**vars(a))
