import {stripVTControlCharacters} from 'node:util';
export const WORKSPACE_TRUST_OBSERVATION_TTL_MS=10000;

const modernHeader=/^Accessing workspace:[ \t]*(.*)$/u;
const legacyHeader=/^Quick safety check:/u;
const repositoryHeader=/^This folder is part of the repository at:[ \t]*(.*)$/u;
const bypassWarning='WARNING: Claude Code running in Bypass Permissions mode';
const denyLabel='No, exit';
const allowLabel='Yes, I trust this folder';
const repositoryAllowLabel=allowLabel+' and its repository';
const optionMarker=/^(?:([❯>])\s*)?(?:(\d+)\.\s*)?/u;
const pathStart=/^(?:[A-Za-z]:[\\/]|\\\\|\/)/u;
const optionFooter=/^(?:Enter to (?:confirm|select|continue)(?:\s*·(?:\s*Esc to cancel)?)?|Esc to cancel)$/u;
const border=/^[─━═]+$/u;
const promptBorder=/^\s*[─━]{8,}\s*$/u;
const trimAsciiStart=value=>value.replace(/^[ \t]+/,'');
const trimAsciiEnd=value=>value.replace(/[ \t\r]+$/,'');
const trimAscii=value=>trimAsciiEnd(trimAsciiStart(value));

function hasPromptBox(lines){
 const cleaned=lines.map(line=>line.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g,'').trimEnd());
 while(cleaned.length&&!cleaned.at(-1).trim())cleaned.pop();
 const tail=cleaned.slice(-30);
 const bottom=tail.findLastIndex(line=>promptBorder.test(line));
 const top=tail.findLastIndex((line,i)=>i<bottom&&promptBorder.test(line));
 const structure=top>=0&&bottom>top+1&&tail.length-bottom<=8&&/^\s*❯(?:\s|$)/u.test(tail[top+1]);
 return structure||cleaned.length!==lines.findLastIndex(line=>line.trim())+1;
}

function normalizePathBody(value){
 if(typeof value!=='string')return null;
 const clean=trimAsciiStart(stripVTControlCharacters(value));
 if(!clean)return null;
 if(/^(?:[A-Za-z]:[\\/]|\\\\|\/\/)/u.test(clean)){
  return clean.replace(/\\/g,'/').replace(/^[a-z]:/u,drive=>drive.toUpperCase());
 }
 return clean;
}

function comparisonPath(value){
 const body=normalizePathBody(value);
 const clean=body?trimAsciiEnd(body):'';
 return clean||null;
}

function optionAt(rows,index,labels){
 const marker=optionMarker.exec(rows[index]);
 let candidates=[rows[index].slice(marker[0].length).replace(/\s+/gu,' ')];
 let found=null;
 for(let end=index;candidates.some(text=>text&&labels.some(label=>label.startsWith(text)));end++){
  const label=labels.find(label=>candidates.includes(label));
  if(label)found={kind:label===denyLabel?'deny':'allow',label,marker:marker[1]??null,end};
  const next=rows[end+1];
  if(!next||optionMarker.exec(next)[0])break;
  candidates=candidates.flatMap(text=>[text+' '+next.replace(/\s+/gu,' '),text+next.replace(/\s+/gu,' ')])
   .filter(text=>labels.some(label=>label.startsWith(text)));
 }
 return found;
}

function displayedPath(clean,rows,index,heading,sectionEnd,referencePath){
 if(index<0)return null;
 const inline=heading.exec(trimAsciiStart(clean[index]))[1];
 const first=inline?index:index+1;
 const initial=inline||trimAsciiStart(clean[first]??'');
 if(!initial||!pathStart.test(initial))return null;
 const headerIndent=clean[index].slice(0,clean[index].length-trimAsciiStart(clean[index]).length);
 const firstIndent=clean[first].slice(0,clean[first].length-trimAsciiStart(clean[first]).length);
 const indent=firstIndent&&headerIndent&&firstIndent.startsWith(headerIndent)?headerIndent:firstIndent;
 const fragments=[initial];
 const reference=comparisonPath(referencePath);
 let ambiguous=false;
 for(let i=first+1;i<sectionEnd;i++){
  const row=rows[i];
  if(!row){
   if(!rows.slice(i+1,sectionEnd).some(Boolean))break;
   if(clean[i].length>0&&!(indent&&clean[i].startsWith(indent))){
    const withSpaces=normalizePathBody(fragments.join('')+clean[i]);
    if(reference&&withSpaces&&reference.startsWith(withSpaces)&&withSpaces.length<reference.length){
     fragments.push(clean[i]);
     continue;
    }
   }
   ambiguous=true;
   break;
  }
  if(repositoryHeader.test(row)||optionMarker.exec(row)[0]||border.test(row)||pathStart.test(row)){
   ambiguous=true;
   break;
  }
  if(indent&&clean[i].startsWith(indent)){
   ambiguous=true;
   break;
  }
  const fragment=clean[i];
  if(/\s.*[.!?]$/u.test(row)){
   const candidate=comparisonPath(fragments.join('')+fragment);
   if(reference&&candidate&&reference.startsWith(candidate)){
    fragments.push(fragment);
    continue;
   }
   ambiguous=true;
   break;
  }
  fragments.push(fragment);
 }
 const path=trimAsciiEnd(fragments.join(''));
 if(/(?:^|[\\/])(?:…+|\.{3,})(?:[\\/]|$)/u.test(path))return null;
 return {path:ambiguous?null:path,ambiguous,line:first,wraps:fragments.slice(0,-1).map(fragment=>fragment.length)};
}

export function parseWorkspaceTrustPanel(lines,{cwd,repository}={}){
 if(!Array.isArray(lines))return null;
 const clean=lines.map(line=>stripVTControlCharacters(String(line)));
 if(hasPromptBox(clean))return null;
 const rows=clean.map(trimAscii);
 if(rows.join('').replace(/\s+/gu,'').includes(bypassWarning.replaceAll(' ','')))return null;
 const headers=rows.flatMap((row,i)=>modernHeader.test(row)||legacyHeader.test(row)?[i]:[]);
 if(headers.length!==1)return null;
 const [header]=headers;
 const variant=modernHeader.test(rows[header])?'modern':'legacy';
 const labels=variant==='modern'?[denyLabel,allowLabel,repositoryAllowLabel]:[denyLabel,allowLabel];
 const options=[];
 let firstOptionLine=rows.length;
 let complete=true;
 for(let i=header+1;i<rows.length;i++){
  const row=rows[i];
  if(!row)continue;
  const option=optionAt(rows,i,labels);
  if(option){
   const {end,...choice}=option;
   const focused=choice.marker==='❯'||variant==='legacy'&&choice.marker==='>';
   if(firstOptionLine===rows.length)firstOptionLine=i;
   options.push({index:options.length,...choice,focused});
   i=end;
  }else if(optionMarker.exec(row)[0]||options.length&&!optionFooter.test(row)&&!border.test(row)){
   complete=false;
  }
 }
 const allow=options.filter(option=>option.kind==='allow');
 const deny=options.filter(option=>option.kind==='deny');
 const focused=options.filter(option=>option.focused);
 if(!allow.length)return null;
 const repositories=variant==='modern'?rows.flatMap((row,i)=>i>header&&repositoryHeader.test(row)?[i]:[]):[];
 const workspaceEnd=repositories.length?Math.min(repositories[0],firstOptionLine):firstOptionLine;
 const repositoryDisplay=displayedPath(clean,rows,repositories[0]??-1,repositoryHeader,firstOptionLine,repository);
 const workspaceDisplay=variant==='modern'?displayedPath(clean,rows,header,modernHeader,workspaceEnd,cwd):null;
 const expectedWorkspace=cwd===undefined?undefined:comparisonPath(cwd);
 const expectedRepository=repository===undefined?undefined:comparisonPath(repository);
 const rawWorkspacePath=variant==='modern'?workspaceDisplay?.path??null:cwd||null;
 const rawRepositoryPath=repositoryDisplay?.path??null;
 const workspaceMismatch=variant==='modern'&&expectedWorkspace!==undefined&&(!expectedWorkspace||comparisonPath(rawWorkspacePath)!==expectedWorkspace);
 const repositoryMismatch=repositories.length>0&&expectedRepository!==undefined&&(!expectedRepository||comparisonPath(rawRepositoryPath)!==expectedRepository);
 const ambiguous=Boolean(workspaceDisplay?.ambiguous||repositoryDisplay?.ambiguous||workspaceMismatch||repositoryMismatch);
 const workspacePath=workspaceMismatch?null:rawWorkspacePath;
 const repositoryPath=repositoryMismatch?null:rawRepositoryPath;
 const allowed=allow.length===1?allow[0].label:null;
 const scope=allowed===repositoryAllowLabel?'folder_and_repository':allowed===allowLabel?'folder':null;
 const canAutomate=!ambiguous&&complete&&options.length===2&&scope!==null&&deny.length===1&&focused.length===1&&
  (variant==='legacy'||options.every(option=>option.marker!=='>')&&
   rows.every((row,i)=>i<=header||!pathStart.test(row)||i===workspaceDisplay?.line||i===repositoryDisplay?.line))&&!!workspacePath&&
  repositories.length<=1&&(!repositories.length||!!repositoryPath)&&(scope!=='folder_and_repository'||!!repositoryPath);
 return {variant,scope,allowLabel:allowed,ambiguous,workspacePath,repositoryPath,workspacePathWraps:workspaceDisplay?.wraps??null,repositoryPathWraps:repositoryDisplay?.wraps??null,
  options,focusedIndex:focused.length===1?focused[0].index:null,
  allowIndex:allow.length===1?allow[0].index:null,denyIndex:deny.length===1?deny[0].index:null,canAutomate};
}

function sameWraps(a,b){
 return a===b||!!a&&!!b&&a.length===b.length&&a.every((width,index)=>width===b[index]);
}

export function sameWorkspaceTrustPanel(a,b){
 return !!a&&!!b&&!a.ambiguous&&!b.ambiguous&&a.variant===b.variant&&a.canAutomate===b.canAutomate&&a.scope===b.scope&&a.allowLabel===b.allowLabel&&
  comparisonPath(a.workspacePath)===comparisonPath(b.workspacePath)&&comparisonPath(a.repositoryPath)===comparisonPath(b.repositoryPath)&&
  sameWraps(a.workspacePathWraps,b.workspacePathWraps)&&sameWraps(a.repositoryPathWraps,b.repositoryPathWraps);
}
