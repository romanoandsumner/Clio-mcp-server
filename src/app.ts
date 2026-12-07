import express, { Request, Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ENV } from "./utils/env";
import { als } from "./auth/identity";
import { verifyMicrosoftToken, isEmailAllowed, AuthError } from "./auth/microsoft";
import { buildUserContext, NotProvisionedError } from "./auth/vault";
import { registerOAuthProxyRoutes } from "./auth/oauthProxy";
import { resolveStaticApiKey } from "./auth/apiKeys";
import { applyToolProfile, ToolProfile } from "./tools/profiles";
import { diagnosticToolsEnabled } from "./utils/diagnostics";
import {
  getGrowAuthorizationUrl,
  exchangeGrowCodeForTokens,
  issueOAuthState,
  consumeOAuthState,
} from "./clio/growAuth";
import { registerMatterTools } from "./tools/matters";
import { registerMatterFinancialsTools } from "./tools/matterFinancials";
import { registerTimeTools } from "./tools/time";
import { registerExpenseTools } from "./tools/expenses";
import { registerContactTools } from "./tools/contacts";
import { registerTaskTools } from "./tools/tasks";
import { registerBillTools } from "./tools/bills";
import { registerPaymentTools } from "./tools/payments";
import { registerARTools } from "./tools/ar";
import { registerPerformanceTools } from "./tools/performance";
import { registerReconcileTools } from "./tools/reconcile";
import { registerScorecardTools } from "./tools/scorecard";
import { registerCalendarTools } from "./tools/calendar";
import { registerCustomFieldTools } from "./tools/customFields";
import { registerDocumentTools } from "./tools/documents";
import { registerAuditTools } from "./tools/audit";
import { registerAuditTimeTools } from "./tools/auditTime";
import { registerMorningReportTools } from "./tools/morningReport";
import { registerVersionTools } from "./tools/version";
import { registerWhoAmITools } from "./tools/whoami";
import { registerNoteTools } from "./tools/notes";
import { registerGrowTools } from "./tools/grow";
import { registerIntakeScorecardTools } from "./tools/intakeScorecard";
import { registerClioDocumentTools } from "./tools/clioDocuments";
import { registerReminderTools } from "./tools/reminders";
import { registerTimerTools } from "./tools/timers";
import { registerTimeCaptureStateTools } from "./tools/timeCaptureState";
import { registerTimeCaptureDailyTools } from "./tools/timeCaptureDaily";
import { registerLookupTools } from "./tools/lookups";
import { registerCommunicationTools } from "./tools/communications";
import { registerClioPaymentsTools } from "./tools/clioPayments";
import { registerBillingExtrasTools } from "./tools/billingExtras";
import { registerBillsGapTools } from "./tools/billsGap";
import { registerBillSentTools } from "./tools/billSent";
import uploadRouter from "./routes/upload";
import { getDownload } from "./utils/downloadStore";
import { CLIO_ICON_PNG, CLIO_ICON_DATA_URI } from "./branding/clioIcon";

// --- MCP Server Factory ---
// A fresh McpServer is created for every POST /mcp (see the stateless
// transport note below), but the tool REGISTRATIONS are built only once per
// profile and replayed onto each new server.
//
// Why: the register* functions build every tool's zod schema, and zod/v4's
// `.describe()` stores each schema in `globalRegistry` — a process-global,
// strongly-held Map in zod 3.25.x. Running them per request pinned a complete
// copy of the tool surface (~10 MB) on the heap for EVERY request, forever;
// the process died with "JavaScript heap out of memory" after a few hundred
// requests (2026-11-10, ~4h of uptime). Building the schemas once keeps the
// registry at a fixed size. Handlers are stateless closures — none captures
// the server it was registered on — so sharing them across servers is safe.
// Guarded by test/mcpServerFactoryMemory.test.ts.
type ToolRegistration = unknown[];
// Keyed on the diagnostic flag as well as the profile: ENABLE_DIAGNOSTIC_TOOLS
// is read at registration time (utils/diagnostics.ts), so the two surfaces
// differ. At most profiles x 2 entries — a fixed bound.
const registrationsByKey = new Map<string, ToolRegistration[]>();

function buildToolRegistrations(profile: ToolProfile): ToolRegistration[] {
  const registrations: ToolRegistration[] = [];
  // The tool modules only ever call `server.tool(...)` and ignore its return
  // value (the same assumption applyToolProfile and utils/diagnostics.ts rely
  // on), so a recorder exposing just `tool` stands in for the server.
  const recorder = {
    tool: (...args: unknown[]) => {
      registrations.push(args);
      return undefined;
    },
  } as unknown as McpServer;

  // Must precede every register* call: the profile filters registration
  // itself, so a tool outside the profile is never created at all and
  // cannot appear in tools/list. See tools/profiles.ts.
  applyToolProfile(recorder, profile);

  registerMatterTools(recorder);
  registerMatterFinancialsTools(recorder);
  registerTimeTools(recorder);
  registerExpenseTools(recorder);
  registerContactTools(recorder);
  registerTaskTools(recorder);
  registerBillTools(recorder);
  registerPaymentTools(recorder);
  registerARTools(recorder);
  registerPerformanceTools(recorder);
  registerReconcileTools(recorder);
  registerScorecardTools(recorder);
  registerCalendarTools(recorder);
  registerCustomFieldTools(recorder);
  // ARCHIVED 2026-08-24 — get_attributable_collections (V&D Of Counsel comp)
  // is unwired; that calculation now lives in a separate skill. Source kept
  // in tools/calc.ts as registerArchivedCalcTools. Also unwired, same date:
  // generate_firm_scorecard (tools/scorecard.ts →
  // registerArchivedFirmScorecardTool) and download_firm_scorecard +
  // download_vd_statement (tools/documents.ts →
  // registerArchivedDocumentTools) — the firm scorecard is archival.
  registerDocumentTools(recorder);
  registerAuditTools(recorder);
  registerAuditTimeTools(recorder);
  registerMorningReportTools(recorder);
  registerVersionTools(recorder);
  registerWhoAmITools(recorder);
  registerNoteTools(recorder);
  registerGrowTools(recorder);
  registerIntakeScorecardTools(recorder);
  registerClioDocumentTools(recorder);
  registerReminderTools(recorder);
  registerTimerTools(recorder);
  registerTimeCaptureStateTools(recorder);
  registerTimeCaptureDailyTools(recorder);
  registerLookupTools(recorder);
  registerCommunicationTools(recorder);
  registerClioPaymentsTools(recorder);
  registerBillingExtrasTools(recorder);
  registerBillsGapTools(recorder);
  registerBillSentTools(recorder);

  return registrations;
}

let loggedRegistration = false;
const loggedProfiles = new Set<ToolProfile>();
export function createMcpServer(profile: ToolProfile = "full"): McpServer {
  try {
    const cacheKey = `${profile}:${diagnosticToolsEnabled() ? "diag" : "nodiag"}`;
    let registrations = registrationsByKey.get(cacheKey);
    if (!registrations) {
      registrations = buildToolRegistrations(profile);
      registrationsByKey.set(cacheKey, registrations);
    }

    const server = new McpServer({
      name: "clio-mcp",
      title: "Clio",
      version: "1.2.0",
      icons: [
        { src: `${ENV.PUBLIC_BASE_URL.replace(/\/$/, "")}/icon.png`, mimeType: "image/png", sizes: ["192x192"] },
        { src: CLIO_ICON_DATA_URI, mimeType: "image/png", sizes: ["192x192"] },
      ],
    });
    const register = server.tool.bind(server) as (...args: unknown[]) => unknown;
    for (const args of registrations) register(...args);

    if (!loggedRegistration) {
      loggedRegistration = true;
      console.log("[MCP] All tools registered successfully");
    }
    if (profile !== "full" && !loggedProfiles.has(profile)) {
      loggedProfiles.add(profile);
      console.log(`[MCP] Profile '${profile}' registered a restricted tool surface`);
    }
    return server;
  } catch (err: any) {
    console.error("[MCP] FATAL: tool registration failed");
    console.error(err.stack || err);
    throw err;
  }
}

export function createApp(): express.Express {
  const BASE_URL = ENV.PUBLIC_BASE_URL.replace(/\/$/, "");

  const app = express();
  // Streamable HTTP works on the PARSED JSON body (unlike the old SSE /messages
  // route, which read the raw body). Parse JSON globally; the /token proxy adds
  // its own urlencoded parser at the route level.
  app.use(express.json({ limit: "10mb" }));

  // --- OAuth discovery + proxy (how the connector logs in via Microsoft) ---
  registerOAuthProxyRoutes(app);

  // --- Auth gate (per-user Microsoft identity) ---
  function send401(res: Response): void {
    res.setHeader(
      "WWW-Authenticate",
      `Bearer realm="clio-mcp", resource_metadata="${BASE_URL}/.well-known/oauth-protected-resource"`
    );
    res.status(401).json({ error: "unauthorized" });
  }

  /**
   * Validate the credential from the Authorization header (never `?token=`).
   * Returns the verified, allowlisted email, or sends 401 and returns null.
   *
   * Two credential types, checked in that order:
   *   1. A static API key (Bearer or X-API-Key) — only when MCP_API_KEYS is
   *      configured; otherwise the check is a no-op and costs nothing.
   *   2. A Microsoft-issued Bearer JWT — the OAuth path, unchanged.
   *
   * Both converge on the same email, so the allowlist and the per-user Clio
   * vault lookup downstream are identical either way.
   */
  async function authenticate(req: Request, res: Response): Promise<string | null> {
    const header = req.headers.authorization;
    const token = header && header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const apiKeyHeader = req.headers["x-api-key"];
    const presentedKey = typeof apiKeyHeader === "string" ? apiKeyHeader.trim() : token;

    const principal = presentedKey ? resolveStaticApiKey(presentedKey) : null;
    if (principal) {
      if (!isEmailAllowed(principal.email)) {
        console.warn("[auth] API key owner is not on the onboarding allowlist");
        send401(res);
        return null;
      }
      return principal.email;
    }

    if (!token) {
      send401(res);
      return null;
    }
    let email: string;
    try {
      ({ email } = await verifyMicrosoftToken(token));
    } catch (err) {
      console.warn(`[auth] token rejected: ${err instanceof AuthError ? err.code : "invalid_token"}`);
      send401(res);
      return null;
    }
    if (!isEmailAllowed(email)) {
      console.warn("[auth] authenticated email is not on the onboarding allowlist");
      send401(res);
      return null;
    }
    return email;
  }

  // --- Streamable HTTP transport at /mcp (STATELESS: fresh transport per POST) ---
  //
  // The previous implementation kept ONE StreamableHTTPServerTransport per MCP
  // session and routed every POST for that session through it. The SDK routes
  // responses via a session-global map keyed only by JSON-RPC message id, with
  // no collision check — so when several clients share one session (parallel
  // claude.ai subagents on a single connector session) and their independently
  // numbered requests collide, each caller receives the OTHER caller's
  // response. Silently: the swapped response carries exactly the id the client
  // expected (reported 2026-07-02 — get_bill_line_items returning a different
  // bill's data under parallel load). The SDK's own stateless-mode guard says
  // it directly: "Reusing a stateless transport causes message ID collisions
  // between clients."
  //
  // This server is a pure request/response tool server — no sampling, no
  // server-initiated notifications — so it needs no session state at all. A
  // fresh transport + McpServer per POST makes id collisions structurally
  // impossible. validateSession is a no-op in stateless mode, so clients that
  // still send an mcp-session-id header from an older deploy keep working.
  //
  // Two endpoints share this handler, differing only in tool profile:
  //   POST /mcp           — the full surface (Claude, ChatGPT)
  //   POST /mcp/readonly  — query tools only (Gemini Enterprise)
  // Auth, identity and the Clio vault lookup are identical on both; the
  // profile changes only which tools get registered. See tools/profiles.ts
  // for why the URL path is the discriminator rather than the client id.
  function mcpHandler(profile: ToolProfile) {
    return async (req: Request, res: Response): Promise<void> => {
    const email = await authenticate(req, res);
    if (!email) return;

    // Preload the user's Clio token from the vault, then run the handler inside
    // the per-request identity context so pagination.ts reads the right token.
    let ctx;
    try {
      ctx = await buildUserContext(email);
    } catch (err) {
      if (err instanceof NotProvisionedError) {
        send401(res);
        return;
      }
      console.error("[MCP] failed to build user context:", (err as Error).message);
      res.status(503).json({
        jsonrpc: "2.0",
        error: { code: -32002, message: "User vault temporarily unavailable" },
        id: null,
      });
      return;
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
    });
    const server = createMcpServer(profile);
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await als.run(ctx, () => transport.handleRequest(req, res, req.body));
    };
  }

  app.post("/mcp", mcpHandler("full"));
  app.post("/mcp/readonly", mcpHandler("readonly"));

  // Stateless server: no server->client notification stream and no session to
  // tear down. 405 per the Streamable HTTP spec for unsupported methods.
  function methodNotAllowed(_req: Request, res: Response): void {
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed: this server runs the Streamable HTTP transport in stateless mode." },
      id: null,
    });
  }
  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);
  app.get("/mcp/readonly", methodNotAllowed);
  app.delete("/mcp/readonly", methodNotAllowed);

  // --- Health Check ---
  // Reports the deployed git SHA via RAILWAY_GIT_COMMIT_SHA (Railway sets this
  // automatically on each deploy). Lets callers verify "is my latest commit
  // actually live?" without guessing at deploy timing.
  const DEPLOY_SHA =
    process.env.RAILWAY_GIT_COMMIT_SHA ||
    process.env.GIT_COMMIT_SHA ||
    process.env.SOURCE_VERSION || // Heroku
    "unknown";
  const DEPLOY_BRANCH = process.env.RAILWAY_GIT_BRANCH || process.env.GIT_BRANCH || "unknown";
  const STARTED_AT = new Date().toISOString();
  app.get("/health", (_req, res) => {
    res.json({
      status: "ok",
      server: "clio-mcp",
      version: "1.2.0",
      build: "all-tools",
      transport: "streamable-http-stateless",
      git_sha: DEPLOY_SHA,
      git_sha_short: DEPLOY_SHA === "unknown" ? "unknown" : DEPLOY_SHA.slice(0, 7),
      git_branch: DEPLOY_BRANCH,
      started_at: STARTED_AT,
    });
  });

  // --- Branding: Clio favicon ---
  // Connector UIs pull the favicon of the server's host; without one they fall
  // back to the parent domain's (Railway's). No auth — it's a public image.
  const sendIcon = (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.type("image/png").send(CLIO_ICON_PNG);
  };
  for (const path of ["/favicon.ico", "/favicon.png", "/icon.png", "/apple-touch-icon.png"]) {
    app.get(path, sendIcon);
  }
  app.get("/", (_req, res) => {
    res
      .type("html")
      .send(
        '<!doctype html><html><head><meta charset="utf-8"><title>Clio MCP</title>' +
          '<link rel="icon" type="image/png" href="/favicon.png">' +
          '<link rel="apple-touch-icon" href="/apple-touch-icon.png"></head>' +
          "<body>Clio MCP server</body></html>"
      );
  });

  // --- Token-addressed file downloads (Box upload fallback) ---
  // No auth: the unguessable token IS the authorization. See utils/downloadStore.ts.
  app.get("/download/:token", (req, res) => {
    const token = req.params.token;
    const entry = getDownload(token);
    if (!entry) {
      console.warn(`[Download] 404 token=${token.slice(0, 8)}…`);
      res.status(404).json({ error: "Download not found or expired" });
      return;
    }
    const safeName = entry.filename.replace(/["\\\r\n]/g, "");
    res.setHeader("Content-Type", entry.mimetype);
    res.setHeader("Content-Disposition", `attachment; filename="${safeName}"`);
    res.setHeader("Content-Length", entry.buffer.length.toString());
    res.setHeader("Cache-Control", "private, no-store");
    console.log(
      `[Download] served filename=${entry.filename} size_kb=${Math.round(entry.buffer.length / 1024)} token=${token.slice(0, 8)}…`,
    );
    res.end(entry.buffer);
  });

  // --- Binary upload → Box (auth via X-Upload-Secret; see routes/upload.ts) ---
  app.use(uploadRouter);

  // --- Clio Grow OAuth (Clio Platform app; per-attorney tokens → vault) ---
  app.get("/grow/oauth/start", (_req, res) => {
    try {
      const url = getGrowAuthorizationUrl(issueOAuthState());
      res.redirect(url);
    } catch (err: any) {
      res.status(500).send(`Grow OAuth misconfigured: ${err.message}`);
    }
  });

  app.get("/grow/oauth/callback", async (req, res) => {
    const { code, state, error, error_description } = req.query as Record<string, string | undefined>;
    if (error) {
      res.status(400).send(`<h1>Clio Grow authorization failed</h1><p>${error}: ${error_description ?? ""}</p>`);
      return;
    }
    const pending = consumeOAuthState(state);
    if (!pending) {
      res.status(400).send("Invalid or expired state parameter — restart at /grow/oauth/start.");
      return;
    }
    if (!code) {
      res.status(400).send("Missing authorization code");
      return;
    }
    try {
      const { email } = await exchangeGrowCodeForTokens(code, pending.codeVerifier);
      res.send(
        `<h1>Clio Grow Connected</h1><p>Grow tokens saved for ${email}. You can close this window.</p>`
      );
    } catch (err: any) {
      console.error("[grow-oauth] callback failed:", err?.response?.data ?? err.message);
      res.status(500).send(`Grow OAuth error: ${err.message}`);
    }
  });

  return app;
}
