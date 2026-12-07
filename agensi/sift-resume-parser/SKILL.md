---
name: sift-resume-parser
description: Parse text-based PDF and DOCX resumes through Sift's HTTP API into JSON Resume, including field coverage. Use when someone asks to extract structured resume data; scanned image-only PDFs and legacy DOC files are unsupported.
---

# Sift Resume Parser

Use Sift's hosted HTTP API to extract resume data from a user-provided PDF or DOCX file. The parser uses deterministic extraction and does not call an LLM.

## Parse a resume

1. Check that the input is a PDF or DOCX and is no larger than 10 MiB. Legacy `.doc` files are not supported.
2. Tell the user that the file will be sent to Sift's hosted parser at `sift.astra.deno.net`. The project does not document a server-side retention policy, so do not promise that files are stored or deleted. If the user has said not to send the file to an external service, do not upload it.
3. Send the file as multipart form data with the field name `file` to `https://sift.astra.deno.net/v1/parse`, using an available HTTP client. For example:

   ```sh
   curl --fail-with-body -sS \
     -F "file=@/path/to/resume.pdf" \
     https://sift.astra.deno.net/v1/parse
   ```

   Replace the example path with the actual user-provided file path. Do not add credentials; the project defines no authentication scheme.
4. For text already extracted by the caller, send JSON with a non-empty `text` string to `https://sift.astra.deno.net/v1/parse/text`. Prefer uploading the original supported file when available. Do not send JSON text to `/v1/parse`.
5. Check the HTTP status. On success, preserve the returned JSON Resume structure and its `meta` block. Do not infer values for null or absent fields. Explain any paths in `meta.coverage.missing` when summarizing the result.
6. Sift extracts summary text already present in the resume; it does not write or generate a summary. If `basics.summary` is null, say no summary section was found instead of inventing one.
7. Return the full JSON when requested. Otherwise, summarize only what the response contains and mention the coverage gaps. Do not rank candidates or make hiring recommendations from the extracted fields.

## Response and limits

The response contains `basics`, `work`, `education`, `skills`, `projects`, `certificates`, `languages`, and `meta`. The metadata reports source type, page count, extracted character count, parser duration, and `coverage.found` / `coverage.missing`.

Coverage tracks only these paths: `basics.name`, `basics.email`, `basics.phone`, `basics.location.city`, `basics.profiles`, `work`, `education`, and `skills`. It does not measure completeness of every output field.

PDF extraction reads the document's text layer. Scanned image-only PDFs are unsupported because the service does not perform OCR. DOCX files are supported; legacy DOC files are not. The deterministic parser can omit or misclassify information, so treat the result as extracted data rather than a verified account of the candidate's history. Both file and text requests are limited to 10 MiB.
