// Only maps the current formal open. No global config, filesystem or network.
const id=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(value);
const loopback=host=>['127.0.0.1','localhost','[::1]'].includes(host);
const fail=()=>{throw Object.assign(Error('MCP_OPEN_CONFIG_INVALID'),{code:'MCP_OPEN_CONFIG_INVALID'});};
const blockedHeaders=new Set(['host','connection','content-length','transfer-encoding','upgrade','trailer','proxy-authorization','proxy-authenticate']);
export function mcpOpenSnapshot({servers,agentId,sessionId,generation,daemonUrl}){
 if(servers===undefined)return null;
 if(!Array.isArray(servers))fail();
 const matches=servers.filter(server=>typeof server?.name==='string'&&server.name.toLowerCase()==='paseo');
 if(!matches.length)return null;
 if(matches.length!==1||matches[0].name!=='paseo'||!id(agentId)||!id(sessionId)||!id(generation))fail();
 const server=matches[0];
 if(server.type!=='http'||typeof server.url!=='string'||!Array.isArray(server.headers??[]))fail();
 let url,target;try{url=new URL(server.url);target=new URL(daemonUrl);}catch{fail();}
 if(target.protocol!=='ws:'||!loopback(target.hostname)||target.username||target.password||url.protocol!=='http:'||!loopback(url.hostname)||url.username||url.password||url.hash||url.pathname!=='/mcp/agents'||(url.port||'80')!==(target.port||'80'))fail();
 const query=[...url.searchParams];
 if(query.length!==1||query[0][0]!=='callerAgentId'||query[0][1]!==agentId)fail();
 const headers={},seen=new Set();
 for(const header of server.headers??[]){
  if(typeof header?.name!=='string'||typeof header.value!=='string'||!header.name||!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(header.name)||/[\0\r\n]/.test(header.value))fail();
  const name=header.name.toLowerCase();if(seen.has(name)||blockedHeaders.has(name))fail();seen.add(name);headers[name]=header.value;
 }
 return Object.freeze({version:1,agentId,sessionId,generation,upstream:Object.freeze({url:url.href,headers:Object.freeze(headers)})});
}
