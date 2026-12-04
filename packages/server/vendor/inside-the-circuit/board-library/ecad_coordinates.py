"""KiCad serialized footprint XY (Y down) to global design XY in millimetres.

BOTTOM footprint coordinates are already mirrored by KiCad serialization.
Apply placement once, not a second side-dependent reflection. A serialized pad
angle is absolute; it must not have the footprint angle added a second time.
"""
import math

def kicad_world(point, origin, angle_degrees):
    x, y = map(float, point[:2])
    a = -math.radians(float(angle_degrees))
    c, s = math.cos(a), math.sin(a)
    return [float(origin[0]) + c*x - s*y, float(origin[1]) + s*x + c*y]

def footprint_world(points, component):
    return [kicad_world(p, component['center'], component.get('rotation') or 0) for p in points]
