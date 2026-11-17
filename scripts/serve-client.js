import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { resolve, relative, isAbsolute, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = await realpath(fileURLToPath(new URL('../dist/',import.meta.url)));
const host = process.env.DUORAM_CLIENT_HOST || '127.0.0.1';
const port = Number(process.env.DUORAM_CLIENT_PORT || 5173);
if (!Number.isInteger(port)||port<1||port>65535) throw new Error('Invalid client port');
const key=process.env.DUORAM_CLIENT_TLS_KEY_PATH, cert=process.env.DUORAM_CLIENT_TLS_CERT_PATH;
if (Boolean(key)!==Boolean(cert)) throw new Error('Configure both client TLS paths');
const tls=key?{key:readFileSync(key),cert:readFileSync(cert)}:null;
if (!['127.0.0.1','::1','localhost'].includes(host)&&!tls) throw new Error('Remote frontend hosting requires HTTPS');
const mime={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon','.woff2':'font/woff2'};
function inside(path) {
  const rel=relative(root,path);
  return rel!== '..' && !rel.startsWith('..'+(process.platform==='win32'?'\\':'/'))&&!isAbsolute(rel);
}
const server=(tls?https:http).createServer(tls||{},async(req,res)=>{
  if (!['GET','HEAD'].includes(req.method)) {res.writeHead(405);return res.end();}
  try {
    const pathname=decodeURIComponent(new URL(req.url,'https://frontend.invalid').pathname);
    const target=resolve(root,'.'+(pathname==='/'?'/index.html':pathname));
    if(!inside(target))throw Error('outside root');
    const actual=await realpath(target);
    if(!inside(actual))throw Error('outside root');
    const body=await readFile(actual);
    res.writeHead(200,{'content-type':mime[extname(actual)]||'application/octet-stream',
      'content-length':body.length,'cache-control':extname(actual)==='.html'?'no-store':'public, max-age=86400','x-content-type-options':'nosniff'});
    res.end(req.method==='HEAD'?undefined:body);
  }catch{res.writeHead(404,{'content-type':'text/plain'});res.end('Not found');}
});
server.listen(port,host,()=>console.log('React frontend listening on '+(tls?'https':'http')+'://'+host+':'+port));
