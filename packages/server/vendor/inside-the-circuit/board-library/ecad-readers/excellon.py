"""Minimal strict Gerber linear profile and decimal Excellon reader, millimetres."""
import re, sys, zipfile, pathlib, collections, json

def profile(s):
    m=re.search(r'%FSLAX(\d)(\d)Y(\d)(\d)\*%',s)
    if not m: raise ValueError('Unsupported coordinate format')
    fx,fy=10**int(m[2]),10**int(m[4]); u=25.4 if '%MOIN*%' in s else 1
    if '%MOIN*%' not in s and '%MOMM*%' not in s: raise ValueError('Missing unit')
    pos=None; seg=[]
    for t in s.replace('\n','').replace('\r','').split('*'):
        t=t.strip('%')
        if t.startswith(('G02','G03','G36','G37')): raise ValueError('Unsupported profile operation')
        if not t.startswith(('X','Y')): continue
        a=re.fullmatch(r'(?:X(-?\d+))?(?:Y(-?\d+))?D0([12])',t)
        if not a: raise ValueError(t)
        p=(float(a[1])*u/fx if a[1] else pos[0],float(a[2])*u/fy if a[2] else pos[1])
        if a[3]=='1': seg.append((pos,p))
        pos=p
    if not seg or any(v!=2 for v in collections.Counter(p for e in seg for p in e).values()): raise ValueError('Open profile')
    return seg

def drills(s):
    u=None; tools={}; tool=None; pos=None; routing=False; down=False; out=[]
    for t in s.splitlines():
        t=t.strip()
        if not t or t.startswith(';'): continue
        if t in ('INCH','METRIC'): u=25.4 if t=='INCH' else 1; continue
        a=re.fullmatch(r'T(\d+)C([\d.]+)',t)
        if a: tools[int(a[1])]=float(a[2])*u; continue
        a=re.fullmatch(r'T(\d+)',t)
        if a: tool=int(a[1]); continue
        if t=='M15': down=True; continue
        if t=='M16': down=False; continue
        if t=='G05': routing=False; continue
        if t in ('M48','FMAT,2','%','G90','M30'): continue
        a=re.fullmatch(r'(G00|G01)?X(-?\d+\.\d+)Y(-?\d+\.\d+)',t)
        if not a: raise ValueError(t)
        p=(float(a[2])*u,float(a[3])*u)
        if a[1]=='G00': routing=True
        elif a[1]=='G01':
            if not down or not routing: raise ValueError(t)
            out.append((pos,p,tools[tool]))
        elif not routing: out.append((p,p,tools[tool]))
        else: raise ValueError(t)
        pos=p
    return out

