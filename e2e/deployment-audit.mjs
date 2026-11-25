// Own read-only deployment audit. Capture private files/logs in memory; emit counts only.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const target=process.env.AA_SSH_TARGET
if(!target||target.startsWith('-')||/\s/.test(target))throw new Error('SSH target required')
const ssh=cmd=>execFileSync('ssh',['-o','BatchMode=yes',target,cmd],{encoding:'utf8'})
const credentials=ssh('cat /etc/anywhereai/core.env /etc/anywhereai/client.json /var/lib/anywhereai/data/pg/password').trim().split('\n')
const secret=[credentials.find(l=>l.startsWith('AA_ADMIN_TOKEN=')).slice(15),JSON.parse(credentials.find(l=>l.startsWith('{'))).clientToken,credentials.at(-1)]
const logs=ssh('journalctl -u anywhereai-core --no-pager -o cat; cat /var/log/nginx/anywhereai-access.log').split('\n')
let leaks=0;for(const line of logs)for(const value of secret)if(line.includes(value))leaks++
assert.equal(leaks,0,'deployed logs contain no persistent credential')
assert.ok(!logs.some(l=>/ticket=/.test(l)),'nginx query tickets excluded')
const status=ssh('systemctl is-active anywhereai-core fast-note-sync nginx; /usr/bin/node --version; /opt/anywhereai/runtime/node-v24.22.3-linux-x64/bin/node --version; systemctl show anywhereai-core -p MemoryCurrent; free -m; ps -eo pid,args | grep -E "remote-core|aa-remote-e2e" | grep -v grep || true')
assert.ok(status.startsWith('active\nactive\nactive\n'))
assert.ok(!/remote-core|aa-remote-e2e/.test(status),'no remote test process remains')
const result={status:'PASS',capturedLogLines:logs.length,credentialLeaks:leaks,queryTicketLeaks:0,services:['anywhereai-core active','fast-note-sync active','nginx active'],hostStatus:status}
writeFileSync(new URL('./deployment-results.json',import.meta.url),JSON.stringify(result,null,2)+'\n')
console.log(JSON.stringify(result))
