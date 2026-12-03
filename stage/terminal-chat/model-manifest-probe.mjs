// Isolated manifest evaluator. Receives source on stdin and returns JSON only.
import vm from 'node:vm';
const MAX_SOURCE=2*1024*1024,MAX_OUTPUT=4*1024*1024;
const chunks=[];
let size=0;
for await(const chunk of process.stdin){size+=chunk.length;if(size>MAX_SOURCE)throw Error('MODEL_CATALOG_MODULE_TOO_LARGE');chunks.push(chunk);}
const source=Buffer.concat(chunks).toString('utf8');
const version=process.argv[2]==='__undefined__'?undefined:process.argv[2];
function fail(code,message){const error=Error(message??code);error.code=code;return error;}
try{
 if(Buffer.byteLength(source)>MAX_SOURCE)throw fail('MODEL_CATALOG_MODULE_TOO_LARGE');
 if(/(^|[^\w])import\s|export\s+default|export\s*\{|require\s*\(|\bprocess\.|\bglobalThis\b|\bFunction\s*\(/.test(source))throw fail('MODEL_CATALOG_MODULE_INVALID','UNEXPECTED_SYNTAX');
 const names=[...source.matchAll(/\bexport\s+(?:const|function|class)\s+([A-Za-z_$][\w$]*)/g)].map(match=>match[1]);
 if(!names.length)throw fail('MODEL_CATALOG_MODULE_INVALID','NO_EXPORTS');
 const script=source.replace(/\bexport\s+(const|function|class)\s+/g,'$1 ')+`\n;({${names.join(',')}})`;
 const context=vm.createContext(Object.create(null));
 context.__api=vm.runInContext(script,context,{timeout:1000,filename:'installed-paseo-model-manifest.js'});
 if(typeof context.__api.getClaudeManifestModels!=='function')throw fail('MODEL_CATALOG_MODULE_INVALID','MISSING_FUNCTION');
 const call=discovery=>{
  const argument=version===undefined?'undefined':JSON.stringify(version);
  return vm.runInContext(`__api.getClaudeManifestModels(${argument}, ${discovery?'new Set()':'undefined'})`,context,{timeout:1000});
 };
 const all=call(false),visible=call(true);
 for(const model of [...all,...visible])for(const key of Reflect.ownKeys(model))void model[key];
 const output=JSON.stringify({ok:true,all,visible});
 if(Buffer.byteLength(output)>MAX_OUTPUT)throw fail('MODEL_CATALOG_OUTPUT_TOO_LARGE');
 process.stdout.write(output);
}catch(error){
 process.stdout.write(JSON.stringify({ok:false,code:error?.code??'MODEL_CATALOG_EVAL_FAILED',message:String(error?.message??error)}));
 process.exitCode=2;
}
