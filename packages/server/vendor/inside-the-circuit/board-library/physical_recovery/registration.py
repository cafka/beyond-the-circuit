"""Offline, board-independent photo-to-KiCad registration for near-normal captures.
No board names, designators or manually measured image coordinates in the algorithm.
Requires numpy, scipy, opencv-python, shapely. Fails closed on insufficient anchors.
"""
import math,itertools
POLICY_VERSION="external-geometric-lab/1"
import numpy as np
import cv2
from scipy.spatial.distance import cdist
from scipy.optimize import linear_sum_assignment
from shapely.geometry import Polygon, MultiPoint, Point
from shapely.ops import polygonize
from shapely.geometry import LineString

from ecad_coordinates import kicad_world

def world(local,origin,angle):
    return np.array(kicad_world(local,origin,angle))

def corrected_pads(g):
    cs={a['index']:a for a in g['components']}; out=[]
    for p in g['pads']:
        c=cs[p['component']]; at=next((t[1:] for t in p.get('nativeRecord',[]) if isinstance(t,list) and t[0]=='at'),None)
        if at is None or len(at)<2:
            if g.get('coordinateConvention')=='kicad-y-down-placement-v2':out.append(dict(p))
            continue
        q=dict(p); q['center']=world(list(map(float,at[:2])),c['center'],c['rotation']).tolist();out.append(q)
    return out

def outline(g):
    edges=[];direct=[]
    if len(g.get('outline',[]))>=3:direct.append(Polygon(g['outline']))
    for r in g.get('outlinePrimitives',[]):
        if not isinstance(r,list):continue
        m={t[0]:t[1:] for t in r[1:] if isinstance(t,list) and len(t)>1};
        if r[0]=='gr_rect' and 'start' in m and 'end' in m:
            a=np.array(m['start'][:2],float);b=np.array(m['end'][:2],float);direct.append(Polygon([a,[b[0],a[1]],b,[a[0],b[1]]]))
        if r[0]=='gr_poly' and 'pts' in m:
            pts=[list(map(float,p[1:3])) for p in m['pts'] if isinstance(p,list) and p[0]=='xy']
            if len(pts)>=3:direct.append(Polygon(pts))
        if r[0] in ('gr_line','gr_arc') and 'start' in m and 'end' in m:
            a=np.array(m['start'][:2],float); b=np.array(m['end'][:2],float)
            if r[0]=='gr_arc' and 'mid' in m:
                mid=np.array(m['mid'][:2],float)
                try:
                    o=np.linalg.solve(2*np.array([mid-a,b-a]),np.array([mid@mid-a@a,b@b-a@a])); ang=np.arctan2(np.array([a,mid,b])[:,1]-o[1],np.array([a,mid,b])[:,0]-o[0]); span=(ang[2]-ang[0])%(2*np.pi); span=span if (ang[1]-ang[0])%(2*np.pi)<=span else span-2*np.pi; theta=np.linspace(ang[0],ang[0]+span,12); v=o+np.linalg.norm(a-o)*np.c_[np.cos(theta),np.sin(theta)];v[0]=a;v[-1]=b;edges.append(LineString(v));continue
                except np.linalg.LinAlgError: pass
            edges.append(LineString([a,b]))
    polys=[p for p in [*direct,*polygonize(edges)] if p.is_valid and p.area>0];
    if not polys: raise ValueError('no_closed_outline')
    return max(polys,key=lambda x:x.area)

def project(p,A): return np.c_[np.asarray(p),np.ones(len(p))]@A

def register(im,g,pads,face='TOP'):
    board=outline(g); bounds=np.array(board.bounds).reshape(2,2); extent=bounds[1]-bounds[0]
    anchors=[p for p in pads if not p.get('plated') and p.get('hole',0)>0 and p.get('sourceShape')=='circle' and board.covers(Point(p['center']))]
    # Distinct mechanical NPTH holes, not the metallized electrical contacts.
    unique={tuple(np.round(a['center'],5)):a for a in anchors}; anchors=list(unique.values()); W=np.array([a['center'] for a in anchors]); diam=np.array([a['hole'] for a in anchors]);
    if len(W)<4: raise ValueError('need_at_least_four_mechanical_holes')
    if len(W)>40: raise ValueError('too_many_anchors_for_this_prototype')
    h,w=im.shape[:2]; scale=np.hypot(w,h)/np.linalg.norm(extent); grey=cv2.medianBlur(cv2.cvtColor(im,cv2.COLOR_BGR2GRAY),5)
    rmin=max(3,int(diam.min()*scale*.5*.50)); rmax=max(rmin+2,int(np.ceil(diam.max()*scale*.5*1.55)))
    circles=[]
    # Multi-resolution circle proposals. Normalize the image scale for detector stability;
    # keep the original pixel coordinates for fitting and verification.
    for resize in (1., 750./max(w,h)):
        gg=grey if abs(resize-1)<.01 else cv2.resize(grey,None,fx=resize,fy=resize)
        for threshold in (25,20,17):
            v=cv2.HoughCircles(gg,cv2.HOUGH_GRADIENT,1,max(5,int(rmin*.85*resize)),param1=100,param2=threshold,minRadius=max(3,round(rmin*resize)),maxRadius=max(5,round(rmax*resize)))
            if v is None:continue
            for x in v[0]/resize:
                if not any(np.linalg.norm(x[:2]-c[:2])<max(2,rmin*.22) for c in circles):circles.append(x)
            if len(circles)>=max(30,len(W)*6):break
    C=np.array(circles[:70]);
    if len(C)<4:raise ValueError('insufficient_detected_circles')
    flip=np.diag([-1.,1.]) if face=='BOTTOM' else np.eye(2); Q=W@flip
    D=cdist(Q,Q); pairs=sorted(itertools.combinations(range(len(Q)),2),key=lambda p:D[p],reverse=True)[:min(6,len(Q)*(len(Q)-1)//2)]; candidates={}
    for i,j in pairs:
        u=Q[j]-Q[i]; uz=complex(*u)
        for k,l in itertools.permutations(range(len(C)),2):
            v=C[l,:2]-C[k,:2]; factor=complex(*v)/uz; s=abs(factor)
            if not .45*scale<=s<=1.35*scale:continue
            if max(abs(C[k,2]-diam[i]*s/2),abs(C[l,2]-diam[j]*s/2))>max(3,s*.60):continue
            R=np.array([[factor.real,factor.imag],[-factor.imag,factor.real]]); A=np.vstack([flip@R,C[k,:2]-Q[i]@R]);pred=project(W,A);dist=cdist(pred,C[:,:2]);dr=np.abs(diam[:,None]*s/2-C[None,:,2]);cost=dist+dr*.4
            rr,cc=linear_sum_assignment(cost);good=(dist[rr,cc]<=max(4,s*.85))&(dr[rr,cc]<=max(3,s*.60)); rr,cc=rr[good],cc[good]
            if len(rr)<4:continue
            key=tuple(zip(rr.tolist(),cc.tolist())); score=(len(rr),-float(np.mean(dist[rr,cc])),-float(np.mean(dr[rr,cc])))
            if key not in candidates or score>candidates[key][0]:candidates[key]=(score,A,rr,cc)
    if not candidates:raise ValueError('no_consistent_four_hole_registration')
    def similarity(X,Y):
        Q0=X@flip; a=Q0-Q0.mean(0); b=Y-Y.mean(0); az=a[:,0]+1j*a[:,1];bz=b[:,0]+1j*b[:,1]; f=np.vdot(az,bz)/np.vdot(az,az); R=np.array([[f.real,f.imag],[-f.imag,f.real]]); return np.vstack([flip@R,Y.mean(0)-Q0.mean(0)@R])
    boundary=board.exterior; pts=np.array([boundary.interpolate(t,normalized=True).coords[0] for t in np.linspace(0,1,180,endpoint=False)]);edge=cv2.Canny(grey,45,120); distmap=cv2.distanceTransform(255-edge,cv2.DIST_L2,3); valid=[]
    for _,initial,rr,cc in sorted(candidates.values(),key=lambda t:t[0],reverse=True)[:100]:
        X=W[rr]; Y=C[cc,:2]; xa=np.c_[X,np.ones(len(X))]
        if np.linalg.matrix_rank(xa)<3:continue
        for kind,fit in [('similarity',similarity),('affine',lambda x,y:np.linalg.lstsq(np.c_[x,np.ones(len(x))],y,rcond=None)[0])]:
            A=fit(X,Y);sv=np.linalg.svd(A[:2],compute_uv=False);residual=np.linalg.norm(project(X,A)-Y,axis=1);loo=[]
            for i in range(len(rr)):
                m=np.arange(len(rr))!=i
                if np.linalg.matrix_rank(xa[m])<3:loo=[float('inf')];break
                loo.append(float(np.linalg.norm(project(X[i:i+1],fit(X[m],Y[m]))[0]-Y[i])))
            if np.sign(np.linalg.det(A[:2]))!=(1 if face=='TOP' else -1) or sv[0]/sv[1]>1.15 or max(loo)>max(5,sv.mean()*.95):continue
            uv=project(pts,A);inside=(uv[:,0]>=0)&(uv[:,0]<w)&(uv[:,1]>=0)&(uv[:,1]<h);pix=np.round(uv[inside]).astype(int);pix[:,0]=np.clip(pix[:,0],0,w-1);pix[:,1]=np.clip(pix[:,1],0,h-1);support=float(np.sum(distmap[pix[:,1],pix[:,0]]<=max(4,sv.mean()*.75))/len(pts))
            if support<.45:continue
            # Prefer independent perimeter support, then cross-validation and lower complexity.
            score=(len(rr),support-float(np.mean(loo))/(20*sv.mean())-(.003 if kind=='affine' else 0));valid.append((score,A,rr,cc,sv,residual,loo,support,kind))
    if not valid:raise ValueError('registration_geometry_failed')
    valid.sort(key=lambda t:t[0],reverse=True);_,A,rr,cc,sv,residual,loo,support,kind=valid[0]
    for alt in valid[1:]:
        if alt[0][0]==len(rr) and alt[0][1]>valid[0][0][1]-.035 and np.mean(np.linalg.norm(project(W,A)-project(W,alt[1]),axis=1))>sv.mean()*1.5:raise ValueError('ambiguous_anchor_assignment')
    return A,{'face':face,'fitType':kind,'mechanicalAnchors':len(rr),'cadHoleCount':len(W),'circleCandidates':len(C),'cadHolesMm':W[rr].tolist(),'detectedPixels':C[cc,:2].tolist(),'fitResidualPx':residual.tolist(),'leaveOneOutPx':loo,'perimeterSupport':support,'pixelsPerMm':sv.tolist(),'matrix':A.tolist(),'scope':'near-normal image, closed line/arc outline and >=4 round mechanical holes; no general perspective guarantee'}

def association(g,pads,photo,A,flat,face='TOP'):
    cs={c['index']:c for c in g['components']}; by={i:[] for i in cs}
    for p in pads:by[p['component']].append(p)
    refs=[c for c in cs.values() if c['side']==face and c['designator'] in flat and by[c['index']]]
    output=[]
    if not refs:return output
    for r in photo['verification']['components']:
        v=r['verification'];
        if not v.get('accepted'):continue
        poly=Polygon((np.array(v['contour'])-A[2])@np.linalg.inv(A[:2])).buffer(0)
        if poly.is_empty or poly.area<=1e-9 or poly.geom_type!='Polygon':continue
        ranked=[]
        for c in refs:
            ps=by[c['index']]; xy=np.array([p['center'] for p in ps]); hull=MultiPoint(xy).convex_hull.buffer(max(.3,float(np.median([min(p['size']) for p in ps if len(p.get('size',[]))>=2] or [.6]))*.5)); center=Point(np.mean(xy,axis=0));
            cover=hull.intersection(poly).area/hull.area; precision=hull.intersection(poly).area/poly.area; distance=center.distance(poly); centerdist=center.distance(poly.centroid); scale=max(1,math.sqrt(poly.area)); score=.52*cover+.25*precision+.23*math.exp(-centerdist/scale)-.25*min(1,distance/scale)
            ranked.append({'reference':c['designator'],'score':float(score),'terminalEnvelopeCoverage':float(cover),'contourOverlap':float(precision),'centroidDistanceMm':float(centerdist)})
        ranked.sort(key=lambda x:x['score'],reverse=True); a=ranked[0]; margin=a['score']-ranked[1]['score'] if len(ranked)>1 else a['score']; accepted=a['score']>=.42 and margin>=.08 and a['terminalEnvelopeCoverage']>=.4
        output.append({'id':r['id'],'best':a,'margin':margin,'accepted':accepted,'alternatives':ranked[1:4],'polygonMm':np.asarray(poly.exterior.coords).tolist() if poly.geom_type=='Polygon' else None})
    # Do not silently assign two separate detections to the same component.
    duplicate={x['best']['reference'] for x in output if x['accepted'] and sum(t['accepted'] and t['best']['reference']==x['best']['reference'] for t in output)>1}
    for x in output:
        if x['best']['reference'] in duplicate:x['accepted']=False;x['reason']='duplicate_reference'
    return output
