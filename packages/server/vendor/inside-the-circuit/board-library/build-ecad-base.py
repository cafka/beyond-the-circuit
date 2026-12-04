"""Technical fallback preserving XY source geometry and explicit vertical uncertainty."""
import importlib.util,json,shutil,sys
from pathlib import Path
def build(source,out):
 doc=json.loads(Path(source).read_text(encoding='utf-8'));d=doc['geometry'];out=Path(out);out.mkdir(parents=True,exist_ok=True)
 if d.get('units')!='mm':raise ValueError('documented_ECAD_units_required')
 if len(d.get('outline',[]))<3:raise ValueError('documented_ECAD_outline_required')
 rules=json.loads(Path(__file__).with_name('reconstruction-presentation-policy.json').read_text())
 measured=d.get('thicknessMm');illustrative=not measured or d.get('thicknessBasis') in ('not_documented','importer_nominal_not_independently_verified')
 if illustrative and not rules['allowApproximateSubstrate']:raise ValueError('illustrative_thickness_disabled_by_policy')
 thickness=rules['approximateThicknessMm'] if illustrative else measured
 if not thickness or thickness<=0:raise ValueError('positive_display_thickness_required')
 if d.get('curvedOutline'):raise ValueError('unsupported_curved_outline')
 spec=importlib.util.spec_from_file_location('builder',Path(__file__).with_name('extract-pcb-presentation.py'));m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
 outline=d['outline'];outline=outline if outline[0]==outline[-1] else outline+[outline[0]]
 data=dict(outlineMm=outline,cutoutsMm=d.get('cutouts',[]),drillSlots=d.get('drillSlots',[]),pads=[dict(p,xy=p['center']) for p in d['pads']],regions=[])
 config=dict(thicknessMm=thickness,selection='documented_through_drills',substrateSRGB=[16/255,124/255,128/255],terminalSRGB=[.74,.76,.78],textureWidth=2048,silkLayers=[])
 result=m.build(config,data,out);shutil.copyfile(out/'pcb-details.glb',out/'model.glb')
 dimensionEvidence=dict(displayThicknessMm=thickness,measuredThicknessMm=None if illustrative else measured,status='illustrative' if illustrative else d['thicknessBasis'],policy=rules['version'],sourceValueMm=measured,sourceBasis=d.get('thicknessBasis'))
 result.update(componentGeometryAdded=False,thicknessBasis=dimensionEvidence['status'],dimensionEvidence=dimensionEvidence,colourBasis='illustrative_default_turquoise',limitations=d.get('omissions',[]))
 sys.path.insert(0,str(Path(__file__).with_name('ecad-readers')))
 from compose import read,write
 g,b=read(out/'model.glb');g['asset'].setdefault('extras',{})['dimensionEvidence']=dimensionEvidence
 for node in g['nodes']:
  if node.get('name')=='substrate':node.setdefault('extras',{}).update(role='substrate',dimensionEvidence=dimensionEvidence)
 write(out/'model.glb',g,b)
 spec=importlib.util.spec_from_file_location('source_artwork',Path(__file__).with_name('ecad-substrate-artwork.py'));artwork=importlib.util.module_from_spec(spec);spec.loader.exec_module(artwork)
 try:result['sourceArtwork']=artwork.apply(out/'model.glb',d,Path(source).parent)
 except (ValueError,KeyError) as error:result['sourceArtwork']={'status':'pending','reason':str(error)}
 (out/'base-report.json').write_text(json.dumps(result,indent=2),encoding='utf-8');return result
if __name__=='__main__':print(json.dumps(build(*sys.argv[1:3])))
