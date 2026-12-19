import { WorkflowEntrypoint } from "cloudflare:workers";

const ANTHROPIC_API = "https://api.anthropic.com/v1";
const ANTHROPIC_VERSION = "2023-06-01";
const MANAGED_AGENTS_BETA = "managed-agents-2026-04-01";
const OUTPUT_FILENAME = "taxi_receipts.xlsx";
const DEFAULT_MAX_FILES = 10;
const DEFAULT_MAX_FILE_SIZE = 10 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_SIZE = 25 * 1024 * 1024;
const SESSION_POLL_INTERVAL = "10 seconds";
const SESSION_POLL_ATTEMPTS = 180;

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function errorResponse(message, status) {
  return jsonResponse({ error: message }, status);
}

function apiHeaders(env, { managedAgents = false } = {}) {
  if (!env.ANTHROPIC_API_KEY) {
    throw new Error("Missing required secret: ANTHROPIC_API_KEY");
  }
  const headers = new Headers({
    "x-api-key": env.ANTHROPIC_API_KEY,
    "anthropic-version": ANTHROPIC_VERSION,
  });
  if (managedAgents) {
    headers.set("anthropic-beta", MANAGED_AGENTS_BETA);
  }
  return headers;
}

async function anthropicRequest(path, env, options = {}, managedAgents = false) {
  const headers = apiHeaders(env, { managedAgents });
  for (const [name, value] of new Headers(options.headers || {})) {
    headers.set(name, value);
  }

  const response = await fetch(`${ANTHROPIC_API}${path}`, {
    ...options,
    headers,
  });
  if (!response.ok) {
    const details = await response.text();
    throw new Error(
      `Anthropic API request failed (${response.status}): ${details.slice(0, 1000)}`,
    );
  }
  return response;
}

async function anthropicJson(path, env, options = {}, managedAgents = false) {
  const response = await anthropicRequest(path, env, options, managedAgents);
  return response.json();
}

function configuredLimit(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function sanitizedFilename(name, index) {
  const basename = String(name || "")
    .split(/[\\/]/)
    .pop()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9._-]/g, "-")
    .replace(/^\.+/, "")
    .slice(0, 100);
  return basename || `receipt-${index}`;
}

function isSupportedFile(file) {
  return file.type === "application/pdf" || file.type.startsWith("image/");
}

async function uploadFile(file, env, index) {
  const body = new FormData();
  body.append("file", file, sanitizedFilename(file.name, index));
  const uploaded = await anthropicJson("/files", env, {
    method: "POST",
    body,
  });
  if (typeof uploaded.id !== "string" || !uploaded.id) {
    throw new Error("Anthropic Files API did not return a file ID.");
  }
  return {
    type: "file",
    file_id: uploaded.id,
    mount_path: `/receipts/${String(index).padStart(3, "0")}-${sanitizedFilename(file.name, index)}`,
  };
}

async function handleExtract(request, env) {
  if (!env.RECEIPT_WORKFLOW) {
    return errorResponse("The extraction workflow is not configured.", 503);
  }
  if (!env.ANTHROPIC_API_KEY || !env.AGENT_ID || !env.ENVIRONMENT_ID) {
    return errorResponse("The Anthropic API key, agent, or environment is not configured.", 503);
  }
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("multipart/form-data")) {
    return errorResponse("Upload files using multipart/form-data.", 415);
  }

  const maxFiles = configuredLimit(env.MAX_FILE_COUNT, DEFAULT_MAX_FILES);
  const maxFileSize = configuredLimit(env.MAX_FILE_SIZE_BYTES, DEFAULT_MAX_FILE_SIZE);
  const maxTotalSize = configuredLimit(env.MAX_TOTAL_SIZE_BYTES, DEFAULT_MAX_TOTAL_SIZE);
  const contentLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxTotalSize + 1024 * 1024) {
    return errorResponse(`The total upload size cannot exceed ${Math.floor(maxTotalSize / 1024 / 1024)} MB.`, 413);
  }

  let form;
  try {
    form = await request.formData();
  } catch {
    return errorResponse("The upload could not be read. Please choose your files again.", 400);
  }

  const entries = form.getAll("files");
  const files = entries.filter((entry) => entry instanceof File && entry.size > 0);

  if (entries.length !== files.length || files.length === 0) {
    return errorResponse("Select at least one valid image or PDF file.", 400);
  }
  if (files.length > maxFiles) {
    return errorResponse(`You can upload up to ${maxFiles} files at a time.`, 413);
  }
  if (files.some((file) => !isSupportedFile(file))) {
    return errorResponse("Only image and PDF files are supported.", 415);
  }
  if (files.some((file) => file.size > maxFileSize)) {
    return errorResponse(`Each file must be no larger than ${Math.floor(maxFileSize / 1024 / 1024)} MB.`, 413);
  }
  const totalSize = files.reduce((total, file) => total + file.size, 0);
  if (totalSize > maxTotalSize) {
    return errorResponse(`The total upload size cannot exceed ${Math.floor(maxTotalSize / 1024 / 1024)} MB.`, 413);
  }

  try {
    const resources = [];
    for (const [index, file] of files.entries()) {
      resources.push(await uploadFile(file, env, index + 1));
    }

    const id = crypto.randomUUID();
    await env.RECEIPT_WORKFLOW.create({
      id,
      params: { resources },
    });
    return jsonResponse({ id }, 202);
  } catch (error) {
    console.error("Could not start receipt extraction.", error);
    return errorResponse("We couldn't start the extraction. Please try again.", 502);
  }
}

async function getWorkflowInstance(env, id) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return null;
  }
  return env.RECEIPT_WORKFLOW.get(id);
}

async function handleStatus(env, id) {
  try {
    const instance = await getWorkflowInstance(env, id);
    if (!instance) {
      return errorResponse("This extraction could not be found.", 404);
    }
    const result = await instance.status();
    if (result.status === "complete") {
      return jsonResponse({
        status: "complete",
        summary: result.output?.summary || "",
        summaryAvailable: result.output?.summaryAvailable === true,
      });
    }
    if (result.status === "errored" || result.status === "terminated") {
      console.error("Receipt extraction workflow failed.", result.error);
      return jsonResponse({
        status: "error",
        error: "Receipt processing failed. Please try again.",
      });
    }
    return jsonResponse({ status: result.status });
  } catch (error) {
    console.error("Could not read receipt extraction status.", error);
    return errorResponse("Unable to check extraction status.", 502);
  }
}

async function handleDownload(env, id) {
  let result;
  try {
    const instance = await getWorkflowInstance(env, id);
    if (!instance) {
      return errorResponse("This extraction could not be found.", 404);
    }
    result = await instance.status();
  } catch (error) {
    console.error("Could not read completed receipt extraction.", error);
    return errorResponse("Unable to retrieve the Excel file.", 502);
  }
  if (result.status !== "complete" || !result.output?.fileId) {
    return errorResponse("The Excel file is not ready yet.", 409);
  }

  try {
    const response = await anthropicRequest(
      `/files/${encodeURIComponent(result.output.fileId)}/content`,
      env,
      {},
    );
    return new Response(response.body, {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${OUTPUT_FILENAME}"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    console.error("Could not download the generated spreadsheet.", error);
    return errorResponse("Unable to download the Excel file. Please try again.", 502);
  }
}

export class ReceiptExtractionWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const { resources } = event.payload;
    if (!Array.isArray(resources) || resources.length === 0) {
      throw new Error("The workflow did not receive any uploaded receipt files.");
    }
    if (!this.env.ANTHROPIC_API_KEY || !this.env.AGENT_ID || !this.env.ENVIRONMENT_ID) {
      throw new Error("The Anthropic API key, agent, or environment is not configured.");
    }

    const session = await step.do("Create session and start extraction", async () =>
      anthropicJson(
        "/sessions",
        this.env,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            agent: this.env.AGENT_ID,
            environment_id: this.env.ENVIRONMENT_ID,
            resources,
            initial_events: [
              {
                type: "user.message",
                content: [
                  {
                    type: "text",
                    text: "Process the attached taxi receipts.",
                  },
                ],
              },
            ],
          }),
        },
        true,
      ),
    );
    if (typeof session.id !== "string" || !session.id) {
      throw new Error("Anthropic did not return a session ID.");
    }

    await step.do("Delete uploaded source files", async () => {
      for (const resource of resources) {
        await anthropicRequest(
          `/files/${encodeURIComponent(resource.file_id)}`,
          this.env,
          { method: "DELETE" },
        );
      }
    });

    let sessionStatus = session.status;
    for (let attempt = 0; attempt < SESSION_POLL_ATTEMPTS; attempt += 1) {
      if (sessionStatus === "idle") {
        break;
      }
      if (sessionStatus === "terminated") {
        throw new Error("The receipt-processing session terminated unexpectedly.");
      }

      await step.sleep(`Wait before session status check ${attempt + 1}`, SESSION_POLL_INTERVAL);
      const currentSession = await step.do(
        `Check session status ${attempt + 1}`,
        () =>
          anthropicJson(
            `/sessions/${encodeURIComponent(session.id)}`,
            this.env,
            {},
            true,
          ),
      );
      sessionStatus = currentSession.status;
    }

    if (sessionStatus !== "idle") {
      throw new Error("Receipt processing did not finish before the workflow deadline.");
    }

    for (let attempt = 0; attempt < 10; attempt += 1) {
      const outputFile = await step.do(`Find Excel output ${attempt + 1}`, async () => {
        const files = await anthropicJson(
          `/files?scope_id=${encodeURIComponent(session.id)}&limit=100`,
          this.env,
          {},
          true,
        );
        return files.data?.find((file) => file.filename === OUTPUT_FILENAME) || null;
      });
      if (outputFile?.id) {
        let summary = "";
        try {
          summary = await step.do("Read the agent summary", () =>
            this.getAgentSummary(session.id),
          );
        } catch (error) {
          console.error("Could not retrieve the agent's final response.", error);
        }
        return {
          sessionId: session.id,
          fileId: outputFile.id,
          filename: OUTPUT_FILENAME,
          summary,
          summaryAvailable: Boolean(summary),
        };
      }
      if (attempt < 9) {
        await step.sleep(`Wait for Excel output ${attempt + 1}`, "3 seconds");
      }
    }

    throw new Error(`The session completed without producing ${OUTPUT_FILENAME}.`);
  }

  async getAgentSummary(sessionId) {
    const events = await anthropicJson(
      `/sessions/${encodeURIComponent(sessionId)}/events?order=desc&limit=100`,
      this.env,
      {},
      true,
    );
    const latestMessage = events.data?.find((item) => item.type === "agent.message");
    const text = latestMessage?.content
      ?.filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text.trim())
      .filter(Boolean)
      .join("\n\n");
    return text ? text.slice(0, 12000) : "";
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);

    if (pathname === "/api/extract") {
      if (request.method !== "POST") {
        return errorResponse("Method not allowed.", 405);
      }
      return handleExtract(request, env);
    }

    const statusMatch = pathname.match(/^\/api\/status\/([^/]+)$/);
    if (statusMatch) {
      if (request.method !== "GET") {
        return errorResponse("Method not allowed.", 405);
      }
      return handleStatus(env, statusMatch[1]);
    }

    const downloadMatch = pathname.match(/^\/api\/download\/([^/]+)$/);
    if (downloadMatch) {
      if (request.method !== "GET") {
        return errorResponse("Method not allowed.", 405);
      }
      return handleDownload(env, downloadMatch[1]);
    }

    return env.ASSETS.fetch(request);
  },
};
