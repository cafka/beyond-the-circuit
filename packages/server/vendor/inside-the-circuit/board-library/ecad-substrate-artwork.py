"""Attach delivered ECAD artwork in its construction frame, respecting CAD voids."""
import copy,sys,json
from pathlib import Path
import numpy as np
sys.path.insert(0,str(Path(__file__).with_name('ecad-readers')))
from compose import read,write,arr

def apply(model,geometry,source):
 g,raw=read(model);b=bytearray(raw);outline=np.array(geometry['outline'])/1000;low=outline.min(0);high=outline.max(0);w,h=high-low
 candidates=[n for n in g['nodes'] if n.get('name')=='substrate' and 'mesh' in n]
 if len(candidates)!=1:raise ValueError('generated_substrate_leaf_ambiguous')
 def view(data):
  while len(b)%4:b.append(0)
  g['bufferViews'].append({'buffer':0,'byteOffset':len(b),'byteLength':len(data)});b.extend(data);return len(g['bufferViews'])-1
 def accessor(a,typ,component):
  g['accessors'].append({'bufferView':view(a.tobytes()),'componentType':component,'count':len(a),'type':typ});return len(g['accessors'])-1
 mesh=g['meshes'][candidates[0]['mesh']];prims=[];counts={}
 for prim in mesh['primitives']:
  p=arr(g,raw,prim['attributes']['POSITION']);ix=arr(g,raw,prim['indices']).reshape(-1,3);u=(p[:,0]-low[0])/w;v=(p[:,2]+high[1])/h;used=np.zeros(len(ix),dtype=bool)
  for side,y,uv in [('top',p[:,1].max(),np.c_[u,v]),('bottom',p[:,1].min(),np.c_[1-u,v])]:
   mask=np.all(abs(p[ix,1]-y)<1e-8,axis=1);image=Path(source)/(side+'-full.png')
   if not image.is_file() or not mask.any():continue
   g.setdefault('images',[]).append({'bufferView':view(image.read_bytes()),'mimeType':'image/png'});g.setdefault('textures',[]).append({'source':len(g['images'])-1})
   material=copy.deepcopy(g['materials'][prim['material']]);material['name']='documented_ECAD_'+side;material['pbrMetallicRoughness'].update(baseColorFactor=[1,1,1,1],baseColorTexture={'index':len(g['textures'])-1});g['materials'].append(material)
   q=copy.deepcopy(prim);q['material']=len(g['materials'])-1;q['indices']=accessor(ix[mask].reshape(-1).astype('<u4'),'SCALAR',5125);q['attributes']['TEXCOORD_0']=accessor(uv.astype('<f4'),'VEC2',5126);prims.append(q);used|=mask;counts[side]=int(mask.sum())
  if (~used).any():q=copy.deepcopy(prim);q['indices']=accessor(ix[~used].reshape(-1).astype('<u4'),'SCALAR',5125);prims.append(q)
 if not counts:return {'status':'missing_source_artwork'}
 mesh['primitives']=prims;g['asset'].setdefault('extras',{})['ecadArtwork']={'sourceSHA256':geometry['sha256'],'basis':'same_source_construction_frame','triangles':counts,'noNewConnections':True};write(model,g,b)
 return {'status':'applied','faces':counts,'basis':'same_source_construction_frame','sourceSHA256':geometry['sha256'],'colours':'illustrative_layer_palette','limitations':geometry.get('omissions',[])}
