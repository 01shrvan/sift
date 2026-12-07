import { getDocumentProxy } from "unpdf";
import { reconstruct, type Item } from "./layout.js";

export type Extracted = {
  text: string;
  pages: number;
  sourceCharacters?: number;
};

type TextItem = {
  str?: unknown;
  transform?: unknown;
  width?: unknown;
};

type PdfAnnotation = {
  subtype?: unknown;
  rect?: unknown;
  url?: unknown;
  unsafeUrl?: unknown;
};

function httpUrl(raw: unknown): string | null {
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

function annotationUrl(annotation: PdfAnnotation): string | null {
  return httpUrl(annotation.url) ?? httpUrl(annotation.unsafeUrl);
}

function annotationRect(annotation: PdfAnnotation): [number, number, number, number] | null {
  if (!Array.isArray(annotation.rect) || annotation.rect.length < 4) return null;
  const rect = annotation.rect.slice(0, 4).map((value) => Number(value));
  if (!rect.every((value) => Number.isFinite(value))) return null;
  return [rect[0]!, rect[1]!, rect[2]!, rect[3]!];
}

function itemOnAnnotation(item: Item, annotation: PdfAnnotation): boolean {
  const rect = annotationRect(annotation);
  if (rect === null) return false;
  const [x0, y0, x1, y1] = rect;
  const vertical = item.y >= y0 - 2 && item.y <= y1 + 2;
  const horizontal = item.x <= x1 + 2 && item.x + item.width >= x0 - 2;
  return vertical && horizontal;
}

function projectLinkUrl(item: Item, annotations: PdfAnnotation[]): string | null {
  const links = annotations
    .filter((annotation) => annotation.subtype === "Link" && annotationUrl(annotation) !== null)
    .filter((annotation) => itemOnAnnotation(item, annotation))
    .sort((a, b) => (annotationRect(b)?.[0] ?? 0) - (annotationRect(a)?.[0] ?? 0));
  for (const annotation of links) {
    const url = annotationUrl(annotation);
    if (url !== null) return url;
  }
  return null;
}

function injectProjectLinks(items: Item[], annotations: PdfAnnotation[]): Item[] {
  if (annotations.length === 0) return items;
  return items.map((item) => {
    if (!/\bview\s+project\b/i.test(item.str)) return item;
    const url = projectLinkUrl(item, annotations);
    if (url === null) return item;
    return { ...item, str: item.str.replace(/\bview\s+project\b/i, (match) => `${match} ${url}`) };
  });
}

function toItem(raw: TextItem): Item | null {
  if (typeof raw.str !== "string") return null;
  const t = raw.transform;
  if (!Array.isArray(t) || t.length < 6) return null;
  const x = t[4];
  const y = t[5];
  if (typeof x !== "number" || typeof y !== "number") return null;
  const width = typeof raw.width === "number" ? raw.width : raw.str.length * 5;
  return { str: raw.str, x, y, width };
}

export async function extractPdf(bytes: Uint8Array): Promise<Extracted> {
  const pdf = await getDocumentProxy(bytes.slice());
  const pages: string[] = [];
  const sourcePages: string[] = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    const content = await page.getTextContent();
    const annotations = (await page.getAnnotations({ intent: "display" }).catch(() => [])) as PdfAnnotation[];
    const items: Item[] = [];
    for (const raw of content.items as TextItem[]) {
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
    sourceCharacters: sourcePages.join("\n\n").trim().length,
  };
}
