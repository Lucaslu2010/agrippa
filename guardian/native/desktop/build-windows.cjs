'use strict';

const fs = require('node:fs');
const {NtExecutable,NtExecutableResource} = require('pe-library');
const {Resource,Data} = require('resedit');
const {version} = require('./package.json');
const [input,output,mark] = process.argv.slice(2);

const image = fs.readFileSync(mark);
const icon = new Data.RawIconItem(image,image.readUInt32BE(16),image.readUInt32BE(20),32);
const executable = NtExecutable.from(fs.readFileSync(input));
const resources = NtExecutableResource.from(executable);
const icons = Resource.IconGroupEntry.fromEntries(resources.entries);
if (!icons.length) throw Error('No application icon in Electron');
for (const {id,lang} of icons)
  Resource.IconGroupEntry.replaceIconsForResource(resources.entries,id,lang,[icon]);

const versions = Resource.VersionInfo.fromEntries(resources.entries);
if (!versions.length) throw Error('No application version in Electron');
for (const info of versions) {
  for (const locale of info.getAllLanguagesForStringValues()) {
    info.setFileVersion(version + '.0',locale.lang);
    info.setProductVersion(version + '.0',locale.lang);
    info.setStringValues(locale,{FileDescription:'Agrippa',ProductName:'Agrippa',
      InternalName:'Agrippa',OriginalFilename:'Agrippa.exe',CompanyName:'Agrippa',
      LegalCopyright:'Agrippa contributors. Includes Electron and Chromium.'});
  }
  info.outputToResourceEntries(resources.entries);
}
resources.outputResource(executable);
fs.writeFileSync(output,Buffer.from(executable.generate()),{flag:'wx'});
