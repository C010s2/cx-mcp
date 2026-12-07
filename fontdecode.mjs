// fontdecode.mjs — 超星 font-cxsecret 字体反混淆 (glyf 轮廓 MD5 + 预置还原表)
// 原理: 密文字体的字形轮廓与标准字体一致; 对每个字形的坐标/标志串做 MD5,
// 用 hash→汉字 的预置表还原。无需 OCR/渲染。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TABLE_FILE = path.join(__dirname, "font_map_table.json");
let HASH_TO_CHAR = null;

function loadTable() {
  if (HASH_TO_CHAR) return HASH_TO_CHAR;
  HASH_TO_CHAR = new Map();
  const raw = JSON.parse(fs.readFileSync(TABLE_FILE, "utf8"));
  for (const [name, hash] of Object.entries(raw)) {
    let ch = "";
    if (/^uni[0-9A-Fa-f]{4,6}$/.test(name)) {
      ch = String.fromCodePoint(parseInt(name.slice(3), 16));
    } else if (name.length === 1) {
      ch = name;
    }
    if (ch && !HASH_TO_CHAR.has(hash)) HASH_TO_CHAR.set(hash, ch);
  }
  return HASH_TO_CHAR;
}

// 康熙部首 → 常用汉字
const KX_FROM = "⼀⼁⼂⼃⼄⼅⼆⼇⼈⼉⼊⼋⼌⼍⼎⼏⼐⼑⼒⼓⼔⼕⼖⼗⼘⼙⼚⼛⼜⼝⼞⼟⼠⼡⼢⼣⼤⼥⼦⼧⼨⼩⼪⼫⼬⼭⼮⼯⼰⼱⼲⼳⼴⼵⼶⼷⼸⼹⼺⼻⼼⼽⼾⼿⽀⽁⽂⽃⽄⽅⽆⽇⽈⽉⽊⽋⽌⽍⽎⽏⽐⽑⽒⽓⽔⽕⽖⽗⽘⽙⽚⽛⽜⽝⽞⽟⽠⽡⽢⽣⽤⽥⽦⽧⽨⽩⽪⽫⽬⽭⽮⽯⽰⽱⽲⽳⽴⽵⽶⽷⽸⽹⽺⽻⽼⽽⽾⽿⾀⾁⾂⾃⾄⾅⾆⾇⾈⾉⾊⾋⾌⾍⾎⾏⾐⾑⾒⾓⾔⾕⾖⾗⾘⾙⾚⾛⾜⾝⾞⾟⾠⾡⾢⾣⾤⾥⾦⾧⾨⾩⾪⾫⾬⾭⾮⾯⾰⾱⾲⾳⾴⾵⾶⾷⾸⾹⾺⾻⾼髙⾽⾾⾿⿀⿁⿂⿃⿄⿅⿆⿇⿈⿉⿊⿋⿌⿍⿎⿏⿐⿑⿒⿓⿔⿕⺠⻬⻩⻢⻜⻅⺟⻓";
const KX_TO = "一丨丶丿乙亅二亠人儿入八冂冖冫几凵刀力勹匕匚匸十卜卩厂厶又口囗土士夂夊夕大女子宀寸小尢尸屮山巛工己巾干幺广廴廾弋弓彐彡彳心戈戶手支攴文斗斤方无日曰月木欠止歹殳毋比毛氏气水火爪父爻爿片牙牛犬玄玉瓜瓦甘生用田疋疒癶白皮皿目矛矢石示禸禾穴立竹米糸缶网羊羽老而耒耳聿肉臣自至臼舌舛舟艮色艸虍虫血行衣襾見角言谷豆豕豸貝赤走足身車辛辰辵邑酉采里金長門阜隶隹雨青非面革韋韭音頁風飛食首香馬骨高高髟鬥鬯鬲鬼魚鳥鹵鹿麥麻黃黍黑黹黽鼎鼓鼠鼻齊齒龍龜龠民齐黄马飞见母长";
const KX_MAP = new Map();
for (let i = 0; i < KX_FROM.length; i++) KX_MAP.set(KX_FROM[i], KX_TO[i] || KX_FROM[i]);

function hashGlyph(coords, flags, endPts) {
  let pos = "";
  let last = 0;
  for (const end of endPts) {
    for (let j = last; j <= end; j++) pos += `${coords[j][0]}${coords[j][1]}${flags[j] & 1}`;
    last = end + 1;
  }
  return crypto.createHash("md5").update(pos, "utf8").digest("hex");
}

// 解析 TTF: cmap 码点→glyphId, glyf 轮廓 → md5
export function parseTtf(buf) {
  const num = buf.readUInt16BE(4);
  const tables = {};
  for (let i = 0; i < num; i++) {
    const off = 12 + i * 16;
    const tag = buf.toString("ascii", off, off + 4);
    tables[tag] = { offset: buf.readUInt32BE(off + 8), length: buf.readUInt32BE(off + 12) };
  }
  if (!tables.cmap || !tables.glyf || !tables.loca || !tables.head || !tables.maxp) return new Map();
  const numGlyphs = buf.readUInt16BE(tables.maxp.offset + 4);
  const longLoca = buf.readInt16BE(tables.head.offset + 50) === 1;
  const loca = [];
  for (let i = 0; i <= numGlyphs; i++) {
    loca.push(longLoca ? buf.readUInt32BE(tables.loca.offset + i * 4) : buf.readUInt16BE(tables.loca.offset + i * 2) * 2);
  }

  // cmap 码点→glyphId (format 4/12)
  const cp2gid = new Map();
  const cmapOff = tables.cmap.offset;
  const nSub = buf.readUInt16BE(cmapOff + 2);
  let best = null;
  for (let i = 0; i < nSub; i++) {
    const rec = cmapOff + 4 + i * 8;
    const platform = buf.readUInt16BE(rec);
    const encoding = buf.readUInt16BE(rec + 2);
    const subOff = cmapOff + buf.readUInt32BE(rec + 4);
    const format = buf.readUInt16BE(subOff);
    if (format === 12) best = subOff;           // 优先 format 12
    else if (format === 4 && best === null) best = subOff;
  }
  if (best !== null) {
    const format = buf.readUInt16BE(best);
    if (format === 4) {
      const segX2 = buf.readUInt16BE(best + 6);
      const seg = segX2 / 2;
      const endOff = best + 14;
      const startOff = endOff + segX2 + 2;
      const deltaOff = startOff + segX2;
      const rangeOff = deltaOff + segX2;
      for (let s = 0; s < seg; s++) {
        const end = buf.readUInt16BE(endOff + s * 2);
        const start = buf.readUInt16BE(startOff + s * 2);
        const delta = buf.readInt16BE(deltaOff + s * 2);
        const ro = buf.readUInt16BE(rangeOff + s * 2);
        if (start > end || start === 0xFFFF) continue;
        for (let c = start; c <= end; c++) {
          let gid;
          if (ro === 0) gid = (c + delta) & 0xFFFF;
          else {
            const gi = rangeOff + s * 2 + ro + (c - start) * 2;
            if (gi + 2 > buf.length) continue;
            gid = buf.readUInt16BE(gi);
            if (gid) gid = (gid + delta) & 0xFFFF;
          }
          if (gid) cp2gid.set(c, gid);
        }
      }
    } else if (format === 12) {
      const nGroups = buf.readUInt32BE(best + 12);
      for (let g = 0; g < nGroups; g++) {
        const o = best + 16 + g * 12;
        const start = buf.readUInt32BE(o);
        const end = buf.readUInt32BE(o + 4);
        const gid0 = buf.readUInt32BE(o + 8);
        for (let c = start; c <= end; c++) cp2gid.set(c, gid0 + (c - start));
      }
    }
  }

  const gid2hash = new Map();
  const glyfOff = tables.glyf.offset;
  for (let gid = 0; gid < numGlyphs; gid++) {
    const start = loca[gid], end = loca[gid + 1];
    if (end <= start) continue;
    const p = glyfOff + start;
    const nc = buf.readInt16BE(p);
    if (nc <= 0) continue;
    const endPts = [];
    for (let i = 0; i < nc; i++) endPts.push(buf.readUInt16BE(p + 10 + i * 2));
    let q = p + 10 + nc * 2;
    const insLen = buf.readUInt16BE(q); q += 2 + insLen;
    const nPts = endPts[endPts.length - 1] + 1;
    const flags = new Array(nPts);
    for (let i = 0; i < nPts;) {
      const f = buf[q++];
      flags[i++] = f;
      if (f & 0x08) {
        let rep = buf[q++];
        while (rep-- > 0 && i < nPts) flags[i++] = f;
      }
    }
    const xs = new Array(nPts), ys = new Array(nPts);
    let v = 0;
    for (let i = 0; i < nPts; i++) {
      const f = flags[i];
      if (f & 0x02) { const d = buf[q++]; v += (f & 0x10) ? d : -d; }
      else if (!(f & 0x10)) { v += buf.readInt16BE(q); q += 2; }
      xs[i] = v;
    }
    v = 0;
    for (let i = 0; i < nPts; i++) {
      const f = flags[i];
      if (f & 0x04) { const d = buf[q++]; v += (f & 0x20) ? d : -d; }
      else if (!(f & 0x20)) { v += buf.readInt16BE(q); q += 2; }
      ys[i] = v;
    }
    const coords = xs.map((x, i) => [x, ys[i]]);
    gid2hash.set(gid, hashGlyph(coords, flags, endPts));
  }

  const cp2hash = new Map();
  for (const [cp, gid] of cp2gid) {
    const h = gid2hash.get(gid);
    if (h) cp2hash.set(cp, h);
  }
  return cp2hash;
}

export function extractFontBase64(html) {
  const m = String(html).match(/data:application\/font-ttf;charset=utf-8;base64,([A-Za-z0-9+/=]+)/);
  return m ? m[1] : "";
}

// 生成解码函数; 页面无字体时返回原样
export function makeFontDecoder(html) {
  const b64 = extractFontBase64(html);
  if (!b64) return { decode: (s) => s, glyphs: 0, mapped: 0 };
  let cp2hash;
  try { cp2hash = parseTtf(Buffer.from(b64, "base64")); }
  catch { return { decode: (s) => s, glyphs: 0, mapped: 0, error: "ttf parse failed" }; }
  const table = loadTable();
  const cache = new Map();
  const decode = (text) => {
    if (!text) return text;
    let out = "";
    for (const ch of String(text)) {
      const cp = ch.codePointAt(0);
      let real = cache.get(cp);
      if (real === undefined) {
        const h = cp2hash.get(cp);
        real = h ? (table.get(h) || "") : "";
        if (!real) real = ch;
        cache.set(cp, real);
      }
      out += real;
    }
    return [...out].map(c => KX_MAP.get(c) || c).join("");
  };
  return { decode, glyphs: cp2hash.size };
}

// 直接解一段 base64 字体(测试用)
export function decodeWithFontBase64(b64, text) {
  const html = `data:application/font-ttf;charset=utf-8;base64,${b64}`;
  return makeFontDecoder(html).decode(text);
}
