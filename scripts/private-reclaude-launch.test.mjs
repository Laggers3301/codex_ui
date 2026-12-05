import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {privateLaunchConfig} from './private-reclaude-launch.mjs';
test('private launch uses only its native device, localhost proxy and CA',()=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'private-rec-launch-'));
 try{
  const root=path.join(home,'.rec/claude/accounts/42/config');fs.mkdirSync(root,{recursive:true});
  const write=(file,value)=>fs.writeFileSync(file,JSON.stringify(value));
  write(path.join(home,'.rec/codex-private-launch.json'),{service:'codex-private-reclaude-fixture.service',orgId:'7'});
  write(path.join(root,'../device.json'),{org_id:7});
  write(path.join(home,'.rec/state.json'),{daemon:{port:12345}});
  const env=Object.fromEntries(['HTTPS_PROXY','HTTP_PROXY','https_proxy','http_proxy'].map(key=>[key,'http://127.0.0.1:12345']));env.NODE_EXTRA_CA_CERTS=path.join(home,'.rec/ca.pem');env.UNTRUSTED='must not propagate';
  write(path.join(root,'settings.json'),{env});
  const result=privateLaunchConfig(home,'7',root);
  assert.equal(result.service,'codex-private-reclaude-fixture.service');assert.equal(result.env.UNTRUSTED,undefined);assert.equal(result.env.CLAUDE_CONFIG_DIR,root);
  assert.throws(()=>privateLaunchConfig(home,'8',root),/scope/);
  assert.throws(()=>privateLaunchConfig(home,'7',home),/mismatch/);
  env.HTTPS_PROXY='http://remote.invalid:12345';write(path.join(root,'settings.json'),{env});
  assert.throws(()=>privateLaunchConfig(home,'7',root),/proxy/);
  write(path.join(home,'.rec/codex-private-launch.json'),{service:'reclaude.service',orgId:'7'});
  assert.throws(()=>privateLaunchConfig(home,'7',root),/scope/);
 }finally{fs.rmSync(home,{recursive:true,force:true});}
});
