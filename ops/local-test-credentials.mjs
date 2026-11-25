// Own optional SSH test helper. Credentials are captured privately, never logged.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const target=process.argv[2]
if(!target||target.startsWith('-')||/\s/.test(target))throw new Error('SSH target required')
const raw=execFileSync('ssh',['-o','BatchMode=yes',target,'cat /etc/anywhereai/core.env /etc/anywhereai/client.json'],{encoding:'utf8'})
const lines=raw.trim().split('\n')
const adminToken=lines.find(l=>l.startsWith('AA_ADMIN_TOKEN=')).slice(15)
const client=JSON.parse(lines.at(-1))
const root=mkdtempSync(join(tmpdir(),'aa-ui-auth-'))
const file=join(root,'credentials.json')
writeFileSync(file,JSON.stringify({...client,adminToken})+'\n',{mode:0o600})
console.log(file)
