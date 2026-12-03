// Rewritten from Paseo 0.15.0 create-agent-title.js deriveInitialAgentTitle.
// Pure rules only; parity-tested against the unmodified source function.
import {MAX_EXPLICIT_AGENT_TITLE_CHARS} from './vendor/node_modules/@getpaseo/protocol/dist/agent-title-limits.js';
export function provisionalTitle(prompt){
 const first=prompt?.trim().split(/\r?\n/).map(s=>s.trim()).find(Boolean);
 if(!first)return null;
 return first.replace(/\s+/g,' ').trim().slice(0,Math.min(60,MAX_EXPLICIT_AGENT_TITLE_CHARS)).trim()||null;
}
