import fs from 'node:fs';
import https from 'node:https';
const root = new URL('../data/backend/stt-private/', import.meta.url);
const source = fs.readFileSync('/tmp/codex-stt-source.kUQCLf/samples/asr_zh_16k.wav');
let pcm;
for (let at=12; at+8<=source.length;) {
  const length=source.readUInt32LE(at+4);
  if(source.toString('ascii',at,at+4)==='data') {pcm=source.subarray(at+8,at+8+length);break;}
  at+=8+length+(length%2);
}
if(!pcm) throw new Error('Missing PCM fixture');
for(const repeat of [1,5,10]) {
  const data=Buffer.concat(Array(repeat).fill(pcm));
  const header=Buffer.alloc(44);header.write('RIFF');header.writeUInt32LE(36+data.length,4);header.write('WAVEfmt ',8);header.writeUInt32LE(16,16);header.writeUInt16LE(1,20);header.writeUInt16LE(1,22);header.writeUInt32LE(16000,24);header.writeUInt32LE(32000,28);header.writeUInt16LE(2,32);header.writeUInt16LE(16,34);header.write('data',36);header.writeUInt32LE(data.length,40);
  const bytes=Buffer.concat([header,data]);const started=performance.now();
  const result=await new Promise((resolve,reject)=>{
    const req=https.request(new URL('/transcribe',fs.readFileSync(new URL('endpoint',root),'utf8').trim()),{method:'POST',ca:fs.readFileSync(new URL('server.crt',root)),headers:{'x-speech-token':fs.readFileSync(new URL('worker-token',root),'utf8').trim(),'content-length':bytes.length},signal:AbortSignal.timeout(65000)},response=>{let body='';response.on('data',chunk=>body+=chunk);response.on('end',()=>resolve({status:response.statusCode,...JSON.parse(body)}));});req.on('error',reject);req.end(bytes);
  });
  console.log(JSON.stringify({repeat,inputSeconds:pcm.length/32000*repeat,roundTripMs:Math.round(performance.now()-started),...result}));
}
