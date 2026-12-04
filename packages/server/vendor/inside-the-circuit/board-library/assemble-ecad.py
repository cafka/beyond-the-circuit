"""Reproduce the delivered combined assembly using verified registration, no profile."""
import importlib.util,json,sys,time
from pathlib import Path
HERE=Path(__file__).resolve().parent
sys.path.insert(0,str(HERE/'ecad-readers'))
import compose
def module(name,file):
 spec=importlib.util.spec_from_file_location(name,HERE/file);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m
def assemble(model,geometry,top,bottom,out):
 start=time.perf_counter();out=Path(out);out.mkdir(parents=True,exist_ok=True)
 d=json.loads(Path(geometry).read_text(encoding='utf-8'));register=module('named_registration','register-named-ecad.py');ec=register.reg.ec
 result=register.register(d,ec.read_glb(model));registration=out/'registration.json';registration.write_text(json.dumps(result,indent=2),encoding='utf-8')
 if result['status']!='verified':raise ValueError('assembly_registration_'+result['status'])
 if d.get('curvedOutline'):raise ValueError('curved_outline_not_supported_by_substrate_builder')
 builder=module('substrate_builder','extract-pcb-presentation.py');outline=d['outline'];outline=outline if outline[0]==outline[-1] else outline+[outline[0]]
 config=dict(thicknessMm=result['thickness'],selection='documented_through_drills',substrateSRGB=[16/255,124/255,128/255],terminalSRGB=[.74,.76,.78],textureWidth=2048,silkLayers=[])
 native=dict(outlineMm=outline,cutoutsMm=d.get('cutouts',[]),drillSlots=d.get('drillSlots',[]),pads=[dict(p,xy=p['center']) for p in d['pads']],regions=[])
 built=builder.build(config,native,out)
 compose.compose(model,out/'pcb-details.glb',registration,geometry,top,bottom,out/'combined.glb')
 report=json.loads((out/'combined.report.json').read_text());report.update(algorithm='delivered_assembly_with_generic_source_drills',sourceProfileUsed=False,colourBasis='illustrative_default_turquoise',thicknessBasis='independently_registered_original_CAD',readerLimitations=d.get('omissions',[]),totalMs=(time.perf_counter()-start)*1000,substrate=built)
 (out/'assembly-report.json').write_text(json.dumps(report,indent=2),encoding='utf-8');return report
if __name__=='__main__':print(json.dumps(assemble(*sys.argv[1:7])))
