'use strict';
const fs=require('node:fs'), path=require('node:path'), r=require('resedit');
const {version,build,name}=require('../version.json');
const root=process.argv[2];
const original=path.join(root,'payload','electron.exe');
const exe=r.NtExecutable.from(fs.readFileSync(original),{ignoreCert:true});
const res=r.NtExecutableResource.from(exe);
const ico=r.Data.IconFile.from(fs.readFileSync(path.join(root,'Halo.ico')));
const groups=res.entries.filter(row=>row.type===14);
if(!groups.length)throw Error('Missing icon group');
for(const g of groups)r.Resource.IconGroupEntry.replaceIconsForResource(res.entries,g.id,g.lang,ico.icons.map(i=>i.data));
for(const vi of r.Resource.VersionInfo.fromEntries(res.entries)){
    const numbers=version.split('.').map(Number);
    vi.setFileVersion(...numbers,Number(build),1033);vi.setProductVersion(...numbers,Number(build),1033);
    for(const id of [...vi.getAvailableLanguages(),{lang:2052,codepage:1200}]){
        vi.setStringValues(id,{FileDescription:name,ProductName:name,CompanyName:name,InternalName:'Glimmer',
            OriginalFilename:name+'.exe',FileVersion:version+'.'+build,ProductVersion:version,LegalCopyright:'© '+name});
    }
    vi.outputToResourceEntries(res.entries);
}
res.outputResource(exe);
const target=path.join(root,'payload',name+'.exe');
fs.writeFileSync(target,Buffer.from(exe.generate()));
const check=r.NtExecutableResource.from(r.NtExecutable.from(fs.readFileSync(target)));
const info=r.Resource.VersionInfo.fromEntries(check.entries)[0];
if(info.getStringValues({lang:2052,codepage:1200}).ProductName!==name)throw Error('Bad PE metadata');
fs.unlinkSync(original);
