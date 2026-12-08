---
name: sift-resume-parser
description: Parse a local text-based PDF or DOCX resume into JSON Resume on the buyer's machine. Extracts existing details and summary text without inventing values; scanned image-only PDFs and legacy DOC files are unsupported.
---

# Sift Resume Parser

Run Sift's deterministic local parser. No resume is uploaded to Sift, Agensi tools, or any other external service. No LLM, API key, account, or creator-operated server is used.

**Requires:** Node.js 22+, `npm`, local read access to a user-provided PDF or DOCX, and permission to install the open-source `unpdf` and `zod` packages listed in `package.json`. Scanned image-only PDFs, legacy `.doc`, and image/audio resumes are unsupported. The input must be no larger than 10 MiB.

## Parse a resume

1. Confirm the user wants this local file read. Check that it is a PDF or DOCX, is not empty, and is no larger than 10 MiB. Use only a file supplied or approved by the user; never scan a directory or collect other resumes.
2. Create a temporary working directory. Load `scripts/sift-resume-parser.mjs`, `package.json`, this skill, and no other resume files. Save `scripts/sift-resume-parser.mjs` unchanged as `sift-resume-parser.mjs`; save `package.json` unchanged in the temporary directory.
3. Check `node --version`. From the temporary directory, run `npm install --ignore-scripts --omit=optional`. This installs declared dependencies; it does not send the resume anywhere. Skip this step if `unpdf` and `zod` are already installed.
4. Run `node sift-resume-parser.mjs <absolute-path-to-user-resume>`. Capture stdout as JSON; stderr and nonzero exit status mean parsing failed. Do not paste the resume into another network service.
5. On success, preserve the returned JSON Resume structure and `meta` block. Do not infer values for null or absent fields. Summaries are extracted from recognized summary sections or qualifying profile/preamble text; Sift does not write or generate a summary. If `basics.summary` is null, say no summary text was extracted rather than inventing one.
6. Return full JSON when requested. Otherwise, summarize only returned content, explain `meta.coverage.missing`, and mention extraction gaps. Do not rank candidates, make hiring recommendations, verify candidate history, or infer protected characteristics.
7. Remove the temporary script, package files, dependency directory, output copies, and logs. Never log or retain resume contents. Temporary output for delivery is fine only if the user requests it.

## Output

Output contains `basics`, `work`, `education`, `skills`, `projects`, `certificates`, `awards`, `languages`, and `meta`. `projects[].url` contains links read from PDF project links when present. `awards[]` contains title, awarder, date, and summary only when present.

`meta` reports source type, page count, extracted character count, parser duration, `usedFallback`, and `coverage.found` / `coverage.missing`. Coverage tracks only `basics.name`, `basics.email`, `basics.phone`, `basics.location.city`, `basics.profiles`, `work`, `education`, and `skills`; it does not measure completeness of every output field.

PDF extraction reads the document's text layer. DOCX files are supported. The deterministic parser can omit or misclassify information, so treat output as extracted data, not a verified account of candidate history. Nothing in this skill requires outbound network access to process the resume; `npm install` only retrieves declared software dependencies.
