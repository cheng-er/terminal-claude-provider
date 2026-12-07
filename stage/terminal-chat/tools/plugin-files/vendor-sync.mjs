import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
const asar='C:/Program Files/Paseo/resources/app.asar';
const root=import.meta.dirname,destination=path.join(root,'vendor');
if(!process.argv.includes('--rules-only'))throw Error('SDK extraction retired. Use node tools/build-sdk.mjs to rebuild sdk/ from package-lock.json; vendor-sync.mjs only maintains pure rules with --rules-only.');
if(!process.versions.electron||process.env.ELECTRON_RUN_AS_NODE!=='1')throw Error('Use ELECTRON_RUN_AS_NODE=1 with the installed Paseo.exe');
const version=JSON.parse(fs.readFileSync(path.join(asar,'package.json'),'utf8')).version;
try{syncRules();}catch(e){console.error('PURE_RULE_SYNC_FAILED: '+e.message+'; vendor rules not replaced. Check --rules-source and upstream extraction boundaries.');process.exit(42);}
console.log(JSON.stringify({pureRules:JSON.parse(fs.readFileSync(path.join(destination,'VERSION.json'),'utf8')).pureRules}));

function syncRules(targetDirectory=destination,source,sourceVersion){
 sourceVersion??=JSON.parse(fs.readFileSync(path.join(asar,'package.json'),'utf8')).version;
 source??=path.join(asar,'node_modules/@getpaseo/server/dist/server/server/agent');
 const arg=process.argv.indexOf('--rules-source');if(arg>=0){const value=process.argv[arg+1];if(!value||!path.isAbsolute(value))throw Error('--rules-source requires an absolute agent source directory');source=value;}
 const agentPath=path.join(source,'providers/claude/agent.js'),agent=fs.readFileSync(agentPath,'utf8');
 const section=(start,end)=>{const a=agent.indexOf(start),b=agent.indexOf(end,a+start.length);if(a<0||b<0)throw Error('Upstream rule boundary changed: '+start);return agent.slice(a,b).trimEnd();};
 const usage=['constructor(initialContextWindowMaxTokens)','streamUsedTokens()','createUsageUpdatedEvent(contextWindowUsedTokens)','buildCompactionUsageEvent(postTokens)'].map(start=>{
  const a=agent.indexOf('    '+start,agent.indexOf('class ClaudeContextUsageState {'));if(a<0)throw Error('Missing '+start);const end=agent.indexOf('\n    }',a)+6;if(end<6)throw Error('Missing method boundary');return agent.slice(a,end);
 }).join('\n');
 const thinking=section('function isClaudeThinkingEffort(value) {','const MAX_RECENT_STDERR_CHARS');
 const setter=section('    async setThinkingOption(thinkingOptionId) {','\n    }').replace('    async setThinkingOption(', 'export async function setThinkingOption(')+'\n    }';
 const metadata=section('function readCompactionMetadata(source) {','function normalizeHistoryBlocks(');
 const func=name=>{const a=agent.indexOf('function '+name+'(');if(a<0)throw Error('Missing pure helper '+name);return agent.slice(a,agent.indexOf('\n}',a)+2);};
 const toObject=func('isObjectRecord')+'\n'+func('toObjectRecord');
 const total=section('function readUsageTokenTotal(usage) {','function readActiveUsageTokens(');
 const modificationNotice=`/*
 * Apache-2.0 modification notice
 * Derived from Paseo ${sourceVersion} (claude/agent.js).
 * Copyright Mohamed Boudra. Licensed under Apache-2.0, see LICENSE.
 * Modified for Terminal Claude using vendor-sync.mjs to extract rules
 * and rewrite exports for use as a standalone rule module.
 */
`;
 const added={
  'claude-usage-rules.mjs':modificationNotice+toObject+'\n'+total+'\n'+metadata+'\nexport class ClaudeContextUsageState {\n'+usage+'\n}\nexport {readUsageTokenTotal,readCompactionMetadata};\n',
  'claude-thinking-rules.mjs':modificationNotice+'import {CLAUDE_DISABLED_THINKING_OPTION_ID,CLAUDE_ULTRACODE_THINKING_OPTION_ID,resolveClaudeDisabledThinkingForModel} from "./claude-model-manifest.mjs";\nimport {THINKING_APPLIES_NEXT_TURN_NOTICE} from "./provider-notices.mjs";\n'+thinking+'\n'+setter+'\nexport {isClaudeThinkingEffort,isClaudeThinkingOption};\n',
  'provider-notices.mjs':fs.readFileSync(path.join(source,'provider-notices.js')),
  'task-state.mjs':fs.readFileSync(path.join(source,'providers/claude/task-state.js')),
  'LICENSE':fs.readFileSync(path.join(destination,'LICENSE')),
 };
 const versionFile=path.join(targetDirectory,'VERSION.json');
 const manifest={schema:1,sourcePath:path.win32.normalize(asar),paseoVersion:sourceVersion,sdkArtifact:'sdk/manifest.json',files:{}};
 const sourceManifest=fs.readFileSync(path.join(source,'providers/claude/model-manifest.js'));
 const pinned=fs.readFileSync(path.join(destination,'claude-model-manifest.mjs'));
 if(!sourceManifest.equals(pinned))throw Error('Pinned model manifest differs; review upgrade before syncing');
 added['claude-model-manifest.mjs']=sourceManifest;
 manifest.pureRules={source:'Paseo '+sourceVersion+' read-only source',sourceAgentSha256:createHash('sha256').update(agent).digest('hex'),modelManifestSha256:createHash('sha256').update(sourceManifest).digest('hex'),entries:Object.keys(added).filter(n=>n.endsWith('.mjs'))};
 for(const [name,content] of Object.entries(added)){const target=path.join(targetDirectory,name);fs.writeFileSync(target,content);manifest.files[name]=createHash('sha256').update(content).digest('hex');}
 const notice=`Paseo ${sourceVersion}. Copyright Mohamed Boudra. Apache-2.0, see LICENSE.

The files task-state.mjs, provider-notices.mjs, and claude-model-manifest.mjs were copied byte-for-byte from Paseo.
The files claude-usage-rules.mjs and claude-thinking-rules.mjs were adapted from claude/agent.js using vendor-sync.mjs to extract rules and rewrite exports. Each adapted file carries its own Apache-2.0 modification notice.

The upstream agent hash and shipped file hashes are recorded in VERSION.json.
`;
 fs.writeFileSync(path.join(targetDirectory,'NOTICE'),notice);manifest.files.NOTICE=createHash('sha256').update(notice).digest('hex');
 fs.writeFileSync(versionFile,JSON.stringify(manifest,null,2)+'\n');
}
