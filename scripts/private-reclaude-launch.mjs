#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {spawn,execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';

// The upstream rec launcher always starts reclaude.service, even under a
// separate HOME. Keep private devices on their own unit, and launch the
// unmodified upstream Claude with rec's generated proxy/CA configuration.
export function privateLaunchConfig(home,orgId,requestedRoot) {
  const marker=JSON.parse(fs.readFileSync(path.join(home,'.rec/codex-private-launch.json'),'utf8'));
  if(!/^codex-private-reclaude-[a-z0-9-]+\.service$/.test(marker.service)||String(marker.orgId)!==orgId||!/^\d+$/.test(orgId))throw new Error('Invalid private service scope');
  const accounts=path.join(home,'.rec/claude/accounts');
  const matches=fs.readdirSync(accounts).filter(id=>/^\d+$/.test(id)).filter(id=>String(JSON.parse(fs.readFileSync(path.join(accounts,id,'device.json'),'utf8')).org_id)===orgId);
  if(matches.length!==1)throw new Error('Private device is ambiguous or missing');
  const configRoot=path.join(accounts,matches[0],'config');
  if(requestedRoot&&fs.realpathSync(requestedRoot)!==fs.realpathSync(configRoot))throw new Error('Private configuration mismatch');
  const state=JSON.parse(fs.readFileSync(path.join(home,'.rec/state.json'),'utf8'));
  const port=state.daemon?.port;
  if(!Number.isInteger(port)||port<1||port>65535)throw new Error('Private service port unavailable');
  const source=JSON.parse(fs.readFileSync(path.join(configRoot,'settings.json'),'utf8')).env??{};
  const env={};
  for(const key of ['HTTPS_PROXY','HTTP_PROXY','https_proxy','http_proxy']){
    if(source[key]!==`http://127.0.0.1:${port}`)throw new Error('Private proxy does not match its service');
    env[key]=source[key];
  }
  const ca=path.join(home,'.rec/ca.pem');
  if(source.NODE_EXTRA_CA_CERTS!==ca)throw new Error('Private CA mismatch');
  Object.assign(env,{NODE_EXTRA_CA_CERTS:ca,NO_PROXY:source.NO_PROXY??'',no_proxy:source.no_proxy??'',CLAUDE_CONFIG_DIR:configRoot,CLAUDE_CODE_DISABLE_WORKFLOWS:'1'});
  return {service:marker.service,executable:path.join(home,'.rec/claude-cli/claude'),env,port};
}

async function main(){
  const home=process.env.HOME,org=process.env.RECLAUDE_ORG;
  if(!home||!path.isAbsolute(home)||!org)throw new Error('Private HOME and organization required');
  const marker=JSON.parse(fs.readFileSync(path.join(home,'.rec/codex-private-launch.json'),'utf8'));
  if(!/^codex-private-reclaude-[a-z0-9-]+\.service$/.test(marker.service)||String(marker.orgId)!==org)throw new Error('Invalid private service scope');
  execFileSync('systemctl',['--user','start',marker.service],{stdio:['ignore','ignore','pipe'],timeout:35000});
  let config;
  const deadline=Date.now()+30000;
  while(Date.now()<deadline){
    try{
      config=privateLaunchConfig(home,org,process.env.CLAUDE_CONFIG_DIR);
      const ready=await new Promise(resolve=>{const socket=net.connect({host:'127.0.0.1',port:config.port});socket.setTimeout(500);socket.once('connect',()=>{socket.destroy();resolve(true);});socket.once('error',()=>resolve(false));socket.once('timeout',()=>{socket.destroy();resolve(false);});});
      if(ready)break;
      config=undefined;
    }catch{config=undefined;}
    await new Promise(resolve=>setTimeout(resolve,250));
  }
  if(!config)throw new Error('Private ReClaude service not ready within 30 seconds');
  const env={...process.env,...config.env,CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS:process.env.CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS??'120000'};delete env.ALL_PROXY;delete env.all_proxy;
  const child=spawn(config.executable,process.argv.slice(2),{env,stdio:'inherit'});
  for(const signal of ['SIGTERM','SIGINT','SIGHUP'])process.on(signal,()=>child.kill(signal));
  child.once('error',()=>{console.error('Private native Claude could not start');process.exitCode=1;});
  child.once('exit',(code,signal)=>{process.exitCode=code??(signal?130:1);});
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(()=>{console.error('Private ReClaude launcher failed; shared service was not changed');process.exitCode=1;});
