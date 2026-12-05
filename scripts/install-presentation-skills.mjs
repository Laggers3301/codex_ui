#!/usr/bin/env node
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {installDocumentAuthoringSkill} from './install-document-authoring-skill.mjs';
const root=fileURLToPath(new URL('../',import.meta.url));
const args=process.argv.slice(2);
if(args.some(arg=>arg!=='--dry-run'))throw new Error('Usage: node scripts/install-presentation-skills.mjs [--dry-run]');
const dryRun=args.includes('--dry-run');
const names=['slides','pptx-design'];
for(const name of names)installDocumentAuthoringSkill({name,source:path.join(root,'skills',name),poolFile:path.join(root,'account-pool.json'),dryRun:true});
for(const name of names){
  const runtimes=installDocumentAuthoringSkill({name,source:path.join(root,'skills',name),poolFile:path.join(root,'account-pool.json'),dryRun});
  console.log(JSON.stringify({name,dryRun,runtimes}));
}
