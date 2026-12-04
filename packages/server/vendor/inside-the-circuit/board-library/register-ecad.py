"""Register a source PCB document to unmodified mechanical geometry.
Fit: board extents and even-index extruded bodies. Independent check: odd bodies.
No reference photographs, designators or catalog recipe enter registration.
"""
import importlib.util,json,itertools,re
from pathlib import Path
import numpy as np
spec=importlib.util.spec_from_file_location('ec',Path(__file__).with_name('ecad-geometry.py'));ec=importlib.util.module_from_spec(spec);spec.loader.exec_module(ec)
policy=json.loads(Path(__file__).with_name('physical-registration-policy.json').read_text())
def register(data,nodes):
 outline=np.asarray(data.get('outline',[]),dtype=float)
 if outline.ndim!=2 or outline.shape[0]<3 or outline.shape[1]!=2 or not np.isfinite(outline).all():return dict(status='blocked',reason='source_outline_missing_or_invalid',bindings=[],hypotheses=[])
 emin=outline.min(0);emax=outline.max(0);espan=emax-emin
 candidates=[]
 for node in nodes:
  size=np.array(node['max'])-node['min'];normal=int(size.argmin());plane=[a for a in range(3) if a!=normal]
  if size[normal]<=0 or size[normal]>min(size[plane])*.15:continue
  if min(max(abs(size[plane]-espan)),max(abs(size[plane]-espan[::-1])))<=policy['extentTolerance']:candidates.append((node,normal,plane))
 hypotheses=[]
 for board,normal,plane in candidates:
  for perm in [(0,1),(1,0)]:
   if max(abs((np.array(board['max'])-board['min'])[plane]-espan[list(perm)]))>policy['extentTolerance']:continue
   for signs in itertools.product([-1,1],repeat=2):
    transform=np.zeros((3,3));transform[normal,2]=board['max'][normal]
    for j,axis in enumerate(plane):
     source=perm[j];transform[axis,source]=signs[j];transform[axis,2]=((board['min'][axis]+board['max'][axis])-signs[j]*(emin[source]+emax[source]))/2
    # Proper oriented plane: transformed ECAD X cross Y defines its top face.
    topSign=float(np.cross(transform[:,0],transform[:,1])[normal]);transform[normal,2]=board['max'][normal] if topSign>0 else board['min'][normal]
    thickness=board['max'][normal]-board['min'][normal];pairs=[]
    for bi,b in enumerate(data['bodies']):
     if b['modelType']!='0':continue # Imported model silhouette may not be the body bound.
     p=np.c_[b['polygon'],np.ones(len(b['polygon']))]@transform.T;lo=p.min(0);hi=p.max(0);side=data['components'][b['component']]['side']
     if side not in ['TOP','BOTTOM']:continue
     z=[b['minZ'],b['maxZ']] if side=='TOP' else [-thickness-b['maxZ'],-thickness-b['minZ']]
     lo[normal]=min(transform[normal,2]+topSign*np.array(z));hi[normal]=max(transform[normal,2]+topSign*np.array(z))
     distances=sorted((max(np.max(abs(np.array(n['min'])-lo)),np.max(abs(np.array(n['max'])-hi))),n['index']) for n in nodes if n['index']!=board['index'])
     if not distances:continue
     best=distances[0];margin=distances[1][0]-best[0] if len(distances)>1 else 1e9
     if best[0]<=policy['bodyTolerance'] and margin>=policy['alternativeMargin']:pairs.append(dict(body=bi,component=b['component'],node=best[1],errorMm=float(best[0]),marginMm=float(margin),independent=bi%2==1,center=((lo+hi)/2).tolist()))
    fit=[p for p in pairs if not p['independent']];hold=[p for p in pairs if p['independent']]
    coverage=(np.ptp([p['center'] for p in fit],axis=0)[plane]/(np.array(board['max'])-board['min'])[plane]).tolist() if len(fit)>1 else [0,0]
    hypotheses.append(dict(boardNode=board['index'],normal=normal,plane=plane,topSign=topSign,thickness=thickness,transform=transform.tolist(),fit=len(fit),heldout=len(hold),coverage=coverage,pairs=pairs))
 hypotheses.sort(key=lambda h:(h['fit'],min(h['coverage'])),reverse=True)
 if not hypotheses:return dict(status='blocked',reason='no_dimensionally_compatible_planar_mesh',hypotheses=[])
 best=hypotheses[0];runner=hypotheses[1]['fit'] if len(hypotheses)>1 else 0
 valid=best['fit']>=policy['minFitBodies'] and best['heldout']>=policy['minIndependentBodies'] and min(best['coverage'])>=policy['minAxisCoverage'] and best['fit']>runner*2
 # A node or electrical part cannot be assigned twice.
 used={};bindings=[]
 for p in best['pairs']:used.setdefault(p['node'],[]).append(p)
 for p in best['pairs']:
  if len(used[p['node']])==1 and sum(q['component']==p['component'] for q in best['pairs'])==1:bindings.append(p)
 imported=[]
 if valid:bindings,imported=bind_imported(data,nodes,best,bindings)
 return dict(importedBodyAudit=imported,status='verified' if valid else 'ambiguous',reason=None if valid else 'insufficient_independent_body_support_or_ambiguous_orientation',policy=policy['version'],**{k:v for k,v in best.items() if k!='pairs'},bindings=bindings if valid else [],hypotheses=[{k:v for k,v in h.items() if k!='pairs'} for h in hypotheses],maxHeldoutErrorMm=max([p['errorMm'] for p in best['pairs'] if p['independent']],default=None),alignmentDoesNotRepairMissingCadFaces=True)

def bind_imported(data,nodes,frame,bindings):
 """Supplement an independently verified frame, never fit using imported bounds.
 Imported outlines describe a model envelope, not necessarily its lowest solid.
 Require source model identity, XY/top agreement, contained solids and ECAD pads.
 No bottom-face/stand-off is invented; lower clearance is reported explicitly.
 """
 T=np.array(frame['transform']);normal=frame['normal'];plane=frame['plane'];tol=policy['bodyTolerance'];audit=[];proposals=[]
 occupied={n for p in bindings for n in p.get('nodes',[p['node']])};known={p['component'] for p in bindings}
 def model_key(value):return re.sub(r'[^a-z0-9]','',re.sub(r'\.(?:step|stp)$','',re.split(r'[\\/]',str(value or ''))[-1],flags=re.I).lower())
 for bi,b in enumerate(data['bodies']):
  ci=b['component']
  if b.get('modelType')=='0' or ci in known:continue
  c=data['components'][ci];entry=dict(body=bi,component=ci,designator=c.get('designator'));audit.append(entry)
  def reject(reason):entry.update(status='pending',reason=reason)
  if c.get('side') not in ('TOP','BOTTOM') or not b.get('polygon') or b['maxZ']<=b['minZ']:reject('imported_envelope_incomplete');continue
  q=np.c_[b['polygon'],np.ones(len(b['polygon']))]@T.T;lo=q.min(0);hi=q.max(0)
  z=[b['minZ'],b['maxZ']] if c['side']=='TOP' else [-frame['thickness']-b['maxZ'],-frame['thickness']-b['minZ']]
  lo[normal]=min(T[normal,2]+frame['topSign']*np.array(z));hi[normal]=max(T[normal,2]+frame['topSign']*np.array(z))
  key=model_key(b.get('modelName'))
  # Names corroborate a source-model relationship; position alone is insufficient.
  compatible=lambda n:key and re.fullmatch(re.escape(key)+r'(?:n|rgb[0-9]+)?',model_key(n.get('name'))) is not None
  meshes=[n for n in nodes if n['index'] not in occupied and n['index']!=frame['boardNode'] and compatible(n) and np.all(np.array(n['min'])>=lo-tol) and np.all(np.array(n['max'])<=hi+tol)]
  if not meshes:reject('no_source_model_solids_in_imported_envelope');continue
  actualLo=np.min([n['min'] for n in meshes],axis=0);actualHi=np.max([n['max'] for n in meshes],axis=0)
  outward=(frame['topSign'] if c['side']=='TOP' else -frame['topSign'])
  upper=actualHi[normal] if outward>0 else actualLo[normal];expected=hi[normal] if outward>0 else lo[normal]
  error=max(np.max(abs(actualLo[plane]-lo[plane])),np.max(abs(actualHi[plane]-hi[plane])),abs(upper-expected))
  if error>tol:reject('imported_xy_or_top_extent_mismatch');entry['errorMm']=float(error);continue
  pads=[p for p in data.get('pads',[]) if p.get('component')==ci]
  if not pads:reject('imported_terminal_evidence_missing');continue
  # At least one documented terminal must support this envelope, in the same frame.
  supported=0
  for pad in pads:
   center=np.array([*pad['center'],1])@T.T;radius=max(pad.get('size',[0]))/2
   if np.all(center[plane]>=lo[plane]-radius-tol) and np.all(center[plane]<=hi[plane]+radius+tol):supported+=1
  if not supported:reject('imported_terminal_support_mismatch');continue
  entry.update(status='candidate',errorMm=float(error),nodes=[n['index'] for n in meshes],terminalSupport=supported)
  proposals.append(dict(body=bi,component=ci,node=meshes[0]['index'],nodes=entry['nodes'],errorMm=float(error),independent=True,center=((actualLo+actualHi)/2).tolist(),basis='source_imported_model_in_independently_verified_ECAD_frame',terminalSupport=supported,lowerClearanceMm=float(max(0,actualLo[normal]-lo[normal]) if outward>0 else max(0,hi[normal]-actualHi[normal])),boundsSemantics='XY_and_outward_face_verified_lower_clearance_not_inferred'))
 for p in proposals:
  a=next(a for a in audit if a['body']==p['body'])
  conflict=any(q is not p and (q['component']==p['component'] or set(q['nodes'])&set(p['nodes'])) for q in proposals)
  if conflict:a.update(status='pending',reason='imported_assembly_ownership_ambiguous')
  else:a.update(status='bound');bindings.append(p)
 return bindings,audit

if __name__=='__main__':
 import sys
 data=ec.read_ecad(sys.argv[1]);result=register(data,ec.read_glb(sys.argv[2]));Path(sys.argv[3]).write_text(json.dumps(result,indent=2));print(json.dumps({k:v for k,v in result.items() if k not in ['bindings','hypotheses']}))
