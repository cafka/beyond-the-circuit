"""Experimental no-mechanical-hole route, with withheld electrical holes.

The PCB contour proposes a pose; it cannot validate itself. Distributed circular
terminal observations are withheld from the fit. No colour, OCR or identity list.
Strong perspective, hidden outline, or repeated symmetric layouts abstain.
"""
import cv2
import numpy as np
from scipy.spatial.distance import cdist
from scipy.optimize import linear_sum_assignment
from shapely.geometry import MultiPoint, Point
from .registration import outline, project

POLICY_VERSION='outline-and-withheld-terminals/1-experimental'
def register_outline(im,g,pads,face):
 board=outline(g);world=np.array(board.simplify(.1,preserve_topology=True).exterior.coords)[:-1]
 if not 3<=len(world)<=16:raise ValueError('outline_alternative_complex_boundary')
 holes=[p for p in pads if p.get('plated') and p.get('hole',0)>0 and p.get('sourceShape')=='circle' and board.covers(Point(p['center']))]
 holes=list({tuple(np.round(p['center'],5)):p for p in holes}.values())
 if len(holes)<4:raise ValueError('no_independent_visible_terminal_strategy')
 grey=cv2.cvtColor(im,cv2.COLOR_BGR2GRAY);edges=cv2.Canny(grey,45,120);contours,_=cv2.findContours(edges,cv2.RETR_LIST,cv2.CHAIN_APPROX_SIMPLE)
 diag=np.linalg.norm(np.ptp(world,axis=0));scale=np.hypot(*grey.shape)/diag;diam=np.array([p['hole'] for p in holes]);r0=max(2,int(diam.min()*scale*.2));r1=max(r0+2,int(diam.max()*scale))
 found=cv2.HoughCircles(cv2.medianBlur(grey,5),cv2.HOUGH_GRADIENT,1,max(4,r0),param1=100,param2=17,minRadius=r0,maxRadius=r1)
 if found is None:raise ValueError('no_independent_terminal_pixels')
 circles=found[0][:200];anchors=np.array([p['center'] for p in holes]);hypotheses=[]
 for contour in sorted(contours,key=cv2.contourArea,reverse=True)[:40]:
  if cv2.contourArea(contour)<grey.size*.03:continue
  polygon=cv2.approxPolyDP(contour,.005*cv2.arcLength(contour,True),True).reshape(-1,2)
  if len(polygon)!=len(world):continue
  for reflected in (False,True):
   ordered=polygon[::-1] if reflected else polygon
   for shift in range(len(ordered)):
    target=np.roll(ordered,shift,axis=0);A=np.linalg.lstsq(np.c_[world,np.ones(len(world))],target,rcond=None)[0];sv=np.linalg.svd(A[:2],compute_uv=False)
    if sv[1]<=0 or sv[0]/sv[1]>1.15 or np.sign(np.linalg.det(A[:2]))!=(1 if face=='TOP' else -1):continue
    residual=np.linalg.norm(project(world,A)-target,axis=1)
    if max(residual)>max(5,sv.mean()*.95):continue
    dist=cdist(project(anchors,A),circles[:,:2]);dr=np.abs(diam[:,None]*sv.mean()/2-circles[:,2]);rr,cc=linear_sum_assignment(dist+.4*dr)
    good=(dist[rr,cc]<=max(4,sv.mean()*.85))&(dr[rr,cc]<=max(3,sv.mean()*.60));rr,cc=rr[good],cc[good]
    coverage=MultiPoint(anchors[rr]).convex_hull.area/board.area if len(rr)>2 else 0
    if len(rr)<4 or coverage<.2:continue
    score=len(rr)-float(dist[rr,cc].mean())/(10*sv.mean())
    hypotheses.append((score,A,{'face':face,'fitType':'affine','fitResidualPx':residual.tolist(),'matrix':A.tolist(),'withheldTerminalCount':len(rr),'withheldErrorsPx':dist[rr,cc].tolist(),'withheldCoverage':coverage,'detectedPixels':circles[cc,:2].tolist(),'pixelsPerMm':sv.tolist(),'policy':POLICY_VERSION,'scope':'near-normal complete outline, independently observed circular electrical holes; real-board validation pending'}))
 if not hypotheses:raise ValueError('outline_not_supported_by_independent_terminals')
 hypotheses.sort(key=lambda h:h[0],reverse=True);best=hypotheses[0]
 for other in hypotheses[1:]:
  if other[0]>best[0]-.035 and np.mean(np.linalg.norm(project(world,best[1])-project(world,other[1]),axis=1))>1.5*np.mean(best[2]['pixelsPerMm']):raise ValueError('ambiguous_outline_registration')
 return best[1],best[2]
