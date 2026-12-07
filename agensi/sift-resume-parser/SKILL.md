---
name: sift-resume-parser
description: Parse text-based PDF and DOCX resumes, or already-extracted resume text, through Sift's HTTP API into JSON Resume. Extracts existing summary text without generating one; scanned image-only PDFs and legacy DOC files are unsupported.
---

# Sift Resume Parser

Use Sift's hosted HTTP API to extract resume data from a user-provided PDF or DOCX file. The parser uses deterministic extraction and does not call an LLM.

## Parse a resume

1. Check that the input is a PDF or DOCX and is no larger than 10 MiB. Legacy `.doc` files are not supported.
2. Tell the user that the file will be sent to Sift's hosted parser at `sift.astra.deno.net`. The project does not document a server-side retention policy, so do not promise that files are stored or deleted. If the user has said not to send the file to an external service, do not upload it.
3. Send the document to `https://sift.astra.deno.net/v1/parse`, using an available HTTP client. It accepts either a multipart upload with the field name `file` or raw PDF/DOCX bytes with the matching document content type. For example:

   ```sh
   curl --fail-with-body -sS \
     -F "file=@/path/to/resume.pdf" \
     https://sift.astra.deno.net/v1/parse
   ```

   Replace the example path with the actual user-provided file path. Each file request is limited to 10 MiB. Do not add credentials; the project defines no authentication scheme.
4. For text already extracted by the caller, send a JSON object with a non-empty `text` string to `https://sift.astra.deno.net/v1/parse/text`. Prefer uploading the original supported file when available. Do not send JSON text to `/v1/parse`; it returns an unsupported-media-type error. Text requests are also limited to 10 MiB.
5. Check the HTTP status. On success, preserve the returned JSON Resume structure and its `meta` block. Do not infer values for null or absent fields. Explain any paths in `meta.coverage.missing` when summarizing the result.
6. Sift extracts summary text already present in a recognized summary section. If there is no such section, it may extract a qualifying profile or preamble from the header. It never writes or generates a summary. If `basics.summary` is null, say no summary text was extracted; do not invent one.
7. Return the full JSON when requested. Otherwise, summarize only what the response contains and mention the coverage gaps. Do not rank candidates or make hiring recommendations from the extracted fields.

## Response and limits

The response contains `basics`, `work`, `education`, `skills`, `projects`, `certificates`, `awards`, `languages`, and `meta`. The metadata reports source type, page count, extracted character count, parser duration, and `coverage.found` / `coverage.missing`.

`basics.summary` contains recognized summary-section text, or a qualifying profile/preamble from the header when no summary section is present. It is limited to 800 characters. Sift does not generate or rewrite this text; a null value means no summary text was extracted.

Coverage tracks only these paths: `basics.name`, `basics.email`, `basics.phone`, `basics.location.city`, `basics.profiles`, `work`, `education`, and `skills`. It does not measure completeness of every output field.

PDF extraction reads the document's text layer. Scanned image-only PDFs are unsupported because the service does not perform OCR. DOCX files are supported; legacy DOC files are not. The deterministic parser can omit or misclassify information, so treat the result as extracted data rather than a verified account of the candidate's history. File and text requests are limited to 10 MiB. The supplied resume is sent to Sift's hosted service; the repository does not document a server-side retention policy.
