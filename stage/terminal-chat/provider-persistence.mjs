function nativeId(value){
 if(!value||value.version!==1||typeof value.data?.sessionId!=='string'||!value.data.sessionId)throw Error('Invalid terminal plugin persistence');
 return value.data.sessionId;
}
export function terminalSessionId(persistence){
 if(!persistence)return null;
 const id=persistence.sessionId;
 const metadata=persistence.metadata?.pluginProviderPersistence;
 const encoded=typeof id==='string'&&id.startsWith('plugin:')?JSON.parse(id.slice(7)):undefined;
 const fromMetadata=metadata===undefined?undefined:nativeId(metadata);
 const fromEncoded=encoded===undefined?undefined:nativeId(encoded);
 if(fromMetadata&&fromEncoded&&fromMetadata!==fromEncoded)throw Error('Conflicting terminal persistence identities');
 if(fromMetadata&&id&&!encoded&&id!==fromMetadata)throw Error('Conflicting legacy and plugin persistence identities');
 return fromMetadata??fromEncoded??(typeof id==='string'&&id?id:null);
}
