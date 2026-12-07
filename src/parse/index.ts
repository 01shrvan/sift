import { emptyResume, FIELD_PATHS, type Award, type Certificate, type Language, type Resume } from "../schema.js";
import { findEmail, findPhone, findProfiles } from "./contact.js";
import { normaliseDate } from "./dates.js";
import { parseEducation, parseProjects, parseSkills, parseWork } from "./entries.js";
import { findAddressLocation, findLocation } from "./location.js";
import { splitSections } from "./sections.js";
import { isBullet, stripBullet, toLines } from "./text.js";

const NAME_REJECT = /[@\d]|https?:|www\.|\bcurriculum\b|\bresume\b|\bcv\b/i;

export function findName(header: string[]): string | null {
  for (const line of header) {
    if (line.length > 60 || NAME_REJECT.test(line)) continue;
    const words = line.split(/\s+/).filter((w) => w.length > 0);
    if (words.length < 2 || words.length > 5) continue;
    if (!words.every((w) => /^[\p{L}][\p{L}'.-]*$/u.test(w))) continue;
    return line;
  }
  return null;
}

function findLabel(header: string[], name: string | null): string | null {
  const index = name === null ? -1 : header.indexOf(name);
  for (let i = index + 1; i < header.length; i++) {
    const line = header[i]!;
    if (line.length > 80 || NAME_REJECT.test(line)) continue;
    if (line.split(/\s+/).length > 6 || /[.!?;]/.test(line)) continue;
    return line;
  }
  return null;
}

function findPreambleSummary(header: string[], name: string | null, label: string | null): string | null {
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

function parseCertificates(lines: string[]): Certificate[] {
  return lines
    .map((line) => stripBullet(line).trim())
    .filter((line) => line.length > 0)
    .map((line) => ({ name: line, issuer: null, date: null, url: null }));
}

const MONTH_NAMES = [
  "january", "jan", "february", "feb", "march", "mar", "april", "apr", "may", "june", "jun",
  "july", "jul", "august", "aug", "september", "sept", "sep", "october", "oct", "november",
  "nov", "december", "dec",
].join("|");
const MONTH_YEAR = new RegExp(String.raw`\b(?:${MONTH_NAMES})\.?\s*'?\d{4}\b`, "i");

function findAwardDate(line: string): string | null {
  const monthYear = line.match(MONTH_YEAR);
  if (monthYear !== null) {
    const normalised = normaliseDate(monthYear[0]);
    if (normalised !== null) return normalised;
  }
  const year = line.match(/\b(19\d{2}|20\d{2})\b/);
  return year?.[1] ?? null;
}

function parseAwards(lines: string[]): Award[] {
  const out: Award[] = [];
  for (const raw of lines) {
    const line = stripBullet(raw).trim();
    if (line.length === 0) continue;
    const pieces = line.split("|").map((piece) => piece.trim()).filter((piece) => piece.length > 0);
    const title = pieces[0] ?? line;
    out.push({
      title,
      awarder: pieces[1] ?? null,
      date: findAwardDate(line),
      summary: pieces.length > 2 ? pieces.slice(2).join(" | ") : null,
    });
  }
  return out;
}

function parseLanguages(lines: string[]): Language[] {
  const out: Language[] = [];
  for (const raw of lines) {
    const line = stripBullet(raw).trim();
    if (line.length === 0) continue;
    for (const chunk of line.split(/[,;|·•]/)) {
      const piece = chunk.trim();
      if (piece.length === 0) continue;
      const withFluency = piece.match(/^(.+?)\s*[({[]\s*([^)}\]]+)\s*[)}\]]$/);
      if (withFluency !== null) {
        out.push({ language: withFluency[1]!.trim(), fluency: withFluency[2]!.trim() });
        continue;
      }
      const dashed = piece.match(/^(.+?)\s+[-–—:]\s+(.+)$/);
      if (dashed !== null) {
        out.push({ language: dashed[1]!.trim(), fluency: dashed[2]!.trim() });
        continue;
      }
      out.push({ language: piece, fluency: null });
    }
  }
  return out;
}

function coverageOf(resume: Omit<Resume, "meta">): { found: string[]; missing: string[] } {
  const present: Record<string, boolean> = {
    "basics.name": resume.basics.name !== null,
    "basics.email": resume.basics.email !== null,
    "basics.phone": resume.basics.phone !== null,
    "basics.location.city": resume.basics.location.city !== null,
    "basics.profiles": resume.basics.profiles.length > 0,
    work: resume.work.length > 0,
    education: resume.education.length > 0,
    skills: resume.skills.length > 0,
  };
  const found: string[] = [];
  const missing: string[] = [];
  for (const path of FIELD_PATHS) {
    if (present[path] === true) found.push(path);
    else missing.push(path);
  }
  return { found, missing };
}

export function assemble(text: string): Omit<Resume, "meta"> {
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
  if (summary !== undefined && summary.length > 0) {
    resume.basics.summary = summary.map((l) => (isBullet(l) ? stripBullet(l) : l)).join(" ");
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

export { coverageOf };
