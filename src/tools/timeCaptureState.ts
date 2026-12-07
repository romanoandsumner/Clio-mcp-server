import { createHash } from "node:crypto";
import { z } from "zod/v4";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getActingClioUserId } from "../clio/actingUser";
import {
  boxDownloadFile,
  boxFindFileInFolder,
  boxGetFileMeta,
  boxUploadFile,
  boxUploadNewVersion,
} from "../box/client";

// =====================================================================
// Time-capture state — the shared Box files behind clio-session-time-capture
// (rs-sklz, plugins/rs-firmwide-legal-ops), read and appended server-side.
//
// Why this exists: the skill's own route to these files needs a local shell
// twice — `date` for the firm's Central date, and download → edit by script →
// upload for every append. A Claude Desktop session whose Linux workspace
// will not start (Windows on ARM, 2026-12) has no shell, so the skill stopped
// at its first step. These two tools carry the same reads and the same
// appends over the connector instead, with no shell on the caller's machine.
//
// What they deliberately do NOT change:
//   - Same files, same folder, same per-timekeeper names. This is a second
//     transport to the one record, never a second record.
//   - Same Box account: the caller's own, from the vault (box/client.ts).
//     A timekeeper with no Box connection, or no access to the folder, gets
//     an error and the skill stops — its "no dedup log, no run" rule.
//   - The timekeeper is the owner of the Clio token on this request. Neither
//     tool takes a user id, so one person cannot read or write another's file.
//   - Append only. Each write is a fresh read, every prior row carried
//     forward, a count check, a conditional upload (Box If-Match on the etag
//     read), and a sha1 check on what Box stored.
//
// Nothing here posts time to Clio or decides anything about an entry.
// =====================================================================

/** Shared "Time Capture State" folder; override per deployment if re-homed. */
export function stateFolderId(): string {
  return process.env.TIME_CAPTURE_STATE_FOLDER_ID || "404689214176";
}

export const coverageFileName = (clioUserId: number) => `processed-sessions-${clioUserId}.json`;
export const calibrationFileName = (clioUserId: number) => `calibration-log-${clioUserId}.md`;
export const evidenceFileName = (clioUserId: number, date: string) =>
  `session-evidence-${clioUserId}-${date}.json`;

// ───── Firm clock ─────

export interface FirmClock {
  date: string; // YYYY-MM-DD, America/Chicago
  time: string; // HH:MM:SS, 24-hour
  zone: "CDT" | "CST";
  iso: string; // local time with offset
  weekday: string;
}

/**
 * The firm's wall clock (Sugar Land, Texas), for a caller with no shell to
 * ask. Throws rather than return a date in any zone but CDT/CST — the skill's
 * own shell command stops on the same condition, because a silent fallback
 * to UTC puts an evening entry on tomorrow's date.
 */
export function firmClock(now: Date = new Date()): FirmClock {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    weekday: "long",
    timeZoneName: "short",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const zone = get("timeZoneName");
  if (zone !== "CDT" && zone !== "CST") {
    throw new Error(`Firm clock unavailable: expected CDT or CST, the server resolved "${zone}".`);
  }
  const date = `${get("year")}-${get("month")}-${get("day")}`;
  const time = `${get("hour")}:${get("minute")}:${get("second")}`;
  const offset = zone === "CDT" ? "-05:00" : "-06:00";
  return { date, time, zone, iso: `${date}T${time}${offset}`, weekday: get("weekday") };
}

// ───── Row shapes and validation ─────

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

export type CoverageState = "billed" | "excluded" | "dropped_existing";

export interface CoverageRow {
  session_id: string;
  date: string;
  state: CoverageState;
  matter_id: number | null;
  hours: number | null;
  clio_entry_id: number | null;
  window_start: string | null;
  window_end: string | null;
  date_basis?: string;
}

function isRealDate(s: unknown): s is string {
  if (typeof s !== "string" || !DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function isIso(s: unknown): s is string {
  return typeof s === "string" && ISO_RE.test(s) && !Number.isNaN(new Date(s).getTime());
}

function checkWindow(start: unknown, end: unknown, label: string): [string | null, string | null] {
  const s = start ?? null;
  const e = end ?? null;
  if (s === null && e === null) return [null, null];
  if (s === null || e === null) {
    throw new Error(`${label}: give both ends of the window or neither. A window is never half-known, and never estimated.`);
  }
  if (!isIso(s) || !isIso(e)) {
    throw new Error(`${label}: window times must be ISO-8601 with an offset (e.g. 2026-12-07T14:05:00-06:00).`);
  }
  if (new Date(e).getTime() < new Date(s).getTime()) throw new Error(`${label}: the window ends before it starts.`);
  return [s, e];
}

/** A billed entry is a 0.2 multiple from 0.2 to 2.0 — the skill's own increments and cap. */
export function isBillableIncrement(hours: number): boolean {
  const tenths = Math.round(hours * 10);
  return Math.abs(hours * 10 - tenths) < 1e-9 && tenths >= 2 && tenths <= 20 && tenths % 2 === 0;
}

export function validateCoverageRow(input: any): CoverageRow {
  const session_id = typeof input?.session_id === "string" ? input.session_id.trim() : "";
  if (!session_id) throw new Error("coverage row: session_id is required.");
  if (!isRealDate(input.date)) throw new Error("coverage row: date must be a real YYYY-MM-DD date.");
  const state = input.state as CoverageState;
  if (!["billed", "excluded", "dropped_existing"].includes(state)) {
    throw new Error("coverage row: state must be billed, excluded or dropped_existing.");
  }
  const matter_id = input.matter_id ?? null;
  const hours = input.hours ?? null;
  const clio_entry_id = input.clio_entry_id ?? null;
  for (const [name, v] of [["matter_id", matter_id], ["clio_entry_id", clio_entry_id]] as const) {
    if (v !== null && !(Number.isInteger(v) && v > 0)) throw new Error(`coverage row: ${name} must be a positive integer or null.`);
  }
  if (hours !== null && !(typeof hours === "number" && Number.isFinite(hours) && hours > 0)) {
    throw new Error("coverage row: hours must be a positive number or null.");
  }
  if (state === "billed") {
    if (matter_id === null || clio_entry_id === null || hours === null) {
      throw new Error("coverage row: a billed row needs matter_id, hours and the clio_entry_id of the entry that was created.");
    }
    if (!isBillableIncrement(hours)) {
      throw new Error("coverage row: billed hours must be a 0.2 multiple from 0.2 to 2.0.");
    }
  }
  if (state === "dropped_existing" && clio_entry_id === null) {
    throw new Error("coverage row: a dropped_existing row needs the clio_entry_id of the existing entry it was dropped against.");
  }
  const [window_start, window_end] = checkWindow(input.window_start, input.window_end, "coverage row");
  const row: CoverageRow = { session_id, date: input.date, state, matter_id, hours, clio_entry_id, window_start, window_end };
  if (typeof input.date_basis === "string" && input.date_basis.trim()) row.date_basis = input.date_basis.trim();
  return row;
}

/** Rows of the coverage file that belong to one session. A legacy bare id matches by equality. */
export function rowsForSession(rows: unknown[], sessionId: string): unknown[] {
  return rows.filter((r) =>
    typeof r === "string" ? r === sessionId : (r as any)?.session_id === sessionId,
  );
}

/**
 * The row already in the file that this one would repeat, if any: the same
 * session and the same Clio entry (a session split across two matters posts
 * two entries and so keeps two rows), or the same session excluded twice.
 */
export function findDuplicateCoverage(rows: unknown[], row: CoverageRow): unknown | undefined {
  return rows.find((r) => {
    if (typeof r === "string" || !r) return false;
    const x = r as any;
    if (x.session_id !== row.session_id) return false;
    if (row.clio_entry_id !== null) return x.clio_entry_id === row.clio_entry_id;
    return x.state === row.state && (x.clio_entry_id ?? null) === null;
  });
}

const FORBIDDEN_EVIDENCE_FIELDS = ["hours", "estimate", "proposed", "matter_id"];

/**
 * One unlogged-session row in the shape of shared/evidence-schema.md. The
 * fixed fields are set here, not accepted: a session spoke is always a
 * candidate priced by inferred attention, and it never carries a number.
 */
export function buildEvidenceRow(input: any, clioUserId: number): Record<string, unknown> {
  for (const f of FORBIDDEN_EVIDENCE_FIELDS) {
    if (input?.[f] !== undefined && input[f] !== null) {
      throw new Error(`evidence row: must not carry ${f}. A spoke records what happened; the hub prices it and resolves the matter.`);
    }
  }
  const session_id = typeof input?.session_id === "string" ? input.session_id.trim() : "";
  if (!session_id) throw new Error("evidence row: session_id is required.");
  if (!isRealDate(input.date)) throw new Error("evidence row: date must be a real YYYY-MM-DD date.");
  const [start, end] = checkWindow(input.window_start, input.window_end, "evidence row");
  const turn_count = input.turn_count;
  if (!(Number.isInteger(turn_count) && turn_count > 0)) {
    throw new Error("evidence row: turn_count (the timekeeper's own turns) must be a positive integer.");
  }
  const run_id = typeof input.run_id === "string" && input.run_id.trim() ? input.run_id.trim() : `session:${session_id}`;
  const row: Record<string, unknown> = {
    schema: 1,
    key: `session:${session_id}`,
    source: "claude_session",
    role: "candidate",
    basis: "inferred_attention",
    date: input.date,
    start,
    end,
    actor: String(clioUserId),
    attrs: { turn_count },
    run_id,
  };
  const hint = input.matter_hint;
  if (hint !== undefined && hint !== null) {
    if (!["calendar", "path", "name", "declared"].includes(hint?.kind) || typeof hint?.value !== "string" || !hint.value.trim()) {
      throw new Error('evidence row: matter_hint must be { kind: "calendar"|"path"|"name"|"declared", value: "<text>" }.');
    }
    row.matter_hint = { kind: hint.kind, value: hint.value.trim().slice(0, 300) };
  }
  return row;
}

// ───── File parsing ─────

/** The coverage file is a JSON array. Anything else is refused, never repaired. */
export function parseCoverage(buf: Buffer | null, name: string): unknown[] {
  if (buf === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString("utf8").replace(/^﻿/, ""));
  } catch {
    throw new Error(`${name} is not valid JSON. Nothing was changed; the file needs a person to look at it.`);
  }
  if (!Array.isArray(parsed)) throw new Error(`${name} is not a JSON array. Nothing was changed; the file needs a person to look at it.`);
  return parsed;
}

/**
 * The evidence file is a bare array of rows, or an object holding `rows`
 * (the shape the day sweep's snapshots use). Whichever is found is kept.
 */
export function parseEvidence(buf: Buffer | null, name: string): { rows: unknown[]; wrap: (rows: unknown[]) => unknown } {
  if (buf === null) return { rows: [], wrap: (rows) => rows };
  let parsed: any;
  try {
    parsed = JSON.parse(buf.toString("utf8").replace(/^﻿/, ""));
  } catch {
    throw new Error(`${name} is not valid JSON. Nothing was changed; the file needs a person to look at it.`);
  }
  if (Array.isArray(parsed)) return { rows: parsed, wrap: (rows) => rows };
  if (parsed && typeof parsed === "object" && Array.isArray(parsed.rows)) {
    return { rows: parsed.rows, wrap: (rows) => ({ ...parsed, rows }) };
  }
  throw new Error(`${name} is neither an array of rows nor an object with rows. Nothing was changed.`);
}

// ───── Box read / append ─────

const sha1 = (buf: Buffer) => createHash("sha1").update(buf).digest("hex");

export interface StateFile {
  file_id: string | null;
  etag: string | null;
  bytes: Buffer | null;
}

export async function readStateFile(name: string, folderId: string = stateFolderId()): Promise<StateFile> {
  const fileId = await boxFindFileInFolder(folderId, name);
  if (!fileId) return { file_id: null, etag: null, bytes: null };
  const meta = await boxGetFileMeta(fileId);
  const bytes = await boxDownloadFile(fileId);
  if (meta.sha1 && sha1(bytes) !== meta.sha1) {
    throw new Error(`${name} changed while it was being read. Nothing was changed; run this again.`);
  }
  return { file_id: fileId, etag: meta.etag ?? null, bytes };
}

export async function writeStateFile(name: string, prior: StateFile, next: Buffer, folderId: string = stateFolderId()) {
  let meta;
  try {
    meta = prior.file_id
      ? await boxUploadNewVersion(next, name, prior.file_id, prior.etag ?? undefined)
      : await boxUploadFile(next, name, folderId);
  } catch (err: any) {
    const status = err?.response?.status;
    if (status === 412 || status === 409) {
      throw new Error(`${name} was written by another run between this read and this write. Nothing was changed; run this again.`);
    }
    throw err;
  }
  if (meta?.sha1 && meta.sha1 !== sha1(next)) {
    throw new Error(`${name}: Box stored different bytes than were sent (sha1 mismatch). Read the file back before relying on it.`);
  }
  return { file_id: String(meta.id), version: meta.etag ?? null, sha1: meta.sha1 ?? null, size_bytes: next.length };
}

export const toJson = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + "\n", "utf8");

/** Append one coverage row. Returns without writing when the row is already there. */
export async function appendCoverage(clioUserId: number, input: any) {
  const row = validateCoverageRow(input);
  const name = coverageFileName(clioUserId);
  const prior = await readStateFile(name);
  const rows = parseCoverage(prior.bytes, name);
  const duplicate = findDuplicateCoverage(rows, row);
  if (duplicate) {
    return { written: false, reason: "already_recorded", file: name, existing_row: duplicate, row_count: rows.length };
  }
  const next = [...rows, row];
  if (next.length !== rows.length + 1) throw new Error(`${name}: row count check failed; nothing was uploaded.`);
  const stored = await writeStateFile(name, prior, toJson(next));
  return {
    written: true,
    file: name,
    created_file: prior.file_id === null,
    row,
    row_count_before: rows.length,
    row_count_after: next.length,
    other_rows_for_session: rowsForSession(rows, row.session_id).length,
    ...stored,
  };
}

/** Append one unlogged-session evidence row to that date's file. */
export async function appendEvidence(clioUserId: number, input: any) {
  const row = buildEvidenceRow(input, clioUserId);
  const name = evidenceFileName(clioUserId, row.date as string);
  const prior = await readStateFile(name);
  const { rows, wrap } = parseEvidence(prior.bytes, name);
  const existing = rows.find((r: any) => r && typeof r === "object" && r.key === row.key);
  if (existing) {
    return { written: false, reason: "already_recorded", file: name, existing_row: existing, row_count: rows.length };
  }
  const next = [...rows, row];
  if (next.length !== rows.length + 1) throw new Error(`${name}: row count check failed; nothing was uploaded.`);
  const stored = await writeStateFile(name, prior, toJson(wrap(next)));
  return {
    written: true,
    file: name,
    created_file: prior.file_id === null,
    row,
    row_count_before: rows.length,
    row_count_after: next.length,
    ...stored,
  };
}

const MAX_CALIBRATION_ENTRY = 4000;

/** Append one correction to the timekeeper's calibration log. Existing text is never altered. */
export async function appendCalibration(clioUserId: number, entry: unknown) {
  const text = typeof entry === "string" ? entry.replace(/\r\n/g, "\n").trim() : "";
  if (!text) throw new Error("calibration entry: text is required.");
  if (text.length > MAX_CALIBRATION_ENTRY) {
    throw new Error(`calibration entry: keep it under ${MAX_CALIBRATION_ENTRY} characters — the work, the estimate, the actual, the gap, the lesson.`);
  }
  const name = calibrationFileName(clioUserId);
  const prior = await readStateFile(name);
  const before = prior.bytes ?? Buffer.alloc(0);
  const separator = before.length === 0 ? "" : before.toString("utf8").endsWith("\n") ? "\n" : "\n\n";
  const next = Buffer.concat([before, Buffer.from(`${separator}${text}\n`, "utf8")]);
  if (next.length <= before.length || !next.subarray(0, before.length).equals(before)) {
    throw new Error(`${name}: the existing log would not be carried forward intact; nothing was uploaded.`);
  }
  const stored = await writeStateFile(name, prior, next);
  return { written: true, file: name, created_file: prior.file_id === null, bytes_before: before.length, ...stored };
}

const MAX_CALIBRATION_READ = 24000;

export async function readState(clioUserId: number, opts: { session_id?: string; include_rows?: boolean; include_calibration?: boolean }) {
  const coverageName = coverageFileName(clioUserId);
  const coverage = await readStateFile(coverageName);
  const rows = parseCoverage(coverage.bytes, coverageName);
  const legacy = rows.filter((r) => typeof r === "string").length;

  const out: Record<string, unknown> = {
    firm_clock: firmClock(),
    clio_user_id: clioUserId,
    state_folder_id: stateFolderId(),
    coverage: {
      file: coverageName,
      exists: coverage.file_id !== null,
      file_id: coverage.file_id,
      row_count: rows.length,
      legacy_bare_ids: legacy,
      ...(opts.include_rows ? { rows } : {}),
    },
  };

  if (opts.session_id) {
    const matches = rowsForSession(rows, opts.session_id);
    out.session = {
      session_id: opts.session_id,
      already_processed: matches.length > 0,
      rows: matches,
      ...(matches.some((r) => typeof r === "string")
        ? { note: "A bare session id is the legacy format: it says the session was seen and nothing else. It carries no matter, hours, entry id or window." }
        : {}),
    };
  }

  if (opts.include_calibration !== false) {
    const calName = calibrationFileName(clioUserId);
    const cal = await readStateFile(calName);
    const text = cal.bytes ? cal.bytes.toString("utf8") : "";
    const truncated = text.length > MAX_CALIBRATION_READ;
    out.calibration = {
      file: calName,
      exists: cal.file_id !== null,
      ...(truncated
        ? { truncated: true, note: `Showing the most recent ${MAX_CALIBRATION_READ} characters of ${text.length}.` }
        : {}),
      text: truncated ? text.slice(-MAX_CALIBRATION_READ) : text,
    };
  }
  return out;
}

// ───── MCP registration ─────

function ok(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
}

function fail(err: any) {
  const status = err?.response?.status;
  return {
    content: [{
      type: "text" as const,
      text: JSON.stringify({
        error: true,
        message: err?.message ?? String(err),
        ...(status ? { box_status: status } : {}),
        instruction:
          "The time-capture state could not be read or written. Stop: do not draft or post a time entry with the dedup check skipped, and do not keep this state anywhere else.",
      }, null, 2),
    }],
    isError: true,
  };
}

const windowTime = z.string().nullable().optional();

export function registerTimeCaptureStateTools(server: McpServer): void {
  server.tool(
    "get_time_capture_state",
    "Read YOUR time-capture state from the firm's shared Box folder, for the clio-session-time-capture skill on a machine with no shell (e.g. Claude Desktop reporting that the Linux workspace is not available). Returns the firm's current date and time in Central (use firm_clock.date as today — no `date` command needed), your coverage record (processed-sessions-<your Clio user id>.json: row count, and for a session_id you pass, whether it was already processed and under what entry), and your calibration log. Always acts as the owner of the Clio token on this request and on that person's own files; it takes no user id. An error means the dedup log could not be read: stop, do not draft or post an entry.",
    {
      session_id: z.string().optional().describe("The session to check against the coverage record. Returns that session's rows and already_processed."),
      include_rows: z.boolean().optional().describe("Return every coverage row, not just the count. Default false; the file grows by a row per session."),
      include_calibration: z.boolean().optional().describe("Return the calibration log text. Default true."),
    },
    async (params: any) => {
      try {
        const clioUserId = await getActingClioUserId();
        return ok(await readState(clioUserId, params ?? {}));
      } catch (err: any) {
        return fail(err);
      }
    },
  );

  server.tool(
    "add_time_capture_state_row",
    "Append ONE row to YOUR time-capture state in the firm's shared Box folder — the no-shell route for clio-session-time-capture's Step 9, in place of download → edit by script → upload. kind=coverage records a session that was disposed of (billed, excluded, or dropped against an existing Clio entry) in processed-sessions-<your Clio user id>.json; kind=evidence records a session with real matter work that was NOT billed, in session-evidence-<id>-<date>.json, and never carries hours or a matter id; kind=calibration appends one estimate-vs-actual correction to calibration-log-<id>.md. Append only: the server reads the file fresh, carries every existing row forward, uploads conditionally on the version it read, and checks what Box stored. A row already present is reported, not written twice. This tool does NOT post time to Clio and is not approval to post — call it only after the entry's own outcome is settled (after create_time_entry succeeded, for a billed row). Acts as the owner of the Clio token on this request; it takes no user id.",
    {
      kind: z.enum(["coverage", "evidence", "calibration"]),
      session_id: z.string().optional().describe("coverage, evidence: the session this row is about."),
      date: z.string().optional().describe("coverage: the entry's activity date. evidence: the session's date. YYYY-MM-DD, America/Chicago."),
      state: z.enum(["billed", "excluded", "dropped_existing"]).optional().describe("coverage only."),
      matter_id: z.number().nullable().optional().describe("coverage only: the Clio matter id. Never on an evidence row."),
      hours: z.number().nullable().optional().describe("coverage only: the hours actually posted (a 0.2 multiple, at most 2.0, for billed). Never on an evidence row."),
      clio_entry_id: z.number().nullable().optional().describe("coverage only: the created entry (billed) or the existing entry the session was dropped against."),
      window_start: windowTime.describe("First of the timekeeper's own turns, ISO-8601 with offset, America/Chicago. null when the transcript carried no timestamps — never estimated."),
      window_end: windowTime.describe("Last of the timekeeper's own turns. null together with window_start."),
      date_basis: z.string().optional().describe("coverage only: how the activity date was established — the evidence it came from, or that it is the session anchor."),
      turn_count: z.number().optional().describe("evidence only: the number of the timekeeper's own turns."),
      matter_hint: z.object({ kind: z.enum(["calendar", "path", "name", "declared"]), value: z.string() }).optional().describe("evidence only: attribution evidence, not a resolved matter."),
      run_id: z.string().optional().describe("evidence only: the run that produced the row. Defaults to session:<session_id>."),
      entry: z.string().optional().describe("calibration only: the correction, as markdown — work description, your estimate, their actual, the gap, the lesson."),
    },
    async (params: any) => {
      try {
        const clioUserId = await getActingClioUserId();
        if (params.kind === "coverage") return ok(await appendCoverage(clioUserId, params));
        if (params.kind === "evidence") return ok(await appendEvidence(clioUserId, params));
        return ok(await appendCalibration(clioUserId, params.entry));
      } catch (err: any) {
        return fail(err);
      }
    },
  );
}
