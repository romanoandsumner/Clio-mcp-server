import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod/v4";
import { getContext } from "../auth/identity";
import { getTimeCaptureKey, insertTimeCaptureKey } from "../auth/vault";
import { boxDeleteFile, boxDownloadFile, boxListFolderFiles } from "../box/client";
import { getActingClioUserId } from "../clio/actingUser";
import { firmClock, readStateFile, stateFolderId, toJson, writeStateFile } from "./timeCaptureState";

/**
 * The daily time run with no shell.
 *
 * The daily run (clio-daily-time-run and the three skills it calls) needs a
 * shell for six things: the firm's date and each day's UTC bounds, the
 * timekeeper's HMAC secret and the keys made with it, listing and reading the
 * shared state folder, appending to it, counting a sent message's own
 * characters, and the private worksheet. A timekeeper whose machine cannot
 * start one (Windows on ARM) cannot run any of it.
 *
 * These tools do those six things on this server, for a timekeeper who has
 * opted in. Opting in is one field in their own daily-run config file in the
 * firm's User Config folder: `"key_store": "server"`. Nobody else's run
 * changes: without that field the key tools refuse, and the device secret
 * stays the only key.
 *
 * The key never leaves this process. It is generated here, stored encrypted
 * in the vault, and used only to compute HMAC-SHA256 digests in the formats
 * the engines already use. No tool returns it, and no tool takes a user id:
 * the timekeeper is whoever is signed in.
 */

export function userConfigFolderId(): string {
  return (process.env.TIME_CAPTURE_USER_CONFIG_FOLDER_ID || "434283393447").trim();
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const HEX64 = /^[0-9a-f]{64}$/;

function isRealDate(s: unknown): s is string {
  if (typeof s !== "string" || !DATE_RE.test(s)) return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

const addDays = (date: string, n: number) =>
  new Date(Date.parse(`${date}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

// ── Day bounds ──────────────────────────────────────────────────────────

function centralOffsetMinutes(at: Date): number {
  const zone = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", timeZoneName: "short" })
    .formatToParts(at)
    .find((p) => p.type === "timeZoneName")?.value;
  if (zone === "CDT") return -300;
  if (zone === "CST") return -360;
  throw new Error(`Firm clock unavailable: expected CDT or CST, the server resolved "${zone}".`);
}

/** The UTC instant of 00:00 Central on a date. */
function centralMidnightUtc(date: string): Date {
  // Midnight is never inside a daylight-saving change (those are at 02:00),
  // so one correction settles it.
  let guess = new Date(Date.parse(`${date}T00:00:00Z`) + 360 * 60000);
  const offset = centralOffsetMinutes(guess);
  guess = new Date(Date.parse(`${date}T00:00:00Z`) - offset * 60000);
  return guess;
}

const offsetText = (minutes: number) => (minutes === -300 ? "-05:00" : "-06:00");

/** One Central day as a half-open UTC window, with the offsets at each end. */
export function dayBounds(date: string) {
  if (!isRealDate(date)) throw new Error(`"${date}" is not a real YYYY-MM-DD date.`);
  const start = centralMidnightUtc(date);
  const end = centralMidnightUtc(addDays(date, 1));
  return {
    date,
    weekday: new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long" }).format(new Date(`${date}T12:00:00Z`)),
    utc_start: start.toISOString().replace(".000Z", "Z"),
    utc_end_exclusive: end.toISOString().replace(".000Z", "Z"),
    central_start: `${date}T00:00:00${offsetText(centralOffsetMinutes(start))}`,
    central_end_exclusive: `${addDays(date, 1)}T00:00:00${offsetText(centralOffsetMinutes(end))}`,
    hours: (end.getTime() - start.getTime()) / 3600000,
  };
}

/** A UTC instant as Central wall-clock time, for stamping a row. */
export function centralTime(instant: string) {
  if (typeof instant !== "string" || !/(Z|[+-]\d{2}:?\d{2})$/.test(instant.trim())) {
    throw new Error(`"${instant}" carries no UTC offset. Pass an ISO timestamp ending in Z or an offset.`);
  }
  const at = new Date(instant.trim());
  if (Number.isNaN(at.getTime())) throw new Error(`"${instant}" is not a timestamp.`);
  const offset = centralOffsetMinutes(at);
  const local = new Date(at.getTime() + offset * 60000).toISOString();
  return { instant, central: `${local.slice(0, 19)}${offsetText(offset)}`, central_date: local.slice(0, 10), zone: offset === -300 ? "CDT" : "CST" };
}

// ── The timekeeper's own daily-run config, and the opt-in ───────────────

export const dailyRunConfigName = (clioUserId: number) => `clio-daily-time-run_${clioUserId}.json`;

export interface DailyRunConfig {
  found: boolean;
  server_route: boolean;
  worksheet_folder_id: string | null;
  raw: Record<string, unknown> | null;
}

export async function readDailyRunConfig(clioUserId: number): Promise<DailyRunConfig> {
  const name = dailyRunConfigName(clioUserId);
  const file = await readStateFile(name, userConfigFolderId());
  if (!file.bytes) return { found: false, server_route: false, worksheet_folder_id: null, raw: null };
  let raw: any;
  try {
    raw = JSON.parse(file.bytes.toString("utf8"));
  } catch {
    throw new Error(`${name} is not valid JSON. Fix the file before running; nothing was changed.`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${name} is not a JSON object. Fix the file before running; nothing was changed.`);
  }
  const m = typeof raw.worksheet_dir === "string" ? /^box:(\d+)/.exec(raw.worksheet_dir.trim()) : null;
  return { found: true, server_route: raw.key_store === "server", worksheet_folder_id: m ? m[1] : null, raw };
}

function requireServerRoute(cfg: DailyRunConfig, clioUserId: number) {
  if (!cfg.server_route) {
    throw new Error(
      `The server-held key is not turned on for Clio user ${clioUserId}. It is on only when ` +
        `${dailyRunConfigName(clioUserId)} in the firm's User Config folder carries "key_store": "server". ` +
        `Without it this timekeeper's key is the secret on their own machine, and this server holds none.`,
    );
  }
}

// ── The key ─────────────────────────────────────────────────────────────

function vaultUserId(): string {
  const id = getContext()?.userId;
  if (!id) throw new Error("No signed-in platform user on this request.");
  return id;
}

const hmacHex = (keyHex: string, message: string) =>
  createHmac("sha256", Buffer.from(keyHex, "hex")).update(message, "utf8").digest("hex");

/** A short, stable label for a key that reveals nothing usable about it. */
export const keyLabel = (keyHex: string) => hmacHex(keyHex, "rs-time-capture-key-label/1").slice(0, 12);

export type KeyItem =
  | { kind: "rec_file"; id: string }
  | { kind: "rec_zoom"; id: string }
  | { kind: "mail"; id: string }
  | { kind: "docs"; folder_id: string; first_event_id: string; last_event_id: string }
  | { kind: "hub"; members: string[] };

const nonEmpty = (v: unknown, label: string): string => {
  if (typeof v !== "string" || v.trim() === "") throw new Error(`${label} is required.`);
  return v;
};

/** One evidence key, in the engines' own format. Pure. */
export function deriveKey(keyHex: string, item: any): string {
  switch (item?.kind) {
    case "rec_file":
      return `rec:${hmacHex(keyHex, nonEmpty(item.id, "rec_file id"))}`;
    case "rec_zoom":
      return `rec:${hmacHex(keyHex, `zoom|${nonEmpty(item.id, "rec_zoom id")}`)}`;
    case "mail":
      return `mail:${hmacHex(keyHex, nonEmpty(item.id, "mail id"))}`;
    case "docs":
      return `docs:${hmacHex(
        keyHex,
        [nonEmpty(item.folder_id, "docs folder_id"), nonEmpty(item.first_event_id, "docs first_event_id"), nonEmpty(item.last_event_id, "docs last_event_id")].join("|"),
      )}`;
    case "hub": {
      const members: unknown[] = Array.isArray(item.members) ? item.members : [];
      if (members.length === 0) throw new Error("hub members are required.");
      const sorted = members.map((m) => nonEmpty(m, "hub member")).sort();
      return `hub:${hmacHex(keyHex, sorted.join("|"))}`;
    }
    default:
      throw new Error(`Unknown key kind "${item?.kind}". Use rec_file, rec_zoom, mail, docs or hub.`);
  }
}

// ── State files this timekeeper may read ────────────────────────────────

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A file in the shared folder that belongs to this timekeeper (or to their Box user id). */
export function isOwnStateFile(name: string, clioUserId: number, boxUserId?: string): boolean {
  if (new RegExp(`[-_]${clioUserId}([-._]|$)`).test(name)) return true;
  if (boxUserId && new RegExp(`^doc-events-${esc(boxUserId)}-`).test(name)) return true;
  return false;
}

/** The firmwide Box-gather run records carry no timekeeper content; every engine reads them. */
const isFirmwideRunRecord = (name: string) => /^doc-runs-box_activity-[\w-]+\.json$/.test(name);

const fileDate = (name: string) => /(\d{4}-\d{2}-\d{2})/.exec(name)?.[1] ?? null;

const ROW_ARRAYS = ["rows", "events", "runs", "entries"];

function pickArray(doc: any): { key: string | null; rows: unknown[] | null } {
  if (Array.isArray(doc)) return { key: null, rows: doc };
  if (doc && typeof doc === "object") {
    for (const key of ROW_ARRAYS) if (Array.isArray(doc[key])) return { key, rows: doc[key] };
  }
  return { key: null, rows: null };
}

const MAX_READ_CHARS = 60000;

export async function readOwnFile(
  clioUserId: number,
  opts: { name: string; location?: "state" | "worksheet"; box_user_id?: string; actor_box_id?: string; offset?: number; limit?: number },
) {
  const name = String(opts.name ?? "");
  if (!/^[\w][\w .()-]*\.(json|md|csv)$/.test(name)) throw new Error(`"${name}" is not a state file name.`);
  let folderId = stateFolderId();
  if (opts.location === "worksheet") {
    folderId = await worksheetFolder(clioUserId);
    if (!isOwnStateFile(name, clioUserId)) throw new Error(`${name} is not this timekeeper's worksheet.`);
  } else if (!isOwnStateFile(name, clioUserId, opts.box_user_id) && !isFirmwideRunRecord(name)) {
    throw new Error(`${name} belongs to another timekeeper. This tool reads only your own state files.`);
  }
  const file = await readStateFile(name, folderId);
  if (!file.bytes) return { name, exists: false };
  const text = file.bytes.toString("utf8");
  if (!name.endsWith(".json")) {
    const start = Math.max(0, opts.offset ?? 0);
    const slice = text.slice(start, start + MAX_READ_CHARS);
    return {
      name, exists: true, file_id: file.file_id, version: file.etag, chars_total: text.length, text: slice,
      next_offset: start + slice.length < text.length ? start + slice.length : null,
    };
  }
  let doc: any;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error(`${name} is not valid JSON. Do not write to it; report it.`);
  }
  const { key, rows } = pickArray(doc);
  if (!rows) return { name, exists: true, file_id: file.file_id, version: file.etag, content: doc };
  const filtered = opts.actor_box_id
    ? rows.filter((r: any) => String(r?.actor_box_id ?? r?.actor ?? "") === String(opts.actor_box_id))
    : rows;
  const start = Math.max(0, opts.offset ?? 0);
  const cap = Math.min(Math.max(1, opts.limit ?? 500), 2000);
  const page: unknown[] = [];
  let chars = 0;
  for (const row of filtered.slice(start, start + cap)) {
    const len = JSON.stringify(row).length;
    if (page.length > 0 && chars + len > MAX_READ_CHARS) break;
    page.push(row);
    chars += len;
  }
  const header = key && !Array.isArray(doc) ? Object.fromEntries(Object.entries(doc).filter(([k]) => k !== key)) : {};
  return {
    name, exists: true, file_id: file.file_id, version: file.etag,
    header, array_field: key, rows_total: rows.length,
    rows_after_filter: filtered.length,
    ...(opts.actor_box_id ? { dropped_other_actor: rows.length - filtered.length } : {}),
    offset: start, rows: page,
    next_offset: start + page.length < filtered.length ? start + page.length : null,
  };
}

// ── Appending to the shared state ───────────────────────────────────────

export type RecordKind = "day_events" | "mail_events" | "day_run" | "mail_run" | "hub_run" | "hub_ledger";

const SNAPSHOT_SOURCES: Record<string, string[]> = {
  day_events: ["plaud", "zoom", "clio_calendar"],
  mail_events: ["sent_email"],
};
const BASES = ["measured", "inferred_span", "inferred_attention", "unit", "plan"];
const FORBIDDEN_ROW_FIELDS = ["hours", "estimate", "proposed", "matter_id"];
const CONTENT_ATTRS = ["body", "text", "content", "subject", "preview", "transcript", "summary", "snippet", "to", "cc", "bcc", "recipients", "name", "title"];
const LEDGER_STATES = ["billed", "declined", "deferred", "excluded"];
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** Validate one evidence row for a dated snapshot (shared/evidence-schema.md, version 1). */
export function validateSnapshotRow(kind: "day_events" | "mail_events", date: string, runId: string, input: any): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Each row must be an object.");
  const at = `row ${JSON.stringify(input.key ?? "?")}`;
  for (const f of FORBIDDEN_ROW_FIELDS) {
    if (f in input) throw new Error(`${at}: an evidence row must not carry "${f}". Only the hub estimates and resolves matters.`);
  }
  if (input.schema !== undefined && input.schema !== 1) throw new Error(`${at}: unknown schema version ${input.schema}.`);
  const key = nonEmpty(input.key, `${at}: key`);
  const source = input.source;
  if (!SNAPSHOT_SOURCES[kind].includes(source)) {
    throw new Error(`${at}: source "${source}" does not belong in a ${kind} snapshot (${SNAPSHOT_SOURCES[kind].join(", ")}).`);
  }
  if (source === "sent_email" && !/^mail:[0-9a-f]{64}$/.test(key)) throw new Error(`${at}: a sent message is keyed mail:<64 hex>, from get_time_capture_keys. A raw message id never appears.`);
  if ((source === "plaud" || source === "zoom") && !/^rec:[0-9a-f]{64}$/.test(key)) throw new Error(`${at}: a recording is keyed rec:<64 hex>, from get_time_capture_keys. A raw file or meeting id never appears.`);
  if (source === "clio_calendar" && !/^cal:\d+$/.test(key)) throw new Error(`${at}: a calendar row is keyed cal:<entry id>.`);
  if (input.role !== "candidate" && input.role !== "corroborant") throw new Error(`${at}: role must be candidate or corroborant.`);
  if (input.role === "candidate" && !BASES.includes(input.basis)) throw new Error(`${at}: a candidate needs a basis (${BASES.join(", ")}).`);
  if (input.role === "corroborant" && input.basis !== undefined) throw new Error(`${at}: a corroborant carries no basis.`);
  if (input.date !== date) throw new Error(`${at}: its date is ${input.date}, and this snapshot is ${date}. Bucket by the Central date first.`);
  if (typeof input.start !== "string" || !ISO_RE.test(input.start) || typeof input.end !== "string" || !ISO_RE.test(input.end)) {
    throw new Error(`${at}: start and end must be ISO-8601 with an offset.`);
  }
  if (input.basis === "measured" && !(Number.isInteger(input.duration_ms) && input.duration_ms >= 0)) throw new Error(`${at}: a measured row needs duration_ms, the source's own measurement.`);
  if (input.basis !== "measured" && input.duration_ms !== undefined) throw new Error(`${at}: only a measured row carries duration_ms.`);
  nonEmpty(String(input.actor ?? ""), `${at}: actor`);
  if (input.attrs !== undefined) {
    if (!input.attrs || typeof input.attrs !== "object" || Array.isArray(input.attrs)) throw new Error(`${at}: attrs must be an object.`);
    for (const k of Object.keys(input.attrs)) {
      if (CONTENT_ATTRS.includes(k.toLowerCase())) throw new Error(`${at}: attrs.${k} is content. A row carries metadata only.`);
    }
    if (JSON.stringify(input.attrs).length > 2000) throw new Error(`${at}: attrs is too large to be metadata.`);
  }
  if (input.matter_hint !== undefined) {
    const h = input.matter_hint;
    if (!h || typeof h !== "object" || !["calendar", "path", "name", "declared"].includes(h.kind) || typeof h.value !== "string" || h.value.length > 300) {
      throw new Error(`${at}: matter_hint is {kind: calendar|path|name|declared, value}.`);
    }
  }
  return { ...input, schema: 1, run_id: runId };
}

function validateRunRecord(input: any): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("A run record must be an object.");
  nonEmpty(input.run_id, "run_id");
  nonEmpty(input.started_at, "started_at");
  return input;
}

function validateLedgerRow(month: string, input: any): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("A ledger row must be an object.");
  const at = `ledger row ${JSON.stringify(input.block_key ?? "?")}`;
  nonEmpty(input.block_key, `${at}: block_key`);
  nonEmpty(input.run_id, `${at}: run_id`);
  if (!isRealDate(input.date)) throw new Error(`${at}: date must be a real YYYY-MM-DD date.`);
  if (!input.date.startsWith(month)) throw new Error(`${at}: its date ${input.date} is not in ${month}. A ledger is partitioned by the work date's month.`);
  if (!LEDGER_STATES.includes(input.state)) throw new Error(`${at}: state must be one of ${LEDGER_STATES.join(", ")}.`);
  if (!Array.isArray(input.members) || input.members.length === 0 || input.members.some((m: unknown) => typeof m !== "string")) {
    throw new Error(`${at}: members must list the evidence keys in the block.`);
  }
  if (input.state === "billed" && (input.clio_entry_id === undefined || input.clio_entry_id === null)) throw new Error(`${at}: a billed row needs the clio_entry_id it produced.`);
  return input;
}

const FILE_FOR: Record<RecordKind, (uid: number, part: string) => string> = {
  day_events: (uid, date) => `day-events-${uid}-${date}.json`,
  mail_events: (uid, date) => `mail-events-${uid}-${date}.json`,
  day_run: (uid, month) => `day-runs-${uid}-${month}.json`,
  mail_run: (uid, month) => `mail-runs-${uid}-${month}.json`,
  hub_run: (uid, month) => `hub-runs-${uid}-${month}.json`,
  hub_ledger: (uid, month) => `hub-ledger-${uid}-${month}.json`,
};

function parseJsonFile(bytes: Buffer | null, name: string): any {
  if (!bytes) return null;
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error(`${name} is not valid JSON. Nothing was changed; report the file rather than overwriting it.`);
  }
}

/** What a dry run reports in place of a write result. */
const DRY = { dry_run: true, written: false, note: "Dry run: the records were validated and merged against the current file, and nothing was written." };

export async function addRecords(
  clioUserId: number,
  input: { kind: RecordKind; date?: string; month?: string; run_id?: string; records: unknown[]; dry_run?: boolean },
) {
  const dry = !!input.dry_run;
  const records = Array.isArray(input.records) ? input.records : [];
  const kind = input.kind;
  if (!(kind in FILE_FOR)) throw new Error(`Unknown kind "${kind}".`);

  if (kind === "day_events" || kind === "mail_events") {
    const date = input.date;
    if (!isRealDate(date)) throw new Error("date is required for a snapshot, as a real YYYY-MM-DD date (Central).");
    const runId = nonEmpty(input.run_id, "run_id");
    const rows = records.map((r) => validateSnapshotRow(kind, date, runId, r));
    const seen = new Set<string>();
    for (const r of rows) {
      if (seen.has(r.key as string)) throw new Error(`Two rows in this call share the key ${r.key}.`);
      seen.add(r.key as string);
    }
    const name = FILE_FOR[kind](clioUserId, date);
    const prior = await readStateFile(name);
    const doc = parseJsonFile(prior.bytes, name);
    if (doc !== null && (typeof doc !== "object" || !Array.isArray(doc.rows))) {
      throw new Error(`${name} is not a {"schema", "run_id", "rows"} snapshot. Nothing was changed; report the file.`);
    }
    const existing: any[] = doc?.rows ?? [];
    // A snapshot is never downgraded: every key an earlier run wrote stays.
    // A key seen again takes this run's row; a key this run did not see is kept.
    const merged = existing.map((old) => rows.find((r) => r.key === old?.key) ?? old);
    const known = new Set(existing.map((o) => o?.key));
    const added = rows.filter((r) => !known.has(r.key as string));
    merged.push(...added);
    if (merged.length < existing.length) throw new Error(`${name}: the merge would drop rows. Nothing was changed.`);
    const written = dry ? DRY : await writeStateFile(name, prior, toJson({ schema: 1, run_id: runId, rows: merged }));
    return {
      file: name, ...written, rows_before: existing.length, rows_after: merged.length,
      added: added.length, refreshed: rows.length - added.length, kept_from_earlier_runs: existing.length - (rows.length - added.length),
    };
  }

  const month = input.month;
  if (typeof month !== "string" || !MONTH_RE.test(month)) throw new Error("month is required for a run record or ledger row, as YYYY-MM.");
  if (records.length === 0) throw new Error("records is empty; there is nothing to append.");
  const name = FILE_FOR[kind](clioUserId, month);
  const field = kind === "hub_ledger" ? "rows" : "runs";
  const incoming = records.map((r) => (kind === "hub_ledger" ? validateLedgerRow(month, r) : validateRunRecord(r)));
  const prior = await readStateFile(name);
  const doc = parseJsonFile(prior.bytes, name);
  if (doc !== null && (typeof doc !== "object" || !Array.isArray(doc[field]))) {
    throw new Error(`${name} has no "${field}" list. Nothing was changed; report the file.`);
  }
  const existing: any[] = doc?.[field] ?? [];
  if (kind !== "hub_ledger") {
    // A rerun is a new run: an earlier record is never rewritten.
    const ids = new Set(existing.map((r) => r?.run_id));
    const batch = new Set<string>();
    for (const r of incoming) {
      const id = r.run_id as string;
      if (ids.has(id) || batch.has(id)) throw new Error(`${name} already holds run_id ${id}. A rerun gets a new run_id; an earlier record is never replaced.`);
      batch.add(id);
    }
  }
  const next = { ...(doc ?? { user_id: clioUserId, month }), [field]: [...existing, ...incoming] };
  if (next[field].length < existing.length) throw new Error(`${name}: the append would drop records. Nothing was changed.`);
  const written = dry ? DRY : await writeStateFile(name, prior, toJson(next));
  return { file: name, ...written, records_before: existing.length, records_after: next[field].length, appended: incoming.length };
}

// ── Pruning old snapshots ───────────────────────────────────────────────

export const SNAPSHOT_KEEP_DAYS = 14;

const PRUNE_BUDGET_MS = 20000;

export async function pruneSnapshots(clioUserId: number, opts: { dry_run?: boolean; budget_ms?: number }) {
  const today = firmClock().date;
  const cutoff = addDays(today, -SNAPSHOT_KEEP_DAYS);
  const own = new RegExp(`^(day-events|mail-events)-${clioUserId}-(\\d{4}-\\d{2}-\\d{2})\\.json$`);
  const files = await boxListFolderFiles(stateFolderId());
  const old = files.filter((f) => {
    const m = own.exec(f.name);
    return !!m && m[2] < cutoff;
  });
  const deleted: string[] = [];
  const failed: { name: string; error: string }[] = [];
  const notAttempted: string[] = [];
  if (!opts.dry_run) {
    // A backlog can be far larger than one connector call can wait for.
    // Stop starting deletes once the budget is spent and say what is left,
    // so the caller gets an answer instead of a dropped connection.
    const stopAt = Date.now() + (opts.budget_ms ?? PRUNE_BUDGET_MS);
    for (const f of old) {
      if (Date.now() >= stopAt) {
        notAttempted.push(f.name);
        continue;
      }
      try {
        await boxDeleteFile(f.id);
        deleted.push(f.name);
      } catch (err: any) {
        failed.push({ name: f.name, error: err?.message ?? String(err) });
      }
    }
  }
  return {
    today, keep_days: SNAPSHOT_KEEP_DAYS, cutoff_date: cutoff, dry_run: !!opts.dry_run,
    older_than_cutoff: old.map((f) => f.name), deleted, failed,
    not_attempted: notAttempted,
    ...(notAttempted.length ? { call_again: `${notAttempted.length} snapshot(s) were not reached in this call's time budget. Call this tool again to continue.` } : {}),
    note: "Only this timekeeper's day-events and mail-events snapshots are pruned. Ledgers, run records and coverage are never deleted.",
  };
}

// ── The private worksheet ───────────────────────────────────────────────

async function worksheetFolder(clioUserId: number): Promise<string> {
  const cfg = await readDailyRunConfig(clioUserId);
  if (!cfg.worksheet_folder_id) {
    throw new Error(
      `${dailyRunConfigName(clioUserId)} names no Box worksheet folder. Set "worksheet_dir" to "box:<folder id>" for a private folder in the timekeeper's own Box.`,
    );
  }
  if (cfg.worksheet_folder_id === stateFolderId() || cfg.worksheet_folder_id === userConfigFolderId()) {
    throw new Error("The worksheet folder is a shared firm folder. A worksheet holds a day's matters and narratives; it goes in a private folder only.");
  }
  return cfg.worksheet_folder_id;
}

const MAX_WORKSHEET_BYTES = 1_500_000;

export async function writeWorksheet(clioUserId: number, input: { date: string; worksheet: unknown; dry_run?: boolean }) {
  if (!isRealDate(input.date)) throw new Error("date must be a real YYYY-MM-DD date.");
  const ws = input.worksheet;
  if (!ws || typeof ws !== "object") throw new Error("worksheet must be a JSON object or list.");
  const folderId = await worksheetFolder(clioUserId);
  const name = `hub-worksheet-${clioUserId}-${input.date}.json`;
  const bytes = toJson(ws);
  if (bytes.length > MAX_WORKSHEET_BYTES) throw new Error("The worksheet is too large to store in one file.");
  const prior = await readStateFile(name, folderId);
  const written = input.dry_run ? DRY : await writeStateFile(name, prior, bytes, folderId);
  return { file: name, folder_id: folderId, replaced_earlier_version: !!prior.file_id, ...written };
}

// ── Counting a sent message's own characters ────────────────────────────

const ENTITIES: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'", rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', ndash: "-", mdash: "-", hellip: "..." };

export function htmlToText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(style|script|head|title)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<(br|hr)\b[^>]*>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote)\s*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (whole, code: string) => {
      const c = code.toLowerCase();
      if (c in ENTITIES) return ENTITIES[c];
      if (c.startsWith("#x")) return String.fromCodePoint(parseInt(c.slice(2), 16) || 32);
      if (c.startsWith("#")) return String.fromCodePoint(parseInt(c.slice(1), 10) || 32);
      return whole;
    });
}

const HEADER_LINE = /^\s*(sent|date|to|subject|cc)\s*:/i;

/** Index of the first line that opens a quoted thread, or -1. */
function quotedThreadStart(lines: string[]): number {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (/^-{2,}\s*(original|forwarded) message\s*-{2,}$/i.test(line)) return i;
    if (/^on\b.{4,300}\bwrote:$/i.test(line)) return i;
    if (/^on\b/i.test(line) && i + 1 < lines.length && /\bwrote:$/i.test(lines[i + 1].trim()) && (line.length + lines[i + 1].length) < 400) return i;
    if (/^from\s*:/i.test(line)) {
      const next = lines.slice(i + 1, i + 6).filter((l) => l.trim() !== "");
      if (next.slice(0, 4).some((l) => HEADER_LINE.test(l))) return i;
    }
  }
  return -1;
}

const CONFIDENTIALITY = /confidentiality (notice|statement)|this (e-?mail|message|communication)[^.]{0,120}(confidential|privileged)|intended (only|solely) for the (use of the )?(individual|person|addressee|recipient)/i;

/** Index of the first line of the signature / confidentiality block, or -1. */
function signatureStart(lines: string[], markers: string[]): number {
  const wanted = markers.map((m) => m.trim().toLowerCase()).filter((m) => m.length >= 3);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    if (raw === "-- " || line === "--") return i;
    if (CONFIDENTIALITY.test(line)) return i;
    const lower = line.toLowerCase();
    if (wanted.some((m) => lower === m || lower.startsWith(`${m},`) || lower.startsWith(`${m} |`))) return i;
  }
  return -1;
}

export type CountBasis = "unique_body" | "body_cut" | "body_cut_sig_stripped";

/**
 * The character count of a message's own text. `kind` says what the caller
 * read: `unique_body` (Graph's uniqueBody: the quoted thread is already gone)
 * or `body` (the whole body: cut it at the first quoted-reply separator).
 * Pure; the text is not kept.
 */
export function countOwnText(body: string, kind: "unique_body" | "body", signatureMarkers: string[] = []): { char_count: number; char_count_basis: CountBasis } {
  const text = /<[a-z!/][^>]*>/i.test(body) ? htmlToText(body) : body;
  let lines = text.replace(/\r\n?/g, "\n").split("\n");
  let basis: CountBasis = "unique_body";
  if (kind === "body") {
    const q = quotedThreadStart(lines);
    if (q >= 0) lines = lines.slice(0, q);
    basis = "body_cut";
    const s = signatureStart(lines, signatureMarkers);
    if (s >= 0) {
      lines = lines.slice(0, s);
      basis = "body_cut_sig_stripped";
    }
  }
  const collapsed = lines.join(" ").replace(/[\s ​]+/g, " ").trim();
  return { char_count: [...collapsed].length, char_count_basis: basis };
}

// ── Run context: clock, bounds, opt-in, key, own files ──────────────────

export async function runContext(clioUserId: number, opts: { dates?: string[]; box_user_id?: string; files_since?: string; timestamps?: string[] }) {
  const clock = firmClock();
  const dates = opts.dates ?? [];
  if (dates.length > 31) throw new Error("At most 31 dates per call.");
  const stamps = opts.timestamps ?? [];
  if (stamps.length > 300) throw new Error("At most 300 timestamps per call.");
  const cfg = await readDailyRunConfig(clioUserId);
  let key: { held_on_server: boolean; label: string | null } = { held_on_server: false, label: null };
  if (cfg.server_route) {
    const k = await getTimeCaptureKey(vaultUserId());
    key = { held_on_server: !!k, label: k ? keyLabel(k) : null };
  }
  const since = opts.files_since ?? addDays(clock.date, -21);
  if (!isRealDate(since)) throw new Error("files_since must be a real YYYY-MM-DD date.");
  const all = await boxListFolderFiles(stateFolderId());
  const own = all
    .filter((f) => isOwnStateFile(f.name, clioUserId, opts.box_user_id))
    .filter((f) => {
      // A dated snapshot older than the window is left out; monthly and undated files always show.
      const d = fileDate(f.name);
      return !d || d >= since;
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  const docRuns = all.filter((f) => isFirmwideRunRecord(f.name) && (fileDate(f.name) ?? "") >= since).map((f) => f.name).sort();
  return {
    firm_clock: clock,
    clio_user_id: clioUserId,
    yesterday: addDays(clock.date, -1),
    day_bounds: dates.map(dayBounds),
    central_times: stamps.map(centralTime),
    server_route: {
      on: cfg.server_route,
      config_file: dailyRunConfigName(clioUserId),
      config_found: cfg.found,
      worksheet_folder_id: cfg.worksheet_folder_id,
      key,
    },
    config: cfg.raw,
    state_folder_id: stateFolderId(),
    state_folder_files_total: all.length,
    files_since: since,
    own_files: own.map((f) => ({ name: f.name, file_id: f.id, size: f.size, modified_at: f.modified_at })),
    firmwide_doc_run_records: docRuns,
  };
}

// ── Tool registration ───────────────────────────────────────────────────

function ok(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
}

function fail(err: any, instruction: string) {
  const status = err?.response?.status;
  return {
    content: [{
      type: "text" as const,
      text: JSON.stringify({ error: true, message: err?.message ?? String(err), ...(status ? { box_status: status } : {}), instruction }, null, 2),
    }],
    isError: true,
  };
}

const STOP_STATE =
  "The time-capture state could not be read or written. Stop this step: do not keep the state anywhere else, and do not report the run as complete.";
const STOP_KEY =
  "No key was produced. Stop: do not invent a key, do not use a raw id as a key, and do not write a row for this evidence.";

const keyItem = z.object({
  kind: z.enum(["rec_file", "rec_zoom", "mail", "docs", "hub"]).describe("rec_file: a recording file id. rec_zoom: a Zoom meeting uuid. mail: a sent message's id. docs: a document cluster. hub: a fused block."),
  id: z.string().optional().describe("For rec_file, rec_zoom and mail: the source's own id. It is used to compute the key and is not stored."),
  folder_id: z.string().optional().describe("docs only."),
  first_event_id: z.string().optional().describe("docs only."),
  last_event_id: z.string().optional().describe("docs only."),
  members: z.array(z.string()).optional().describe("hub only: the block's member evidence keys, in any order (the server sorts them)."),
});

export function registerTimeCaptureDailyTools(server: McpServer): void {
  server.tool(
    "get_time_capture_run_context",
    "Start of a daily time run on a machine with no shell (no working Bash or Linux workspace). Returns, for the signed-in timekeeper: the firm's current date and time in Central (CDT or CST), each requested date's UTC bounds (for mailbox, calendar and recording queries), any requested UTC timestamps converted to Central, whether the server-held key is turned on for them and whether one exists, their own daily-run config, and the names of their own files in the shared Time Capture State folder. Use it in place of the shell's date command, UTC arithmetic and folder listing. Read-only.",
    {
      dates: z.array(z.string()).optional().describe("Central dates (YYYY-MM-DD) to return UTC bounds for. Up to 31."),
      box_user_id: z.string().optional().describe("The timekeeper's Box user id from their roster row, so their doc-events snapshots are listed too."),
      files_since: z.string().optional().describe("List dated snapshots from this date on. Defaults to 21 days back. Monthly and undated files are always listed."),
      timestamps: z.array(z.string()).optional().describe("UTC instants (ISO, ending in Z or an offset) to convert to Central wall-clock time, such as a calendar entry's or a recording's start. Returned as central_times, in order. Up to 300."),
    },
    async (params) => {
      try {
        return ok(await runContext(await getActingClioUserId(), params));
      } catch (err: any) {
        return fail(err, STOP_STATE);
      }
    },
  );

  server.tool(
    "get_time_capture_file",
    "Read one of the signed-in timekeeper's own files from the shared Time Capture State folder (a dated snapshot, a run record, a ledger, a coverage or calibration file), or their private hub worksheet, on a machine with no shell. Rows come back in pages. Another timekeeper's file is refused. Read-only.",
    {
      name: z.string().describe("The exact file name, from get_time_capture_run_context.own_files."),
      location: z.enum(["state", "worksheet"]).optional().describe("state (default): the shared state folder. worksheet: the timekeeper's private worksheet folder."),
      box_user_id: z.string().optional().describe("The timekeeper's own Box user id, required to read their doc-events-<box user id>-<date>.json."),
      actor_box_id: z.string().optional().describe("Keep only rows whose actor is this Box user id; the count of dropped rows is reported."),
      offset: z.number().int().min(0).optional().describe("Row (or character, for a text file) to start from. Use next_offset from the last page."),
      limit: z.number().int().min(1).max(2000).optional().describe("Rows per page. Default 500; a page also stops at about 60,000 characters."),
    },
    async (params) => {
      try {
        return ok(await readOwnFile(await getActingClioUserId(), params));
      } catch (err: any) {
        return fail(err, STOP_STATE);
      }
    },
  );

  server.tool(
    "create_time_capture_key",
    "One-time setup for a timekeeper whose machine has no shell and whose daily-run config carries \"key_store\": \"server\": generate their time-capture key on this server and store it encrypted. The key is never returned, shown or logged. Refuses when the server route is not turned on for them, when they already have a key, and when their state files already hold rows keyed by a device secret (a second key would re-propose billed work). Never call this to replace or rotate a key.",
    {},
    async () => {
      try {
        const clioUserId = await getActingClioUserId();
        requireServerRoute(await readDailyRunConfig(clioUserId), clioUserId);
        const userId = vaultUserId();
        const have = await getTimeCaptureKey(userId);
        if (have) return ok({ created: false, already_exists: true, key_label: keyLabel(have), note: "This timekeeper already has a server-held key. It was not changed." });
        const keyed = new RegExp(`^(day-events|mail-events|day-ledger|doc-ledger|hub-ledger)-${clioUserId}-`);
        const prior = (await boxListFolderFiles(stateFolderId())).filter((f) => keyed.test(f.name)).map((f) => f.name);
        if (prior.length > 0) {
          throw new Error(
            `Clio user ${clioUserId} already has ${prior.length} keyed state file(s) (for example ${prior[0]}), written with the secret on their own machine. ` +
              "A new key would not match them and billed work would be proposed again. No key was created.",
          );
        }
        const keyHex = randomBytes(32).toString("hex");
        const inserted = await insertTimeCaptureKey(userId, keyHex);
        const stored = await getTimeCaptureKey(userId);
        if (!stored) throw new Error("The key was not stored. Nothing was changed.");
        return ok({
          created: inserted, key_label: keyLabel(stored),
          note: "The key is held on the server, encrypted, and is used only to compute evidence keys. It cannot be read back. Do not create another.",
        });
      } catch (err: any) {
        return fail(err, STOP_KEY);
      }
    },
  );

  server.tool(
    "get_time_capture_keys",
    "Compute time-capture evidence keys with the signed-in timekeeper's server-held key, in the engines' own formats: rec:HMAC-SHA256(key, file id), rec:HMAC-SHA256(key, \"zoom|\" + meeting uuid), mail:HMAC-SHA256(key, message id), docs:HMAC-SHA256(key, folder_id|first_event_id|last_event_id), hub:HMAC-SHA256(key, sorted member keys joined by |). Use it in place of the shell's HMAC step on a machine with no shell. Only for a timekeeper whose daily-run config carries \"key_store\": \"server\"; refuses otherwise. The ids are not stored and the key is never returned. Read-only.",
    {
      items: z.array(keyItem).min(1).max(300).describe("What to key. Results come back in the same order."),
    },
    async (params) => {
      try {
        const clioUserId = await getActingClioUserId();
        requireServerRoute(await readDailyRunConfig(clioUserId), clioUserId);
        const keyHex = await getTimeCaptureKey(vaultUserId());
        if (!keyHex) throw new Error("This timekeeper has no server-held key yet. Run create_time_capture_key once, with the timekeeper present, then run this again.");
        if (!HEX64.test(keyHex)) throw new Error("The stored key is not in the expected form. Stop and report it; do not create another.");
        return ok({
          key_source: "server_vault",
          key_label: keyLabel(keyHex),
          keys: params.items.map((item, index) => ({ index, kind: item.kind, key: deriveKey(keyHex, item) })),
        });
      } catch (err: any) {
        return fail(err, STOP_KEY);
      }
    },
  );

  server.tool(
    "add_time_capture_records",
    "Append to the signed-in timekeeper's own daily-run files in the shared Time Capture State folder, on a machine with no shell. kind day_events / mail_events: merge evidence rows into that date's snapshot (a key seen again is refreshed, a key from an earlier run is always kept, so a snapshot is never downgraded). kind day_run / mail_run / hub_run: append one run record to the month's file (a run_id already present is refused: a rerun is a new run). kind hub_ledger: append ledger rows to the month's file. The server re-reads the file immediately before writing, keeps every earlier row, and refuses the write if another run wrote in between. Rows are validated against the evidence schema: no hours, no matter id, no content.",
    {
      kind: z.enum(["day_events", "mail_events", "day_run", "mail_run", "hub_run", "hub_ledger"]),
      date: z.string().optional().describe("day_events / mail_events: the snapshot's Central date, YYYY-MM-DD."),
      month: z.string().optional().describe("day_run / mail_run / hub_run / hub_ledger: YYYY-MM. For a ledger, the month of the work date."),
      run_id: z.string().optional().describe("day_events / mail_events: this gather's run_id, stamped on every row. An empty records list with a run_id records that the date was gathered and nothing was found."),
      records: z.array(z.record(z.string(), z.any())).max(400).describe("Evidence rows, run records or ledger rows, as the skill defines them."),
      dry_run: z.boolean().optional().describe("true: validate the records and merge them against the current file, report what would be written, write nothing."),
    },
    async (params) => {
      try {
        return ok(await addRecords(await getActingClioUserId(), params));
      } catch (err: any) {
        return fail(err, STOP_STATE);
      }
    },
  );

  server.tool(
    "delete_time_capture_snapshots",
    "Prune the signed-in timekeeper's own dated evidence snapshots (day-events and mail-events) older than 14 days from the shared Time Capture State folder, as the gather's retention step requires, on a machine with no shell. The 14 days are counted on the firm's Central clock and cannot be shortened. Ledgers, run records, coverage and other timekeepers' files are never touched. One call deletes for about 20 seconds; with a large backlog it returns not_attempted and is called again until that list is empty.",
    {
      dry_run: z.boolean().optional().describe("true: list what would be deleted, delete nothing."),
    },
    async (params) => {
      try {
        return ok(await pruneSnapshots(await getActingClioUserId(), params));
      } catch (err: any) {
        return fail(err, STOP_STATE);
      }
    },
  );

  server.tool(
    "set_time_capture_worksheet",
    "Save the hub's worksheet for a date to the signed-in timekeeper's private Box folder (the \"worksheet_dir\": \"box:<folder id>\" in their daily-run config), on a machine with no shell. Refuses a shared firm folder. Read it back with get_time_capture_file, location worksheet.",
    {
      date: z.string().describe("The run date the worksheet is named for, YYYY-MM-DD."),
      worksheet: z.record(z.string(), z.any()).describe("The worksheet, as the synthesizer defines it."),
      dry_run: z.boolean().optional().describe("true: check the folder and the worksheet, write nothing."),
    },
    async (params) => {
      try {
        return ok(await writeWorksheet(await getActingClioUserId(), params));
      } catch (err: any) {
        return fail(err, STOP_STATE);
      }
    },
  );

  server.tool(
    "get_sent_mail_char_counts",
    "Count the characters of sent messages' own text, for the sent-email spoke on a machine with no shell. Prefer the Outlook connector's count_sent_email_own_text, which counts by message id so no text passes through the conversation; use this only when that tool is absent. For each message pass the text you read: kind unique_body (Graph uniqueBody) is counted as is; kind body (a whole body) is cut at the first quoted-reply separator and the signature / confidentiality block is dropped. HTML is stripped and whitespace collapsed. Returns integers and the basis only. The text is used for the count and discarded: it is not stored, logged or returned. Read-only.",
    {
      messages: z.array(z.object({
        ref: z.string().describe("Your own label for the message (for example its evidence key). Returned with the count."),
        kind: z.enum(["unique_body", "body"]),
        text: z.string().max(400000).describe("The message text or HTML."),
      })).min(1).max(60),
      signature_markers: z.array(z.string()).max(8).optional().describe("Lines that open the sender's signature block, such as their name as it appears in their signature. kind body only."),
    },
    async (params) => {
      try {
        return ok({
          counts: params.messages.map((m) => ({ ref: m.ref, ...countOwnText(m.text, m.kind, params.signature_markers ?? []) })),
          note: "Write the integer and the basis on the row. The text was not kept.",
        });
      } catch (err: any) {
        return fail(err, "No count was produced. Write char_count null with char_count_basis \"unavailable\" for these messages; never estimate a count.");
      }
    },
  );
}
