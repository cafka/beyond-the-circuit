"""Candidate selection recovered from the supplied lab, not evaluation fixtures.
heightMm is installed height above the PCB; gapMm is its lower clearance.
"""
import re
import numpy as np
from shapely.geometry import Polygon
from .registration import world

def children(a,k):return [x for x in a if isinstance(x,list) and x and x[0]==k]
def child(a,k):return next(iter(children(a,k)),[])
def val(a,k,default=None):
 t=child(a,k);return t[1] if len(t)>1 else default

def local_silk_bounds(fp,side):
 layer='F.SilkS' if side=='TOP' else 'B.SilkS'; pts=[]
 for a in fp:
  if not isinstance(a,list) or not a or val(a,'layer')!=layer:continue
  if a[0] in ('fp_line','fp_rect','fp_arc'):
   for k in ('start','end','mid'):
    v=child(a,k)
    if len(v)>=3:pts.append(list(map(float,v[1:3])))
 if len(pts)<4:return None
 pts=np.asarray(pts);return pts.min(axis=0),pts.max(axis=0)

def candidate(c,ps,fp,registry,source_hash):
 name=c['footprint'].split(':')[-1];value=c.get('value') or '';side=c['side']; mount='through_hole' if all(p.get('plated') for p in ps) else 'smd' if all(not p.get('hole') for p in ps) else 'mixed'
 if c.get('notPopulated'):return None,'not_populated'
 options=[d for d in registry if re.fullmatch(d['footprintRegex'],name,re.I) and re.fullmatch(d['valueRegex'],value,re.I) and d['mounting']==mount and len(ps) in d['padCounts']]
 # A height encoded in the source component value is separate from manufacturer evidence.
 # Only this explicit, structured female-header convention is recognized, never a board name.
 header=re.fullmatch(r'(\d+)x1F-H(\d+(?:\.\d+)?)',value,re.I)
 if not options and header and 'pin header' in (c.get('description') or '').lower() and mount=='through_hole':
  count=int(header[1]);h=float(header[2]);xy=np.array([p['center'] for p in ps]);centered=xy-xy.mean(0);_,sv,vh=np.linalg.svd(centered,full_matrices=False);axis=vh[0];coords=np.sort(centered@axis);diff=np.diff(coords)
  if count==len(ps) and count>=2 and .2<h<50 and sv[-1]<.05 and len(diff) and np.allclose(diff,np.median(diff),atol=.02):
   pitch=float(np.median(diff));options=[{'id':'explicit-ecad-single-row-female-header','bodyMm':[count*pitch,pitch],'heightMm':h,'gapMm':0,'heightBasis':'explicit_ECAD_value_H_not_independent_manufacturer_measurement','allowOverhang':False,'color':[.035,.04,.05,1],'metallic':0,'sourceUrls':[],'sourceSHA256':source_hash,'valueEvidence':value}]
 if len(options)!=1:return None,'missing_or_ambiguous_dimension_evidence'
 d=dict(options[0]);bounds=local_silk_bounds(fp,side)
 if bounds is None:return None,'no_source_silk_envelope'
 lo,hi=bounds;ext=hi-lo;dims=np.array(d['bodyMm'],float)
 orientations=[dims,dims[::-1]];size=min(orientations,key=lambda q:np.linalg.norm((q-ext)/np.maximum(q,.1)))
 if np.any(np.abs(ext-size)>np.maximum(.40,size*.25)):return None,'documented_body_disagrees_with_source_outline'
 center=(lo+hi)/2;corners=np.array([[center[0]-size[0]/2,center[1]-size[1]/2],[center[0]+size[0]/2,center[1]-size[1]/2],[center[0]+size[0]/2,center[1]+size[1]/2],[center[0]-size[0]/2,center[1]+size[1]/2]])
 poly=Polygon([world(p,c['center'],c['rotation']) for p in corners]); return (d,center,size,poly),None

