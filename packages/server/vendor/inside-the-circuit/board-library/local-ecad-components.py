"""Resolve compatible installed packages using labelled pad geometry, not board names.
No downloads. No part identity is inferred from a package. All matches are audited.
"""
import importlib.util,json,os,re,sys,hashlib,math,time,copy
from pathlib import Path
import numpy as np
HERE=Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location('native_ecad',HERE/'kicad-data.py');native=importlib.util.module_from_spec(spec);spec.loader.exec_module(native)
from package_index import PackageIndex
import package_compatibility as compatibility

def digest(p):return hashlib.sha256(Path(p).read_bytes()).hexdigest()
def canonical(s):return re.sub('[^a-z0-9]','',s.lower())
def vector(node,name,default):
 v=native.one(native.one(node,name),'xyz')[1:]
 return np.array([float(x) for x in v]) if len(v)==3 else np.array(default,dtype=float)

def resolve_model(uri,root):
 relative=re.sub(r'^\$\{KICAD\d+_3DMODEL_DIR\}/','',uri.replace('\\','/'))
 if '$' in relative or Path(relative).is_absolute() or ':' in relative:return None
 p=(root/relative).resolve()
 if not p.is_relative_to(root):return None
 if p.suffix.lower()=='.wrl' and p.with_suffix('.step').is_file():p=p.with_suffix('.step')
 return p if p.is_file() and p.suffix.lower() in ('.step','.stp') else None

def package_signature(pads,name,side):
 p=sorted(pads,key=lambda x:str(x['pin']));xy=np.array([x['center'] for x in p]);origin=xy[0];anchor=xy[np.argmax(np.linalg.norm(xy-origin,axis=1))]
 return json.dumps([name,side,[(str(x['pin']),sorted(x['size']),x.get('hole'),round(float(np.linalg.norm(np.array(x['center'])-origin)),8),round(float(np.linalg.norm(np.array(x['center'])-anchor)),8)) for x in p]])

def atomic_json(file,data):
 file=Path(file);temp=file.with_suffix('.tmp');temp.write_text(json.dumps(data,indent=2),encoding='utf-8');temp.replace(file)

def resolve(source,output,prior_file=None):
 start=time.monotonic()
 doc=json.loads(Path(source).read_text(encoding='utf-8'));d=doc['geometry'];policy=json.loads((HERE/'technical-policy.json').read_text())['localComponents']
 footprints=Path(os.environ.get('ITC_KICAD_FOOTPRINT_DIR',''));models=Path(os.environ.get('ITC_KICAD_MODEL_DIR','')).resolve()
 library=json.loads((HERE/'technical-policy.json').read_text())['componentLibrary']
 report={'schema':'local-ecad-components/1','sourceSHA256':d['sha256'],'policy':policy,'components':[],'geometryMeaning':'compatible_library_package_not_exact_manufacturer_model','license':library['license'],'licenseURL':library['licenseURL'],'inferences':0}
 if not os.environ.get('ITC_KICAD_FOOTPRINT_DIR') or not os.environ.get('ITC_KICAD_MODEL_DIR') or not footprints.is_dir() or not models.is_dir():
  report.update(status='unavailable',reason='installed_library_paths_not_configured');Path(output).write_text(json.dumps(report));return report
 # Native KiCad stores Y down; the package fitter and STEP placement use Y up.
 # This is a format coordinate conversion, not a fitted board pose.
 if doc.get('adapter')=='kicad-normalized/1':
  d=copy.deepcopy(d)
  for p in d['pads']:
   p['center'][1]=-p['center'][1];p['rotation']=-float(p.get('rotation') or 0)
  report['sourceFrame']='kicad_xy_down_converted_to_engineering_xy_up'
 else:report['sourceFrame']='delivered_engineering_xy_up'
 index=PackageIndex(footprints,native,canonical);verified={};hashes={};grouped={}
 prior=json.loads(Path(prior_file).read_text(encoding='utf-8')) if prior_file else {'references':[]}
 report['originalSourceSHA256']=prior.get('sourceSHA256')
 def terminal_hash(pads):
  values=sorted([[str(p.get('pin')),p['center'],p.get('size'),p.get('hole'),p.get('rotation',0)] for p in pads],key=lambda v:json.dumps(v))
  return hashlib.sha256(json.dumps(values,sort_keys=True,separators=(',',':')).encode()).hexdigest()
 for p in d['pads']:
  grouped.setdefault(p.get('component'),[]).append(p)
 deadline=start+json.loads((HERE/'technical-policy.json').read_text())['conversionTimeoutMs']/1000-10
 def persist():
  report.update(status='resolved_partial',matched=sum(r['status']=='compatible' for r in report['components']),footprintsInstalled=len(index.files),index={'filesRead':index.reads,'reusedMetadata':index.hits,'complete':index.complete},elapsedMs=(time.monotonic()-start)*1000)
  atomic_json(output,report)
 def match_files(candidates,pads,side,context,audit):
  matches=[];considered=0;prefiltered=0
  for f in candidates:
   if time.monotonic()>=deadline:return matches,considered,prefiltered,False
   summary=index.summary(f);considered+=1
   entry={'footprint':str(f.relative_to(footprints))};audit.append(entry)
   family=compatibility.candidate_family(f,summary)
   if context['family'] and family and family!=context['family']:
    entry['reason']='source_family_incompatible_or_unresolved';prefiltered+=1;continue
   fit,reason=compatibility.fit(summary,pads,side,policy,context)
   if fit is None:entry['reason']=reason;prefiltered+=1;continue
   entries=[]
   for m in summary['models']:
    p=resolve_model(m[1],models)
    if not p:continue
    scale=vector(m,'scale',[1,1,1]);offset=vector(m,'offset',[0,0,0]);angles=-np.deg2rad(vector(m,'rotate',[0,0,0]))
    if np.any(scale<=0):continue
    x,y,z=angles;Rx=np.array([[1,0,0],[0,math.cos(x),-math.sin(x)],[0,math.sin(x),math.cos(x)]]);Ry=np.array([[math.cos(y),0,math.sin(y)],[0,1,0],[-math.sin(y),0,math.cos(y)]]);Rz=np.array([[math.cos(z),-math.sin(z),0],[math.sin(z),math.cos(z),0],[0,0,1]])
    model=np.eye(4);model[:3,:3]=Rz@Ry@Rx@np.diag(scale);model[:3,3]=offset/1000
    if p not in hashes:hashes[p]=digest(p)
    entries.append({'file':str(p),'sha256':hashes[p],'uri':m[1],'modelTransform':model.tolist(),'offsetMm':offset.tolist(),'scale':scale.tolist(),'rotationDegrees':vector(m,'rotate',[0,0,0]).tolist()})
   local_fit=None
   if doc.get('adapter')=='kicad-normalized/1':
    local_pads=[]
    for p in pads:
     if not p.get('nativeRecord'):break
     at=native.position(p['nativeRecord']);local_pads.append({**p,'center':[at[0],-at[1]],'rotation':-at[2]})
    if len(local_pads)!=len(pads):entry['reason']='native_pad_frame_missing';continue
    local_fit,reason=compatibility.fit(summary,local_pads,'TOP',policy,context)
    if local_fit is None:entry['reason']='native_local_'+reason;continue
   entry['reason']='compatible_numbered_terminals' if entries else 'no_installed_3d_body'
   body=index.body_geometry(f)
   if entries or all(v>0 for v in body['size']):
    matches.append({'bodyCenterMm':body['center'],'bodySizeMm':body['size'],'bodyBasis':'library_fabrication_outline' if all(v>0 for v in body['size']) else None,'family':family,'mountingAccessory':'socket' if re.search(r'\bsocket\b|_Socket(?:_|\.)',str(f)+' '+summary.get('description',''),re.I) else None,'footprint':str(f.relative_to(footprints)),'footprintSHA256':summary['sha256'],'placement':fit[0].tolist(),'nativeLocalPlacement':local_fit[0].tolist() if local_fit else None,'nativeLocalPadVerification':local_fit[1] if local_fit else None,'padVerification':fit[1],'models':entries})
  return matches,considered,prefiltered,True
 persist()
 # Larger source land patterns first; each uses semantic/package lookup before
 # a full-library search. Small components remain eligible under the same checks.
 def footprint_area(c):
  p=grouped.get(c['index'],[])
  if not p:return 0
  return float(np.prod(np.ptp([v['center'] for v in p],axis=0)+np.max([v['size'] for v in p],axis=0)))
 ordered=sorted(d['components'],key=lambda c:(-footprint_area(c),c['index']))
 for c in ordered:
  row={'component':c['index'],'designator':c.get('designator'),'package':c.get('footprint'),'side':c.get('side'),'status':'pending'};report['components'].append(row)
  pads=grouped.get(c['index'],[]);context=compatibility.evidence(c,pads);row['sourceEvidence']=context
  if context['excluded']:
   row.update(status='excluded',reason=context['excluded'],electricalGeometryPreserved=True);continue
  if any(m.get('component')==c['index'] and m.get('status')=='available' for m in d.get('models',[])):
   row.update(status='preserved_native',modelFidelity='source_referenced',reason='source_referenced_geometry_already_available');continue
  if time.monotonic()>=deadline:row['reason']='library_search_budget_exhausted';continue
  name=canonical((c.get('footprint') or '').split(':')[-1])
  pads=[p for p in pads if p.get('pin')]
  if c.get('side') not in ('TOP','BOTTOM') or len(pads)<2:row['reason']='side_or_numbered_pads_missing';continue
  signature=package_signature(pads,name+str(context),c['side']);named=list(dict.fromkeys(f for a in compatibility.aliases(c.get('footprint') or '') for f in index.named(canonical(a))));candidates=verified.get(signature,named);row['equivalentPackageNames']=compatibility.aliases(c.get('footprint') or '');row['candidates']=[]
  row['stableReference']={'designator':c.get('designator'),'sourceSHA256':prior.get('sourceSHA256'),'terminalSHA256':terminal_hash(pads)}
  previous=[]
  for saved in prior.get('references',[]):
   if saved.get('designator')!=c.get('designator') or saved.get('sourceSHA256')!=prior.get('sourceSHA256'):continue
   previous_pads=copy.deepcopy(saved.get('pads',[]))
   if saved.get('native'):
    for p in previous_pads:p['center'][1]=-p['center'][1];p['rotation']=-float(p.get('rotation') or 0)
   if terminal_hash(previous_pads)!=row['stableReference']['terminalSHA256']:continue
   f=(footprints/saved['footprint']).resolve()
   if not f.is_relative_to(footprints.resolve()) or not f.is_file() or digest(f)!=saved.get('footprintSHA256'):continue
   if any(not Path(m['file']).is_file() or not Path(m['file']).resolve().is_relative_to(models) or digest(m['file'])!=m.get('sha256') for m in saved.get('models',[])):continue
   previous.append(f)
  candidates=list(dict.fromkeys(previous+list(candidates)))
  row['priorCandidateShortlist']=[str(f.relative_to(footprints)) for f in previous]
  row['candidateSelection']='stable_source_reference_and_terminal_hash_then_package_name_revalidated' if previous else 'package_name_then_numbered_pad_verification'
  matches,considered,prefiltered,complete=match_files(candidates,pads,c['side'],context,row['candidates'])
  if signature in verified:row['repeatedPackageShortlistReused']=True
  elif not matches and complete:
   candidates=index.by_count(len(pads),deadline);row['candidateSelection']='indexed_pad_geometry_without_package_aliases'
   if candidates is None:row['reason']='library_index_incomplete';persist();continue
   matches,n,f,complete=match_files(candidates,pads,c['side'],context,row['candidates']);considered+=n;prefiltered+=f
  row.update(footprintsConsidered=considered,dimensionRejections=prefiltered)
  if not complete:row['reason']='candidate_search_incomplete_no_uniqueness_claim';persist();continue
  verified[signature]=[footprints/m['footprint'] for m in matches]
  unique={json.dumps([np.round(m['placement'],12).tolist(),[(r['sha256'],r['modelTransform']) for r in m['models']],None if m['models'] else [m['bodyCenterMm'],m['bodySizeMm']]],sort_keys=True):m for m in matches}
  volumes=[m for m in unique.values() if m['models']]
  selected,reason=compatibility.representative(volumes or list(unique.values()),context,policy)
  if selected and not selected['models']:
   row.update(reason='compatible_fabrication_envelope_without_3d_model',geometryCandidate=selected,alternatives=[m['footprint'] for m in matches]);persist();continue
  if selected:row.update(status='compatible',modelFidelity='compatible' if len(unique)==1 else 'approximate_representative',selectionBasis='source_semantics_numbered_terminals_and_library_body',electricalIdentityInferred=False,heightBasis='library_package_representative_not_measured',alternatives=[m['footprint'] for m in matches],**selected)
  else:row.update(reason=reason,alternatives=[m['footprint'] for m in matches])
  persist()
 for row in report['components']:
  row['resolutionTier']='manufacturer_or_source_CAD' if row['status']=='preserved_native' else 'exact_or_equivalent_library_geometry' if row['status']=='compatible' else 'source_dimensions_or_selectable_contour_pending'
  if row['status']=='pending':row['volumeMissingReason']=row.get('reason','no_verified_body');row['flatFallback']={'source':'original_ECAD_regions_or_terminals','heightInvented':False}
 persist();index.close();return report
if __name__=='__main__':resolve(*sys.argv[1:4])
