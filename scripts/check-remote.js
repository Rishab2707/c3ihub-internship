import { request as httpsRequest } from 'node:https';
import { readFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { createBlockFormat } from '../shared/block-format.js';

const options={};
const args=process.argv.slice(2);
for(let i=0;i<args.length;i+=2){
  if(!['--index','--text','--mode'].includes(args[i])||args[i+1]===undefined)throw Error('Use --index N [--text ASCII] [--mode dealer|ot]');
  options[args[i]]=args[i+1];
}
const A=new URL(process.env.DUORAM_CHECK_SERVER_A||'https://127.0.0.1:4101');
const B=new URL(process.env.DUORAM_CHECK_SERVER_B||'https://127.0.0.1:4102');
if(A.protocol!=='https:'||B.protocol!=='https:')throw Error('Remote check requires HTTPS endpoints');
if(A.origin===B.origin)throw Error('Supply different A and B endpoints');
const ca=process.env.DUORAM_CHECK_CA_PATH?readFileSync(process.env.DUORAM_CHECK_CA_PATH):undefined;
const origin=process.env.DUORAM_CHECK_ORIGIN;
const index=Number(options['--index']??0), text=options['--text']??'Hello from remote DUORAM.';
const mode=options['--mode'];
if(mode&&!['dealer','ot'].includes(mode))throw Error('Choose dealer or ot');
const deadline=Date.now()+600000;
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function request(base,path,method='GET',payload,token){
  return new Promise((resolve,reject)=>{
    const body=payload===undefined?undefined:Buffer.from(JSON.stringify(payload));
    const req=httpsRequest(new URL(path,base),{method,ca,agent:false,rejectUnauthorized:true,
      headers:{...(origin?{origin}:{}),...(body?{'content-type':'application/json','content-length':body.length}:{}),
      ...(token?{'x-duoram-result-token':token}:{}),
      ...(method==='OPTIONS'?{'access-control-request-method':'POST','access-control-request-headers':'content-type,x-duoram-result-token'}:{})}},
      res=>{
        const chunks=[];let length=0;
        res.on('data',chunk=>{length+=chunk.length;if(length>1000000)req.destroy(Error('Response too large'));else chunks.push(chunk);});
        res.on('error',reject);
        res.on('end',()=>{
          try{
            const data=JSON.parse(Buffer.concat(chunks).toString()||'{}');
            if(res.statusCode<200||res.statusCode>=300)throw Error(data.error||'HTTP '+res.statusCode);
            if(origin&&res.headers['access-control-allow-origin']!==origin)throw Error('Browser CORS origin was not accepted');
            if(method==='OPTIONS'&&!String(res.headers['access-control-allow-headers']).toLowerCase().includes('x-duoram-result-token'))throw Error('Result-token CORS header missing');
            resolve(data);
          }catch(error){reject(error);}
        });
      });
    req.on('error',reject);req.setTimeout(120000,()=>req.destroy(Error('HTTPS request timed out')));req.end(body);
  });
}
async function statuses(){
  const [a,b]=await Promise.all([request(A,'/api/status'),request(B,'/api/status')]);
  if(a.role!=='a'||b.role!=='b'||a.size!==b.size||a.blockBits!==b.blockBits||a.domainBits!==b.domainBits)throw Error('Server roles or database/slot dimensions do not match');
  if(!a.operationsEnabled||!b.operationsEnabled||!a.securePeerTransport||!b.securePeerTransport)throw Error('Operations are disabled or peer HTTPS is missing; check research opt-in and TLS configuration');
  if(a.restartRequired||b.restartRequired)throw Error('Restart A, B and helper together');
  return [a,b];
}
async function ready(){
  while(Date.now()<deadline){
    const [a,b]=await statuses();
    if(a.preprocessing.error)throw Error(a.preprocessing.error);
    if(a.preprocessing.ready>0&&b.preprocessing.ready>0&&(!mode||(a.preprocessing.mode===mode&&b.preprocessing.mode===mode)))return a;
    await pause(500);
  }
  throw Error('Timed out waiting for preprocessing');
}
let configuration;
async function access(value){
  await ready();
  const fmt=createBlockFormat(configuration.blockBits),sid=randomUUID(),resultToken=randomBytes(32).toString('hex');
  const ia=Array.from(randomBytes(configuration.domainBits),byte=>byte&1);
  const ib=ia.map((bit,i)=>bit^((index>>>i)&1));
  const encoded=value===undefined?new Uint8Array(fmt.blockBytes):fmt.encodeTextBlock(value);
  const va=randomBytes(fmt.blockBytes),vb=Buffer.from(encoded.map((byte,i)=>byte^va[i]));
  await request(B,'/api/share','POST',{sessionId:sid,indexShareBits:ib,valueShare:vb.toString('hex'),resultToken});
  const a=await request(A,value===undefined?'/api/access':'/api/insert','POST',{sessionId:sid,indexShareBits:ia,...(value===undefined?{}:{valueShare:va.toString('hex')})});
  let b;
  do{b=await request(B,'/api/result/'+sid,'GET',undefined,resultToken);if(b.pending)await pause(250);}while(b.pending&&Date.now()<deadline);
  if(b.pending)throw Error('Timed out waiting for B result');
  if((a.validityShare^b.validityShare)!==1)throw Error('Shared index was invalid');
  if(value!==undefined)return a.acceptedShare^b.acceptedShare;
  const xa=fmt.blockFromHex(a.share),xb=fmt.blockFromHex(b.share);
  return fmt.decodeTextBlock(xa.map((byte,i)=>byte^xb[i]));
}
try{
  configuration=(await statuses())[0];
  if(!Number.isInteger(index)||index<0||index>=configuration.size)throw Error('Choose a slot index from 0 to '+(configuration.size-1));
  createBlockFormat(configuration.blockBits).encodeTextBlock(text);
  if(origin)await Promise.all([request(A,'/api/access','OPTIONS'),request(B,'/api/share','OPTIONS')]);
  if(mode)await request(A,'/api/preprocessing/mode','POST',{mode});
  await ready();
  console.log((origin ? 'HTTPS, CORS and peer readiness passed. ' : 'HTTPS and peer readiness passed. ')+configuration.size+' slots of '+configuration.blockBits+' bits.');
  const before=await access();
  if(before.occupied)throw Error('Slot '+index+' is already occupied; choose another --index. No write attempted.');
  if(await access(text)!==1)throw Error('Write refused; another client may have claimed this slot');
  const after=await access();
  if(!after.occupied||after.text!==text)throw Error('Read-back did not match the inserted text');
  if(await access('overwrite probe')!==0)throw Error('Write-once check failed');
  const preserved=await access();
  if(!preserved.occupied||preserved.text!==text)throw Error('Rejected overwrite changed the original text');
  console.log('PASS: empty read, insert, read-back, overwrite refusal and preservation at slot '+index+'.');
  console.log('The slot is now occupied. Use a fresh index for the next run.');
}catch(error){console.error('Remote check failed: '+error.message);process.exitCode=1;}
