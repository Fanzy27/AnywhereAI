// Selected CLI configuration import. Own work; no writes to the source home.
'use strict';
const fs = require('node:fs'), path = require('node:path');
function nativeAgentConfig(home, id, opts = {}) {
  // The real codex home is whatever the user's own codex uses: `$CODEX_HOME` (often set by a launcher wrapper), a managed
  // gateway home such as ~/.codex-gw, else the default ~/.codex. Reading THAT is what makes the platform agent behave exactly
  // like the user's CLI (same gateway, model, model catalogue and credentials).
  const root = id === 'codex' ? (opts.codexHome || path.join(home, '.codex')) : path.join(home, '.claude');
  const read = name => {
    try { const file=path.join(root,name); if(fs.statSync(file).size>1024*1024)return undefined; return fs.readFileSync(file,'utf8'); } catch { return undefined; }
  };
  if (id === 'codex') {
    const config = read('config.toml'), auth = read('auth.json');
    let credential;
    try { credential=JSON.parse(auth); } catch {}
    // A provider that carries its own bearer token / disables OpenAI auth is already authenticated (gateway setups do this);
    // otherwise the normal ChatGPT login in auth.json is required.
    const selfAuthenticated = !!config && (/experimental_bearer_token\s*=/.test(config) || /requires_openai_auth\s*=\s*false/.test(config));
    const ready = selfAuthenticated || !!(credential?.OPENAI_API_KEY || credential?.tokens?.access_token);
    return { files: { ...(config ? {'config.toml':config}:{}), ...(ready && auth ? {'auth.json':auth}:{}) }, ready, configured:!!config, home: root };
  }
  const settings=read('settings.json');
  let parsed;
  try { parsed=JSON.parse(settings); } catch {}
  // Import provider configuration, not session transcripts or unrelated projects.
  const ready=!!(parsed?.env?.ANTHROPIC_API_KEY || parsed?.env?.ANTHROPIC_AUTH_TOKEN);
  return { files: ready ? {'settings.json':JSON.stringify({env:parsed.env,modelSettings:parsed.modelSettings})} : {}, ready, configured:!!settings };
}
function materializeNativeConfig(destination, config) {
  fs.mkdirSync(destination,{recursive:true,mode:0o700});
  for(const [name,body] of Object.entries(config.files)) {
    const file=path.join(destination,name), tmp=file+'.tmp';
    fs.writeFileSync(tmp,body,{mode:0o600});fs.chmodSync(tmp,0o600);fs.renameSync(tmp,file);
  }
}
module.exports={nativeAgentConfig,materializeNativeConfig};
