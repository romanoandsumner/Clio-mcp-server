import { describe, it, expect, beforeEach, vi } from "vitest";
import { createHash, createHmac } from "node:crypto";

// The daily-run tools do, on the server, what the daily time run otherwise
// needs a shell for. These tests run the real logic against an in-memory Box
// and an in-memory vault, so no request leaves the process.

const STATE = "404689214176";
const CONFIG = "434283393447";
const PRIVATE = "445000000001";

const box = vi.hoisted(() => ({
  files: new Map<string, { id: string; folder: string; name: string; bytes: Buffer; etag: number }>(),
  nextId: 100,
  uploads: [] as { name: string; folder?: string; ifMatch?: string }[],
  deleted: [] as string[],
  raceOnNextUpload: false,
}));
const vault = vi.hoisted(() => ({ keys: new Map<string, string>(), inserts: 0 }));

vi.mock("../src/box/client", () => {
  const meta = (f: { id: string; name: string; bytes: Buffer; etag: number }) => ({
    id: f.id,
    name: f.name,
    size: f.bytes.length,
    sha1: createHash("sha1").update(f.bytes).digest("hex"),
    etag: String(f.etag),
  });
  const byId = (id: string) => [...box.files.values()].find((f) => f.id === id);
  return {
    boxFindFileInFolder: vi.fn(async (folder: string, name: string) => box.files.get(`${folder}/${name}`)?.id ?? null),
    boxGetFileMeta: vi.fn(async (id: string) => meta(byId(id)!)),
    boxDownloadFile: vi.fn(async (id: string) => Buffer.from(byId(id)!.bytes)),
    boxUploadFile: vi.fn(async (bytes: Buffer, name: string, folder: string) => {
      box.uploads.push({ name, folder });
      const f = { id: String(box.nextId++), folder, name, bytes: Buffer.from(bytes), etag: 0 };
      box.files.set(`${folder}/${name}`, f);
      return meta(f);
    }),
    boxUploadNewVersion: vi.fn(async (bytes: Buffer, name: string, id: string, ifMatch?: string) => {
      box.uploads.push({ name, ifMatch });
      const f = byId(id)!;
      if (box.raceOnNextUpload) {
        box.raceOnNextUpload = false;
        f.etag += 1;
      }
      if (ifMatch !== undefined && ifMatch !== String(f.etag)) {
        throw Object.assign(new Error("Precondition Failed"), { response: { status: 412 } });
      }
      f.bytes = Buffer.from(bytes);
      f.etag += 1;
      return meta(f);
    }),
    boxDeleteFile: vi.fn(async (id: string) => {
      const f = byId(id)!;
      box.deleted.push(f.name);
      box.files.delete(`${f.folder}/${f.name}`);
    }),
    boxListFolderFiles: vi.fn(async (folder: string) =>
      [...box.files.values()]
        .filter((f) => f.folder === folder)
        .map((f) => ({ id: f.id, name: f.name, size: f.bytes.length, modified_at: null })),
    ),
  };
});

vi.mock("../src/clio/actingUser", () => ({ getActingClioUserId: vi.fn(async () => 111) }));
vi.mock("../src/auth/identity", () => ({ getContext: () => ({ userId: "vault-user-1" }) }));
vi.mock("../src/auth/vault", () => ({
  getTimeCaptureKey: vi.fn(async (userId: string) => vault.keys.get(userId) ?? null),
  insertTimeCaptureKey: vi.fn(async (userId: string, key: string) => {
    if (vault.keys.has(userId)) return false;
    vault.inserts += 1;
    vault.keys.set(userId, key);
    return true;
  }),
}));

import { centralTime,
  dayBounds,
  deriveKey,
  keyLabel,
  isOwnStateFile,
  validateSnapshotRow,
  addRecords,
  readOwnFile,
  pruneSnapshots,
  writeWorksheet,
  countOwnText,
  htmlToText,
  runContext,
  registerTimeCaptureDailyTools,
} from "../src/tools/timeCaptureDaily";

const seed = (folder: string, name: string, content: unknown) =>
  box.files.set(`${folder}/${name}`, {
    id: String(box.nextId++), folder, name, etag: 3,
    bytes: Buffer.from(typeof content === "string" ? content : JSON.stringify(content)),
  });
const stored = (folder: string, name: string) => JSON.parse(box.files.get(`${folder}/${name}`)!.bytes.toString("utf8"));
const optIn = (extra: Record<string, unknown> = {}) =>
  seed(CONFIG, "clio-daily-time-run_111.json", { key_store: "server", worksheet_dir: `box:${PRIVATE} (private)`, ...extra });

const KEY = "ab".repeat(32);
const hmac = (msg: string) => createHmac("sha256", Buffer.from(KEY, "hex")).update(msg).digest("hex");

const mailRow = (n: number, extra: Record<string, unknown> = {}) => ({
  key: `mail:${String(n).padStart(64, "0")}`,
  source: "sent_email",
  role: "candidate",
  basis: "unit",
  date: "2026-12-04",
  start: "2026-12-04T09:00:00-06:00",
  end: "2026-12-04T09:00:00-06:00",
  actor: "someone@example.com",
  attrs: { recipient_count: 1, external_domains: ["example.org"], has_attachments: false, char_count: 120, char_count_basis: "body_cut" },
  ...extra,
});

// Collect the registered tools so the handlers can be called directly.
function tools() {
  const map = new Map<string, (params: any) => Promise<any>>();
  registerTimeCaptureDailyTools({ tool: (name: string, _d: string, _s: unknown, fn: any) => map.set(name, fn) } as any);
  return map;
}
const call = async (name: string, params: any = {}) => {
  const res = await tools().get(name)!(params);
  return { isError: !!res.isError, body: JSON.parse(res.content[0].text) };
};

beforeEach(() => {
  box.files.clear();
  box.uploads.length = 0;
  box.deleted.length = 0;
  box.nextId = 100;
  box.raceOnNextUpload = false;
  vault.keys.clear();
  vault.inserts = 0;
});

describe("day bounds", () => {
  it("gives a winter day its CST window", () => {
    expect(dayBounds("2026-12-04")).toMatchObject({
      utc_start: "2026-12-04T06:00:00Z",
      utc_end_exclusive: "2026-12-05T06:00:00Z",
      central_start: "2026-12-04T00:00:00-06:00",
      weekday: "Friday",
      hours: 24,
    });
  });

  it("gives a summer day its CDT window", () => {
    expect(dayBounds("2026-07-15")).toMatchObject({ utc_start: "2026-07-15T05:00:00Z", utc_end_exclusive: "2026-07-16T05:00:00Z" });
  });

  it("handles the 23-hour and 25-hour days", () => {
    expect(dayBounds("2026-03-08")).toMatchObject({ utc_start: "2026-03-08T06:00:00Z", utc_end_exclusive: "2026-03-09T05:00:00Z", hours: 23 });
    expect(dayBounds("2026-11-01")).toMatchObject({ utc_start: "2026-11-01T05:00:00Z", utc_end_exclusive: "2026-11-02T06:00:00Z", hours: 25 });
  });

  it("refuses a date that is not a real day", () => {
    expect(() => dayBounds("2026-02-30")).toThrow(/real/);
  });
});

describe("key derivation", () => {
  it("matches the engines' formats exactly", () => {
    expect(deriveKey(KEY, { kind: "mail", id: "AAMk-1" })).toBe(`mail:${hmac("AAMk-1")}`);
    expect(deriveKey(KEY, { kind: "rec_file", id: "f9" })).toBe(`rec:${hmac("f9")}`);
    expect(deriveKey(KEY, { kind: "rec_zoom", id: "uu==" })).toBe(`rec:${hmac("zoom|uu==")}`);
    expect(deriveKey(KEY, { kind: "docs", folder_id: "7", first_event_id: "a", last_event_id: "b" })).toBe(`docs:${hmac("7|a|b")}`);
  });

  it("sorts a block's members, so order does not change the key", () => {
    const a = deriveKey(KEY, { kind: "hub", members: ["mail:b", "cal:2", "rec:a"] });
    expect(a).toBe(`hub:${hmac("cal:2|mail:b|rec:a")}`);
    expect(deriveKey(KEY, { kind: "hub", members: ["rec:a", "mail:b", "cal:2"] })).toBe(a);
  });

  it("refuses an empty id rather than keying nothing", () => {
    expect(() => deriveKey(KEY, { kind: "mail", id: "" })).toThrow(/required/);
    expect(() => deriveKey(KEY, { kind: "hub", members: [] })).toThrow(/required/);
    expect(() => deriveKey(KEY, { kind: "slack", id: "x" })).toThrow(/Unknown key kind/);
  });

  it("labels a key without revealing it", () => {
    expect(keyLabel(KEY)).toMatch(/^[0-9a-f]{12}$/);
    expect(KEY).not.toContain(keyLabel(KEY));
  });
});

describe("the key tools", () => {
  it("refuse a timekeeper who has not opted in", async () => {
    seed(CONFIG, "clio-daily-time-run_111.json", { secret_file: "C:\\somewhere" });
    const made = await call("create_time_capture_key");
    expect(made.isError).toBe(true);
    expect(made.body.message).toMatch(/not turned on/);
    vault.keys.set("vault-user-1", KEY);
    const keys = await call("get_time_capture_keys", { items: [{ kind: "mail", id: "x" }] });
    expect(keys.isError).toBe(true);
    expect(vault.inserts).toBe(0);
  });

  it("create one key, once, and never return it", async () => {
    optIn();
    const first = await call("create_time_capture_key");
    expect(first.body.created).toBe(true);
    const key = vault.keys.get("vault-user-1")!;
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(first.body)).not.toContain(key);
    const again = await call("create_time_capture_key");
    expect(again.body).toMatchObject({ created: false, already_exists: true });
    expect(vault.keys.get("vault-user-1")).toBe(key);
    expect(vault.inserts).toBe(1);
  });

  it("refuse to create a key over state keyed by a device secret", async () => {
    optIn();
    seed(STATE, "mail-events-111-2026-12-01.json", { schema: 1, run_id: "r", rows: [] });
    const res = await call("create_time_capture_key");
    expect(res.isError).toBe(true);
    expect(res.body.message).toMatch(/already has 1 keyed state file/);
    expect(vault.inserts).toBe(0);
  });

  it("return keys in order, and never the key itself", async () => {
    optIn();
    vault.keys.set("vault-user-1", KEY);
    const res = await call("get_time_capture_keys", { items: [{ kind: "mail", id: "m1" }, { kind: "rec_zoom", id: "z1" }] });
    expect(res.body.keys.map((k: any) => k.key)).toEqual([`mail:${hmac("m1")}`, `rec:${hmac("zoom|z1")}`]);
    expect(JSON.stringify(res.body)).not.toContain(KEY);
  });

  it("stop when no key exists yet", async () => {
    optIn();
    const res = await call("get_time_capture_keys", { items: [{ kind: "mail", id: "m1" }] });
    expect(res.isError).toBe(true);
    expect(res.body.message).toMatch(/create_time_capture_key/);
    expect(res.body.instruction).toMatch(/do not invent a key/);
  });
});

describe("whose file is whose", () => {
  it("matches the timekeeper's own files and no one else's", () => {
    expect(isOwnStateFile("mail-events-111-2026-12-04.json", 111)).toBe(true);
    expect(isOwnStateFile("processed-sessions-111.json", 111)).toBe(true);
    expect(isOwnStateFile("clio-daily-time-run_111.json", 111)).toBe(true);
    expect(isOwnStateFile("mail-events-1112-2026-12-04.json", 111)).toBe(false);
    expect(isOwnStateFile("mail-events-2111-2026-12-04.json", 111)).toBe(false);
    expect(isOwnStateFile("doc-events-555-2026-12-04.json", 111)).toBe(false);
    expect(isOwnStateFile("doc-events-555-2026-12-04.json", 111, "555")).toBe(true);
  });

  it("refuses to read another timekeeper's file", async () => {
    seed(STATE, "hub-ledger-222-2026-12.json", { rows: [] });
    await expect(readOwnFile(111, { name: "hub-ledger-222-2026-12.json" })).rejects.toThrow(/another timekeeper/);
    await expect(readOwnFile(111, { name: "../x.json" })).rejects.toThrow(/not a state file name/);
  });

  it("reads a snapshot in pages and filters doc events to one actor", async () => {
    seed(STATE, "doc-events-555-2026-12-04.json", {
      schema: "rs.doc-activity.events/1",
      events: [{ event_id: "1", actor_box_id: "555" }, { event_id: "2", actor_box_id: "999" }, { event_id: "3", actor_box_id: "555" }],
    });
    const page = await readOwnFile(111, { name: "doc-events-555-2026-12-04.json", box_user_id: "555", actor_box_id: "555", limit: 1 });
    expect(page).toMatchObject({ rows_total: 3, rows_after_filter: 2, dropped_other_actor: 1, next_offset: 1, array_field: "events" });
    expect((page as any).rows).toEqual([{ event_id: "1", actor_box_id: "555" }]);
    expect(await readOwnFile(111, { name: "day-runs-111-2026-12.json" })).toEqual({ name: "day-runs-111-2026-12.json", exists: false });
  });

  it("reads a firmwide Box-gather run record", async () => {
    seed(STATE, "doc-runs-box_activity-2026-12-06-220233Z.json", { run_id: "x" });
    expect(await readOwnFile(111, { name: "doc-runs-box_activity-2026-12-06-220233Z.json" })).toMatchObject({ content: { run_id: "x" } });
  });
});

describe("snapshot rows", () => {
  it("accepts a schema row and stamps the run", () => {
    expect(validateSnapshotRow("mail_events", "2026-12-04", "run-1", mailRow(1))).toMatchObject({ schema: 1, run_id: "run-1" });
  });

  it("refuses a number, a matter, content, a raw id, and the wrong day", () => {
    const bad = (extra: Record<string, unknown>, re: RegExp) =>
      expect(() => validateSnapshotRow("mail_events", "2026-12-04", "r", mailRow(1, extra))).toThrow(re);
    bad({ hours: 0.2 }, /must not carry "hours"/);
    bad({ matter_id: 5 }, /must not carry "matter_id"/);
    bad({ attrs: { subject: "Re: the estate" } }, /is content/);
    bad({ key: "mail:AAMkADUw" }, /raw message id never appears/);
    bad({ date: "2026-12-05" }, /Bucket by the Central date/);
    bad({ source: "clio_calendar" }, /does not belong in a mail_events snapshot/);
    bad({ duration_ms: 5 }, /only a measured row/);
    expect(() =>
      validateSnapshotRow("day_events", "2026-12-04", "r", { ...mailRow(1), key: "rec:12345", source: "zoom", basis: "measured", duration_ms: 60000 }),
    ).toThrow(/raw file or meeting id never appears/);
  });
});

describe("appending records", () => {
  it("creates a snapshot, then merges without ever dropping an earlier row", async () => {
    const first = await addRecords(111, { kind: "mail_events", date: "2026-12-04", run_id: "run-1", records: [mailRow(1), mailRow(2)] });
    expect(first).toMatchObject({ rows_before: 0, rows_after: 2, added: 2 });
    const second = await addRecords(111, {
      kind: "mail_events", date: "2026-12-04", run_id: "run-2",
      records: [mailRow(2, { attrs: { char_count: 999, char_count_basis: "body_cut" } }), mailRow(3)],
    });
    expect(second).toMatchObject({ rows_before: 2, rows_after: 3, added: 1, refreshed: 1, kept_from_earlier_runs: 1 });
    const doc = stored(STATE, "mail-events-111-2026-12-04.json");
    expect(doc.run_id).toBe("run-2");
    expect(doc.rows.map((r: any) => r.run_id)).toEqual(["run-1", "run-2", "run-2"]);
    expect(doc.rows[1].attrs.char_count).toBe(999);
    expect(box.uploads[1].ifMatch).toBe("0");
  });

  it("records an empty date as gathered with nothing found, and keeps earlier rows on an empty rerun", async () => {
    await addRecords(111, { kind: "day_events", date: "2026-12-05", run_id: "run-1", records: [] });
    expect(stored(STATE, "day-events-111-2026-12-05.json")).toEqual({ schema: 1, run_id: "run-1", rows: [] });
    await addRecords(111, { kind: "mail_events", date: "2026-12-04", run_id: "run-1", records: [mailRow(1)] });
    await addRecords(111, { kind: "mail_events", date: "2026-12-04", run_id: "run-2", records: [] });
    expect(stored(STATE, "mail-events-111-2026-12-04.json").rows).toHaveLength(1);
  });

  it("writes nothing when one row in the batch is bad", async () => {
    await expect(
      addRecords(111, { kind: "mail_events", date: "2026-12-04", run_id: "r", records: [mailRow(1), mailRow(2, { estimate: 1 })] }),
    ).rejects.toThrow(/estimate/);
    expect(box.uploads).toHaveLength(0);
  });

  it("appends run records and refuses to reuse a run_id", async () => {
    seed(STATE, "hub-runs-111-2026-12.json", { user_id: 111, month: "2026-12", runs: [{ run_id: "hub-1", started_at: "t" }] });
    const res = await addRecords(111, { kind: "hub_run", month: "2026-12", records: [{ run_id: "hub-2", started_at: "t2", status: "INCOMPLETE" }] });
    expect(res).toMatchObject({ records_before: 1, records_after: 2, appended: 1 });
    await expect(addRecords(111, { kind: "hub_run", month: "2026-12", records: [{ run_id: "hub-1", started_at: "t3" }] })).rejects.toThrow(/new run_id/);
    expect(stored(STATE, "hub-runs-111-2026-12.json").runs.map((r: any) => r.run_id)).toEqual(["hub-1", "hub-2"]);
  });

  it("starts a month's file with its header", async () => {
    await addRecords(111, { kind: "day_run", month: "2026-12", records: [{ run_id: "d1", started_at: "t" }] });
    expect(stored(STATE, "day-runs-111-2026-12.json")).toMatchObject({ user_id: 111, month: "2026-12", runs: [{ run_id: "d1" }] });
  });

  it("appends ledger rows and holds them to the four states", async () => {
    const row = { date: "2026-12-04", block_key: "mail:x", members: ["mail:x"], state: "billed", matter_id: 9, hours_approved: 0.2, clio_entry_id: 77, run_id: "hub-1" };
    await addRecords(111, { kind: "hub_ledger", month: "2026-12", records: [row] });
    await addRecords(111, { kind: "hub_ledger", month: "2026-12", records: [{ ...row, block_key: "cal:1", members: ["cal:1"], state: "declined", clio_entry_id: undefined }] });
    expect(stored(STATE, "hub-ledger-111-2026-12.json").rows).toHaveLength(2);
    const bad = (extra: Record<string, unknown>, re: RegExp) =>
      expect(addRecords(111, { kind: "hub_ledger", month: "2026-12", records: [{ ...row, ...extra }] })).rejects.toThrow(re);
    await bad({ state: "done" }, /state must be one of/);
    await bad({ clio_entry_id: null }, /needs the clio_entry_id/);
    await bad({ date: "2026-11-30" }, /not in 2026-12/);
    await bad({ members: [] }, /members/);
  });

  it("refuses the write when another run wrote in between", async () => {
    seed(STATE, "mail-runs-111-2026-12.json", { user_id: 111, month: "2026-12", runs: [] });
    box.raceOnNextUpload = true;
    await expect(addRecords(111, { kind: "mail_run", month: "2026-12", records: [{ run_id: "m1", started_at: "t" }] })).rejects.toThrow(/written by another run/);
    expect(stored(STATE, "mail-runs-111-2026-12.json").runs).toHaveLength(0);
  });

  it("will not overwrite a file it cannot parse", async () => {
    seed(STATE, "hub-ledger-111-2026-12.json", "{not json");
    await expect(
      addRecords(111, { kind: "hub_ledger", month: "2026-12", records: [{ date: "2026-12-04", block_key: "k", members: ["k"], state: "excluded", run_id: "r" }] }),
    ).rejects.toThrow(/not valid JSON/);
    expect(box.uploads).toHaveLength(0);
  });
});

describe("pruning", () => {
  it("deletes only this timekeeper's old snapshots", async () => {
    const today = new Date().toISOString().slice(0, 10);
    for (const name of [
      "day-events-111-2020-01-01.json",
      "mail-events-111-2020-01-02.json",
      `mail-events-111-${today}.json`,
      "mail-events-222-2020-01-01.json",
      "hub-ledger-111-2020-01.json",
      "session-evidence-111-2020-01-01.json",
    ]) seed(STATE, name, {});
    const dry = await pruneSnapshots(111, { dry_run: true });
    expect(dry.older_than_cutoff).toEqual(["day-events-111-2020-01-01.json", "mail-events-111-2020-01-02.json"]);
    expect(box.deleted).toHaveLength(0);
    const res = await pruneSnapshots(111, {});
    expect(res.deleted).toEqual(["day-events-111-2020-01-01.json", "mail-events-111-2020-01-02.json"]);
    expect(box.files.size).toBe(4);
  });
});

describe("pruning a backlog", () => {
  it("stops at its time budget and says what is left", async () => {
    for (let d = 1; d <= 5; d++) seed(STATE, `day-events-111-2020-01-0${d}.json`, {});
    const first = await pruneSnapshots(111, { budget_ms: 0 });
    expect(first.deleted).toHaveLength(0);
    expect(first.not_attempted).toHaveLength(5);
    expect((first as any).call_again).toMatch(/Call this tool again/);
    const second = await pruneSnapshots(111, {});
    expect(second.deleted).toHaveLength(5);
    expect(second.not_attempted).toHaveLength(0);
    expect((second as any).call_again).toBeUndefined();
  });
});

describe("a dry run", () => {
  it("validates and merges, and writes nothing", async () => {
    await addRecords(111, { kind: "mail_events", date: "2026-12-04", run_id: "run-1", records: [mailRow(1)] });
    const before = box.uploads.length;
    const res = await addRecords(111, { kind: "mail_events", date: "2026-12-04", run_id: "run-2", records: [mailRow(1), mailRow(2)], dry_run: true });
    expect(res).toMatchObject({ dry_run: true, written: false, rows_before: 1, rows_after: 2, added: 1, refreshed: 1 });
    const run = await addRecords(111, { kind: "mail_run", month: "2026-12", records: [{ run_id: "r1", started_at: "2026-12-07T09:00:00-06:00" }], dry_run: true });
    expect(run).toMatchObject({ dry_run: true, records_before: 0, records_after: 1 });
    optIn();
    const ws = await writeWorksheet(111, { date: "2026-12-07", worksheet: { rows: [] }, dry_run: true });
    expect(ws).toMatchObject({ dry_run: true, written: false, folder_id: PRIVATE });
    expect(box.uploads.length).toBe(before);
    expect(stored(STATE, "mail-events-111-2026-12-04.json").rows).toHaveLength(1);
  });

  it("still refuses a bad row", async () => {
    await expect(addRecords(111, { kind: "mail_events", date: "2026-12-04", run_id: "run-1", records: [{ key: "nope" }], dry_run: true })).rejects.toThrow();
  });
});

describe("Central time for a UTC instant", () => {
  it("converts across the day line in winter and summer", () => {
    expect(centralTime("2026-12-05T04:40:00Z")).toMatchObject({ central: "2026-12-04T22:40:00-06:00", central_date: "2026-12-04", zone: "CST" });
    expect(centralTime("2026-07-01T15:00:00.000Z")).toMatchObject({ central: "2026-07-01T10:00:00-05:00", zone: "CDT" });
    expect(centralTime("2026-12-04T22:40:00-06:00").central).toBe("2026-12-04T22:40:00-06:00");
  });

  it("refuses a time with no offset, which could be read either way", () => {
    expect(() => centralTime("2026-12-05T04:40:00")).toThrow(/no UTC offset/);
    expect(() => centralTime("tomorrowZ")).toThrow(/not a timestamp/);
  });
});

describe("the private worksheet", () => {
  it("is written to the private folder and read back from it", async () => {
    optIn();
    const res = await writeWorksheet(111, { date: "2026-12-07", worksheet: { rows: [{ block_key: "k" }] } });
    expect(res).toMatchObject({ file: "hub-worksheet-111-2026-12-07.json", folder_id: PRIVATE, replaced_earlier_version: false });
    expect(box.uploads[0].folder).toBe(PRIVATE);
    expect(await readOwnFile(111, { name: "hub-worksheet-111-2026-12-07.json", location: "worksheet" })).toMatchObject({ rows: [{ block_key: "k" }] });
  });

  it("is refused a shared folder, or no folder", async () => {
    seed(CONFIG, "clio-daily-time-run_111.json", { key_store: "server", worksheet_dir: `box:${STATE}` });
    await expect(writeWorksheet(111, { date: "2026-12-07", worksheet: {} })).rejects.toThrow(/shared firm folder/);
    seed(CONFIG, "clio-daily-time-run_111.json", { key_store: "server", worksheet_dir: "C:\\Users\\x" });
    await expect(writeWorksheet(111, { date: "2026-12-07", worksheet: {} })).rejects.toThrow(/names no Box worksheet folder/);
  });
});

describe("counting a sent message's own text", () => {
  it("counts a unique body as it is, HTML stripped", () => {
    expect(countOwnText("<p>Hello&nbsp;there,</p><p>See   attached.</p>", "unique_body")).toEqual({ char_count: 26, char_count_basis: "unique_body" });
  });

  it("cuts a whole body at an Outlook reply header", () => {
    const body = "Thanks, will do.\n\nFrom: Someone Else <a@b.com>\nSent: Monday\nTo: Me\nSubject: RE: x\n\nA very long earlier message here.";
    expect(countOwnText(body, "body")).toEqual({ char_count: 16, char_count_basis: "body_cut" });
  });

  it("cuts at an 'On ... wrote:' line, including a wrapped one", () => {
    expect(countOwnText("Agreed.\n\nOn Mon, Dec 7, 2026 at 9:00 AM A B <a@b.com> wrote:\n> earlier", "body").char_count).toBe(7);
    expect(countOwnText("Agreed.\n\nOn Mon, Dec 7, 2026 at 9:00 AM A B\n<a@b.com> wrote:\n> earlier", "body").char_count).toBe(7);
  });

  it("does not cut on a sentence that merely starts with From", () => {
    expect(countOwnText("From: the look of it, we are fine.\nMore text.", "body").char_count).toBe(45);
  });

  it("drops the signature and the confidentiality block", () => {
    const body = "Please see the attached order.\n\nPat Example\nParalegal\nExample Firm\n\nCONFIDENTIALITY NOTICE: This email is privileged.";
    expect(countOwnText(body, "body", ["Pat Example"])).toEqual({ char_count: 30, char_count_basis: "body_cut_sig_stripped" });
    expect(countOwnText(body, "body")).toEqual({ char_count: 65, char_count_basis: "body_cut_sig_stripped" });
  });

  it("strips style blocks and decodes entities", () => {
    expect(htmlToText("<style>p{color:red}</style><div>A &amp; B&#39;s</div>").trim()).toBe("A & B's");
  });

  it("returns integers and never the text", async () => {
    const res = await call("get_sent_mail_char_counts", { messages: [{ ref: "mail:1", kind: "body", text: "A privileged sentence." }] });
    expect(res.body.counts).toEqual([{ ref: "mail:1", char_count: 22, char_count_basis: "body_cut" }]);
    expect(JSON.stringify(res.body)).not.toContain("privileged sentence");
  });
});

describe("run context", () => {
  it("reports the clock, bounds, opt-in, key and only this timekeeper's files", async () => {
    optIn();
    vault.keys.set("vault-user-1", KEY);
    seed(STATE, "hub-ledger-111-2026-12.json", {});
    seed(STATE, "mail-events-111-2020-01-01.json", {});
    seed(STATE, "hub-ledger-222-2026-12.json", {});
    seed(STATE, "doc-events-555-2099-01-01.json", {});
    const ctx = await runContext(111, { dates: ["2026-12-04"], box_user_id: "555" });
    expect(ctx.firm_clock.zone).toMatch(/^C[DS]T$/);
    expect(ctx.day_bounds[0].utc_start).toBe("2026-12-04T06:00:00Z");
    expect(ctx.server_route).toMatchObject({ on: true, worksheet_folder_id: PRIVATE, key: { held_on_server: true, label: keyLabel(KEY) } });
    expect(ctx.own_files.map((f) => f.name)).toEqual(["doc-events-555-2099-01-01.json", "hub-ledger-111-2026-12.json"]);
    expect(JSON.stringify(ctx)).not.toContain(KEY);
  });

  it("says the route is off when the config does not turn it on", async () => {
    vault.keys.set("vault-user-1", KEY);
    const ctx = await runContext(111, {});
    expect(ctx.server_route).toMatchObject({ on: false, config_found: false, key: { held_on_server: false, label: null } });
  });
});

describe("tool surface", () => {
  it("registers the daily-run tools and takes no user id anywhere", () => {
    const names: string[] = [];
    const schemas: Record<string, unknown>[] = [];
    registerTimeCaptureDailyTools({
      tool: (name: string, _d: string, schema: Record<string, unknown>) => {
        names.push(name);
        schemas.push(schema);
      },
    } as any);
    expect(names).toEqual([
      "get_time_capture_run_context",
      "get_time_capture_file",
      "create_time_capture_key",
      "get_time_capture_keys",
      "add_time_capture_records",
      "delete_time_capture_snapshots",
      "set_time_capture_worksheet",
      "get_sent_mail_char_counts",
    ]);
    for (const s of schemas) expect(Object.keys(s).some((k) => /user_id$/.test(k) && k !== "box_user_id")).toBe(false);
  });
});
