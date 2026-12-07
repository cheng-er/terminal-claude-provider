import {classifyRegistry} from './registry-classes.mjs';
import {classifyAux} from './aux-classes.mjs';
import {compareText,createMaintenanceIo} from './no-links.mjs';

function compareItems(left,right){
  return compareText(left.class,right.class)||compareText(left.path,right.path)||
    compareText(left.id,right.id)||compareText(left.disposition,right.disposition)||
    compareText(JSON.stringify(left.evidence),JSON.stringify(right.evidence));
}

export async function classifyMaintenance({registry,agentsRoot}){
  const io=createMaintenanceIo();
  const [registryItems,auxItems]=await Promise.all([
    classifyRegistry({registry,agentsRoot,io}),
    classifyAux({registry,agentsRoot,io})
  ]);
  const items=[...registryItems,...auxItems].sort(compareItems);
  const counts={};
  for(const item of items)counts[item.class]=(counts[item.class]??0)+1;
  return {version:1,items,counts,blocking:items.some(item=>item.disposition!=='record-only')};
}
