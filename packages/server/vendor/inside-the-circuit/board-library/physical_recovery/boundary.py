"""Adaptive local boundary evidence; RGB is context, never part identity."""
import cv2
import numpy as np
from shapely.geometry import Polygon
from .registration import project

def local_boundary(im,polygon_mm,A):
 points=project(np.array(polygon_mm.exterior.coords)[:-1],A);expected=Polygon(points)
 margin=max(5,float(np.sqrt(expected.area))*.25);lo=np.floor(points.min(0)-margin).astype(int);hi=np.ceil(points.max(0)+margin).astype(int)
 lo=np.maximum(lo,0);hi=np.minimum(hi,[im.shape[1],im.shape[0]])
 if np.any(hi-lo<5):return {'accepted':False,'reason':'adaptive_window_outside_capture'}
 image=im[lo[1]:hi[1],lo[0]:hi[0]];edges=cv2.Canny(cv2.cvtColor(image,cv2.COLOR_BGR2GRAY),45,120)
 contours,_=cv2.findContours(edges,cv2.RETR_LIST,cv2.CHAIN_APPROX_SIMPLE);candidates=[]
 for c in contours:
  p=cv2.approxPolyDP(c,.015*cv2.arcLength(c,True),True).reshape(-1,2)+lo
  if len(p)<3:continue
  q=Polygon(p)
  if not q.is_valid or q.area<=0:continue
  overlap=expected.intersection(q).area;union=expected.union(q).area;coverage=overlap/expected.area;ratio=min(q.area,expected.area)/max(q.area,expected.area)
  if coverage<.60 or ratio<.60:continue
  candidates.append({'polygonPixels':p.tolist(),'iou':overlap/union,'coverage':coverage,'areaRatio':ratio})
 candidates.sort(key=lambda c:c['iou'],reverse=True)
 if not candidates:return {'accepted':False,'reason':'no_closed_boundary_in_adaptive_window','window':[lo.tolist(),hi.tolist()]}
 best=candidates[0];rivals=[c for c in candidates[1:] if Polygon(c['polygonPixels']).symmetric_difference(Polygon(best['polygonPixels'])).area/expected.area>.15]
 accepted=best['iou']>=.60 and (not rivals or best['iou']-rivals[0]['iou']>=.08)
 mask=np.zeros(image.shape[:2],np.uint8);cv2.fillPoly(mask,[np.round(points-lo).astype(np.int32)],255)
 inside=image[mask!=0];outside=image[mask==0]
 rgbContrast=float(np.linalg.norm(np.median(inside,axis=0)-np.median(outside,axis=0))/255) if len(inside) and len(outside) else None
 return {'accepted':accepted,**best,'alternatives':rivals[:3],'window':[lo.tolist(),hi.tolist()],'rgbBoundaryContrast':rgbContrast,'rgbUsedForIdentity':False,'reason':None if accepted else 'ambiguous_or_weak_local_boundary','policy':'adaptive-physical-boundary/1'}
