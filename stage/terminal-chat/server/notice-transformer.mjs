import {randomUUID} from 'node:crypto';

export function noticeUpdate(level, message, code, id = randomUUID()) {
  return {method:'_terminal_chat/notice', params:{id, level, message, ...(code ? {code} : {})}};
}

export function noticeTransformer() {
  return {
    notification({method, params}) {
      if (method !== '_terminal_chat/notice' || !params ||
          typeof params.id !== 'string' || !params.id.trim() ||
          !['info', 'warning', 'error'].includes(params.level) ||
          typeof params.message !== 'string' || !params.message.trim()) return null;
      const {id, level, message} = params;
      return {type:'timeline', item:{type:'notification', id, level, message}};
    },
  };
}
