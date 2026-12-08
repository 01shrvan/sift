import { readFile, stat } from "node:fs/promises";
import { parseDocument } from "./parse/document.js";

const MAX_BYTES = 10 * 1024 * 1024;

async function main(): Promise<void> {
  const path = process.argv[2];
  if (path === undefined || path.trim().length === 0 || process.argv.length > 3) {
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

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "could not read the document";
  process.stderr.write(`sift-resume-parser: ${message}\n`);
  process.exitCode = 1;
});
