import {randomBytes} from 'node:crypto'
import {prepare,inspect,docker} from './isolation.mjs'
import {probe,compile} from './core.mjs'
import pilot from './pilot.json' with {type:'json'}
const id=randomBytes(32).toString('hex')
const {head}=await probe(pilot.project)
const loc=await prepare(id,pilot.project,'main',head,compile(pilot)[0])
try{
 await inspect(loc.cid,id,'bridge')
 for(const [name,cmd] of [
 ['git','git --version'],
 ['pirten','python3 -I -B -c "import ssl,socket;host=\'free.pirten.com\';ssl.create_default_context().wrap_socket(socket.create_connection((host,443),10),server_hostname=host).close()"'],
 ['apt','timeout 20 apt-get -s upgrade'],
 ['codex','codex --version']
 ]){
  try{await docker('exec',loc.cid,'sh','-ec',cmd);console.log(name,'ok')}
  catch(e){console.log(name,'failed',e.code,/certificate/i.test(e.stderr)?'certificate':/resolve/i.test(e.stderr)?'dns':'other')}
 }
}finally{await inspect(loc.cid,id,'bridge');await docker('rm','-f',loc.cid)}
