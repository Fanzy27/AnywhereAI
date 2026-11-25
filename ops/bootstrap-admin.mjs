// Own deployment helper: never print credentials or put them in argv.
import { mkdirSync, existsSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
const dir='/etc/anywhereai', file=dir+'/core.env'
mkdirSync(dir,{recursive:true,mode:0o700})
if(!existsSync(file))writeFileSync(file,[
  'AA_HOST=127.0.0.1','AA_PORT=8787','AA_DATA_DIR=/var/lib/anywhereai/data',
  'AA_LOG_LEVEL=info','AA_ADMIN_TOKEN=aa-admin-'+randomBytes(32).toString('base64url'),
].join('\n')+'\n',{mode:0o600,flag:'wx'})
console.log('Private server configuration ready; credential not printed.')
