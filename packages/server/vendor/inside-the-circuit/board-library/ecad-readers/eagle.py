"""Helpers extracted from the delivered EAGLE renderer; normalized separately."""
import math
import numpy as np
def children(n,t=None): return [x for x in n.get('children',[]) if t is None or x['type']==t]
def child(n,t): return children(n,t)[0]
def a(n): return n['attributes']
def num(d,k,default=0): return float(d.get(k,default))
def angle(s): return float(s.split('R')[-1]) if 'R' in s else 0

def wire(d):
 p=np.array([num(d,'x1'),num(d,'y1')]); q=np.array([num(d,'x2'),num(d,'y2')]); theta=math.radians(num(d,'curve'))
 if abs(theta)<1e-8: return np.array([p,q])
 v=q-p; c=(p+q)/2+np.array([-v[1],v[0]])/(2*math.tan(theta/2)); r=p-c
 ts=np.linspace(0,theta,max(8,int(abs(theta)*24)))
 return c+np.array([[math.cos(t)*r[0]-math.sin(t)*r[1],math.sin(t)*r[0]+math.cos(t)*r[1]] for t in ts])

def transform(points,d):
 p=np.asarray(points); s=d.get('rot','R0'); t=math.radians(angle(s)); p=p@np.array([[math.cos(t),math.sin(t)],[-math.sin(t),math.cos(t)]])
 if 'M' in s:p=p*np.array([-1,1])
 return p+np.array([num(d,'x'),num(d,'y')])

