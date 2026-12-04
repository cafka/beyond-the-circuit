"""Add pad-registered library packages to a source-dimensional ECAD substrate.
Reuses the STEP converter and GLB reader/writer. Does not change existing geometry.
"""
import copy,hashlib,json,subprocess,sys,time,platform,importlib.metadata
from pathlib import Path
import numpy as np
HERE=Path(__file__).resolve().parent
sys.path.insert(0,str(HERE/'ecad-readers'))
from compose import read,write
from package_index import library_cache

def sha(file):return hashlib.sha256(Path(file).read_bytes()).hexdigest()
def atomic_json(file,data):
 temp=Path(str(file)+'.tmp');temp.write_text(json.dumps(data,indent=2),encoding='utf-8');temp.replace(file)

def converter_configuration():
 packages=sorted((d.metadata['Name'],d.version) for d in importlib.metadata.distributions(path=[str(HERE.parents[1]/'.local/cad-native')]))
 return {'converterSHA256':sha(HERE/'convert-step.py'),'faceDiagnosticsSHA256':sha(HERE/'cad_face_diagnostics.py'),'packages':packages,'python':platform.python_version(),'options':['--format','step'],'incompletePreview':False,'schema':'library-component-conversion/1'}

def converted_package(source,model,dest,configuration,timeout):
 raw=source.read_bytes()
 if hashlib.sha256(raw).hexdigest()!=model['sha256']:raise ValueError('local_model_changed')
 key=hashlib.sha256(json.dumps([model['sha256'],configuration],sort_keys=True).encode()).hexdigest()
 cache=library_cache()/'converted-v1'/key[:24];receipt=cache/'verified.json';cached=cache/'part.glb'
 dest.mkdir(parents=True,exist_ok=True);glb=dest/'part.glb';copyfile=dest/'source.step';copyfile.write_bytes(raw)
 if receipt.is_file() and cached.is_file():
  r=json.loads(receipt.read_text())
  if r.get('key')==key and sha(cached)==r.get('glbSHA256'):
   h,hb=read(cached)
   if h.get('meshes') and h.get('nodes'):
    glb.write_bytes(cached.read_bytes());atomic_json(dest/'conversion-process.json',{'status':'verified_library_conversion_reused','key':key,'sourceSHA256':model['sha256'],'configuration':configuration,'glbSHA256':r['glbSHA256']});return (h,hb),True,key
 command=[sys.executable,str(HERE/'convert-step.py'),str(copyfile),str(glb),'--sha256',model['sha256']]
 try:
  p=subprocess.run(command,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,encoding='utf-8',errors='replace',timeout=timeout)
  atomic_json(dest/'conversion-process.json',{'command':command,'exitCode':p.returncode,'stdout':p.stdout,'stderr':p.stderr,'configuration':configuration})
 except subprocess.TimeoutExpired as e:
  atomic_json(dest/'conversion-process.json',{'command':command,'timedOut':True,'timeoutSeconds':timeout,'stdout':str(e.stdout or ''),'stderr':str(e.stderr or '')});raise
 if p.returncode:raise ValueError('component_STEP_conversion_failed')
 h,hb=read(glb);conversion=json.loads(glb.with_suffix('.conversion.json').read_text())
 triangles=sum((h['accessors'][p['indices']]['count'] if 'indices' in p else h['accessors'][p['attributes']['POSITION']]['count'])//3 for m in h['meshes'] for p in m['primitives'])
 if not triangles or triangles!=conversion.get('nativeTriangles'):raise ValueError('component_triangle_loss')
 cache.mkdir(parents=True,exist_ok=True);temp=cache/('part-'+str(__import__('os').getpid())+'.tmp');temp.write_bytes(glb.read_bytes());temp.replace(cached)
 atomic_json(receipt,{'key':key,'sourceSHA256':model['sha256'],'glbSHA256':sha(glb),'configuration':configuration,'triangles':triangles})
 return (h,hb),False,key

def append_scene(g,b,h,hb,matrix,extras):
 if h.get('skins') or h.get('animations') or len(h['buffers'])!=1:raise ValueError('unsupported_component_glb_structure')
 offsets={k:len(g.setdefault(k,[])) for k in ['nodes','meshes','accessors','bufferViews','materials','images','textures','samplers']}
 while len(b)%4:b.append(0)
 bo=len(b);b.extend(hb)
 for v in h.get('bufferViews',[]):
  v=copy.deepcopy(v);v['buffer']=0;v['byteOffset']=v.get('byteOffset',0)+bo;g['bufferViews'].append(v)
 for a in h.get('accessors',[]):
  a=copy.deepcopy(a)
  if 'sparse' in a:raise ValueError('sparse_component_accessors_unsupported')
  if 'bufferView' in a:a['bufferView']+=offsets['bufferViews']
  g['accessors'].append(a)
 for key in ['images','textures','samplers','materials']:
  for item in h.get(key,[]):
   item=copy.deepcopy(item)
   if key=='images':
    if 'uri' in item:raise ValueError('external_component_image_not_allowed')
    item['bufferView']+=offsets['bufferViews']
   if key=='textures':
    if 'source' in item:item['source']+=offsets['images']
    if 'sampler' in item:item['sampler']+=offsets['samplers']
   if key=='materials':
    for parent,fields in [(item,['normalTexture','occlusionTexture','emissiveTexture']),(item.get('pbrMetallicRoughness',{}),['baseColorTexture','metallicRoughnessTexture'])]:
     for f in fields:
      if f in parent:parent[f]['index']+=offsets['textures']
   g[key].append(item)
 for mesh in h.get('meshes',[]):
  mesh=copy.deepcopy(mesh)
  for p in mesh['primitives']:
   p['attributes']={k:v+offsets['accessors'] for k,v in p['attributes'].items()}
   if 'indices' in p:p['indices']+=offsets['accessors']
   if 'material' in p:p['material']+=offsets['materials']
   if p.get('targets') or p.get('extensions'):raise ValueError('unsupported_component_mesh_extension')
  g['meshes'].append(mesh)
 for node in h['nodes']:
  node=copy.deepcopy(node)
  if 'mesh' in node:node['mesh']+=offsets['meshes'];node['name']=extras['designator'];node['extras']={**node.get('extras',{}),**extras}
  if 'children' in node:node['children']=[i+offsets['nodes'] for i in node['children']]
  g['nodes'].append(node)
 roots=[i+offsets['nodes'] for i in h['scenes'][h.get('scene',0)]['nodes']]
 g['nodes'].append({'name':extras['designator']+' placement','matrix':matrix.T.flatten().tolist(),'children':roots,'extras':extras})
 g['scenes'][g.get('scene',0)]['nodes'].append(len(g['nodes'])-1)

def assemble(base,matches,out,thickness,frame='delivered'):
 started=time.monotonic();rules=json.loads((HERE/'technical-policy.json').read_text());deadline=started+rules['conversionTimeoutMs']/1000-10
 report=json.loads(Path(matches).read_text());g,b=read(base);b=bytearray(b);out=Path(out);converted={};audit=[];configuration=converter_configuration();checkpoints=0
 if frame!='delivered':raise ValueError('native_frame_requires_KiCad_component_subtree_export')
 def checkpoint(final=False):
  nonlocal checkpoints
  target=out if final else out.with_name(out.stem+('.a.glb' if checkpoints%2==0 else '.b.glb'))
  temp=target.with_suffix('.tmp');write(temp,g,b);temp.replace(target);checkpoints+=1
  result={'components':audit,'assembled':len(set(c['designator'] for c in audit if c['status']=='assembled')),'substrateGeometryUnchanged':True,'geometryMeaning':'compatible_library_geometry_not_exact_manufacturer_model','status':'finished_partial' if final else 'checkpoint','outputFile':target.name,'outputSHA256':sha(target),'sourceSHA256':sha(base),'frame':frame,'elapsedMs':(time.monotonic()-started)*1000,'conversionConfiguration':configuration}
  atomic_json(out.with_suffix('.components.json'),result);return result
 checkpoint()
 # Same OCCT Z-up to glTF Y-up convention used by the substrate and converter.
 G=np.array([[1,0,0,0],[0,0,1,0],[0,-1,0,0],[0,0,0,1]],dtype=float)
 for c in report.get('components',[]):
  if c['status']!='compatible':continue
  for model in c['models']:
   row={'designator':c['designator'],'sourceSHA256':model['sha256'],'footprint':c['footprint'],'padVerification':c['padVerification'],'status':'pending'};audit.append(row)
   try:
    remaining=deadline-time.monotonic()
    if remaining<=2:raise ValueError('assembly_budget_exhausted_partial_geometry_preserved')
    source=Path(model['file'])
    if model['sha256'] not in converted:
     dest=out.parent/'m'/model['sha256'][:24]
     try:converted[model['sha256']]=converted_package(source,model,dest,configuration,min(remaining-2,rules['localComponents']['partConversionTimeoutMs']/1000))
     except (ValueError,OSError,subprocess.TimeoutExpired) as e:converted[model['sha256']]=str(e);raise
    value=converted[model['sha256']]
    if isinstance(value,str):raise ValueError('same_source_conversion_failed_this_assembly: '+value)
    geometry,reused,key=value;row.update(conversionKey=key,reusedVerifiedLibraryConversion=reused)
    placement=np.array(c['placement']);placement[2,3]=-float(thickness)/1000 if c['side']=='BOTTOM' else 0
    matrix=G@placement@np.array(model['modelTransform'])@G.T
    extras={'designator':c['designator'],'ecadComponentIndex':c['component'],'geometryEvidence':'compatible_KiCad_library_pad_registered','sourceModelSHA256':model['sha256'],'sourceFootprintSHA256':c['footprintSHA256'],'exactManufacturerModel':False}
    # Build into a copy so a rejected part cannot corrupt the retained substrate.
    trial=copy.deepcopy(g);tb=bytearray(b);append_scene(trial,tb,*geometry,matrix,extras);g,b=trial,tb
    row.update(status='assembled',matrix=matrix.tolist())
   except (ValueError,OSError,subprocess.TimeoutExpired) as e:row.update(status='pending',reason=str(e))
   checkpoint()
 return checkpoint(final=True)
if __name__=='__main__':assemble(*sys.argv[1:6])
