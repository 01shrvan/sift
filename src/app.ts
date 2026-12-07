import { Hono } from "hono";
import { parseDocument, parseText } from "./parse/document.js";

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_MULTIPART_OVERHEAD = 64 * 1024;
const RAW_DOCUMENT_TYPES = new Set([
  "application/octet-stream",
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/zip",
]);

async function readLimitedBytes(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  const contentLength = request.headers.get("content-length");
  if (
    contentLength !== null &&
    Number.isFinite(Number(contentLength)) &&
    Number(contentLength) > maxBytes
  ) {
    return null;
  }

  const reader = request.body?.getReader();
  if (reader === undefined) return new Uint8Array();

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export const app = new Hono();

const INDEX_HTML = `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>sift</title>
<style>
  :root { color-scheme: dark }
  body { margin:0; padding:3rem 1.5rem; background:#0b0b0c; color:#e6e6e6;
         font:15px/1.65 ui-monospace,SFMono-Regular,Menlo,monospace }
  main { max-width:46rem; margin:0 auto }
  h1 { font-size:1.6rem; margin:0 0 .4rem; letter-spacing:-.02em }
  p { color:#a0a0a5; margin:0 0 2rem }
  code, pre { background:#161618; border:1px solid #26262a; border-radius:4px }
  code { padding:.12rem .35rem }
  pre { padding:1rem; overflow-x:auto; margin:.5rem 0 1.5rem }
  .row { display:flex; gap:.75rem; align-items:baseline; margin:.35rem 0 }
  .m { color:#7fd1a3; min-width:3.2rem }
  a { color:#7fb4d1 }
</style>
<main>
  <h1>sift</h1>
  <p>Resume and CV parsing. Upload a PDF or Word file, get JSON Resume back.</p>
  <div class="row"><span class="m">GET</span><code>/v1/health</code></div>
  <div class="row"><span class="m">POST</span><code>/v1/parse</code></div>
  <div class="row"><span class="m">POST</span><code>/v1/parse/text</code></div>
  <pre>curl -X POST __BASE__/v1/parse \
  -F "file=@resume.pdf"</pre>
  <p><code>/v1/parse</code> accepts a multipart <code>file</code> upload or raw document bytes.
  For text you already extracted, use <code>/v1/parse/text</code> with JSON
  <code>{"text":"..."}</code>. Each request is limited to 10MB.</p>
  <pre>curl -X POST __BASE__/v1/parse/text \
  -H "Content-Type: application/json" \
  -d '{"text":"Jane Doe\\nSoftware engineer with five years of experience..."}'</pre>
  <p>Sift extracts a summary when the resume contains one; it does not generate one.
  If no summary is found, <code>basics.summary</code> is <code>null</code>. Every response
  includes <code>coverage</code> so missing fields are visible.</p>
  <p><a href="https://github.com/01shrvan/sift">github.com/01shrvan/sift</a></p>
</main>`;

app.get("/", (c) => {
  const base = new URL(c.req.url).origin;
  if ((c.req.header("accept") ?? "").includes("text/html")) {
    return c.html(INDEX_HTML.replaceAll("__BASE__", base));
  }
  return c.json({
    name: "sift",
    description: "Resume and CV parsing. PDF or DOCX in, JSON Resume out.",
    endpoints: {
      health: { method: "GET", path: "/v1/health" },
      parse: {
        file: { method: "POST", path: "/v1/parse" },
        text: { method: "POST", path: "/v1/parse/text" },
      },
    },
    source: "https://github.com/01shrvan/sift",
  });
});

app.get("/v1/health", (c) => c.json({ status: "ok" }));
app.get("/ping", (c) => c.json({ status: "ok" }));

app.post("/v1/parse", async (c) => {
  const started = performance.now();
  const contentType = (c.req.header("content-type") ?? "").toLowerCase();
  const mediaType = contentType.split(";")[0]?.trim() ?? "";

  if (mediaType === "application/json") {
    return c.json({
      error: "JSON text input uses POST /v1/parse/text. This endpoint accepts a file upload or raw document bytes.",
    }, 415);
  }
  if (mediaType !== "multipart/form-data" && mediaType !== "" && !RAW_DOCUMENT_TYPES.has(mediaType)) {
    return c.json({
      error: "unsupported content type; upload a document or send raw document bytes, or use /v1/parse/text for extracted text",
    }, 415);
  }

  try {
    let resume;
    if (mediaType === "multipart/form-data") {
      const bytes = await readLimitedBytes(c.req.raw, MAX_BYTES + MAX_MULTIPART_OVERHEAD);
      if (bytes === null) return c.json({ error: "request exceeds the 10MB file limit" }, 413);
      const headers = new Headers(c.req.raw.headers);
      headers.delete("content-length");
      headers.delete("content-encoding");
      const request = new Request(c.req.raw.url, { method: "POST", headers, body: bytes });
      let body: FormData;
      try {
        body = await request.formData();
      } catch {
        return c.json({ error: "invalid multipart form body" }, 400);
      }
      const file = body.get("file");
      if (!(file instanceof File)) {
        return c.json({ error: "expected a file field named 'file'" }, 400);
      }
      const fileBytes = new Uint8Array(await file.arrayBuffer());
      if (fileBytes.length === 0)
        return c.json({ error: "the uploaded file is empty" }, 400);
      if (fileBytes.length > MAX_BYTES)
        return c.json({ error: "file exceeds 10MB" }, 413);
      resume = await parseDocument(fileBytes);
    } else {
      const bytes = await readLimitedBytes(c.req.raw, MAX_BYTES);
      if (bytes === null) return c.json({ error: "file exceeds 10MB" }, 413);
      if (bytes.length === 0)
        return c.json({ error: "empty request body" }, 400);
      resume = await parseDocument(bytes);
    }

    c.header(
      "x-response-time",
      `${(performance.now() - started).toFixed(2)}ms`,
    );
    c.header("x-parse-time", `${resume.meta.durationMs}ms`);
    return c.json(resume);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "could not read the document";
    return c.json({ error: message }, 422);
  }
});

app.post("/v1/parse/text", async (c) => {
  const started = performance.now();
  const contentType = (c.req.header("content-type") ?? "").toLowerCase();
  if (!contentType.includes("application/json")) {
    return c.json({ error: "expected Content-Type: application/json" }, 415);
  }

  let raw: string;
  try {
    const bytes = await readLimitedBytes(c.req.raw, MAX_BYTES);
    if (bytes === null) return c.json({ error: "request exceeds 10MB" }, 413);
    raw = new TextDecoder().decode(bytes);
  } catch {
    return c.json({ error: "could not read the JSON request body" }, 400);
  }
  if (new TextEncoder().encode(raw).byteLength > MAX_BYTES) {
    return c.json({ error: "request exceeds 10MB" }, 413);
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return c.json({ error: "invalid JSON request body" }, 400);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return c.json({ error: "expected a JSON object with a non-empty 'text' field" }, 400);
  }

  const text = (body as { text?: unknown }).text;
  if (typeof text !== "string" || text.trim().length === 0) {
    return c.json({ error: "expected a non-empty 'text' field" }, 400);
  }
  if (new TextEncoder().encode(text).byteLength > MAX_BYTES) {
    return c.json({ error: "text exceeds 10MB" }, 413);
  }

  const resume = parseText(text);
  c.header("x-response-time", `${(performance.now() - started).toFixed(2)}ms`);
  c.header("x-parse-time", `${resume.meta.durationMs}ms`);
  return c.json(resume);
});

export const handler = {
  fetch(request: Request): Response | Promise<Response> {
    const url = new URL(request.url);
    if (!/\/{2,}/.test(url.pathname)) return app.fetch(request);
    url.pathname = url.pathname.replace(/\/{2,}/g, "/");
    return app.fetch(new Request(url.toString(), request));
  },
};

export default handler;
