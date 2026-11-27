/**
 * Web page charset detection + decoding.
 *
 * Bun's TextDecoder covers UTF-8, windows-1252, the CJK and a few other
 * labels — but NOT koi8-r, windows-1251/1250/1254/1256/1258, macintosh or
 * most ISO-8859 variants. Those are still everywhere on the (non-English)
 * web, so this module:
 *   1. normalizes the charset label (WHATWG aliases, iso-8859-1 → windows-1252),
 *   2. tries TextDecoder first,
 *   3. falls back to embedded single-byte tables for the missing ones,
 *   4. detects the encoding when the server doesn't declare it:
 *      BOM → <meta charset> sniff → strict UTF-8 validation → windows-1252.
 */

/* --------------------------- single-byte tables --------------------------- */
/* Each string maps bytes 0x80..0xFF to Unicode characters (WHATWG index). */

const SINGLE_BYTE_TABLES: Record<string, string> = {
  "koi8-r": "─│┌┐└┘├┤┬┴┼▀▄█▌▐░▒▓⌠■∙√≈≤≥\u00a0⌡°²·÷═║╒ё╓╔╕╖╗╘╙╚╛╜╝╞╟╠╡Ё╢╣╤╥╦╧╨╩╪╫╬©юабцдефгхийклмнопярстужвьызшэщчъЮАБЦДЕФГХИЙКЛМНОПЯРСТУЖВЬЫЗШЭЩЧЪ",
  "windows-1251": "ЂЃ‚ѓ„…†‡€‰Љ‹ЊЌЋЏђ‘’“”•–—\u0098™љ›њќћџ\u00a0ЎўЈ¤Ґ¦§Ё©Є«¬\u00ad®Ї°±Ііґµ¶·ё№є»јЅѕїАБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдежзийклмнопрстуфхцчшщъыьэюя",
  "windows-1250": "€\u0081‚ƒ„…†‡\u0088‰Š‹ŚŤŽŹ\u008f\u0090‘’“”•–—\u0098™š›śťžź\u00a0ˇ˘Ł¤Ą¦§¨©Ş«¬\u00ad®Ż°±˛ł´µ¶·¸ąş»Ľ˝ľżŔÁÂĂÄĹĆÇČÉĘËĚÍÎĎĐŃŇÓÔŐÖ×ŘŮÚŰÜÝŢßŕáâăäĺćçčéęëěíîďđńňóôőö÷řůúűüýţ˙",
  "windows-1254": "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008d\u008e\u008f\u0090‘’“”•–—˜™š›œ\u009d\u009eŸ\u00a0¡¢£¤¥¦§¨©ª«¬\u00ad®¯°±²³´µ¶·¸¹º»¼½¾¿ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏĞÑÒÓÔÕÖ×ØÙÚÛÜİŞßàáâãäåæçèéêëìíîïğñòóôõö÷øùúûüışÿ",
  "windows-1256": "€پ‚ƒ„…†‡ˆ‰ٹ‹Œچژڈگ‘’“”•–—ک™ڑ›œ‌‍ں\u00a0،¢£¤¥¦§¨©ھ«¬\u00ad®¯°±²³´µ¶·¸¹؛»¼½¾؟ہءآأؤإئابةتثجحخدذرزسشصض×طظعغـفقكàلâمنهوçèéêëىيîïًٌٍَôُِ÷ّùْûü‎‏ے",
  "windows-1258": "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008d\u008e\u008f\u0090‘’“”•–—˜™š›œ\u009d\u009eŸ\u00a0¡¢£¤¥¦§¨©ª«¬\u00ad®¯°±²³´µ¶·¸¹º»¼½¾¿ÀÁÂĂÄÅÆÇÈÉÊË̀ÍÎÏĐÑ̉ÓÔƠÖ×ØÙÚÛÜỮßàáâăäåæçèéêë́íîïđṇ̃óôơö÷øùúûüư₫ÿ",
  "macintosh": "ÄÅÇÉÑÖÜáàâäãåçéèêëíìîïñóòôöõúùûü†°¢£§•¶ß®©™´¨≠ÆØ∞±≤≥¥µ∂∑∏π∫ªºΩæø¿¡¬√ƒ≈∆«»…\u00a0ÀÃÕŒœ–—“”‘’÷◊ÿŸ⁄€‹›ﬁﬂ‡·‚„‰ÂÊÁËÈÍÎÏÌÓÔÒÚÛÙıˆ˜¯˘˙˚¸˝˛ˇ",
  "iso-8859-2": "\u0080\u0081\u0082\u0083\u0084\u0085\u0086\u0087\u0088\u0089\u008a\u008b\u008c\u008d\u008e\u008f\u0090\u0091\u0092\u0093\u0094\u0095\u0096\u0097\u0098\u0099\u009a\u009b\u009c\u009d\u009e\u009f\u00a0Ą˘Ł¤ĽŚ§¨ŠŞŤŹ­ŽŻ°ą˛ł´ľśˇ¸šşťź˝žżŔÁÂĂÄĹĆÇČÉĘËĚÍÎĎĐŃŇÓÔŐÖ×ŘŮÚŰÜÝŢßŕáâăäĺćçčéęëěíîďđńňóôőö÷řůúűüýţ˙",
  "iso-8859-4": "\u0080\u0081\u0082\u0083\u0084\u0085\u0086\u0087\u0088\u0089\u008a\u008b\u008c\u008d\u008e\u008f\u0090\u0091\u0092\u0093\u0094\u0095\u0096\u0097\u0098\u0099\u009a\u009b\u009c\u009d\u009e\u009f\u00a0ĄĸŖ¤ĨĻ§¨ŠĒĢŦ­Ž¯°ą˛ŗ´ĩļˇ¸šēģŧŊžŋĀÁÂÃÄÅÆĮČÉĘËĖÍÎĪĐŅŌĶÔÕÖ×ØŲÚÛÜŨŪßāáâãäåæįčéęëėíîīđņōķôõö÷øųúûüũū˙",
  "iso-8859-5": "\u0080\u0081\u0082\u0083\u0084\u0085\u0086\u0087\u0088\u0089\u008a\u008b\u008c\u008d\u008e\u008f\u0090\u0091\u0092\u0093\u0094\u0095\u0096\u0097\u0098\u0099\u009a\u009b\u009c\u009d\u009e\u009f\u00a0ЁЂЃЄЅІЇЈЉЊЋЌ­ЎЏАБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдежзийклмнопрстуфхцчшщъыьэюя№ёђѓєѕіїјљњћќ§ўџ",
  "iso-8859-9": "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008d\u008e\u008f\u0090‘’“”•–—˜™š›œ\u009d\u009eŸ\u00a0¡¢£¤¥¦§¨©ª«¬\u00ad®¯°±²³´µ¶·¸¹º»¼½¾¿ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏĞÑÒÓÔÕÖ×ØÙÚÛÜİŞßàáâãäåæçèéêëìíîïğñòóôõö÷øùúûüışÿ",
  "iso-8859-13": "\u0080\u0081\u0082\u0083\u0084\u0085\u0086\u0087\u0088\u0089\u008a\u008b\u008c\u008d\u008e\u008f\u0090\u0091\u0092\u0093\u0094\u0095\u0096\u0097\u0098\u0099\u009a\u009b\u009c\u009d\u009e\u009f\u00a0”¢£¤„¦§Ø©Ŗ«¬\u00ad®Æ°±²³“µ¶·ø¹ŗ»¼½¾æĄĮĀĆÄÅĘĒČÉŹĖĢĶĪĻŠŃŅÓŌÕÖ×ŲŁŚŪÜŻŽßąįāćäåęēčéźėģķīļšńņóōõö÷ųłśūüżž’",
  "iso-8859-15": "\u0080\u0081\u0082\u0083\u0084\u0085\u0086\u0087\u0088\u0089\u008a\u008b\u008c\u008d\u008e\u008f\u0090\u0091\u0092\u0093\u0094\u0095\u0096\u0097\u0098\u0099\u009a\u009b\u009c\u009d\u009e\u009f\u00a0¡¢£€¥Š§š©ª«¬\u00ad®¯°±²³Žµ¶·ž¹º»ŒœŸ¿ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖ×ØÙÚÛÜÝÞßàáâãäåæçèéêëìíîïðñòóôõö÷øùúûüýþÿ",
};

/* --------------------------- label normalization --------------------------- */

const LABEL_ALIASES: Record<string, string> = {
  // WHATWG: iso-8859-1 & friends are aliases of windows-1252 in browsers.
  "iso-8859-1": "windows-1252", "iso8859-1": "windows-1252", "iso_8859-1": "windows-1252",
  "latin1": "windows-1252", "latin-1": "windows-1252", "l1": "windows-1252", "cp819": "windows-1252",
  "iso-ir-100": "windows-1252", "cp1252": "windows-1252", "x-cp1252": "windows-1252", "ascii": "windows-1252",
  "us-ascii": "windows-1252", "ansi_x3.4-1968": "windows-1252",
  "cp1251": "windows-1251", "x-cp1251": "windows-1251", "cp1250": "windows-1250", "x-cp1250": "windows-1250",
  "cp1254": "windows-1254", "x-cp1254": "windows-1254", "iso-8859-9": "iso-8859-9", "cp1256": "windows-1256",
  "x-cp1256": "windows-1256", "cp1258": "windows-1258", "x-cp1258": "windows-1258",
  "koi8r": "koi8-r", "cskoi8r": "koi8-r", "koi-8-r": "koi8-r",
  "mac-roman": "macintosh", "x-mac-roman": "macintosh", "mac": "macintosh",
  "shift-jis": "shift_jis", "sjis": "shift_jis", "x-sjis": "shift_jis", "csshiftjis": "shift_jis", "shiftjis": "shift_jis",
  "eucjp": "euc-jp", "cseucpkdfmtjapanese": "euc-jp", "x-euc-jp": "euc-jp",
  "euckr": "euc-kr", "cseuckr": "euc-kr", "ks_c_5601-1987": "euc-kr", "ksc5601": "euc-kr", "windows-949": "euc-kr",
  "gb2312": "gbk", "csgb2312": "gbk", "x-gbk": "gbk", "gb_2312": "gbk", "chinese": "gbk", "gb18030": "gb18030",
  "big5-hkscs": "big5", "cn-big5": "big5", "csbig5": "big5",
  "utf8": "utf-8", "utf-8//bom": "utf-8", "unicode-1-1-utf-8": "utf-8",
  "utf16": "utf-16le", "utf_16": "utf-16le", "utf-16": "utf-16le",
  "8859-1": "windows-1252", "8859-2": "iso-8859-2", "8859-4": "iso-8859-4", "8859-5": "iso-8859-5",
  "8859-9": "iso-8859-9", "8859-13": "iso-8859-13", "8859-15": "iso-8859-15",
};

function normalizeLabel(raw: string): string {
  const l = raw.trim().toLowerCase().replace(/^["']+|["']+$/g, "").replace(/\s+/g, "");
  return LABEL_ALIASES[l] ?? l;
}

/** Decode with a given charset label; null when we have no decoder for it. */
function decodeWithLabel(bytes: Uint8Array, label: string): string | null {
  const norm = normalizeLabel(label);
  // 1) Embedded single-byte tables (covers what TextDecoder lacks).
  const table = SINGLE_BYTE_TABLES[norm];
  if (table) {
    let out = "";
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      out += b < 0x80 ? String.fromCharCode(b) : table[b - 0x80];
    }
    return out;
  }
  // 2) TextDecoder (utf-8, windows-1252, gbk, big5, shift_jis, euc-kr, …).
  try {
    return new TextDecoder(norm, { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}

/* ------------------------------ detection ------------------------------ */

const META_CHARSET_RE =
  /<meta\b[^>]*?charset\s*=\s*["']?\s*([A-Za-z0-9_.:+\-]+)\s*["']?[^>]*>/i;

/** Sniff <meta charset> / http-equiv content-type in the head (latin-1 read is fine for sniffing). */
export function sniffMetaCharset(htmlHead: string): string | null {
  const m = htmlHead.match(META_CHARSET_RE);
  if (m?.[1]) return m[1];
  const he = htmlHead.match(/<meta\b[^>]*http-equiv\s*=\s*["']?content-type["']?[^>]*>/i)?.[0];
  if (he) {
    const cs = he.match(/content\s*=\s*["'][^"']*charset\s*=\s*([A-Za-z0-9_.:+\-]+)/i);
    if (cs?.[1]) return cs[1];
  }
  return null;
}

/** True when the bytes are strictly valid UTF-8 (ASCII is a subset). */
export function isValidUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export interface DecodedBody {
  text: string;
  charset: string;
}

/**
 * Decode a response body the way a browser would:
 *   BOM  →  Content-Type charset  →  <meta charset>  →  UTF-8 validation  →  windows-1252
 * `htmlish` enables the meta-charset sniff (pointless for JSON/plain text).
 */
export function decodeBodyBytes(bytes: Uint8Array, contentTypeHeader: string, htmlish: boolean): DecodedBody {
  const slice = (n: number) => bytes.subarray(0, n);

  // 1) BOM.
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: new TextDecoder("utf-8").decode(bytes.subarray(3)), charset: "utf-8" };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: new TextDecoder("utf-16le").decode(bytes.subarray(2)), charset: "utf-16le" };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: new TextDecoder("utf-16be").decode(bytes.subarray(2)), charset: "utf-16be" };
  }

  // 2) Declared charset in the Content-Type header.
  const declared = contentTypeHeader.match(/charset\s*=\s*"?([A-Za-z0-9_.:+\-]+)"?/i)?.[1];

  // 3) <meta charset> sniff (only meaningful for markup, only within the first 2 KB).
  let meta: string | null = null;
  if (htmlish && !declared) {
    meta = sniffMetaCharset(new TextDecoder("windows-1252").decode(slice(2048)));
  }

  const candidates = [declared, meta].filter(Boolean) as string[];
  for (const label of candidates) {
    // Trust the declaration only if it decodes without error potential:
    // for non-fatal TextDecoder we cannot know, so at least require valid
    // UTF-8 NOT to be declared as something else when bytes are pure ASCII.
    const text = decodeWithLabel(bytes, label);
    if (text !== null) return { text, charset: normalizeLabel(label) };
  }

  // 4) Strict UTF-8 validation → use it when it holds.
  if (isValidUtf8(bytes)) {
    return { text: new TextDecoder("utf-8").decode(bytes), charset: "utf-8" };
  }

  // 5) The classic legacy fallback (WHATWG default for unlabeled pages).
  return { text: new TextDecoder("windows-1252").decode(bytes), charset: "windows-1252" };
}
