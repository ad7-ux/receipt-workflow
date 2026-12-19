# Receipt to Excel

Upload taxi receipt images or PDFs and receive the processed `taxi_receipts.xlsx`
from your Claude Managed Agent.

## Configure

Set the Anthropic API key as a Worker secret and provide the IDs for your existing
Managed Agent and environment:

```sh
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler secret put AGENT_ID
npx wrangler secret put ENVIRONMENT_ID
```

`wrangler.jsonc` configures the `ReceiptExtractionWorkflow` binding and the upload
limits: 10 files, 10 MB per file, and 25 MB total. The browser and Worker enforce
the same limits. The Worker uploads files to the Anthropic Files API, mounts them
in a new session, starts the agent with the message “Process the attached taxi
receipts.”, and waits asynchronously for the session to finish.
On successful session creation, the Worker deletes the original uploaded file
records after the session has mounted its copies. The Managed Agents session and
its generated output remain in the Anthropic workspace; configure an appropriate
retention and cleanup policy for your data.
Configure your agent to save its workbook as
`/mnt/session/outputs/taxi_receipts.xlsx` so the app can find and return it.

Run locally with `npx wrangler dev` and deploy with `npx wrangler deploy`.
Wrangler provisions the Workflow binding during deployment. The API key and agent
configuration must be available as Worker secrets in each environment.

## API

- `POST /api/extract` accepts `multipart/form-data` with one or more `files`
  fields and returns `202 { "id": "..." }`.
- `GET /api/status/:id` returns `queued`, `running`, `complete`, or `error`. On
  completion, it also includes the latest text response from the agent as
  `summary` when one is available.
- `GET /api/download/:id` returns the generated Excel workbook when complete.

The app is same-origin, so it does not enable cross-origin requests. Before
exposing it publicly, protect the Worker with Cloudflare Access or equivalent
authentication and rate limiting; otherwise anyone who can reach the app can
start agent runs that use your Anthropic API account.
