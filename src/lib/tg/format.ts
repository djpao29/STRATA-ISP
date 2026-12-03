/**
 * Las plantillas están escritas para WhatsApp (*negrita*, _cursiva_, ~tachado~, ```monoespacio```).
 * Telegram usa HTML: se escapan los caracteres especiales y se traducen esos formatos.
 */
const escape = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function toTelegramHtml(text: string) {
  let out = escape(text)
  out = out.replace(/```([\s\S]+?)```/g, '<pre>$1</pre>')
  // Solo marcas que abren y cierran en la misma línea y rodean texto (no «2*3*4» ni «_archivo_nombre_.txt» sueltos).
  out = out.replace(/(^|[\s(¡¿])\*([^\s*][^*\n]*?[^\s*]|[^\s*])\*(?=$|[\s.,;:!?)])/gm, '$1<b>$2</b>')
  out = out.replace(/(^|[\s(¡¿])_([^\s_][^_\n]*?[^\s_]|[^\s_])_(?=$|[\s.,;:!?)])/gm, '$1<i>$2</i>')
  out = out.replace(/(^|[\s(¡¿])~([^\s~][^~\n]*?[^\s~]|[^\s~])~(?=$|[\s.,;:!?)])/gm, '$1<s>$2</s>')
  return out
}

/** Telegram admite hasta 4096 caracteres por mensaje. */
export const TELEGRAM_MAX = 4096
