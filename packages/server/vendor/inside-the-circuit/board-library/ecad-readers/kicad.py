"""KiCad S-expression reader and vector board-outline renderer. No external dependencies.
Supports line, rectangle, circle, polygon and three-point / legacy center-angle arcs.
Unclosed contours are reported, never artificially closed. Copper graphics are separate.
"""
import re, math, json, zipfile, sys
from collections import Counter, defaultdict
from pathlib import Path
from xml.sax.saxutils import escape
TOKEN=re.compile(r'"(?:\\.|[^"\\])*"|\(|\)|[^\s()]+')
def parse(s):
    stack=[]; root=None
    for m in TOKEN.finditer(s):
        t=m.group()
        if t=='(':
            a=[]
            if stack: stack[-1].append(a)
            else: root=a
            stack.append(a)
        elif t==')': stack.pop()
        else: stack[-1].append(t[1:-1] if t.startswith('"') else t)
    if stack: raise ValueError('unclosed S-expression')
    return root
def child(n,k): return next((x for x in n if isinstance(x,list) and x and x[0]==k),[])
def val(n,k,default=None):
    x=child(n,k); return x[1] if len(x)>1 else default
def pt(n,k): return tuple(map(float,child(n,k)[1:3]))
def dist(a,b): return math.dist(a,b)
def arc(a,m,b):
    if dist(a,b)<1e-7:
        c=((a[0]+m[0])/2,(a[1]+m[1])/2); r=dist(a,m)/2; start=math.atan2(a[1]-c[1],a[0]-c[0]); sweep=2*math.pi
    else:
        x,y=a; u,v=m[0]-x,m[1]-y; p,q=b[0]-x,b[1]-y; d=2*(u*q-v*p)
        if abs(d)<1e-12: raise ValueError('collinear arc')
        cx=((u*u+v*v)*q-(p*p+q*q)*v)/d; cy=(u*(p*p+q*q)-p*(u*u+v*v))/d; c=(x+cx,y+cy); r=math.hypot(cx,cy)
        start=math.atan2(y-c[1],x-c[0]); mid=(math.atan2(m[1]-c[1],m[0]-c[0])-start)%(2*math.pi); end=(math.atan2(b[1]-c[1],b[0]-c[0])-start)%(2*math.pi); sweep=end if mid<=end+1e-8 else end-2*math.pi
    # Chord tolerance <= 0.005 mm; preserve exact start/end.
    step=min(math.pi/12,2*math.acos(max(-1,1-min(0.005,r)/r))) if r>0 else 1
    count=max(2,math.ceil(abs(sweep)/step)); return [a]+[(c[0]+r*math.cos(start+sweep*i/count),c[1]+r*math.sin(start+sweep*i/count)) for i in range(1,count)]+[b]
def primitive(n):
    k=n[0].split('_')[-1]
    if k in ('line','segment'): return [pt(n,'start'),pt(n,'end')]
    if k=='arc':
        a,b=pt(n,'start'),pt(n,'end')
        if child(n,'mid'): return arc(a,pt(n,'mid'),b)
        # Old KiCad: start=center, end=start point, positive angle is clockwise in board coordinates.
        theta=math.radians(float(val(n,'angle'))); r=dist(a,b); t=math.atan2(b[1]-a[1],b[0]-a[0]); mid=(a[0]+r*math.cos(t+theta/2),a[1]+r*math.sin(t+theta/2)); end=(a[0]+r*math.cos(t+theta),a[1]+r*math.sin(t+theta)); return arc(b,mid,end)
    if k=='circle':
        c,e=pt(n,'center'),pt(n,'end'); return arc(e,(2*c[0]-e[0],2*c[1]-e[1]),e)
    if k=='rect':
        a,b=pt(n,'start'),pt(n,'end'); return [a,(b[0],a[1]),b,(a[0],b[1]),a]
    if k=='poly':
        a=[tuple(map(float,x[1:3])) for x in child(n,'pts')[1:] if x[0]=='xy']; return a+[a[0]]
    raise ValueError('unsupported primitive '+n[0])
def key(p): return tuple(round(x,4) for x in p)
def loops(paths):
    closed=[]; opens=[]; graph=defaultdict(set); active={}
    for i,p in enumerate(paths):
        if key(p[0])==key(p[-1]): closed.append(p); continue
        active[i]=p; graph[key(p[0])].add(i); graph[key(p[-1])].add(i)
    branches=sum(len(v)!=2 for v in graph.values())
    while active:
        i,p=active.popitem(); graph[key(p[0])].discard(i); graph[key(p[-1])].discard(i); chain=list(p)
        while key(chain[0])!=key(chain[-1]):
            e=key(chain[-1]); candidates=graph[e]
            if len(candidates)!=1: break
            j=next(iter(candidates)); q=active.pop(j); graph[key(q[0])].discard(j); graph[key(q[-1])].discard(j)
            if key(q[-1])==e: q=q[::-1]
            chain.extend(q[1:])
        (closed if key(chain[0])==key(chain[-1]) else opens).append(chain)
    return closed,opens,branches
def path(p,close=False): return 'M'+' L'.join(f'{x:.6f},{y:.6f}' for x,y in p)+(' Z' if close else '')
