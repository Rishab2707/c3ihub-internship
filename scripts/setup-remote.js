import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { existsSync, mkdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, resolve, relative, sep, dirname } from 'node:path';

const args = process.argv.slice(2), options = {};
for (let i = 0; i < args.length; i += 2) {
  if (!['--a-ip','--b-ip','--helper-ip','--client-ip','--out'].includes(args[i]) || !args[i+1]) throw new Error('Use --a-ip IP --b-ip IP --helper-ip IP [--client-ip IP] [--out directory]');
  options[args[i]] = args[i+1];
}
const ips = { a: options['--a-ip'], b: options['--b-ip'], helper: options['--helper-ip'], client: options['--client-ip'] || options['--a-ip'] };
if (Object.values(ips).some(ip => !isIP(ip))) throw new Error('Supply literal IP addresses for A, B and helper; client defaults to A');
if (ips.a === ips.b || ips.a === ips.helper || ips.b === ips.helper) throw new Error('Use separate IPs/trust boundaries for A, B and helper');
const out = resolve(options['--out'] || 'deploy/remote');
const rel = relative(process.cwd(), out);
if (!rel || rel.startsWith('..') || resolve(rel) !== out) throw new Error('Choose an output directory inside this project');
if (existsSync(out)) throw new Error('Refusing to overwrite existing credentials. Choose a fresh --out directory.');
const openssl = process.env.DUORAM_OPENSSL || 'openssl';
execFileSync(openssl, ['version'], { stdio: 'ignore' });
const previousMask = process.umask(0o077);
try {
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
  mkdirSync(out, { mode: 0o700 });
  writeFileSync(join(out,'.gitignore'), '*\n');
  for (const role of ['offline-ca','a','b','helper','client','check']) {
    mkdirSync(join(out,role), { mode:0o700 });
    writeFileSync(join(out,role,'.gitignore'), '*\n');
  }
  const caKey = join(out,'offline-ca','ca-key.pem'), caCert = join(out,'offline-ca','ca.pem');
  // Supply our own request configuration: Windows OpenSSL distributions may
  // point to a system openssl.cnf that is not installed.
  const requestConfig = join(out,'offline-ca','openssl.cnf');
  writeFileSync(requestConfig, '[req]\nprompt=no\ndistinguished_name=dn\n[dn]\nCN=DUORAM\n');
  const run = args => { try { return execFileSync(openssl, args, { stdio:'pipe' }); } catch (error) { throw new Error('OpenSSL failed: '+(error.stderr?.toString() || error.message)); } };
  run(['req','-config',requestConfig,'-x509','-newkey','rsa:3072','-nodes','-sha256','-days','365','-keyout',caKey,'-out',caCert,
    '-subj','/CN=DUORAM research CA','-addext','basicConstraints=critical,CA:TRUE','-addext','keyUsage=critical,keyCertSign,cRLSign']);
  const host = ip => isIP(ip) === 6 ? '['+ip+']' : ip;
  const urls = { a:'https://'+host(ips.a)+':4101', b:'https://'+host(ips.b)+':4102',
    helper:'https://'+host(ips.helper)+':4103', client:'https://'+host(ips.client)+':5173' };
  for (const role of Object.keys(urls)) urls[role] = new URL(urls[role]).origin;
  const pathFor = (role,file) => './'+join(rel,role,file).split(sep).join('/');
  const env = (role,name,values) => writeFileSync(join(out,role,name), Object.entries(values).map(([k,v])=>k+'='+JSON.stringify(String(v))).join('\n')+'\n', { mode:0o600 });
  for (const role of ['a','b','helper','client']) {
    const dir = join(out,role), key = join(dir,'server-key.pem'), csr=join(dir,'server.csr'), cert=join(dir,'server.pem');
    const ext=join(dir,'certificate.cnf');
    writeFileSync(ext, '[server]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:'+ips[role]+'\n');
    run(['req','-config',requestConfig,'-new','-newkey','rsa:2048','-nodes','-sha256','-keyout',key,'-out',csr,'-subj','/CN=DUORAM-'+role]);
    run(['x509','-req','-in',csr,'-CA',caCert,'-CAkey',caKey,'-set_serial','0x'+randomBytes(16).toString('hex'),
      '-days','30','-sha256','-extfile',ext,'-extensions','server','-out',cert]);
    copyFileSync(caCert,join(dir,'ca.pem'));
  }
  copyFileSync(caCert,join(out,'check','ca.pem'));
  const peer = randomBytes(32).toString('hex'), tokens = [randomBytes(32).toString('hex'),randomBytes(32).toString('hex')];
  const common = role => ({
    NODE_ENV:'production', ENABLE_ONLINE_ORAM:'1', DUORAM_RESEARCH_MODE:'1',
    DUORAM_HOST:isIP(ips[role])===6?'::':'0.0.0.0',
    DUORAM_DATA_DIR:'./data/'+role,
    DB_SIZE:'1024', SLOT_BITS:'1024', DUORAM_PREPROCESSING_MODE:'dealer',
    DUORAM_PORT_A:'4101', DUORAM_PORT_B:'4102', DUORAM_PORT_DEALER:'4103',
    DUORAM_ALLOWED_ORIGINS:urls.client,
    DUORAM_TLS_KEY_PATH:pathFor(role,'server-key.pem'), DUORAM_TLS_CERT_PATH:pathFor(role,'server.pem'), DUORAM_TLS_CA_PATH:pathFor(role,'ca.pem'),
  });
  env('a','server.env',{...common('a'),DUORAM_PEER_URL:urls.b,DUORAM_PEER_TOKEN:peer,DUORAM_DEALER_URL:urls.helper,DUORAM_DEALER_TOKEN_A:tokens[0]});
  env('b','server.env',{...common('b'),DUORAM_PEER_URL:urls.a,DUORAM_PEER_TOKEN:peer,DUORAM_DEALER_URL:urls.helper,DUORAM_DEALER_TOKEN_B:tokens[1]});
  const helper = common('helper');
  delete helper.DUORAM_RESEARCH_MODE; delete helper.ENABLE_ONLINE_ORAM; delete helper.DUORAM_PREPROCESSING_MODE; delete helper.DUORAM_ALLOWED_ORIGINS;
  env('helper','server.env',{...helper,DUORAM_DEALER_TOKEN_A:tokens[0],DUORAM_DEALER_TOKEN_B:tokens[1]});
  env('client','client.env',{
    VITE_DUORAM_SERVER_A:urls.a,VITE_DUORAM_SERVER_B:urls.b,VITE_DUORAM_CONTROL_URL:'',VITE_DUORAM_CONTROL_TOKEN:'',
    DUORAM_CLIENT_HOST:isIP(ips.client)===6?'::':'0.0.0.0',DUORAM_CLIENT_PORT:'5173',
    DUORAM_CLIENT_TLS_KEY_PATH:pathFor('client','server-key.pem'),DUORAM_CLIENT_TLS_CERT_PATH:pathFor('client','server.pem'),
  });
  env('check','check.env',{DUORAM_CHECK_SERVER_A:urls.a,DUORAM_CHECK_SERVER_B:urls.b,DUORAM_CHECK_CA_PATH:pathFor('check','ca.pem'),DUORAM_CHECK_ORIGIN:urls.client});
  writeFileSync(join(out,'DISTRIBUTION.txt'), [
    'Copy only each assigned role directory, preserving its path relative to the project root.',
    'a/ -> server 0; b/ -> server 1; helper/ -> separate helper machine.',
    'client/ -> trusted frontend host (defaults to server 0); check/ -> client/test machine.',
    'Keep offline-ca/ offline. Never distribute the full generated directory to an online party.',
    'Install ca.pem as a trusted research CA on browser client machines.',
    'Server certificates expire after 30 days.',
    'Default frontend origin: '+urls.client,
  ].join('\n')+'\n');
  console.log('Created per-party configurations in '+rel+'.');
  console.log('Distribute role folders individually; keep offline-ca offline. See README for startup commands.');
} finally { process.umask(previousMask); }
