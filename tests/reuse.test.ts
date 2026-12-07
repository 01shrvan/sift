import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { extractPdf } from "../src/extract/pdf.js";

const FIXTURE = "eval/corpus/sample2.pdf";

function linkedProjectPdf(url: string): Uint8Array {
  const stream = `BT /F1 12 Tf 72 700 Td (PROJECTS) Tj 0 -20 Td (Sift | TypeScript View Project) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R /Annots [6 0 R] >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    `<< /Type /Annot /Subtype /Link /Rect [72 675 500 695] /Border [0 0 0] /A << /S /URI /URI (${url}) >> >>`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i - 1]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return new TextEncoder().encode(pdf);
}

describe("extractPdf project links", () => {
  it("reads URLs from PDF link annotations on View Project links", async () => {
    const output = await extractPdf(linkedProjectPdf("https://example.com/sift"));
    expect(output.text).toContain("View Project https://example.com/sift");
    expect(output.sourceCharacters).toBe(output.text.length - " https://example.com/sift".length);
  });
});

describe.skipIf(!existsSync(FIXTURE))("extractPdf buffer safety", () => {
  it("does not detach the caller's buffer", async () => {
    const bytes = new Uint8Array(await readFile(FIXTURE));
    await extractPdf(bytes);
    expect(bytes.byteLength).toBeGreaterThan(0);
  });

  it("returns the same text when the same buffer is parsed twice", async () => {
    const bytes = new Uint8Array(await readFile(FIXTURE));
    const first = await extractPdf(bytes);
    const second = await extractPdf(bytes);
    expect(first.text.length).toBeGreaterThan(0);
    expect(second.text).toBe(first.text);
  });
});
