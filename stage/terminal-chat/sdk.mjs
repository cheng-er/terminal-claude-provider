// Official SDK copied from the installed Paseo runtime by vendor-sync.mjs.
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const dist=process.env.TERMINAL_CHAT_SDK_DIST??path.join(import.meta.dirname,'vendor/node_modules/@getpaseo/client/dist');
export const {DaemonClient}=await import(pathToFileURL(path.join(dist,'daemon-client.js')));
export const {createPaseoApi}=await import(pathToFileURL(path.join(dist,'index.js')));
