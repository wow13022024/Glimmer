"""Assemble an offline, per-user x64 NSIS installer in a fresh staging directory."""
import os,json,subprocess,sys,shutil,zipfile
from pathlib import Path
here=Path(__file__).resolve().parent
root=here.parent
sys.dont_write_bytecode=True
sys.path.insert(0,str(root))
from BuildTools.dependencies import dependency_paths
from BuildTools.icons import windows_icons
v=json.loads((root/'version.json').read_text())
work=Path(sys.argv[1]).resolve()
payload=work/'payload'
app=payload/'resources/app'
engine=payload/'resources/Engine/Ollama'
deps=dependency_paths('windows')
binary=deps['electron']
app.mkdir(parents=True)
with zipfile.ZipFile(binary) as z:
    for name in z.namelist():
        if name.startswith('locales/') and name not in ('locales/zh-CN.pak','locales/en-US.pak'):continue
        if name=='resources/default_app.asar':continue
        z.extract(name,payload)
for file in ['index.html','style.css','main.cjs','preload.cjs','tray.html','tray.cjs','backend.cjs','preferences.cjs','view-state.cjs','service-control.cjs','service-catalog.cjs','engine-host.cjs','pdf-input.cjs','lifecycle.cjs','gguf.cjs','model-metadata.cjs','model-display.js','discovery.cjs','strata.cjs','forks.cjs','inferssd.cjs','engines.cjs','images.cjs','ports.cjs','model-routing.cjs','scheduler.cjs','lan.cjs','usage.cjs','updater.cjs','chat-transcript.js','renderer.js']:
    if file.endswith(('.js','.cjs')):subprocess.run(['node','--check',here/file],check=True)
    shutil.copy2(here/file,app/file)
pdf=app/'pdfjs'
(pdf/'build').mkdir(parents=True)
for name in ('pdfjs','pdfjs_worker'):
    shutil.copy2(deps[name],pdf/'build')
shutil.copytree(deps['pdfjs_cmaps'],pdf/'cmaps')
shutil.copytree(deps['pdfjs_fonts'],pdf/'standard_fonts')
shutil.copy2(deps['pdfjs_license'],pdf/'LICENSE')
shutil.copy2(windows_icons(work),app/'Icon.png')
shutil.copytree(root/'Resources/Lucide',app/'Lucide')
for asset in ['ImageEngine.py','AgentHelper.txt','ModelRules.json','Share.svg','Usage.svg','UserAvatar.svg','Tea.png','ChironGoRoundTCVF.ttf','ChironGoRoundTC-LICENSE.md','UpdateKey.txt']:
    shutil.copy2(root/'Resources'/asset,app/asset)
(app/'package.json').write_text(json.dumps(dict(name='glimmer-local',productName=v['name'],main='main.cjs',version=v['version'],build=v['build']),ensure_ascii=False))
shutil.copytree(deps['ollama'],engine)
shutil.copy2(deps['ollama_license'],engine/'LICENSE')
env=dict(os.environ,NODE_PATH=str(deps['resedit'].parent),NSISDIR=str(deps['nsis']))
subprocess.run(['node',here/'branding.cjs',work],check=True,env=env)
shutil.copy2(here/'setup.nsi',work/'setup.nsi')
files=sorted(payload.rglob('*'),key=lambda x:-len(x.parts))
with (work/'remove.nsh').open('w',encoding='utf-8-sig') as f:
    for entry in files:
        command='RMDir' if entry.is_dir() else 'Delete'
        f.write(command+' "$INSTDIR\\'+str(entry.relative_to(payload)).replace('/','\\')+'"\n')
subprocess.run([deps['makensis'],'-V2','-INPUTCHARSET','UTF8','-DVERSION='+v['version'],'-DBUILD='+str(v['build']),'setup.nsi'],env=env,cwd=work,check=True)
