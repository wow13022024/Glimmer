"""Assemble an offline, per-user x64 NSIS installer in a fresh staging directory."""
import hashlib,os,json,subprocess,sys,shutil,zipfile
from pathlib import Path
here=Path(__file__).resolve().parent
root=here.parent
v=json.loads((root/'version.json').read_text())
cache=Path(os.getenv('BUILD_DEPENDENCY_DIR') or os.getenv('WG_DEPENDENCY_DIR') or Path.home()/'Library/Application Support/BuildDependencies')
work=Path(sys.argv[1]).resolve()
payload=work/'payload'
app=payload/'resources/app'
engine=payload/'resources/Engine/Ollama'
electron=cache/'electron/44.4.3'
nsis=cache/'makensis/3.13'
binary=electron/'electron-v44.4.3-win32-x64.zip'
assert hashlib.sha256(binary.read_bytes()).hexdigest()=='790a355b684d5c7cc8dc3cdd8c4cca7c4b2d054685427c7554a956879a82e70b'
app.mkdir(parents=True)
with zipfile.ZipFile(binary) as z:
    for name in z.namelist():
        if name.startswith('locales/') and name not in ('locales/zh-CN.pak','locales/en-US.pak'):continue
        if name=='resources/default_app.asar':continue
        z.extract(name,payload)
for file in ['index.html','style.css','main.cjs','preload.cjs','backend.cjs','discovery.cjs','ports.cjs','lan.cjs','usage.cjs','renderer.js']:
    if file.endswith(('.js','.cjs')):subprocess.run(['node','--check',here/file],check=True)
    shutil.copy2(here/file,app/file)
shutil.copy2(work/'Halo.iconset/icon_128x128.png',app/'Icon.png')
shutil.copytree(root/'Resources/Lucide',app/'Lucide')
for asset in ['Share.svg','Usage.svg','ChironGoRoundTCVF.ttf','ChironGoRoundTC-LICENSE.md']:
    shutil.copy2(root/'Resources'/asset,app/asset)
(app/'package.json').write_text(json.dumps(dict(name='glimmer-local',productName=v['name'],main='main.cjs',version=v['version'],build=v['build']),ensure_ascii=False))
shutil.copytree(cache/'ollama/0.40.25-win-x64/Ollama',engine)
shutil.copy2(cache/'ollama/0.40.25-mlx0.33.0-arm64/ollama-LICENSE',engine/'LICENSE')
env=dict(os.environ,NODE_PATH=str(electron/'node_modules'),NSISDIR=str(nsis/'share/nsis'))
subprocess.run(['node',here/'branding.cjs',work],check=True,env=env)
shutil.copy2(here/'setup.nsi',work/'setup.nsi')
files=sorted(payload.rglob('*'),key=lambda x:-len(x.parts))
with (work/'remove.nsh').open('w',encoding='utf-8-sig') as f:
    for entry in files:
        command='RMDir' if entry.is_dir() else 'Delete'
        f.write(command+' "$INSTDIR\\'+str(entry.relative_to(payload)).replace('/','\\')+'"\n')
subprocess.run([nsis/'bin/makensis','-V2','-INPUTCHARSET','UTF8','-DVERSION='+v['version'],'-DBUILD='+str(v['build']),'setup.nsi'],env=env,cwd=work,check=True)
