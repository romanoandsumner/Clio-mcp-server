import { describe, it, expect, beforeEach, vi } from "vitest";
import { createHash } from "node:crypto";

// The time-capture state tools read and append the firm's shared Box files
// for a caller with no shell. These tests run the real append logic against
// an in-memory Box, so no request leaves the process.

const sha1 = (b: Buffer) => createHash("sha1").update(b).digest("hex");

const box = vi.hoisted(() => ({
  files: new Map<string, { id: string; name: string; bytes: Buffer; etag: number }>(),
  nextId: 100,
  uploads: [] as { name: string; ifMatch?: string }[],
  // Simulate another run writing between this run's read and its write.
  raceOnNextUpload: false,
  corruptNextUpload: false,
}));

vi.mock("../src/box/client", () => {
  const meta = (f: { id: string; name: string; bytes: Buffer; etag: number }, bytes = f.bytes) => ({
    id: f.id,
    name: f.name,
    size: bytes.length,
    sha1: createHash("sha1").update(bytes).digest("hex"),
    etag: String(f.etag),
  });
  const byId = (id: string) => [...box.files.values()].find((f) => f.id === id);
  return {
    boxFindFileInFolder: vi.fn(async (_folder: string, name: string) => box.files.get(name)?.id ?? null),
    boxGetFileMeta: vi.fn(async (id: string) => meta(byId(id)!)),
    boxDownloadFile: vi.fn(async (id: string) => Buffer.from(byId(id)!.bytes)),
    boxUploadFile: vi.fn(async (bytes: Buffer, name: string) => {
      box.uploads.push({ name });
      const f = { id: String(box.nextId++), name, bytes: Buffer.from(bytes), etag: 0 };
      box.files.set(name, f);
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
      if (box.corruptNextUpload) {
        box.corruptNextUpload = false;
        return meta(f, Buffer.from("something else"));
      }
      return meta(f);
    }),
  };
});

vi.mock("../src/clio/actingUser", () => ({
  getActingClioUserId: vi.fn(async () => 111),
}));

import {
  firmClock,
  isBillableIncrement,
  validateCoverageRow,
  buildEvidenceRow,
  appendCoverage,
  appendEvidence,
  appendCalibration,
  readState,
  registerTimeCaptureStateTools,
} from "../src/tools/timeCaptureState";

const seed = (name: string, content: string) =>
  box.files.set(name, { id: String(box.nextId++), name, bytes: Buffer.from(content), etag: 3 });
const stored = (name: string) => JSON.parse(box.files.get(name)!.bytes.toString("utf8"));

const billed = {
  session_id: "sess-A",
  date: "2026-12-07",
  state: "billed",
  matter_id: 5001,
  hours: 0.6,
  clio_entry_id: 9001,
  window_start: "2026-12-07T09:00:00-06:00",
  window_end: "2026-12-07T09:40:00-06:00",
};

beforeEach(() => {
  box.files.clear();
  box.uploads.length = 0;
  box.nextId = 100;
  box.raceOnNextUpload = false;
  box.corruptNextUpload = false;
});

describe("firm clock", () => {
  it("reports Central standard time in winter", () => {
    const c = firmClock(new Date("2026-12-15T12:00:00Z"));
    expect(c).toMatchObject({ date: "2026-12-15", time: "06:00:00", zone: "CST", iso: "2026-12-15T06:00:00-06:00" });
  });

  it("keeps an evening on its own day, where UTC has already rolled over", () => {
    const c = firmClock(new Date("2026-09-24T02:54:00Z"));
    expect(c).toMatchObject({ date: "2026-09-23", time: "21:54:00", zone: "CDT" });
  });

  it("is on standard time just after the fall-back", () => {
    expect(firmClock(new Date("2026-11-01T07:30:00Z"))).toMatchObject({ date: "2026-11-01", time: "01:30:00", zone: "CST" });
  });
});

describe("coverage row validation", () => {
  it("accepts only 0.2 multiples from 0.2 to 2.0 as billed hours", () => {
    expect([0.2, 0.6, 1.4, 2.0].every(isBillableIncrement)).toBe(true);
    expect([0.1, 0.3, 0.5, 2.2, 0].some(isBillableIncrement)).toBe(false);
    expect(() => validateCoverageRow({ ...billed, hours: 0.5 })).toThrow(/0\.2 multiple/);
    expect(() => validateCoverageRow({ ...billed, hours: 2.4 })).toThrow(/0\.2 multiple/);
  });

  it("requires the Clio entry a billed or dropped row points at", () => {
    expect(() => validateCoverageRow({ ...billed, clio_entry_id: null })).toThrow(/clio_entry_id/);
    expect(() =>
      validateCoverageRow({ session_id: "s", date: "2026-12-07", state: "dropped_existing" }),
    ).toThrow(/existing entry/);
  });

  it("takes a null window, and refuses half of one", () => {
    const row = validateCoverageRow({ ...billed, window_start: null, window_end: null });
    expect(row.window_start).toBeNull();
    expect(() => validateCoverageRow({ ...billed, window_end: null })).toThrow(/both ends/);
    expect(() => validateCoverageRow({ ...billed, window_start: "9am", window_end: "10am" })).toThrow(/ISO-8601/);
  });

  it("refuses a date that is not a real day", () => {
    expect(() => validateCoverageRow({ ...billed, date: "2026-02-30" })).toThrow(/real YYYY-MM-DD/);
  });

  it("lets an excluded session carry no matter, hours or entry", () => {
    expect(validateCoverageRow({ session_id: "s", date: "2026-12-07", state: "excluded" })).toMatchObject({
      matter_id: null,
      hours: null,
      clio_entry_id: null,
    });
  });
});

describe("appending a coverage row", () => {
  it("creates the file for a timekeeper who has none", async () => {
    const out = await appendCoverage(111, billed);
    expect(out).toMatchObject({ written: true, created_file: true, row_count_before: 0, row_count_after: 1 });
    expect(stored("processed-sessions-111.json")).toEqual([billed]);
  });

  it("carries every existing row forward, legacy bare ids included, and uploads against the version it read", async () => {
    seed("processed-sessions-111.json", JSON.stringify(["legacy-1", { session_id: "old", state: "billed", clio_entry_id: 1 }]));
    const out = await appendCoverage(111, billed);
    expect(out).toMatchObject({ written: true, created_file: false, row_count_before: 2, row_count_after: 3 });
    expect(stored("processed-sessions-111.json")).toEqual([
      "legacy-1",
      { session_id: "old", state: "billed", clio_entry_id: 1 },
      billed,
    ]);
    expect(box.uploads).toEqual([{ name: "processed-sessions-111.json", ifMatch: "3" }]);
  });

  it("does not write the same session and entry twice", async () => {
    await appendCoverage(111, billed);
    const again = await appendCoverage(111, billed);
    expect(again).toMatchObject({ written: false, reason: "already_recorded", row_count: 1 });
    expect(box.uploads).toHaveLength(1);
  });

  it("keeps two rows for a session split across two matters", async () => {
    await appendCoverage(111, billed);
    const second = await appendCoverage(111, { ...billed, matter_id: 5002, clio_entry_id: 9002, hours: 0.4 });
    expect(second).toMatchObject({ written: true, row_count_after: 2, other_rows_for_session: 1 });
  });

  it("writes only the caller's own file", async () => {
    seed("processed-sessions-222.json", JSON.stringify([{ session_id: "theirs" }]));
    await appendCoverage(111, billed);
    expect(stored("processed-sessions-222.json")).toEqual([{ session_id: "theirs" }]);
  });

  it("refuses a file that is not a JSON array, and changes nothing", async () => {
    seed("processed-sessions-111.json", '{"oops": true}');
    await expect(appendCoverage(111, billed)).rejects.toThrow(/not a JSON array/);
    seed("processed-sessions-111.json", "not json");
    await expect(appendCoverage(111, billed)).rejects.toThrow(/not valid JSON/);
    expect(box.uploads).toHaveLength(0);
  });

  it("stops when another run wrote between the read and the write", async () => {
    seed("processed-sessions-111.json", JSON.stringify([{ session_id: "old", clio_entry_id: 1 }]));
    box.raceOnNextUpload = true;
    await expect(appendCoverage(111, billed)).rejects.toThrow(/written by another run/);
    expect(stored("processed-sessions-111.json")).toEqual([{ session_id: "old", clio_entry_id: 1 }]);
  });

  it("says so when Box stored different bytes than were sent", async () => {
    seed("processed-sessions-111.json", "[]");
    box.corruptNextUpload = true;
    await expect(appendCoverage(111, billed)).rejects.toThrow(/sha1 mismatch/);
  });
});

describe("evidence rows for an unlogged session", () => {
  const evidence = {
    session_id: "sess-B",
    date: "2026-12-07",
    window_start: "2026-12-07T13:00:00-06:00",
    window_end: "2026-12-07T13:30:00-06:00",
    turn_count: 7,
    matter_hint: { kind: "name", value: "Estate of Example" },
  };

  it("fixes the schema fields and never carries a number or a matter id", () => {
    expect(buildEvidenceRow(evidence, 111)).toEqual({
      schema: 1,
      key: "session:sess-B",
      source: "claude_session",
      role: "candidate",
      basis: "inferred_attention",
      date: "2026-12-07",
      start: "2026-12-07T13:00:00-06:00",
      end: "2026-12-07T13:30:00-06:00",
      actor: "111",
      attrs: { turn_count: 7 },
      run_id: "session:sess-B",
      matter_hint: { kind: "name", value: "Estate of Example" },
    });
    expect(() => buildEvidenceRow({ ...evidence, hours: 0.4 }, 111)).toThrow(/must not carry hours/);
    expect(() => buildEvidenceRow({ ...evidence, matter_id: 5001 }, 111)).toThrow(/must not carry matter_id/);
  });

  it("appends to that date's file once per session", async () => {
    const first = await appendEvidence(111, evidence);
    expect(first).toMatchObject({ written: true, file: "session-evidence-111-2026-12-07.json", row_count_after: 1 });
    expect(await appendEvidence(111, evidence)).toMatchObject({ written: false, reason: "already_recorded" });
    await appendEvidence(111, { ...evidence, session_id: "sess-C" });
    expect(stored("session-evidence-111-2026-12-07.json").map((r: any) => r.key)).toEqual(["session:sess-B", "session:sess-C"]);
  });

  it("keeps a wrapped file wrapped", async () => {
    seed("session-evidence-111-2026-12-07.json", JSON.stringify({ schema: 1, rows: [{ key: "session:earlier" }] }));
    await appendEvidence(111, evidence);
    const file = stored("session-evidence-111-2026-12-07.json");
    expect(file.schema).toBe(1);
    expect(file.rows.map((r: any) => r.key)).toEqual(["session:earlier", "session:sess-B"]);
  });
});

describe("calibration log", () => {
  it("appends without altering what is there", async () => {
    seed("calibration-log-111.md", "# Calibration\n\n- first lesson\n");
    const out = await appendCalibration(111, "- second lesson: estimate 0.4, actual 0.8");
    expect(out).toMatchObject({ written: true, created_file: false });
    expect(box.files.get("calibration-log-111.md")!.bytes.toString()).toBe(
      "# Calibration\n\n- first lesson\n\n- second lesson: estimate 0.4, actual 0.8\n",
    );
  });

  it("refuses an empty or oversized entry", async () => {
    await expect(appendCalibration(111, "  ")).rejects.toThrow(/text is required/);
    await expect(appendCalibration(111, "x".repeat(4001))).rejects.toThrow(/under 4000/);
  });
});

describe("reading state", () => {
  it("reports a new timekeeper as empty, with the firm clock", async () => {
    const out: any = await readState(111, { session_id: "sess-A" });
    expect(out.firm_clock.zone).toMatch(/^C[DS]T$/);
    expect(out.coverage).toMatchObject({ exists: false, row_count: 0 });
    expect(out.session).toMatchObject({ already_processed: false, rows: [] });
    expect(out.calibration).toMatchObject({ exists: false, text: "" });
  });

  it("finds a processed session and flags a legacy bare id for what it is", async () => {
    seed("processed-sessions-111.json", JSON.stringify(["sess-old", billed]));
    const hit: any = await readState(111, { session_id: "sess-A", include_calibration: false });
    expect(hit.session).toMatchObject({ already_processed: true, rows: [billed] });
    expect(hit.coverage).toMatchObject({ row_count: 2, legacy_bare_ids: 1 });
    expect(hit.coverage.rows).toBeUndefined();
    expect(hit.calibration).toBeUndefined();

    const legacy: any = await readState(111, { session_id: "sess-old" });
    expect(legacy.session.already_processed).toBe(true);
    expect(legacy.session.note).toMatch(/legacy format/);
  });
});

describe("tool surface", () => {
  const tools = new Map<string, { schema: Record<string, unknown>; handler: (p: any) => Promise<any> }>();
  registerTimeCaptureStateTools({
    tool: (name: string, _desc: string, schema: any, handler: any) => tools.set(name, { schema, handler }),
  } as any);

  it("takes no user id on either tool, so one person cannot reach another's file", () => {
    expect([...tools.keys()]).toEqual(["get_time_capture_state", "add_time_capture_state_row"]);
    for (const t of tools.values()) {
      expect(Object.keys(t.schema).filter((k) => /user/i.test(k))).toEqual([]);
    }
  });

  it("acts on the Clio token owner's file", async () => {
    const res = await tools.get("add_time_capture_state_row")!.handler({ kind: "coverage", ...billed });
    expect(res.isError).toBeUndefined();
    expect(box.files.has("processed-sessions-111.json")).toBe(true);
  });

  it("returns a stop instruction, not a partial answer, when Box cannot be read", async () => {
    const { boxFindFileInFolder } = await import("../src/box/client");
    vi.mocked(boxFindFileInFolder).mockRejectedValueOnce(
      new Error("Box is not connected for your account — connect Box on the platform's /setup page."),
    );
    const res = await tools.get("get_time_capture_state")!.handler({ session_id: "sess-A" });
    expect(res.isError).toBe(true);
    const body = JSON.parse(res.content[0].text);
    expect(body.message).toMatch(/Box is not connected/);
    expect(body.instruction).toMatch(/do not draft or post/);
  });
});
