/**
 * Minimal, dependency-free .xlsx reader.
 * Unzips with node:zlib and reads SpreadsheetML cell values as strings.
 * Cells formatted as dates are returned as ISO dates (YYYY-MM-DD).
 */
import zlib from 'node:zlib';

function unzip(buf) {
  // End of central directory record: signature 0x06054b50, scanned from the end.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd === -1) throw new Error('File bukan .xlsx yang valid (struktur ZIP tidak dikenali).');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;

    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(start, start + compSize);
    files.set(name, { method, data });
  }
  return {
    read(name) {
      const f = files.get(name) || files.get(name.replace(/^\//, ''));
      if (!f) return null;
      if (f.method === 0) return f.data.toString('utf8');
      if (f.method === 8) return zlib.inflateRawSync(f.data).toString('utf8');
      throw new Error(`Metode kompresi ZIP ${f.method} tidak didukung.`);
    }
  };
}

function decodeXml(s) {
  return String(s)
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Concatenates every <t> run inside a string item (handles rich text). */
function textOf(xml) {
  let out = '';
  const re = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t(?:\s[^>]*)?\/>/g;
  let m;
  while ((m = re.exec(xml))) out += m[1] ? decodeXml(m[1]) : '';
  return out;
}

function attr(tag, name) {
  const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`));
  return m ? decodeXml(m[1]) : null;
}

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 30, 36, 45, 46, 47, 50, 57]);

function isDateFormatCode(code) {
  const cleaned = code
    .replace(/"[^"]*"/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\\./g, '');
  return /[dmyhs]/i.test(cleaned) && !/^[#0.,%\s]*$/.test(cleaned) && !/general/i.test(cleaned);
}

function readDateStyles(stylesXml) {
  const dateStyles = new Set();
  if (!stylesXml) return dateStyles;
  const customDate = new Set();
  for (const m of stylesXml.matchAll(/<numFmt\b[^>]*>/g)) {
    const id = Number(attr(m[0], 'numFmtId'));
    const code = attr(m[0], 'formatCode') || '';
    if (isDateFormatCode(code)) customDate.add(id);
  }
  const xfs = stylesXml.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/);
  if (!xfs) return dateStyles;
  let idx = 0;
  for (const m of xfs[1].matchAll(/<xf\b[^>]*\/?>/g)) {
    const fmt = Number(attr(m[0], 'numFmtId') || 0);
    if (BUILTIN_DATE_FORMATS.has(fmt) || customDate.has(fmt)) dateStyles.add(idx);
    idx++;
  }
  return dateStyles;
}

export function excelSerialToIso(serial, date1904 = false) {
  const n = Number(serial);
  if (!Number.isFinite(n)) return '';
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const d = new Date(epoch + Math.round(n) * 86400000);
  return d.toISOString().slice(0, 10);
}

function colIndex(ref) {
  const letters = ref.replace(/\d+/g, '');
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function readSheetRows(sheetXml, sharedStrings, dateStyles, date1904) {
  const rows = [];
  const data = sheetXml.match(/<sheetData\b[^>]*>([\s\S]*?)<\/sheetData>|<sheetData\b[^>]*\/>/);
  if (!data || !data[1]) return rows;
  for (const rm of data[1].matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>|<row\b([^>]*)\/>/g)) {
    const rowAttrs = rm[1] || rm[3] || '';
    const rIdx = Number(attr(` ${rowAttrs}`, 'r')) - 1;
    const row = [];
    let nextCol = 0;
    for (const cm of (rm[2] || '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const cAttrs = ` ${cm[1]}`;
      const body = cm[2] || '';
      const ref = attr(cAttrs, 'r');
      const ci = ref ? colIndex(ref) : nextCol;
      nextCol = ci + 1;
      const type = attr(cAttrs, 't');
      const style = Number(attr(cAttrs, 's') || 0);
      const vMatch = body.match(/<v>([\s\S]*?)<\/v>/);
      const raw = vMatch ? decodeXml(vMatch[1]) : '';
      let val = '';
      if (type === 's') val = sharedStrings[Number(raw)] ?? '';
      else if (type === 'inlineStr') val = textOf(body);
      else if (type === 'b') val = raw === '1' ? 'TRUE' : 'FALSE';
      else if (type === 'str' || type === 'e') val = raw;
      else if (raw !== '' && dateStyles.has(style)) val = excelSerialToIso(raw, date1904);
      else if (raw !== '') {
        // Avoid float noise such as 0.30000000000000004
        const num = Number(raw);
        val = Number.isFinite(num) ? String(Math.round(num * 1e10) / 1e10) : raw;
      }
      row[ci] = val;
    }
    for (let i = 0; i < row.length; i++) if (row[i] === undefined) row[i] = '';
    rows[Number.isFinite(rIdx) && rIdx >= 0 ? rIdx : rows.length] = row;
  }
  for (let i = 0; i < rows.length; i++) if (!rows[i]) rows[i] = [];
  return rows;
}

/**
 * Reads every worksheet of an .xlsx buffer.
 * @returns {{ name: string, rows: string[][] }[]}
 */
export function readXlsx(buffer) {
  const zip = unzip(buffer);
  const workbook = zip.read('xl/workbook.xml');
  if (!workbook) throw new Error('File .xlsx tidak berisi workbook.');
  const date1904 = /<workbookPr\b[^>]*date1904="(1|true)"/.test(workbook);

  const relsXml = zip.read('xl/_rels/workbook.xml.rels') || '';
  const rels = new Map();
  for (const m of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
    rels.set(attr(m[0], 'Id'), attr(m[0], 'Target'));
  }

  const sstXml = zip.read('xl/sharedStrings.xml') || '';
  const sharedStrings = [...sstXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map(m => textOf(m[1]));
  const dateStyles = readDateStyles(zip.read('xl/styles.xml'));

  const sheets = [];
  for (const m of workbook.matchAll(/<sheet\b[^>]*>/g)) {
    const name = attr(m[0], 'name') || `Sheet${sheets.length + 1}`;
    const rid = attr(m[0], 'r:id');
    let target = rels.get(rid) || '';
    if (!target) continue;
    target = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
    const xml = zip.read(target);
    if (!xml) continue;
    sheets.push({ name, rows: readSheetRows(xml, sharedStrings, dateStyles, date1904) });
  }
  return sheets;
}
