"""Educational package compatibility. Never assigns an electrical identity.

Source/library pads are land patterns, not measured leads. Their agreement can
support a compatible/representative body, never an exact manufacturer part.
"""
import re, math
import numpy as np

FAMILIES={
 'resistor':r'\bresistor\b|\bresistance\b|\bresistor_',
 'capacitor':r'\bcapacitor\b|\bcapacitance\b|\bcapacitor_',
 'inductor':r'\binductor\b|\bchoke\b|\binductor_',
 'diode':r'\bdiode\b|\brectifier\b|\bdiode_',
 'led':r'\bled\b|\bled_',
 'connector':r'\bconnector\b|\bheader\b|\bsocket\b|\bterminal block\b|\bconnector_',
 'switch':r'\bswitch\b|\bpush.?button\b|\bbutton_',
 'crystal':r'\bcrystal\b|\bresonator\b|\boscillator\b|\bcrystal_',
 'fuse':r'\bfuse\b|\bfuse_',
 'ic':r'\btransistor\b|\bsmall outline package\b|\b(?:sot|msop|mlf)[-_ ]?\d|\bmicrocontroller\b|\bprocessor\b|\btransceiver\b|\bregulator\b|\bintegrated circuit\b|\bpackage_(?:dip|so|qfp|dfn|bga)|\b(?:dip|dil|qfp|qfn|soic|tssop|ssop)[-_ ]?\d'
}
EXCLUSIONS=[('not_fitted',r'\b(?:dnp|dnf|do not (?:fit|populate)|not (?:fitted|mounted|populated))\b'),
 ('solder_bridge_no_body',r'solder.?jumper|solder.?bridge|solder.?link|puente de soldadura'),
 ('testpoint_no_body',r'\btest.?point\b|\btest.?pad\b|\btp[-_]'),
 ('mechanical_or_artwork',r'\bfiducial\b|\bmounting.?hole\b|\btooling.?hole\b|\blogo\b|\bboard.?outline\b|\bframe\b')]

def evidence(component,pads):
 text=' '.join(str(component.get(k) or '') for k in ['description','family','footprint','value','mounting','attributes']).lower()
 attrs=component.get('attributes') or []
 excluded=next((reason for reason,pattern in EXCLUSIONS if re.search(pattern,text)),None)
 if pads and all(not str(p.get('pin') or '') and p.get('hole') for p in pads):excluded='mechanical_hole_no_electrical_body'
 if component.get('notPopulated') or 'dnp' in attrs:excluded='not_fitted'
 families=[k for k,v in FAMILIES.items() if re.search(v,text)]
 if 'led' in families and 'diode' in families:families.remove('diode')
 mounting='through_hole' if pads and all(float(p.get('hole') or 0)>0 for p in pads) else 'smd' if pads and all(not p.get('hole') for p in pads) else 'mixed'
 return {'package':component.get('footprint',''),'text':text,'family':families[0] if len(families)==1 else None,'familyCandidates':families,'mounting':mounting,'excluded':excluded,'basis':'source_ECAD_description_package_attributes_and_pad_records'}

def aliases(name):
 # Industry package nomenclature, never manufacturer or board names.
 value=str(name).split(':')[-1];out=[value]
 for a,b in [(r'\bDIL[-_ ]?(\d+)',r'DIP-\1'),(r'\bSO[-_ ]?(\d+)',r'SOIC-\1'),(r'\bSOT[-_ ]?23\b','SOT-23'),(r'\bTQFP[-_ ]?(\d+)',r'TQFP-\1'),(r'\b(?:PINHD|PINHEADER)[-_ ]?(\d+)X(\d+)',r'PinHeader_\1x\2')]:
  changed=re.sub(a,b,value,flags=re.I)
  if changed!=value:out.append(changed)
 code=re.search(r'^(R|C|L)[-_ ]?(\d{4})(?:[-_ ]|$)',value,re.I)
 if code:out.append(code[1].upper()+'_'+code[2])
 code=re.fullmatch(r'MSOP0?(\d+)',value,re.I)
 if code:out.append('MSOP-'+code[1])
 code=re.fullmatch(r'MLF[-_ ]?(\d+)',value,re.I)
 if code:out.append('QFN-'+code[1])
 return out

def candidate_family(path,summary=None):
 return evidence({'footprint':str(path),'description':(summary or {}).get('description','')},[])['family']

def fit(fp,pads,side,policy,context):
 def terminals(items):
  labels=[str(p.get('pin') or '') for p in items];parsed=[re.fullmatch(r'([A-Za-z_$.-]*)(\d+)',v) for v in labels]
  normalize=bool(labels) and all(parsed) and len({m[1] for m in parsed})==1 and len({m[2] for m in parsed})==len(set(labels))
  result={}
  for i,p in enumerate(items):
   key=str(int(parsed[i][2])) if normalize else labels[i]
   if key in result:
    old=result[key]
    # Coincident duplicate lands can share a terminal. Dispersed exposed-pad
    # arrays require explicit topology; never silently replace them by a box.
    if np.linalg.norm(np.array(old['center'])-p['center'])>1e-6 or old['size']!=p['size']:return None
   result[key]=p
  return result
 source=terminals(fp['pads']);target=terminals(pads)
 if source is None or target is None:return None,'repeated_pad_labels_need_explicit_terminal_grouping'
 if len(source)<2 or set(source)!=set(target):return None,'terminal_labels_or_count_differ'
 ids=sorted(source);x=np.array([source[i]['center'] for i in ids]);y=np.array([target[i]['center'] for i in ids]);distance=np.linalg.norm(x[:,None]-x,axis=2)
 positive=distance[distance>1e-6]
 if not len(positive):return None,'degenerate_terminal_layout'
 pitch=float(positive.min());U,_,Vt=np.linalg.svd((x-x.mean(0)).T@(y-y.mean(0)));required=-1 if side=='BOTTOM' else 1
 D=np.diag([1,required*np.linalg.det(Vt.T@U.T)]);R=Vt.T@D@U.T;t=y.mean(0)-R@x.mean(0);errors=np.linalg.norm(x@R.T+t-y,axis=1)
 tolerance=min(policy['maximumCenterErrorMm'],pitch*policy['pitchErrorFraction'])
 checks=[]
 for j,i in enumerate(ids):
  a=source[i];b=target[i];sa=np.array(a['size']);sb=np.array(b.get('size',[]))
  if len(sa)!=2 or len(sb)!=2 or min(*sa,*sb)<=0:return None,'terminal_dimensions_missing'
  ah=float(a.get('hole') or 0);bh=float(b.get('hole') or 0)
  if bool(ah)!=bool(bh):return None,'mounting_type_mismatch'
  if bh:
   if min(ah,bh)/max(ah,bh)<policy['minimumDrillRatio']:return None,'incompatible_drill_diameters'
   limit=min(tolerance,min(ah,bh)*policy['drillCenterFraction'])
   if errors[j]>limit:return None,'lead_pitch_or_hole_alignment'
   checks.append({'pin':i,'drillRatio':min(ah,bh)/max(ah,bh),'centerErrorMm':float(errors[j])})
  else:
   # Rotate each rectangular land pattern into the target pad's own frame.
   angle=math.radians(-float(b.get('rotation') or 0));Q=np.array([[math.cos(angle),-math.sin(angle)],[math.sin(angle),math.cos(angle)]])
   angleA=math.radians(float(a.get('rotation') or 0));A=np.array([[math.cos(angleA),-math.sin(angleA)],[math.sin(angleA),math.cos(angleA)]])
   corners=np.array([[-1,-1],[-1,1],[1,1],[1,-1]])*sa/2;poly=(corners@A.T@R.T+(x[j]@R.T+t-y[j]))@Q.T
   # Convex clipping computes actual overlap, not an axis-aligned box overlap.
   points=poly.tolist()
   for axis,sign in [(0,1),(0,-1),(1,1),(1,-1)]:
    result=[];bound=sb[axis]/2
    for k,p in enumerate(points):
     q=points[(k+1)%len(points)];dp=sign*p[axis]-bound;dq=sign*q[axis]-bound
     if dp<=0:result.append(p)
     if (dp<=0)!=(dq<=0):result.append((np.array(p)+(np.array(q)-p)*dp/(dp-dq)).tolist())
    points=result
    if not points:break
   area=abs(sum(p[0]*points[(k+1)%len(points)][1]-p[1]*points[(k+1)%len(points)][0] for k,p in enumerate(points)))/2 if points else 0
   overlap=area/min(float(np.prod(sa)),float(np.prod(sb)));ratio=min(float(np.prod(sa)),float(np.prod(sb)))/max(float(np.prod(sa)),float(np.prod(sb)))
   if errors[j]>tolerance or overlap<policy['minimumLandOverlap'] or ratio<policy['minimumLandAreaRatio']:return None,'insufficient_surface_terminal_support'
   checks.append({'pin':i,'landOverlap':overlap,'landAreaRatio':ratio,'centerErrorMm':float(errors[j])})
 M=np.eye(4);M[:2,:2]=R;M[:2,3]=t/1000;M[2,2]=required
 return (M,{'padNumbers':ids,'rmsMm':float(np.sqrt(np.mean(errors**2))),'maxErrorMm':float(errors.max()),'scaleApplied':1,'side':side,'mounting':context['mounting'],'checks':checks,'terminalLabelBasis':'unique_ordinal_prefix_normalization_or_exact_labels','terminalEvidence':'library_land_pattern_proxy_not_measured_leads','orientation':'numbered_terminals_preserved','heightBasis':'selected_library_package_not_measured_board_component'}),None

def representative(matches,context,policy):
 if not matches:return None,'no_compatible_package'
 if len(matches)==1:return matches[0],None
 # A socket is an additional physical assembly, not a variant of the bare IC.
 # Do not let compatible socket terminals make every bare package ambiguous.
 socket_requested=bool(re.search(r'\bsocket\b',context.get('text','')))
 bare=[m for m in matches if not m.get('mountingAccessory')]
 sockets=[m for m in matches if m.get('mountingAccessory')=='socket']
 if socket_requested and sockets:matches=sockets
 elif context.get('family')=='ic' and bare:matches=bare
 if len(matches)==1:return matches[0],None
 # Different electrical families are not interchangeable by geometry. For a
 # known family retain only a common terminal pose and similar body envelope.
 if not context['family']:return None,'ambiguous_family_without_source_evidence'
 # Prefer an explicitly named package family/size over merely compatible land
 # patterns. This resolves ECAD aliases without asserting an electrical part.
 normalize=lambda x:re.sub('[^a-z0-9]','',x.lower())
 names=[normalize(a) for a in aliases(context.get('package','')) if a]
 score=lambda m:max([len(a) for a in names if normalize(m['footprint'].replace('\\','/').split('/')[-1]).startswith(a)]+[0])
 best=max(map(score,matches))
 if best:matches=[m for m in matches if score(m)==best]
 if len(matches)==1:return matches[0],None
 sizes=[np.array(m['bodySizeMm']) for m in matches]
 if any(np.any(s<=0) for s in sizes):return None,'ambiguous_body_dimensions'
 envelopes=[]
 for m,size in zip(matches,sizes):
  M=np.array(m['placement']);center=np.array(m.get('bodyCenterMm') or [0,0]);corners=np.array([[-1,-1],[-1,1],[1,1],[1,-1]])*size/2+center
  world=corners@M[:2,:2].T+M[:2,3]*1000;envelopes.append((world.min(0),world.max(0)))
 extents=np.array([b-a for a,b in envelopes]);centers=np.array([(a+b)/2 for a,b in envelopes])
 if np.any(np.max(extents,axis=0)/np.maximum(np.min(extents,axis=0),1e-6)>policy['equivalentBodyRatio']):return None,'physically_different_package_envelopes'
 if np.max(np.linalg.norm(centers-centers[0],axis=1))>policy['maximumCenterErrorMm']:return None,'ambiguous_package_body_position'
 return min(matches,key=lambda m:(m['padVerification']['rmsMm'],m['footprint'])),None
