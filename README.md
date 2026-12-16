# dicom-pdf-converter

Cloudflare Worker that extracts embedded PDF documents from **DICOM Encapsulated PDF Storage** files, stores them in **R2**, and returns a fetchable URL. TypeScript + pnpm.

## How it works

Modality/PACS systems can wrap a report PDF inside a DICOM object (SOP Class
`1.2.840.10008.5.1.4.1.1.104.1` — *Encapsulated PDF Storage*). The PDF bytes live in
element `(0042,0011) EncapsulatedDocument`. This worker:

1. Downloads the DICOM file from a caller-supplied `url`.
2. Parses it (with or without the 128-byte `DICM` preamble — explicit and
   implicit VR little-endian data sets are both supported).
3. Extracts `(0042,0011)` → PDF bytes.
4. Stores them in R2 as `converted/{objectUID}.pdf` (cache — subsequent calls
   return immediately unless `force=true`).
5. Returns a public-ish URL for the PDF.

```
GET /convert?url=<dicom-url>&objectUID=<oid>
        │
        ▼
   DICOM ──extract──▶ PDF ──put──▶ R2: converted/<oid>.pdf
        │
        ▼
   { "status": "Created", "file_name": "<oid>.pdf", "file_url": "…/pdf/<oid>.pdf" }
```

## API

### `GET /convert`

| Query param | Required | Description |
|---|---|---|
| `url` | yes | HTTP(S) URL of the source `.dcm` file |
| `objectUID` | yes | Object identifier — becomes `converted/<objectUID>.pdf`. Allowed chars: `[A-Za-z0-9._-]` |
| `force` | no | `true` = re-download & re-convert even if the PDF already exists in R2 |
| `mode` | no | `parser` = return all DICOM tags as JSON instead of converting (nothing is stored) |

**Response `200`**

```json
{
  "status": "Created",
  "file_name": "1.2.840.123.pdf",
  "file_url": "https://<worker>/pdf/1.2.840.123.pdf"
}
```

`file_url` points to the worker's `/pdf/` route by default, or to
`{PUBLIC_BASE_URL}/converted/{objectUID}.pdf` when `PUBLIC_BASE_URL` is set
(e.g. a public R2 bucket / custom domain).

**`mode=parser` response `200`** — list of all data set elements:

```json
[
  { "tag": "(0008,0016)", "vr": "UI", "name": "SOPClassUID", "value": "1.2.840.10008.5.1.4.1.1.104.1" },
  { "tag": "(0042,0011)", "vr": "OB", "name": "EncapsulatedDocument", "value": "<binary 31315 bytes>" }
]
```

**Errors** — `{ "message": "…" }` with status:

| Status | Cause |
|---|---|
| 400 | Missing `url`/`objectUID`, invalid `objectUID`, invalid URL, not a DICOM, or no `EncapsulatedDocument` element |
| 403 | Host not in `ALLOWED_HOSTS` |
| 502 | Downloading `url` failed or upstream returned non-2xx |

### `GET /pdf/{objectUID}.pdf`

Streams a stored PDF from R2 with `content-type: application/pdf` and
`content-disposition: inline`. `HEAD` is supported (returns headers only).
`404` if the object doesn't exist.

### `GET /health`

`200 {"status":"ok"}` — for uptime checks / load balancers.

### CORS

`Access-Control-Allow-Origin: *` on all responses + `OPTIONS` preflight
(`GET, OPTIONS`).

## Configuration (`wrangler.toml`)

| Setting | Description |
|---|---|
| `[[r2_buckets]] binding = "PDF_BUCKET"` | R2 bucket for cache/storage of converted PDFs. Create once: `wrangler r2 bucket create dicom-pdf-converted` |
| `[vars] PUBLIC_BASE_URL` | Optional. Public base URL for `file_url` (e.g. `https://pub-xxxx.r2.dev` or a custom domain fronting the bucket). Unset → worker `/pdf/` route is used |
| `[vars] ALLOWED_HOSTS` | Optional. Comma-separated hostname whitelist for the `url` param (SSRF guard). Unset → any host is allowed |

## Development

```bash
pnpm install        # first time
pnpm dev            # wrangler dev — local workerd + emulated R2
pnpm test           # vitest — synthetic-DICOM tests + mocked R2/fetch
pnpm typecheck      # tsc --noEmit
```

Quick local E2E:

```bash
# serve a sample .dcm
cd test/fixtures && python3 -m http.server 8877 &

curl "http://localhost:8787/convert?url=http%3A%2F%2Flocalhost%3A8877%2Fencapsulated-pdf.dcm&objectUID=1.2.3"
# → {"status":"Created","file_name":"1.2.3.pdf","file_url":"http://localhost:8787/pdf/1.2.3.pdf"}

curl http://localhost:8787/pdf/1.2.3.pdf -o out.pdf
```

## Deployment

```bash
pnpm exec wrangler login                                   # first time
pnpm exec wrangler r2 bucket create dicom-pdf-converted    # first time
pnpm deploy
```

To serve PDFs straight from R2 instead of through the worker, enable public
access on the bucket (r2.dev subdomain or custom domain) and set
`PUBLIC_BASE_URL` accordingly.

## Testing

The suite runs entirely on synthetic DICOMs built in `test/helpers.ts`, so it
passes on a fresh clone. For extra confidence against real files, drop a
sample encapsulated `.dcm` at `test/fixtures/encapsulated-pdf.dcm`
(gitignored — may contain PHI) and the fixture-dependent tests run
automatically.

## Notes & limits

- Only **encapsulated** PDFs. A DICOM image (pixel data, no `EncapsulatedDocument`)
  returns `400` — this is an extractor, not a rasterizer.
- `objectUID` is sanitized (`[\w.-]+`) to keep R2 keys path-safe.
- Keep source files well under ~100 MB (Worker memory + request-size limits).
- Endpoints are unauthenticated. Restrict callers with `ALLOWED_HOSTS`,
  Cloudflare Access, or an auth header if it's exposed publicly.

## Project structure

```
src/
  index.ts    Worker entry: routing, /convert orchestration, R2 cache, /pdf serving
  dicom.ts    DICOM parsing: EncapsulatedDocument extraction + tag dump
test/
  dicom.test.ts        unit tests (synthetic DICOMs + optional real fixture)
  index.test.ts        handler tests (mocked R2 + fetch)
  helpers.ts           in-memory R2 mock, explicit-VR-LE DICOM builders
  fixtures/            gitignored sample .dcm files (see .gitkeep)
wrangler.toml          worker config + R2 binding + vars docs
```
