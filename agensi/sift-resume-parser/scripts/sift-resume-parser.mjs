// src/cli.ts
import { readFile, stat } from "node:fs/promises";

// src/extract/zip.ts
var EOCD_SIGNATURE = 101010256;
var CENTRAL_SIGNATURE = 33639248;
var LOCAL_SIGNATURE = 67324752;
var EOCD_MIN_SIZE = 22;
var CENTRAL_FIXED_SIZE = 46;
var LOCAL_FIXED_SIZE = 30;
function findEndOfCentralDirectory(view) {
  const limit = Math.max(0, view.byteLength - EOCD_MIN_SIZE - 65535);
  for (let i = view.byteLength - EOCD_MIN_SIZE; i >= limit; i--) {
    if (view.getUint32(i, true) === EOCD_SIGNATURE) return i;
  }
  return -1;
}
function readCentralDirectory(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findEndOfCentralDirectory(view);
  if (eocd < 0) throw new Error("not a zip archive: no end of central directory");
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (offset + CENTRAL_FIXED_SIZE > bytes.byteLength) break;
    if (view.getUint32(offset, true) !== CENTRAL_SIGNATURE) break;
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    entries.push({
      name: decoder.decode(bytes.subarray(offset + CENTRAL_FIXED_SIZE, offset + CENTRAL_FIXED_SIZE + nameLength)),
      method: view.getUint16(offset + 10, true),
      compressedSize: view.getUint32(offset + 20, true),
      uncompressedSize: view.getUint32(offset + 24, true),
      localOffset: view.getUint32(offset + 42, true)
    });
    offset += CENTRAL_FIXED_SIZE + nameLength + extraLength + commentLength;
  }
  return entries;
}
async function inflateRaw(bytes) {
  const stream = new DecompressionStream("deflate-raw");
  const writer = stream.writable.getWriter();
  const input = new Uint8Array(bytes.byteLength);
  input.set(bytes);
  void writer.write(input);
  void writer.close();
  const chunks = [];
  const reader = stream.readable.getReader();
  let total = 0;
  for (; ; ) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}
async function readZipEntry(bytes, name) {
  const entry = readCentralDirectory(bytes).find((e) => e.name === name);
  if (entry === void 0) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const local = entry.localOffset;
  if (view.getUint32(local, true) !== LOCAL_SIGNATURE) {
    throw new Error(`corrupt zip: bad local header for ${name}`);
  }
  const nameLength = view.getUint16(local + 26, true);
  const extraLength = view.getUint16(local + 28, true);
  const start = local + LOCAL_FIXED_SIZE + nameLength + extraLength;
  const data = bytes.subarray(start, start + entry.compressedSize);
  if (entry.method === 0) return data;
  if (entry.method === 8) return inflateRaw(data);
  throw new Error(`unsupported zip compression method ${entry.method} for ${name}`);
}

// src/extract/docx.ts
var PARAGRAPH = /<w:p[ >][\s\S]*?<\/w:p>/g;
var NODE = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:(?:br|cr)\s*\/>|<w:tab\s*\/>/g;
function decodeEntities(value) {
  return value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code))).replace(/&amp;/g, "&");
}
function documentXmlToText(xml) {
  const lines = [];
  const paragraphs = xml.match(PARAGRAPH) ?? [];
  for (const paragraph of paragraphs) {
    let line = "";
    for (const node of paragraph.matchAll(NODE)) {
      const text = node[1];
      if (text !== void 0) line += decodeEntities(text);
      else if (node[0].startsWith("<w:tab")) line += "	";
      else line += "\n";
    }
    for (const part of line.split("\n")) {
      const trimmed = part.replace(/[ \t]+/g, " ").trim();
      if (trimmed.length > 0) lines.push(trimmed);
    }
  }
  return lines.join("\n");
}
async function extractDocx(bytes) {
  const entry = await readZipEntry(bytes, "word/document.xml");
  if (entry === null) throw new Error("not a docx: word/document.xml is missing");
  const xml = new TextDecoder().decode(entry);
  return { text: documentXmlToText(xml), pages: 1 };
}

// src/extract/pdf.ts
import { getDocumentProxy } from "unpdf";

// src/extract/layout.ts
var LINE_TOLERANCE = 3;
var MIN_COLUMN_SHARE = 0.15;
var MAX_STRADDLE_SHARE = 0.02;
var WIDE_GAP_SHARE = 0.025;
function groupIntoLines(items, pageWidth) {
  if (items.length === 0) return [];
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const lines = [];
  let current = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const item = sorted[i];
    const anchor = current[0];
    if (Math.abs(item.y - anchor.y) <= LINE_TOLERANCE) {
      current.push(item);
    } else {
      lines.push(current);
      current = [item];
    }
  }
  lines.push(current);
  const wideGap = pageWidth > 0 ? pageWidth * WIDE_GAP_SHARE : Infinity;
  return lines.map((line) => {
    const ordered = [...line].sort((a, b) => a.x - b.x);
    let text = "";
    let prevEnd = null;
    for (const item of ordered) {
      if (prevEnd !== null) {
        const gap = item.x - prevEnd;
        if (gap > wideGap) text += "	";
        else if (gap > 1 && !text.endsWith(" ")) text += " ";
      }
      text += item.str;
      prevEnd = item.x + item.width;
    }
    return text.replace(/[ ]{2,}/g, " ").replace(/\t+/g, "	").trim();
  });
}
function findColumnSplit(items, pageWidth) {
  if (items.length < 20 || pageWidth <= 0) return null;
  let best = null;
  for (let f = 0.3; f <= 0.7; f += 0.02) {
    const split = pageWidth * f;
    let left = 0;
    let right = 0;
    let straddle = 0;
    for (const item of items) {
      const end = item.x + item.width;
      if (end <= split) left++;
      else if (item.x >= split) right++;
      else straddle++;
    }
    const total = items.length;
    if (straddle / total > MAX_STRADDLE_SHARE) continue;
    if (left / total < MIN_COLUMN_SHARE || right / total < MIN_COLUMN_SHARE) continue;
    const balance = Math.abs(left - right) / total;
    if (best === null || straddle < best.straddle || straddle === best.straddle && balance < best.balance) {
      best = { split, straddle, balance };
    }
  }
  return best === null ? null : best.split;
}
function reconstruct(items, pageWidth) {
  const usable = items.filter((i) => i.str.trim().length > 0);
  if (usable.length === 0) return "";
  const split = findColumnSplit(usable, pageWidth);
  if (split === null) return groupIntoLines(usable, pageWidth).join("\n");
  const left = usable.filter((i) => i.x + i.width <= split);
  const right = usable.filter((i) => i.x + i.width > split);
  return [...groupIntoLines(left, pageWidth), ...groupIntoLines(right, pageWidth)].join("\n");
}

// src/extract/pdf.ts
function httpUrl(raw) {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (value.length === 0) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return value;
  } catch {
    return null;
  }
}
function annotationUrl(annotation) {
  return httpUrl(annotation.url) ?? httpUrl(annotation.unsafeUrl);
}
function annotationRect(annotation) {
  if (!Array.isArray(annotation.rect) || annotation.rect.length < 4) return null;
  const rect = annotation.rect.slice(0, 4).map((value) => Number(value));
  if (!rect.every((value) => Number.isFinite(value))) return null;
  return [rect[0], rect[1], rect[2], rect[3]];
}
function itemOnAnnotation(item, annotation) {
  const rect = annotationRect(annotation);
  if (rect === null) return false;
  const [x0, y0, x1, y1] = rect;
  const vertical = item.y >= y0 - 2 && item.y <= y1 + 2;
  const horizontal = item.x <= x1 + 2 && item.x + item.width >= x0 - 2;
  return vertical && horizontal;
}
function projectLinkUrl(item, annotations) {
  const links = annotations.filter((annotation) => annotation.subtype === "Link" && annotationUrl(annotation) !== null).filter((annotation) => itemOnAnnotation(item, annotation)).sort((a, b) => (annotationRect(b)?.[0] ?? 0) - (annotationRect(a)?.[0] ?? 0));
  for (const annotation of links) {
    const url = annotationUrl(annotation);
    if (url !== null) return url;
  }
  return null;
}
function injectProjectLinks(items, annotations) {
  if (annotations.length === 0) return items;
  return items.map((item) => {
    if (!/\bview\s+project\b/i.test(item.str)) return item;
    const url = projectLinkUrl(item, annotations);
    if (url === null) return item;
    return { ...item, str: item.str.replace(/\bview\s+project\b/i, (match) => `${match} ${url}`) };
  });
}
function toItem(raw) {
  if (typeof raw.str !== "string") return null;
  const t = raw.transform;
  if (!Array.isArray(t) || t.length < 6) return null;
  const x = t[4];
  const y = t[5];
  if (typeof x !== "number" || typeof y !== "number") return null;
  const width = typeof raw.width === "number" ? raw.width : raw.str.length * 5;
  return { str: raw.str, x, y, width };
}
async function extractPdf(bytes) {
  const pdf = await getDocumentProxy(bytes.slice());
  const pages = [];
  const sourcePages = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    const content = await page.getTextContent();
    const annotations = await page.getAnnotations({ intent: "display" }).catch(() => []);
    const items = [];
    for (const raw of content.items) {
      const item = toItem(raw);
      if (item !== null) items.push(item);
    }
    const viewport = page.getViewport({ scale: 1 });
    sourcePages.push(reconstruct(items, viewport.width));
    pages.push(reconstruct(injectProjectLinks(items, annotations), viewport.width));
  }
  return {
    text: pages.join("\n\n").trim(),
    pages: pdf.numPages,
    sourceCharacters: sourcePages.join("\n\n").trim().length
  };
}

// src/schema.ts
import { z } from "zod";
var Location = z.object({
  address: z.string().nullable(),
  postalCode: z.string().nullable(),
  city: z.string().nullable(),
  countryCode: z.string().nullable(),
  region: z.string().nullable()
});
var Profile = z.object({
  network: z.string(),
  username: z.string().nullable(),
  url: z.string()
});
var Basics = z.object({
  name: z.string().nullable(),
  label: z.string().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  url: z.string().nullable(),
  summary: z.string().nullable(),
  location: Location,
  profiles: z.array(Profile)
});
var Work = z.object({
  name: z.string().nullable(),
  position: z.string().nullable(),
  url: z.string().nullable(),
  startDate: z.string().nullable(),
  endDate: z.string().nullable(),
  summary: z.string().nullable(),
  highlights: z.array(z.string())
});
var Education = z.object({
  institution: z.string().nullable(),
  url: z.string().nullable(),
  area: z.string().nullable(),
  studyType: z.string().nullable(),
  startDate: z.string().nullable(),
  endDate: z.string().nullable(),
  score: z.string().nullable(),
  courses: z.array(z.string())
});
var Skill = z.object({
  name: z.string(),
  level: z.string().nullable(),
  keywords: z.array(z.string())
});
var Project = z.object({
  name: z.string().nullable(),
  description: z.string().nullable(),
  url: z.string().nullable(),
  startDate: z.string().nullable(),
  endDate: z.string().nullable(),
  highlights: z.array(z.string())
});
var Certificate = z.object({
  name: z.string(),
  issuer: z.string().nullable(),
  date: z.string().nullable(),
  url: z.string().nullable()
});
var Award = z.object({
  title: z.string(),
  awarder: z.string().nullable(),
  date: z.string().nullable(),
  summary: z.string().nullable()
});
var Language = z.object({
  language: z.string(),
  fluency: z.string().nullable()
});
var FIELD_PATHS = [
  "basics.name",
  "basics.email",
  "basics.phone",
  "basics.location.city",
  "basics.profiles",
  "work",
  "education",
  "skills"
];
var Coverage = z.object({
  found: z.array(z.string()),
  missing: z.array(z.string())
});
var Meta = z.object({
  source: z.enum(["pdf", "docx", "text"]),
  pages: z.number().int().nonnegative(),
  characters: z.number().int().nonnegative(),
  usedFallback: z.boolean(),
  durationMs: z.number().nonnegative(),
  coverage: Coverage
});
var Resume = z.object({
  basics: Basics,
  work: z.array(Work),
  education: z.array(Education),
  skills: z.array(Skill),
  projects: z.array(Project),
  certificates: z.array(Certificate),
  awards: z.array(Award),
  languages: z.array(Language),
  meta: Meta
});
function emptyResume() {
  return {
    basics: {
      name: null,
      label: null,
      email: null,
      phone: null,
      url: null,
      summary: null,
      location: { address: null, postalCode: null, city: null, countryCode: null, region: null },
      profiles: []
    },
    work: [],
    education: [],
    skills: [],
    projects: [],
    certificates: [],
    awards: [],
    languages: []
  };
}

// src/parse/contact.ts
var EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
var EMAIL_GLOBAL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
var URL_PATTERN = /\b(?:https?:\/\/)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?:\/[^\s,;()<>\[\]]*)?/gi;
var TLDS = /* @__PURE__ */ new Set([
  "com",
  "org",
  "net",
  "io",
  "dev",
  "ai",
  "co",
  "in",
  "me",
  "app",
  "xyz",
  "tech",
  "edu",
  "gov",
  "uk",
  "us",
  "ca",
  "de",
  "fr",
  "au",
  "nl",
  "se",
  "info",
  "biz",
  "pro",
  "site",
  "online",
  "page",
  "cloud",
  "design",
  "studio",
  "digital",
  "space"
]);
var PHONE_CANDIDATE = /(?:\+?\d|\()[\d\s().-]{7,}\d/g;
var NETWORKS = [
  { network: "LinkedIn", host: /(?:^|\.)linkedin\.com$/i },
  { network: "GitHub", host: /(?:^|\.)github\.(?:com|io)$/i },
  { network: "GitLab", host: /(?:^|\.)gitlab\.com$/i },
  { network: "X", host: /(?:^|\.)(?:twitter|x)\.com$/i },
  { network: "Behance", host: /(?:^|\.)behance\.net$/i },
  { network: "Dribbble", host: /(?:^|\.)dribbble\.com$/i },
  { network: "Stack Overflow", host: /(?:^|\.)stackoverflow\.com$/i },
  { network: "Medium", host: /(?:^|\.)medium\.com$/i },
  { network: "Kaggle", host: /(?:^|\.)kaggle\.com$/i },
  { network: "LeetCode", host: /(?:^|\.)leetcode\.com$/i }
];
function findEmail(text) {
  const match = text.match(EMAIL);
  return match === null ? null : match[0].toLowerCase();
}
function findPhone(text) {
  const candidates = text.match(PHONE_CANDIDATE) ?? [];
  for (const raw of candidates) {
    const digits = raw.replace(/\D/g, "");
    if (digits.length < 8 || digits.length > 15) continue;
    if (/^(19|20)\d{2}\s*[-–]\s*(19|20)\d{2}$/.test(raw.trim())) continue;
    return raw.trim().replace(/\s{2,}/g, " ");
  }
  return null;
}
function parse(raw) {
  try {
    return new URL(raw.startsWith("http") ? raw : `https://${raw}`);
  } catch {
    return null;
  }
}
function usernameOf(parsed, network) {
  const segments = parsed.pathname.split("/").filter((s) => s.length > 0);
  if (segments.length === 0) return null;
  if (network === "LinkedIn") {
    const idx = segments.findIndex((s) => s === "in" || s === "pub");
    return idx >= 0 && idx + 1 < segments.length ? segments[idx + 1] : null;
  }
  return segments[0];
}
function findProfiles(text) {
  const withoutEmails = text.replace(EMAIL_GLOBAL, " ");
  const seen = /* @__PURE__ */ new Set();
  const profiles = [];
  let site = null;
  for (const match of withoutEmails.matchAll(URL_PATTERN)) {
    const raw = match[0].replace(/[.,;:)]+$/, "");
    const parsed = parse(raw);
    if (parsed === null) continue;
    const host = parsed.hostname.replace(/^www\./, "");
    const tld = host.split(".").pop() ?? "";
    const known = NETWORKS.find((n) => n.host.test(host));
    if (known === void 0 && !TLDS.has(tld.toLowerCase())) continue;
    const url = parsed.toString().replace(/\/$/, "");
    if (seen.has(url.toLowerCase())) continue;
    seen.add(url.toLowerCase());
    if (known !== void 0) {
      profiles.push({ network: known.network, username: usernameOf(parsed, known.network), url });
    } else if (site === null) {
      site = url;
    }
  }
  return { profiles, site };
}

// src/parse/dates.ts
var MONTHS = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sept: 9,
  sep: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12
};
var PRESENT = /^(?:present|current|now|till\s+date|to\s+date|ongoing)$/i;
var MONTH_NAMES = Object.keys(MONTHS).join("|");
var TOKEN = String.raw`(?:(?:MONTHS)\.?\s*'?\d{2,4}|\d{1,2}[\/.]\d{4}|\d{4})`.replace(
  "MONTHS",
  MONTH_NAMES
);
var END_TOKEN = String.raw`(?:TOKEN|present|current|now|ongoing|till\s+date|to\s+date)`.replace(
  "TOKEN",
  TOKEN
);
var SEP = String.raw`\s*(?:–|—|-|to|until|through)\s*`;
var RANGE = new RegExp(`(${TOKEN})${SEP}(${END_TOKEN})`, "i");
var RANGE_GLOBAL = new RegExp(`(${TOKEN})${SEP}(${END_TOKEN})`, "gi");
var NAMED = new RegExp(String.raw`^(MONTHS)\.?\s*'?(\d{2,4})$`.replace("MONTHS", MONTH_NAMES), "i");
function pad(n) {
  return n < 10 ? `0${n}` : String(n);
}
function expandYear(raw) {
  const n = Number(raw);
  if (raw.length === 4) return n;
  return n > 50 ? 1900 + n : 2e3 + n;
}
function normaliseDate(raw) {
  const value = raw.trim().replace(/^'/, "");
  if (value.length === 0) return null;
  if (PRESENT.test(value)) return "present";
  const named = value.match(NAMED);
  if (named !== null) {
    const month = MONTHS[named[1].toLowerCase()];
    if (month !== void 0) return `${expandYear(named[2])}-${pad(month)}`;
  }
  const numeric = value.match(/^(\d{1,2})[\/.](\d{4})$/);
  if (numeric !== null) {
    const month = Number(numeric[1]);
    if (month >= 1 && month <= 12) return `${numeric[2]}-${pad(month)}`;
  }
  const year = value.match(/^(\d{4})$/);
  if (year !== null) {
    const n = Number(year[1]);
    if (n >= 1900 && n <= 2100) return year[1];
  }
  return null;
}
function findDateRange(line) {
  const match = line.match(RANGE);
  if (match === null) return null;
  const start = normaliseDate(match[1]);
  const end = normaliseDate(match[2]);
  if (start === null && end === null) return null;
  return { startDate: start, endDate: end };
}
function hasDateRange(line) {
  return RANGE.test(line);
}
function stripDateRange(line) {
  return line.replace(RANGE_GLOBAL, " ").replace(/\s*[|·•,–—-]\s*$/, "").replace(/^\s*[|·•,–—-]\s*/, "").replace(/\s{2,}/g, " ").trim();
}

// src/parse/text.ts
function normaliseLetterSpacing(line) {
  const parts2 = line.split(" ");
  if (parts2.length < 4) return line;
  const singles = parts2.filter((p) => p.length === 1).length;
  if (singles / parts2.length < 0.7) return line;
  const out = [];
  let buffer = "";
  for (const part of parts2) {
    if (part.length === 1) {
      buffer += part;
    } else {
      if (buffer.length > 0) {
        out.push(buffer);
        buffer = "";
      }
      out.push(part);
    }
  }
  if (buffer.length > 0) out.push(buffer);
  return out.join(" ");
}
function toLines(text) {
  return text.split(/\r?\n/).map((l) => normaliseLetterSpacing(l.replace(/ /g, " ").replace(/ {2,}/g, " ").trim())).filter((l) => l.length > 0);
}
function stripBullet(line) {
  return line.replace(/^[•‣▪●◦⁃∙*\-–—]\s*/, "").trim();
}
function isBullet(line) {
  return /^[•‣▪●◦⁃∙*\-–—]\s+/.test(line);
}
function bulletGlyph(line) {
  const match = line.match(/^([•‣▪●◦⁃∙*\-–—])\s+/);
  return match === null ? null : match[1];
}

// src/parse/entries.ts
var SPLIT = /\s*(?:\t|—|–|\||·|•|,|\s+at\s+|\s+@\s+)\s*|\s+-\s+/;
function entryBulletTest(lines) {
  const glyphs = /* @__PURE__ */ new Map();
  lines.forEach((line, index) => {
    const glyph = bulletGlyph(line);
    if (glyph === null) return;
    const entry = glyphs.get(glyph) ?? { total: 0, dated: 0, first: index };
    entry.total += 1;
    if (hasDateRange(line)) entry.dated += 1;
    glyphs.set(glyph, entry);
  });
  if (glyphs.size < 2) {
    const opensWithBullet = lines.length > 0 && isBullet(lines[0]);
    if (opensWithBullet) return (line) => isBullet(line);
    return (line) => isBullet(line) && hasDateRange(line);
  }
  const ranked = [...glyphs.entries()].sort((a, b) => {
    const rateA = a[1].dated / a[1].total;
    const rateB = b[1].dated / b[1].total;
    if (rateA !== rateB) return rateB - rateA;
    return a[1].first - b[1].first;
  });
  const entryGlyph = ranked[0][0];
  return (line) => bulletGlyph(line) === entryGlyph;
}
var CORPORATE_SUFFIX = /^(?:inc|llc|ltd|limited|pvt|private|co|corp|corporation|gmbh|plc|llp|sa|bv|ag)\.?$/i;
var ROLE = /\b(?:engineer|developer|programmer|manager|intern(?:ship)?|analyst|designer|consultant|lead|head|director|architect|scientist|officer|associate|assistant|specialist|administrator|founder|owner|coordinator|executive|technician|researcher|trainee|freelancer?|contractor|supervisor|teacher|professor|instructor|tutor|counsell?or|therapist|nurse|physician|accountant|recruiter|strategist|planner|producer|editor|writer|reporter|representative|operator|mechanic|technologist|paralegal|librarian|curator|inspector|investigator|trainer|translator|interpreter|clerk|secretary|receptionist|partner|president|principal|advocate|agent|buyer|controller|estimator|examiner|scheduler|surveyor|tester|underwriter)\b/i;
var STUDY_TYPE = /\b(?:b\.?\s?tech|b\.?\s?e\.?|b\.?\s?sc|b\.?\s?com|bca|bba|m\.?\s?tech|m\.?\s?sc|m\.?\s?com|mca|mba|ph\.?\s?d|diploma|bachelors?|masters?|doctorate|hsc|ssc|higher\s+secondary|secondary|class\s+(?:x|xii|10|12))\b/i;
var SCORE = /\b(?:cgpa|gpa|sgpa|percentage|score|marks)\s*[:\-–]?\s*(\d{1,2}(?:\.\d{1,2})?(?:\s*\/\s*\d{1,2}(?:\.\d{1,2})?)?)|(\d{1,3}(?:\.\d{1,2})?)\s*%/i;
var INSTITUTION = /\b(?:university|college|institute|school|academy|polytechnic|iit|nit|iiit|bits|vjti|spit)\b/i;
function blankWork() {
  return {
    name: null,
    position: null,
    url: null,
    startDate: null,
    endDate: null,
    summary: null,
    highlights: []
  };
}
function blankEducation() {
  return {
    institution: null,
    url: null,
    area: null,
    studyType: null,
    startDate: null,
    endDate: null,
    score: null,
    courses: []
  };
}
var EDU_SPLIT = /\s*(?:	|—|–|\||·|•|,)\s*|\s+-\s+/;
function parts(line, pattern = SPLIT) {
  const raw = line.split(pattern).map((p) => p.replace(/^[\s,;:]+|[\s,;:]+$/g, "").trim()).filter((p) => p.length > 0);
  const merged = [];
  for (const piece of raw) {
    if (merged.length > 0 && CORPORATE_SUFFIX.test(piece)) {
      merged[merged.length - 1] = `${merged[merged.length - 1]}, ${piece}`;
      continue;
    }
    merged.push(piece);
  }
  return merged;
}
function assignWorkTitle(entry, line) {
  const pieces = parts(line);
  if (pieces.length === 0) return;
  if (pieces.length === 1) {
    const only = pieces[0];
    if (ROLE.test(only) && entry.position === null) entry.position = only;
    else if (entry.name === null) entry.name = only;
    else if (entry.position === null) entry.position = only;
    return;
  }
  const roleIndex = pieces.findIndex((p) => ROLE.test(p));
  if (roleIndex >= 0) {
    if (entry.position === null) entry.position = pieces[roleIndex];
    const other = pieces.find((_, i) => i !== roleIndex);
    if (entry.name === null && other !== void 0) entry.name = other;
    return;
  }
  if (entry.name === null) entry.name = pieces[0];
  if (entry.position === null && pieces.length > 1) entry.position = pieces[1];
}
function parseWork(lines) {
  const entries = [];
  const startsEntry = entryBulletTest(lines);
  let current = null;
  for (const raw of lines) {
    const line = startsEntry(raw) ? stripBullet(raw) : raw;
    if (line !== raw && !hasDateRange(line) && current !== null && current.name === null) {
      assignWorkTitle(current, line);
      continue;
    }
    if (line === raw && isBullet(line)) {
      if (current === null) {
        current = blankWork();
        entries.push(current);
      }
      current.highlights.push(stripBullet(line));
      continue;
    }
    if (line !== raw && !hasDateRange(line)) {
      current = blankWork();
      entries.push(current);
      assignWorkTitle(current, line);
      continue;
    }
    if (hasDateRange(line)) {
      const range = findDateRange(line);
      const rest = stripDateRange(line);
      const attachable = current !== null && current.startDate === null && current.highlights.length === 0;
      if (attachable && rest.length === 0) {
        current.startDate = range?.startDate ?? null;
        current.endDate = range?.endDate ?? null;
        continue;
      }
      current = blankWork();
      entries.push(current);
      current.startDate = range?.startDate ?? null;
      current.endDate = range?.endDate ?? null;
      if (rest.length > 0) assignWorkTitle(current, rest);
      continue;
    }
    if (current === null) {
      current = blankWork();
      entries.push(current);
      assignWorkTitle(current, line);
      continue;
    }
    if (current.name === null || current.position === null) {
      assignWorkTitle(current, line);
      continue;
    }
    current.summary = current.summary === null ? line : `${current.summary} ${line}`;
  }
  return entries.filter((e) => e.name !== null || e.position !== null || e.highlights.length > 0);
}
function readScore(line) {
  const match = line.match(SCORE);
  if (match === null) return null;
  if (match[1] !== void 0) return match[1].replace(/\s+/g, "");
  if (match[2] !== void 0) return `${match[2]}%`;
  return null;
}
function assignEducation(entry, line) {
  for (const piece of parts(line, EDU_SPLIT)) {
    if (entry.studyType === null && STUDY_TYPE.test(piece)) {
      entry.studyType = piece.match(STUDY_TYPE)[0].trim();
      const area = piece.replace(STUDY_TYPE, " ").replace(/\b(?:in|of)\b/gi, " ").replace(/[(),]/g, " ").replace(/\s{2,}/g, " ").trim();
      if (area.length > 1 && entry.area === null) entry.area = area;
      continue;
    }
    if (entry.institution === null && INSTITUTION.test(piece)) {
      entry.institution = piece;
      continue;
    }
    const score = readScore(piece);
    if (score !== null) {
      if (entry.score === null) entry.score = score;
      continue;
    }
    if (entry.institution === null) entry.institution = piece;
    else if (entry.area === null) entry.area = piece;
  }
}
function parseEducation(lines) {
  const entries = [];
  const startsEntry = entryBulletTest(lines);
  let current = null;
  for (const raw of lines) {
    const isEntry = startsEntry(raw);
    if (!isEntry && isBullet(raw)) {
      if (current !== null) current.courses.push(stripBullet(raw));
      continue;
    }
    const line = isEntry ? stripBullet(raw) : raw;
    const range = hasDateRange(line) ? findDateRange(line) : null;
    const startsNew = current === null || isEntry || range !== null && current.startDate !== null || STUDY_TYPE.test(line) && current.studyType !== null || INSTITUTION.test(line.split("	")[0] ?? line) && current.institution !== null;
    if (startsNew) {
      current = blankEducation();
      entries.push(current);
    }
    if (range !== null) {
      current.startDate = range.startDate;
      current.endDate = range.endDate;
    }
    const score = readScore(line);
    if (score !== null && current.score === null) current.score = score;
    const head = stripDateRange(line.split("	")[0] ?? line);
    if (head.length > 0) assignEducation(current, head);
  }
  return entries.filter((e) => e.institution !== null || e.studyType !== null);
}
var SKILL_SPLIT = /[,;|·•]|\s{3,}/;
function parseSkills(lines) {
  const skills = [];
  for (const raw of lines) {
    const line = stripBullet(raw);
    if (line.length === 0) continue;
    const labelled = line.match(/^([^:]{2,40}):\s*(.+)$/);
    if (labelled !== null) {
      const keywords2 = labelled[2].split(SKILL_SPLIT).map((k) => k.trim()).filter((k) => k.length > 0 && k.length < 60);
      if (keywords2.length > 0) {
        skills.push({ name: labelled[1].trim(), level: null, keywords: keywords2 });
        continue;
      }
    }
    const keywords = line.split(SKILL_SPLIT).map((k) => k.trim()).filter((k) => k.length > 0 && k.length < 60);
    for (const keyword of keywords) skills.push({ name: keyword, level: null, keywords: [] });
  }
  return skills;
}
function blankProject() {
  return { name: null, description: null, url: null, startDate: null, endDate: null, highlights: [] };
}
var PROJECT_LINK = /\bview\s+project\b/i;
var PROJECT_LINK_WITH_URL = /\bview\s+project\b\s+(https?:\/\/\S+)/i;
function safeProjectUrl(raw) {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return raw.trim();
  } catch {
    return null;
  }
}
function projectFromHeading(line) {
  const range = hasDateRange(line) ? findDateRange(line) : null;
  const projectUrlMatch = line.match(PROJECT_LINK_WITH_URL);
  const withoutLink = line.replace(PROJECT_LINK_WITH_URL, "").replace(PROJECT_LINK, "").trim();
  const rest = range === null ? withoutLink : stripDateRange(withoutLink);
  const pieces = parts(rest);
  const project = blankProject();
  project.name = pieces[0] ?? (rest.length > 0 ? rest : null);
  project.url = projectUrlMatch?.[1] === void 0 ? null : safeProjectUrl(projectUrlMatch[1]);
  project.startDate = range?.startDate ?? null;
  project.endDate = range?.endDate ?? null;
  if (pieces.length > 1) project.description = pieces.slice(1).join(" \u2014 ");
  return project;
}
function parseProjects(lines) {
  const projects = [];
  let current = null;
  if (lines.some((line) => PROJECT_LINK.test(stripBullet(line)))) {
    for (const raw of lines) {
      const line = stripBullet(raw);
      if (PROJECT_LINK.test(line)) {
        current = projectFromHeading(line);
        projects.push(current);
      } else {
        if (current === null) {
          current = blankProject();
          projects.push(current);
        }
        current.highlights.push(line);
      }
    }
    return projects.filter((project) => project.name !== null || project.highlights.length > 0);
  }
  for (const line of lines) {
    if (isBullet(line)) {
      if (current === null) {
        current = blankProject();
        projects.push(current);
      }
      current.highlights.push(stripBullet(line));
      continue;
    }
    current = projectFromHeading(line);
    projects.push(current);
  }
  return projects.filter((p) => p.name !== null || p.highlights.length > 0);
}

// src/parse/location.ts
var COUNTRIES = {
  india: "IN",
  "united states": "US",
  usa: "US",
  us: "US",
  "united states of america": "US",
  "united kingdom": "GB",
  uk: "GB",
  england: "GB",
  scotland: "GB",
  canada: "CA",
  australia: "AU",
  germany: "DE",
  france: "FR",
  netherlands: "NL",
  singapore: "SG",
  ireland: "IE",
  spain: "ES",
  italy: "IT",
  sweden: "SE",
  switzerland: "CH",
  poland: "PL",
  japan: "JP",
  china: "CN",
  brazil: "BR",
  mexico: "MX",
  "new zealand": "NZ",
  "south africa": "ZA",
  uae: "AE",
  "united arab emirates": "AE"
};
var INDIAN_REGIONS = /* @__PURE__ */ new Set([
  "maharashtra",
  "karnataka",
  "tamil nadu",
  "telangana",
  "delhi",
  "gujarat",
  "rajasthan",
  "west bengal",
  "kerala",
  "punjab",
  "haryana",
  "uttar pradesh",
  "madhya pradesh",
  "bihar",
  "odisha",
  "assam",
  "jharkhand",
  "chhattisgarh",
  "goa",
  "andhra pradesh",
  "uttarakhand",
  "himachal pradesh",
  "jammu and kashmir",
  "chandigarh",
  "puducherry"
]);
var US_STATES = /* @__PURE__ */ new Set([
  "AL",
  "AK",
  "AZ",
  "AR",
  "CA",
  "CO",
  "CT",
  "DE",
  "FL",
  "GA",
  "HI",
  "ID",
  "IL",
  "IN",
  "IA",
  "KS",
  "KY",
  "LA",
  "ME",
  "MD",
  "MA",
  "MI",
  "MN",
  "MS",
  "MO",
  "MT",
  "NE",
  "NV",
  "NH",
  "NJ",
  "NM",
  "NY",
  "NC",
  "ND",
  "OH",
  "OK",
  "OR",
  "PA",
  "RI",
  "SC",
  "SD",
  "TN",
  "TX",
  "UT",
  "VT",
  "VA",
  "WA",
  "WV",
  "WI",
  "WY",
  "DC"
]);
var SEGMENT = /\s*(?:	|\||·|•|—|–)\s*/;
var PLACE_WORD = /^[\p{Lu}][\p{L}.'-]*$/u;
var REJECT = /\d|@|https?:|www\./i;
function isPlace(value) {
  const words = value.trim().split(/\s+/);
  if (words.length === 0 || words.length > 3) return false;
  return words.every((w) => PLACE_WORD.test(w));
}
function classify(pieces) {
  if (pieces.length < 2 || pieces.length > 3) return null;
  const last = pieces[pieces.length - 1];
  const country = COUNTRIES[last.toLowerCase()];
  if (country !== void 0) {
    const city = pieces[0];
    const region = pieces.length === 3 ? pieces[1] : null;
    if (!isPlace(city)) return null;
    if (region !== null && !isPlace(region)) return null;
    return { city, region, countryCode: country };
  }
  if (pieces.length === 2) {
    const city = pieces[0];
    if (!isPlace(city)) return null;
    if (US_STATES.has(last.toUpperCase()) && last.length === 2) {
      return { city, region: last.toUpperCase(), countryCode: "US" };
    }
    if (INDIAN_REGIONS.has(last.toLowerCase())) {
      return { city, region: last, countryCode: "IN" };
    }
  }
  return null;
}
var STREET_SUFFIX = /^(?:way|st|street|rd|road|ave|avenue|ln|lane|dr|drive|blvd|boulevard|ct|court|pl|place|marg|nagar|colony|sector|block|floor|apt|suite)\.?$/i;
var ADDRESS = /([\p{Lu}][\p{L}.'-]*(?:\s+[\p{Lu}][\p{L}.'-]*)?),\s*([\p{Lu}]{2})\s+\d{4,6}\b/u;
function findAddressLocation(lines) {
  for (const line of lines) {
    const match = line.match(ADDRESS);
    if (match === null) continue;
    const words = match[1].split(/\s+/);
    const city = words.length === 2 && STREET_SUFFIX.test(words[0]) ? words[1] : match[1];
    const region = match[2].toUpperCase();
    if (!US_STATES.has(region)) continue;
    return { city, region, countryCode: "US" };
  }
  return null;
}
function findLocation(lines) {
  for (const line of lines) {
    for (const segment of line.split(SEGMENT)) {
      const candidate = segment.trim().replace(/[.,;]+$/, "");
      if (candidate.length === 0 || candidate.length > 60) continue;
      if (REJECT.test(candidate)) continue;
      const pieces = candidate.split(/\s*,\s*/).map((p) => p.trim()).filter((p) => p.length > 0);
      const parsed = classify(pieces);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

// src/parse/sections.ts
var VOCABULARY = [
  { kind: "summary", patterns: /^(?:(?:professional|career|personal|executive|profile|candidate|resume|cv)\s+)?(?:summary|profile|objective|about(?:\s+me)?|overview|personal\s+statement|summary\s+of\s+qualifications|qualifications\s+summary)$/ },
  { kind: "work", patterns: /^(?:work|professional|employment|industry|industrial|relevant)?\s*(?:experience|history|employment)$|^(?:internships?|work)$|^career\s+history$/ },
  { kind: "education", patterns: /^(?:education(?:al)?|academics?|academic\s+background|qualifications?|educational\s+qualifications?|academic\s+qualifications?)$/ },
  { kind: "skills", patterns: /^(?:technical\s+|core\s+|key\s+|professional\s+)?(?:skills|competenc(?:y|ies)|technologies|tech\s+stack|expertise|proficienc(?:y|ies))$/ },
  { kind: "projects", patterns: /^(?:personal\s+|academic\s+|key\s+|selected\s+|side\s+)?projects?$/ },
  { kind: "certificates", patterns: /^(?:certifications?|certificates?|licenses?(?:\s*&?\s*certifications?)?|courses(?:\s*&?\s*certifications?)?|trainings?)$/ },
  { kind: "languages", patterns: /^languages?(?:\s+known)?$/ },
  { kind: "awards", patterns: /^(?:awards?|achievements?|honou?rs?|accomplishments?)(?:\s*&?\s*(?:awards?|achievements?|honou?rs?))?$/ },
  { kind: "interests", patterns: /^(?:interests?|hobbies|activities|extracurriculars?|extra[\s-]?curricular(?:\s+activities)?)$/ },
  { kind: "publications", patterns: /^(?:publications?|papers?|research)$/ },
  { kind: "volunteer", patterns: /^(?:volunteer(?:ing)?(?:\s+experience)?|community(?:\s+(?:service|involvement))?)$/ }
];
var MAX_HEADING_LENGTH = 60;
function headingKind(line) {
  const trimmed = line.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_HEADING_LENGTH) return null;
  if (/^[•‣▪●◦⁃∙*]/.test(trimmed)) return null;
  const cleaned = trimmed.replace(/[:：]\s*$/, "").replace(/^[^\p{L}]+/u, "").replace(/[^\p{L}\s&-]+$/u, "").replace(/\s+/g, " ").trim().toLowerCase();
  if (cleaned.length === 0) return null;
  for (const entry of VOCABULARY) {
    if (entry.patterns.test(cleaned)) return entry.kind;
  }
  return null;
}
function splitSections(lines) {
  const header = [];
  const sections = /* @__PURE__ */ new Map();
  let current = null;
  for (const line of lines) {
    const kind = headingKind(line);
    if (kind !== null) {
      current = kind;
      if (!sections.has(kind)) sections.set(kind, []);
      continue;
    }
    if (current === null) header.push(line);
    else sections.get(current).push(line);
  }
  return { header, sections };
}

// src/parse/index.ts
var NAME_REJECT = /[@\d]|https?:|www\.|\bcurriculum\b|\bresume\b|\bcv\b/i;
function findName(header) {
  for (const line of header) {
    if (line.length > 60 || NAME_REJECT.test(line)) continue;
    const words = line.split(/\s+/).filter((w) => w.length > 0);
    if (words.length < 2 || words.length > 5) continue;
    if (!words.every((w) => /^[\p{L}][\p{L}'.-]*$/u.test(w))) continue;
    return line;
  }
  return null;
}
function findLabel(header, name) {
  const index = name === null ? -1 : header.indexOf(name);
  for (let i = index + 1; i < header.length; i++) {
    const line = header[i];
    if (line.length > 80 || NAME_REJECT.test(line)) continue;
    if (line.split(/\s+/).length > 6 || /[.!?;]/.test(line)) continue;
    return line;
  }
  return null;
}
function findPreambleSummary(header, name, label) {
  if (header.length > 10) return null;
  const candidates = header.filter((line) => {
    if (line === name || line === label) return false;
    if (/@|https?:|www\.|\b(?:linkedin|github)\.com\b/i.test(line)) return false;
    if (/(?:\+?\d[\d ().-]{6,}\d)/.test(line)) return false;
    return line.split(/\s+/).length >= 6 && line.length >= 35;
  });
  if (candidates.length === 0) return null;
  const summary = candidates.join(" ").trim();
  if (summary.split(/\s+/).length < 8) return null;
  return summary.slice(0, 800);
}
function parseCertificates(lines) {
  return lines.map((line) => stripBullet(line).trim()).filter((line) => line.length > 0).map((line) => ({ name: line, issuer: null, date: null, url: null }));
}
var MONTH_NAMES2 = [
  "january",
  "jan",
  "february",
  "feb",
  "march",
  "mar",
  "april",
  "apr",
  "may",
  "june",
  "jun",
  "july",
  "jul",
  "august",
  "aug",
  "september",
  "sept",
  "sep",
  "october",
  "oct",
  "november",
  "nov",
  "december",
  "dec"
].join("|");
var MONTH_YEAR = new RegExp(String.raw`\b(?:${MONTH_NAMES2})\.?\s*'?\d{4}\b`, "i");
function findAwardDate(line) {
  const monthYear = line.match(MONTH_YEAR);
  if (monthYear !== null) {
    const normalised = normaliseDate(monthYear[0]);
    if (normalised !== null) return normalised;
  }
  const year = line.match(/\b(19\d{2}|20\d{2})\b/);
  return year?.[1] ?? null;
}
function parseAwards(lines) {
  const out = [];
  for (const raw of lines) {
    const line = stripBullet(raw).trim();
    if (line.length === 0) continue;
    const pieces = line.split("|").map((piece) => piece.trim()).filter((piece) => piece.length > 0);
    const title = pieces[0] ?? line;
    out.push({
      title,
      awarder: pieces[1] ?? null,
      date: findAwardDate(line),
      summary: pieces.length > 2 ? pieces.slice(2).join(" | ") : null
    });
  }
  return out;
}
function parseLanguages(lines) {
  const out = [];
  for (const raw of lines) {
    const line = stripBullet(raw).trim();
    if (line.length === 0) continue;
    for (const chunk of line.split(/[,;|·•]/)) {
      const piece = chunk.trim();
      if (piece.length === 0) continue;
      const withFluency = piece.match(/^(.+?)\s*[({[]\s*([^)}\]]+)\s*[)}\]]$/);
      if (withFluency !== null) {
        out.push({ language: withFluency[1].trim(), fluency: withFluency[2].trim() });
        continue;
      }
      const dashed = piece.match(/^(.+?)\s+[-–—:]\s+(.+)$/);
      if (dashed !== null) {
        out.push({ language: dashed[1].trim(), fluency: dashed[2].trim() });
        continue;
      }
      out.push({ language: piece, fluency: null });
    }
  }
  return out;
}
function coverageOf(resume) {
  const present = {
    "basics.name": resume.basics.name !== null,
    "basics.email": resume.basics.email !== null,
    "basics.phone": resume.basics.phone !== null,
    "basics.location.city": resume.basics.location.city !== null,
    "basics.profiles": resume.basics.profiles.length > 0,
    work: resume.work.length > 0,
    education: resume.education.length > 0,
    skills: resume.skills.length > 0
  };
  const found = [];
  const missing = [];
  for (const path of FIELD_PATHS) {
    if (present[path] === true) found.push(path);
    else missing.push(path);
  }
  return { found, missing };
}
function assemble(text) {
  const resume = emptyResume();
  const lines = toLines(text);
  const { header, sections } = splitSections(lines);
  resume.basics.email = findEmail(text);
  resume.basics.phone = findPhone(text);
  const { profiles, site } = findProfiles(text);
  resume.basics.profiles = profiles;
  resume.basics.url = site;
  resume.basics.name = findName(header);
  resume.basics.label = findLabel(header, resume.basics.name);
  const location = findLocation(header) ?? findAddressLocation(header);
  if (location !== null) {
    resume.basics.location.city = location.city;
    resume.basics.location.region = location.region;
    resume.basics.location.countryCode = location.countryCode;
  }
  const summary = sections.get("summary");
  if (summary !== void 0 && summary.length > 0) {
    resume.basics.summary = summary.map((l) => isBullet(l) ? stripBullet(l) : l).join(" ");
  } else {
    resume.basics.summary = findPreambleSummary(header, resume.basics.name, resume.basics.label);
  }
  resume.work = parseWork(sections.get("work") ?? []);
  resume.education = parseEducation(sections.get("education") ?? []);
  resume.skills = parseSkills(sections.get("skills") ?? []);
  resume.projects = parseProjects(sections.get("projects") ?? []);
  resume.certificates = parseCertificates(sections.get("certificates") ?? []);
  resume.awards = parseAwards(sections.get("awards") ?? []);
  resume.languages = parseLanguages(sections.get("languages") ?? []);
  return resume;
}

// src/parse/document.ts
function detectKind(bytes) {
  if (bytes.length >= 4 && bytes[0] === 37 && bytes[1] === 80 && bytes[2] === 68 && bytes[3] === 70) {
    return "pdf";
  }
  if (bytes.length >= 4 && bytes[0] === 80 && bytes[1] === 75 && (bytes[2] === 3 || bytes[2] === 5)) {
    return "docx";
  }
  return "text";
}
async function parseDocument(bytes) {
  const started = performance.now();
  const kind = detectKind(bytes);
  let text;
  let pages;
  let sourceCharacters;
  if (kind === "pdf") {
    const out = await extractPdf(bytes);
    text = out.text;
    pages = out.pages;
    sourceCharacters = out.sourceCharacters ?? text.length;
  } else if (kind === "docx") {
    const out = await extractDocx(bytes);
    text = out.text;
    pages = out.pages;
    sourceCharacters = text.length;
  } else {
    text = new TextDecoder().decode(bytes);
    pages = 1;
    sourceCharacters = text.length;
  }
  return finish(text, kind, pages, started, sourceCharacters);
}
function finish(text, source, pages, started, sourceCharacters) {
  const resume = assemble(text);
  return {
    ...resume,
    meta: {
      source,
      pages,
      characters: sourceCharacters,
      usedFallback: false,
      durationMs: Number((performance.now() - started).toFixed(2)),
      coverage: coverageOf(resume)
    }
  };
}

// src/cli.ts
var MAX_BYTES = 10 * 1024 * 1024;
async function main() {
  const path = process.argv[2];
  if (path === void 0 || path.trim().length === 0 || process.argv.length > 3) {
    throw new Error("usage: sift-resume-parser <path-to-pdf-or-docx>");
  }
  const info = await stat(path);
  if (!info.isFile()) throw new Error("input is not a file");
  if (info.size === 0) throw new Error("input file is empty");
  if (info.size > MAX_BYTES) throw new Error("input file exceeds 10 MiB");
  const bytes = new Uint8Array(await readFile(path));
  if (bytes.length === 0) throw new Error("input file is empty");
  if (bytes.length > MAX_BYTES) throw new Error("input file exceeds 10 MiB");
  const resume = await parseDocument(bytes);
  process.stdout.write(JSON.stringify(resume, null, 2));
}
main().catch((error) => {
  const message = error instanceof Error ? error.message : "could not read the document";
  process.stderr.write(`sift-resume-parser: ${message}
`);
  process.exitCode = 1;
});
