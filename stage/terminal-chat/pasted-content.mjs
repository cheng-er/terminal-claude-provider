export const isTranscriptSummary=record=>record.isCompactSummary===true||record.isVisibleInTranscriptOnly===true;

// Evidence: m5-6-evidence-records.json, cases.longPaste. Strip one whole wrapper only.
export function pastedContent(text){
 if(typeof text!=='string')return text;
 return /^\n\n<pasted_content id="([^"\n]+)">\n((?:(?!\n<\/pasted_content id="\1">\n)[\s\S])*)\n<\/pasted_content id="\1">\n$/.exec(text)?.[2]??text;
}

export const userContentText=(content,unwrap=true)=>{const text=typeof content==='string'?content:Array.isArray(content)?content.filter(b=>b.type==='text').map(b=>b.text??'').join('\n'):'';return unwrap?pastedContent(text):text;};
