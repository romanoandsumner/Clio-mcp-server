import { z } from "zod/v4";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { fetchAllPages, rawGetSingle } from "../clio/pagination";

// Stable per-entry key for cross-entry detection (duplicates, spikes,
// combinables). Prefers activity_id (always set) and falls back to
// line_item_id (set only for entries sourced from /line_items in the
// draft-bill audit). Both are unique within a Clio account.
function entryUid(e: any): number {
  return e["activity_id"] ?? e["line_item_id"];
}

// Field selector for the draft-bill line-item audit. IMPORTANT: /line_items
// does NOT support `rounded_quantity` — that field lives on /activities, and
// requesting it here returns 400 InvalidFields (this broke audit_draft_bills,
// download_bill_audit, and the interactive review route). On /line_items,
// `quantity` is already the billable amount in decimal HOURS for time lines
// (contrast /activities, where quantity is in seconds), so downstream code
// must use `li.quantity` directly with no /3600 conversion. Shared across all
// three call sites to keep them from diverging. See the regression test in
// test/auditLineItemFields.test.ts.
export const AUDIT_LINE_ITEM_FIELDS =
  "id,total,type,date,description,quantity,price,bill{id,number},matter{id,display_number},user{id,name},activity{id,type,note}";

// Join predicate for scoping firm-wide draft bills to an attorney's matters.
// A Clio bill can reference multiple matters, and the relevant one is NOT
// guaranteed to sit at matters[0] — checking only the first entry silently
// dropped one bill from the 2026-07 audit run (draft-bill count 94 vs the
// authoritative per-matter count of 95). Returns the id of the first
// associated matter present in matterIds, or null when none match.
// Exported for the regression test in test/auditBillMatterJoin.test.ts.
export function matchBillMatter(
  bill: { matters?: Array<{ id?: number } | null> },
  matterIds: Set<number>,
): number | null {
  for (const m of bill.matters ?? []) {
    if (m && typeof m.id === "number" && matterIds.has(m.id)) return m.id;
  }
  return null;
}


// Harris County Probate Court picklist IDs
export const HC_COURT_IDS = new Set([
  2225269,  // Harris County Probate Court 1
  2225284,  // Harris County Probate Court 2
  2225299,  // Harris County Probate Court 3
  2225314,  // Harris County Probate Court 4
  10358840, // Harris County Probate Court 5
]);

// HC rate caps by experience bracket (years → max hourly rate)
const HC_RATE_BRACKETS: { minYrs: number; maxYrs: number; label: string; max: number }[] = [
  { minYrs: 0,  maxYrs: 2,  label: "0-2 yrs",   max: 250 },
  { minYrs: 3,  maxYrs: 5,  label: "3-5 yrs",   max: 300 },
  { minYrs: 6,  maxYrs: 10, label: "6-10 yrs",  max: 400 },
  { minYrs: 11, maxYrs: 20, label: "11-20 yrs",  max: 500 },
  { minYrs: 21, maxYrs: 99, label: "20+ yrs",   max: 600 },
];
const HC_PARALEGAL_MAX = 175;

// HC rate caps apply only to guardianship / appointment matters (matched by matter description)
const HC_RATE_CAP_DESCRIPTION_PATTERN = /\b(guardianship|appointment)\b/i;

// Timekeeper roster — license dates drive dynamic HC rate cap calculation
type TimekeeperInfo = {
  name: string;
  role: "attorney" | "paralegal" | "clerk";
  licensedDate: string | null; // ISO date or null for non-attorneys
};

const TIMEKEEPER_ROSTER: Record<number, TimekeeperInfo> = {
  344117381: { name: "Paul Romano",        role: "attorney",  licensedDate: "2002-01-01" },
  344134017: { name: "Kenny Sumner",       role: "attorney",  licensedDate: "2006-01-01" },
  348755029: { name: "Nicholas Noe",       role: "attorney",  licensedDate: "2017-11-01" },
  359380639: { name: "Nicholas Fernelius", role: "attorney",  licensedDate: "2020-10-30" },
  359711375: { name: "Tzipora Simmons",    role: "attorney",  licensedDate: "2016-01-01" },
  359576660: { name: "May Huynh",          role: "attorney",  licensedDate: "2026-01-01" },
  358528744: { name: "Angela Alanis",      role: "paralegal", licensedDate: null },
  358108805: { name: "Anna Lozano",        role: "paralegal", licensedDate: null },
  358550509: { name: "Kaz Gonzalez",       role: "paralegal", licensedDate: null }, // former; kept for her unbilled and historical entries
  360834635: { name: "Taylor Wood",        role: "paralegal", licensedDate: null },
  360383465: { name: "Stacy Bakri",        role: "paralegal", licensedDate: null },
  360091325: { name: "Jonathan Barbee",    role: "clerk",     licensedDate: null },
};

function getHCRateCap(userId: number): { max: number; label: string } | null {
  const tk = TIMEKEEPER_ROSTER[userId];
  if (!tk) return null; // Unknown timekeeper — can't determine cap

  if (tk.role === "paralegal" || tk.role === "clerk") {
    return { max: HC_PARALEGAL_MAX, label: `${tk.role} ($${HC_PARALEGAL_MAX}/hr max)` };
  }

  if (!tk.licensedDate) return null;

  const licensed = new Date(tk.licensedDate);
  const now = new Date();
  const yearsExp = (now.getTime() - licensed.getTime()) / (365.25 * 24 * 60 * 60 * 1000);
  const yrs = Math.floor(yearsExp);

  for (const bracket of HC_RATE_BRACKETS) {
    if (yrs >= bracket.minYrs && yrs <= bracket.maxYrs) {
      return { max: bracket.max, label: `${bracket.label} (${yrs} yrs exp → $${bracket.max}/hr max)` };
    }
  }

  // Fallback for 20+
  return { max: 600, label: `20+ yrs (${yrs} yrs exp → $600/hr max)` };
}

// --- Programmatic flag detection ---

export type Flag = {
  code: string;
  severity: "strike" | "reduce" | "review" | "rephrase";
  message: string;
  suggested_action?: string;        // e.g. "REMOVE ENTRY", "REDUCE RATE TO $250", etc.
  suggested_description?: string;   // copy-pasteable revised description, if applicable
};

const CLERICAL_PATTERNS = [
  /\b(schedul(?:e|ed|ing)\s+(hearing|deposition|meeting|call|appointment))/i,
  /\b(calendar(?:ed|ing)?)\b/i,
  /\b(fil(?:e|ed|ing)\s+(document|pleading|motion|order|petition))\b/i,
  /\b(mail(?:ed|ing)\s+(copies|documents))/i,
  /\b(sav(?:e|ed|ing)\s+(document|file|email))/i,
  /\b(print(?:ed|ing))\b/i,
  /\b(scan(?:ned|ning))\b/i,
  /\b(organiz(?:e|ed|ing)\s+file)/i,
  /\b(updat(?:e|ed|ing)\s+(calendar|spreadsheet|tracker|log))/i,
  /\b(download(?:ed|ing))\b/i,
];

// E-filing is OK for general hygiene, flagged only for HC
const EFILING_PATTERN = /\be-?fil(?:e|ed|ing)\b/i;

const BLOCK_BILLING_INDICATORS = [
  /;\s*[A-Z]/,                    // Semicolon followed by capital letter
  /\.\s+[A-Z][a-z]+\s/,          // Period + new sentence pattern (multiple sentences)
];

const VAGUE_PATTERNS = [
  /^(work on (case|matter|file)\.?)$/i,
  /^(review (file|matter|case)\.?)$/i,
  /^(attention to (case|matter|file)\.?)$/i,
  /^(legal (work|services|research)\.?)$/i,
  /^(various (tasks|matters|services)\.?)$/i,
];

const CONFERENCE_PATTERN = /\b(confer(?:red|ence|ring)?|discuss(?:ed|ion|ing)?|meet(?:ing)?|spoke|call)\s+(with|re(?:garding)?:?)\s/i;
const CONFERENCE_LEGAL_KEYWORDS = /\b(strateg|hearing|motion|discovery|settlement|mediation|trial|deposition|claims?|defense|argument|brief|pleading|objection|response|opposition|estate plan|guardian|ward|fiduciary|trustee|executor|probate)\b/i;

const RESEARCH_PATTERN = /\b(research(?:ed|ing)?|legal research)\b/i;

const FEE_PETITION_PATTERN = /\b(fee (application|petition|statement|affidavit)|prepar(?:e|ed|ing)\s+(fee|billing))/i;
const COURT_STAFF_PATTERN = /\b(call(?:ed)?\s+(clerk|coordinator|court staff)|email(?:ed)?\s+(clerk|coordinator))\b/i;
const TRAVEL_PATTERN = /\b(travel(?:ed|ing)?|drove|driving|commut)/i;

export function detectFlags(
  note: string,
  rate: number,
  hours: number,
  isHC: boolean,
  userId?: number,
  matterDescription?: string
): Flag[] {
  const flags: Flag[] = [];

  // Rate cap scope (per firm memory):
  //   • Appointment matters → rate cap applies at ANY county
  //   • HC Guardianship → rate cap applies
  //   • Fort Bend Guardianship → NO rate cap (Ovando 02625, Nugent 02711 confirmed)
  const isAppointmentMatter  = /\bappointment\b/i.test(matterDescription || "");
  const isGuardianshipMatter = /\bguardianship\b/i.test(matterDescription || "");
  const rateCapsApply = isAppointmentMatter || (isHC && isGuardianshipMatter);

  if (rateCapsApply && userId) {
    const cap = getHCRateCap(userId);
    if (cap && rate > cap.max) {
      flags.push({
        code: "RATE_EXCEEDS_CAP",
        severity: "reduce",
        message: `Rate ${rate}/hr exceeds HC cap for ${cap.label}. Reduce to ${cap.max}/hr.`,
        suggested_action: `REDUCE RATE TO ${cap.max}/hr`,
      });
    } else if (!cap && rate > 0) {
      // Timekeeper not in roster — cannot verify compliance on a capped matter
      flags.push({
        code: "UNKNOWN_TIMEKEEPER_RATE",
        severity: "review",
        message: `Timekeeper ID ${userId} not in roster — cannot verify rate compliance on this ${isAppointmentMatter ? "appointment" : "guardianship"} matter.`,
        suggested_action: `Confirm bar date and verify rate is within HC bracket (0-2 yrs: $250, 3-5: $300, 6-10: $400, 11-20: $500, 20+: $600)`,
      });
    }
  }

  if (!note || note.trim().length === 0) {
    flags.push({ code: "NO_DESC", severity: "strike", message: "No description provided", suggested_action: "REMOVE ENTRY or add a detailed description" });
    return flags;
  }

  const trimmed = note.trim();

  // Block billing — split semicolon-delimited tasks into individual suggested entries
  const semicolons = (trimmed.match(/;/g) || []).length;
  const sentences = trimmed.split(/\.\s+[A-Z]/).length;
  if (semicolons >= 2 || sentences >= 3) {
    const tasks = trimmed.split(/;\s*/).filter(t => t.length > 0);
    const splitSuggestions = tasks.map((t, i) => `Entry ${i + 1}: ${t.trim().replace(/\.$/, "")}`).join("\n");
    flags.push({
      code: "BLOCK_BILL",
      severity: "reduce",
      message: `Block billing detected (${semicolons} semicolons, ~${sentences} tasks). HC standard: 15-40% reduction.`,
      suggested_action: `SPLIT into ${tasks.length} separate time entries`,
      suggested_description: splitSuggestions,
    });
  } else if (BLOCK_BILLING_INDICATORS.some(p => p.test(trimmed)) && (semicolons >= 1 || sentences >= 2)) {
    // Split on semicolons or sentence boundaries
    let mildTasks: string[];
    if (semicolons >= 1) {
      mildTasks = trimmed.split(/;\s*/).filter(t => t.length > 0);
    } else {
      mildTasks = trimmed.split(/\.\s+(?=[A-Z])/).filter(t => t.length > 0);
    }
    const mildSplitSuggestions = mildTasks.map((t, i) => `Entry ${i + 1}: ${t.trim().replace(/\.$/, "")}`).join("\n");
    flags.push({
      code: "BLOCK_BILL_MILD",
      severity: "review",
      message: "Possible block billing — multiple tasks in one entry",
      suggested_action: `SPLIT into ${mildTasks.length} separate time entries`,
      suggested_description: mildSplitSuggestions,
    });
  }

  // Vague entries
  if (trimmed.length < 15 || VAGUE_PATTERNS.some(p => p.test(trimmed))) {
    flags.push({
      code: "VAGUE",
      severity: "reduce",
      message: "Vague entry — lacks who/what/why specificity",
      suggested_action: "REVISE description to include specific task, document, or person involved",
      suggested_description: `[Specify action: e.g. 'Reviewed and analyzed [document name] regarding [specific issue]' or 'Telephone conference with [person] regarding [topic]']`,
    });
  }

  // Clerical work
  const isClerical = CLERICAL_PATTERNS.some(p => p.test(trimmed));
  const isEfiling = EFILING_PATTERN.test(trimmed);

  if (isClerical && !isEfiling) {
    flags.push({
      code: "CLERICAL",
      severity: "strike",
      message: "Clerical/administrative work — non-compensable",
      suggested_action: "REMOVE ENTRY — clerical tasks are non-compensable",
    });
  } else if (isEfiling && isHC) {
    flags.push({
      code: "EFILING_HC",
      severity: "strike",
      message: "E-filing is non-compensable under HC standards",
      suggested_action: "REMOVE ENTRY — e-filing is non-compensable under HC standards",
    });
  }

  // Fee petition prep (HC: discount 100% but keep on bill; general: review)
  if (FEE_PETITION_PATTERN.test(trimmed)) {
    flags.push({
      code: "FEE_PETITION",
      severity: isHC ? "reduce" : "review",
      message: isHC ? "Fee petition preparation — not recoverable under HC standards. Discount 100% (keep on bill for tracking)." : "Fee petition preparation — consider whether recoverable",
      suggested_action: isHC ? "DISCOUNT 100% — keep entry on bill at $0 for tracking" : "Review whether fee petition time is recoverable in this matter",
    });
  }

  // Court staff communication (HC only)
  if (isHC && COURT_STAFF_PATTERN.test(trimmed)) {
    flags.push({
      code: "COURT_STAFF",
      severity: "strike",
      message: "Court staff communication — not billable under HC standards (except narrow correction scenarios)",
      suggested_action: "REMOVE ENTRY — court staff communication is non-billable (unless correcting a court error)",
    });
  }

  // Travel (HC only — not reimbursable within Harris County)
  if (isHC && TRAVEL_PATTERN.test(trimmed)) {
    flags.push({
      code: "TRAVEL_HC",
      severity: "strike",
      message: "Travel — not reimbursable within Harris County",
      suggested_action: "REMOVE ENTRY — travel within Harris County is not reimbursable",
    });
  }

  // Research — HC: only if novel; general: OK but suggest rephrasing
  if (RESEARCH_PATTERN.test(trimmed)) {
    if (isHC) {
      flags.push({
        code: "RESEARCH_HC",
        severity: "review",
        message: "Research — only compensable if novel issue under HC standards. Verify novelty.",
        suggested_action: "REVISE to specify the novel legal issue researched, or REMOVE if routine",
        suggested_description: `Researched novel legal issue regarding [specify issue, e.g. 'applicability of § ___ to ward's mineral interests'] — no controlling authority in this jurisdiction`,
      });
    } else {
      flags.push({
        code: "RESEARCH_REPHRASE",
        severity: "rephrase",
        message: "Research — consider rephrasing to specify the issue researched",
        suggested_description: `Researched [specify legal issue] regarding [specify context, e.g. 'applicability of ___ to client's ___']`,
      });
    }
  }

  // Internal conferencing
  if (CONFERENCE_PATTERN.test(trimmed)) {
    if (!CONFERENCE_LEGAL_KEYWORDS.test(trimmed)) {
      flags.push({
        code: "CONFERENCE_VAGUE",
        severity: "review",
        message: "Internal conference — description doesn't reference legal strategy or substance. Rephrase or justify.",
        suggested_action: "REVISE to include the legal substance discussed",
        suggested_description: `Conference with [attorney/staff name] regarding [legal strategy/case issue, e.g. 'strategy for upcoming hearing on motion to ___']`,
      });
    }
  }

  // Excessive time
  if (hours >= 4.0 && /\b(hearing|appearance|court)\b/i.test(trimmed)) {
    flags.push({
      code: "EXCESS_HEARING",
      severity: "review",
      message: `${hours} hrs for hearing/appearance — HC guideline: simple hearings < 3-4 hrs total`,
      suggested_action: `REDUCE HOURS — consider reducing to 3.0-3.5 hrs or add justification for extended hearing`,
    });
  }
  if (hours >= 2.0 && /\b(pleading|motion|order)\b/i.test(trimmed) && /\b(routine|standard|simple)\b/i.test(trimmed)) {
    flags.push({
      code: "EXCESS_ROUTINE",
      severity: "review",
      message: `${hours} hrs for routine pleading — HC guideline: 1-2 hrs`,
      suggested_action: `REDUCE HOURS to 1.0-2.0 hrs, or remove 'routine/standard/simple' if work was complex`,
    });
  }
  if (hours >= 0.3 && /^(call|email|voicemail|text|message)\b/i.test(trimmed) && trimmed.length < 60) {
    flags.push({
      code: "EXCESS_COMMS",
      severity: "review",
      message: `${hours} hrs for brief communication — review for reasonableness`,
      suggested_action: `REDUCE HOURS to 0.1-0.2 hrs, or expand description to justify time`,
    });
  }

  // Round-number billing (pattern, not auto-reduce)
  if (hours > 0 && hours === Math.floor(hours) && hours >= 2) {
    flags.push({
      code: "ROUND_NUMBER",
      severity: "review",
      message: `Exact ${hours}.0 hrs — round-number billing pattern`,
      suggested_action: "Adjust to actual time (e.g. 1.8 or 2.2) if entry was rounded",
    });
  }

  return flags;
}

export function detectDuplicates(entries: any[]): Map<number, string> {
  const dupeFlags = new Map<number, string>();
  const seen = new Map<string, number[]>();

  for (const e of entries) {
    const key = `${e.date}|${e.user_id}|${(e.note || "").trim().toLowerCase()}`;
    if (!seen.has(key)) seen.set(key, []);
    seen.get(key)!.push(entryUid(e));
  }

  for (const [key, ids] of seen) {
    if (ids.length > 1) {
      for (const id of ids) {
        dupeFlags.set(id, `Duplicate entry (${ids.length} identical entries on same date/timekeeper)`);
      }
    }
  }

  return dupeFlags;
}

export function detectBillingSpikes(entries: any[]): Map<number, string> {
  const spikeFlags = new Map<number, string>();
  // Group by user + week
  const weeklyHours = new Map<string, { total: number; ids: number[] }>();

  for (const e of entries) {
    const d = new Date(e.date);
    const weekNum = Math.floor(d.getTime() / (7 * 24 * 60 * 60 * 1000));
    const key = `${e.user_id}|${weekNum}`;
    if (!weeklyHours.has(key)) weeklyHours.set(key, { total: 0, ids: [] });
    const w = weeklyHours.get(key)!;
    w.total += e.hours;
    w.ids.push(entryUid(e));
  }

  // Flag weeks with >50 hours from a single timekeeper as a spike
  for (const [, w] of weeklyHours) {
    if (w.total > 50) {
      for (const id of w.ids) {
        spikeFlags.set(id, `Billing spike — ${w.total.toFixed(1)} hrs in one week from this timekeeper`);
      }
    }
  }

  return spikeFlags;
}

// Communication/related-task patterns for detecting combinable entries
const COMMS_PATTERN = /\b(email|e-mail|call|telephone|phone|voicemail|text|message|correspond|letter)\b/i;
const REVIEW_PATTERN = /\b(review|read|analyze|consider|examine)\b/i;
const DRAFT_PATTERN = /\b(draft|prepare|write|compose|revise|edit)\b/i;

export interface CombineGroup {
  groupId: string;
  activityIds: number[];
  totalHours: number;
  descriptions: string[];
  suggestedCombined: string;
}

export function detectCombinables(entries: any[]): { flags: Map<number, string>; groups: CombineGroup[] } {
  const combineFlags = new Map<number, string>();
  const groups: CombineGroup[] = [];

  // Group entries by user + matter + date
  const buckets = new Map<string, any[]>();
  for (const e of entries) {
    const key = `${e.user_id}|${e.matter_id}|${e.date}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key)!.push(e);
  }

  for (const [key, bucket] of buckets) {
    if (bucket.length < 2) continue;

    // Find clusters of short, related entries
    // Short = under 0.5 hrs
    const shortEntries = bucket.filter(e => e.hours <= 0.5 && e.note && e.note.trim().length > 0);
    if (shortEntries.length < 2) continue;

    // Group by similarity: communications, review tasks, drafting tasks
    const commEntries = shortEntries.filter(e => COMMS_PATTERN.test(e.note));
    const reviewEntries = shortEntries.filter(e => REVIEW_PATTERN.test(e.note) && !COMMS_PATTERN.test(e.note));
    const draftEntries = shortEntries.filter(e => DRAFT_PATTERN.test(e.note) && !COMMS_PATTERN.test(e.note));

    // Also catch any remaining short entries on same day from same person/matter
    // if there are 3+ of them, they're likely fragmentary billing
    const clusters: any[][] = [];
    if (commEntries.length >= 2) clusters.push(commEntries);
    if (reviewEntries.length >= 2) clusters.push(reviewEntries);
    if (draftEntries.length >= 2) clusters.push(draftEntries);

    // Catch remaining short entries not in any category
    const categorized = new Set([...commEntries, ...reviewEntries, ...draftEntries].map(e => entryUid(e)));
    const uncategorized = shortEntries.filter(e => !categorized.has(entryUid(e)));
    if (uncategorized.length >= 3) clusters.push(uncategorized);

    for (const cluster of clusters) {
      const ids = cluster.map(e => entryUid(e));
      const totalHours = Math.round(cluster.reduce((s, e) => s + e.hours, 0) * 100) / 100;
      const descriptions = cluster.map(e => (e.note || "").trim());

      // Build a suggested combined description
      const combined = descriptions.join("; ");
      const suggestedCombined = combined.length > 200 ? combined.slice(0, 197) + "..." : combined;

      const groupId = `combine-${key}-${ids[0]}`;

      groups.push({
        groupId,
        activityIds: ids,
        totalHours,
        descriptions,
        suggestedCombined,
      });

      for (const id of ids) {
        combineFlags.set(id, `Combinable — ${cluster.length} short entries from same person/matter/date (${totalHours} hrs total). Consider combining into one entry.`);
      }
    }
  }

  return { flags: combineFlags, groups };
}

export function detectOverstaffing(entries: any[]): Map<number, string> {
  const overstaffingFlags = new Map<number, string>();

  // Group by matter + date
  const buckets = new Map<string, any[]>();
  for (const e of entries) {
    const key = `${e.matter_id}|${e.date}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key)!.push(e);
  }

  for (const [, bucket] of buckets) {
    const attorneys = bucket.filter(e => {
      const tk = TIMEKEEPER_ROSTER[e.user_id];
      return tk?.role === "attorney";
    });

    const uniqueAttorneyIds = [...new Set(attorneys.map(e => e.user_id))];
    if (uniqueAttorneyIds.length < 2) continue;

    const totalHours = Math.round(attorneys.reduce((s, e) => s + e.hours, 0) * 100) / 100;
    const names = uniqueAttorneyIds
      .map(uid => TIMEKEEPER_ROSTER[uid]?.name || `ID ${uid}`)
      .join(", ");

    for (const e of attorneys) {
      overstaffingFlags.set(
        entryUid(e),
        `Overstaffing — ${uniqueAttorneyIds.length} attorneys billed same matter on same date (${totalHours.toFixed(1)} hrs: ${names}). Verify each attorney's contribution was distinct and necessary.`
      );
    }
  }

  return overstaffingFlags;
}

export function detectRepeatedShortComms(entries: any[]): Map<number, string> {
  const repeatFlags = new Map<number, string>();
  const COMM_SHORT = /^(email|e-?mail|call|phone|voicemail|text|reviewed? email|left message)/i;

  // Group by user + matter across the entire billing period
  const buckets = new Map<string, any[]>();
  for (const e of entries) {
    if (!e.note) continue;
    const key = `${e.user_id}|${e.matter_id}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key)!.push(e);
  }

  for (const [, bucket] of buckets) {
    const shortComms = bucket.filter(e =>
      e.hours <= 0.3 && COMM_SHORT.test((e.note || "").trim())
    );
    if (shortComms.length < 5) continue;

    const totalHours = Math.round(shortComms.reduce((s, e) => s + e.hours, 0) * 100) / 100;
    const msg = `Repeated short comm entries — ${shortComms.length} entries ≤ 0.3 hrs on this matter (${totalHours} hrs total). HC pattern flag: excessive fragmented communications. Consider bundling or reducing.`;
    for (const e of shortComms) {
      repeatFlags.set(entryUid(e), msg);
    }
  }

  return repeatFlags;
}

export function registerAuditTools(server: McpServer): void {

  // ============================================================
  //  audit_draft_bills — Pull and review time from draft bills
  // ============================================================
  server.tool(
    "audit_draft_bills",
    "Pull all time entries from DRAFT bills for a responsible attorney and review for billing compliance. Automatically determines whether to apply Harris County Probate Court fee standards (based on Court custom field) or general billing hygiene. Returns flagged entries with severity codes and a structured summary. Use download_bill_audit for Excel output.",
    {
      responsible_attorney_id: z.coerce.number().describe("Clio user ID of the responsible attorney"),
      practice_area: z.string().optional().describe("Optional: filter to a specific practice area (e.g. 'Guardianship', 'Probate')"),
      matter_status: z
        .enum(["open", "pending", "closed", "all"])
        .optional()
        .default("open")
        .describe("Which matters to scope the audit to. Default 'open'. Use 'all' to also catch draft bills sitting on pending/closed matters."),
      summary_only: z
        .boolean()
        .optional()
        .default(false)
        .describe("If true, omit the per-entry flagged_by_bill detail and return only the summary + diagnostics. Keeps the response small for large batches."),
    },
    async (params) => {
      try {
        // Step 1: Get all matters for this responsible attorney
        const matterParams: Record<string, any> = {
          fields: "id,display_number,description,practice_area{name},responsible_attorney{id,name},custom_field_values{id,field_name,value}",
          responsible_attorney_id: params.responsible_attorney_id,
        };
        if (params.matter_status !== "all") matterParams.status = params.matter_status;
        const matters = await fetchAllPages<any>("/matters", matterParams);

        // Build matter lookup with court classification
        const matterMap = new Map<number, {
          id: number;
          display_number: string;
          description: string;
          practice_area: string;
          court_id: number | null;
          court_name: string | null;
          is_hc: boolean;
          responsible_attorney: string;
        }>();

        for (const m of matters) {
          const pa = m.practice_area?.name || "Unknown";
          if (params.practice_area && pa.toLowerCase() !== params.practice_area.toLowerCase()) continue;

          const cfvs = m.custom_field_values || [];
          const courtField = cfvs.find((c: any) => c.field_name === "Court");
          const courtId = courtField?.value || null;
          const isHC = courtId ? HC_COURT_IDS.has(courtId) : false;

          matterMap.set(m.id, {
            id: m.id,
            display_number: m.display_number,
            description: m.description,
            practice_area: pa,
            court_id: courtId,
            court_name: courtId ? (HC_COURT_IDS.has(courtId) ? `Harris County Probate Court` : `Non-HC Court (${courtId})`) : null,
            is_hc: isHC,
            responsible_attorney: m.responsible_attorney?.name || "Unknown",
          });
        }

        if (matterMap.size === 0) {
          return {
            content: [{ type: "text" as const, text: JSON.stringify({ error: true, message: "No matching matters found for this attorney" + (params.practice_area ? ` with practice area '${params.practice_area}'` : "") }) }],
            isError: true,
          };
        }

        // Step 2: Get all draft bills
        const draftBills = await fetchAllPages<any>("/bills", {
          fields: "id,number,state,total,balance,issued_at,due_at,matters",
          state: "draft",
        });

        // Filter to bills that belong to this attorney's matters. Match on ANY
        // associated matter (see matchBillMatter) and remember which matter
        // matched so the per-bill matter lookup below can't diverge from the
        // join. Bills with no matter reference at all are surfaced in the
        // diagnostics — they can never join and would otherwise vanish silently.
        const matterIds = new Set(matterMap.keys());
        const relevantBills: any[] = [];
        const billsWithNoMatter: any[] = [];
        for (const b of draftBills) {
          const matchedMatterId = matchBillMatter(b, matterIds);
          if (matchedMatterId !== null) {
            relevantBills.push({ ...b, matched_matter_id: matchedMatterId });
          } else if (!b.matters || b.matters.length === 0) {
            billsWithNoMatter.push(b);
          }
        }

        if (relevantBills.length === 0) {
          return {
            content: [{ type: "text" as const, text: JSON.stringify({ error: true, message: `No draft bills found for this attorney's ${matterMap.size} matters.` }) }],
            isError: true,
          };
        }

        // Step 3: Pull line items for each draft bill
        const allEntries: any[] = [];

        for (const bill of relevantBills) {
          const lineItems = await fetchAllPages<any>("/line_items", {
            fields: AUDIT_LINE_ITEM_FIELDS,
            bill_id: bill.id,
          });

          const matterId = bill.matched_matter_id;
          const matterInfo = matterId ? matterMap.get(matterId) : null;

          for (const li of lineItems) {
            if (li.activity?.type !== "TimeEntry") continue;

            // /line_items `quantity` is already decimal hours (NOT seconds), so
            // no /3600 conversion — the old seconds math produced ~0 hours and
            // silently defeated every hours-based flag.
            const hours = li.quantity || 0;
            const rate = li.price || 0;
            const note = li.activity?.note || li.description || "";
            const isHC = matterInfo?.is_hc || false;

            const flags = detectFlags(note, rate, hours, isHC, li.user?.id, matterInfo?.description);

            allEntries.push({
              line_item_id: li.id,
              activity_id: li.activity?.id,
              bill_id: bill.id,
              bill_number: bill.number,
              bill_total: bill.total,
              matter_id: matterId,
              matter_number: matterInfo?.display_number || li.matter?.display_number || "Unknown",
              matter_description: matterInfo?.description || "",
              practice_area: matterInfo?.practice_area || "Unknown",
              is_hc: isHC,
              court_name: matterInfo?.court_name,
              date: li.date,
              user_id: li.user?.id,
              timekeeper: li.user?.name || "Unknown",
              hours: Math.round(hours * 100) / 100,
              rate,
              amount: Math.round((li.total || 0) * 100) / 100,
              note,
              flags,
            });
          }

          // Courtesy delay between bill fetches
          if (relevantBills.indexOf(bill) < relevantBills.length - 1) {
            await new Promise(r => setTimeout(r, 150));
          }
        }

        // Step 4: Cross-entry pattern detection
        const dupeFlags     = detectDuplicates(allEntries);
        const spikeFlags    = detectBillingSpikes(allEntries);
        const overstaffFlags = detectOverstaffing(allEntries);
        const repeatCommFlags = detectRepeatedShortComms(allEntries);
        const { flags: combineFlags } = detectCombinables(allEntries);

        for (const e of allEntries) {
          if (dupeFlags.has(entryUid(e))) {
            e.flags.push({ code: "DUPLICATE", severity: "strike", message: dupeFlags.get(entryUid(e)) });
          }
          if (spikeFlags.has(entryUid(e))) {
            e.flags.push({ code: "BILLING_SPIKE", severity: "review", message: spikeFlags.get(entryUid(e)) });
          }
          if (overstaffFlags.has(entryUid(e))) {
            e.flags.push({ code: "OVERSTAFFING", severity: "review", message: overstaffFlags.get(entryUid(e)) });
          }
          if (repeatCommFlags.has(entryUid(e))) {
            e.flags.push({ code: "REPEATED_SHORT_COMMS", severity: "review", message: repeatCommFlags.get(entryUid(e)) });
          }
          if (combineFlags.has(entryUid(e))) {
            e.flags.push({ code: "COMBINABLE", severity: "rephrase", message: combineFlags.get(entryUid(e)) });
          }
        }

        // Step 5: Build summary
        const flaggedEntries = allEntries.filter(e => e.flags.length > 0);
        const totalHours = allEntries.reduce((s, e) => s + e.hours, 0);
        const totalAmount = allEntries.reduce((s, e) => s + e.amount, 0);
        const flaggedHours = flaggedEntries.reduce((s, e) => s + e.hours, 0);
        const flaggedAmount = flaggedEntries.reduce((s, e) => s + e.amount, 0);

        // Count flags by severity
        const severityCounts: Record<string, number> = { strike: 0, reduce: 0, review: 0, rephrase: 0 };
        const codeCounts: Record<string, number> = {};
        for (const e of flaggedEntries) {
          for (const f of e.flags) {
            severityCounts[f.severity] = (severityCounts[f.severity] || 0) + 1;
            codeCounts[f.code] = (codeCounts[f.code] || 0) + 1;
          }
        }

        // Group by bill for structured output
        const byBill = new Map<string, any[]>();
        for (const e of flaggedEntries) {
          const key = `${e.bill_number} (${e.matter_number})`;
          if (!byBill.has(key)) byBill.set(key, []);
          byBill.get(key)!.push({
            activity_id: e.activity_id,
            matter_description: e.matter_description,
            date: e.date,
            timekeeper: e.timekeeper,
            hours: e.hours,
            rate: e.rate,
            amount: e.amount,
            // Cap pathological note lengths — the full response for a large
            // batch approached 1 MB; per-entry notes rarely need more than
            // this to act on a flag (the full text is in Clio / the CSV export).
            note:
              typeof e.note === "string" && e.note.length > 500
                ? `${e.note.slice(0, 500)}… [truncated ${e.note.length - 500} chars]`
                : e.note,
            flags: e.flags,
          });
        }

        const hcMatters = [...matterMap.values()].filter(m => m.is_hc).length;
        const generalMatters = [...matterMap.values()].filter(m => !m.is_hc).length;

        const result = {
          summary: {
            responsible_attorney: [...matterMap.values()][0]?.responsible_attorney || "Unknown",
            matters_reviewed: matterMap.size,
            hc_standard_matters: hcMatters,
            general_hygiene_matters: generalMatters,
            draft_bills: relevantBills.length,
            // Self-auditing counts: how many draft bills exist firm-wide vs
            // how many joined to this attorney's matters, plus the one class
            // of bill that can never join (no matter reference at all). A
            // future count discrepancy is diagnosable from this response
            // instead of requiring a per-matter counter-scan.
            draft_bills_firmwide: draftBills.length,
            draft_bills_matched: relevantBills.length,
            draft_bills_without_matter: billsWithNoMatter.length,
            draft_bills_without_matter_sample: billsWithNoMatter
              .slice(0, 10)
              .map((b: any) => ({ bill_id: b.id, number: b.number ?? null, total: b.total ?? null })),
            matter_status_scope: params.matter_status,
            total_entries: allEntries.length,
            total_hours: Math.round(totalHours * 100) / 100,
            total_amount: Math.round(totalAmount * 100) / 100,
            flagged_entries: flaggedEntries.length,
            flagged_hours: Math.round(flaggedHours * 100) / 100,
            flagged_amount: Math.round(flaggedAmount * 100) / 100,
            flag_rate_pct: allEntries.length > 0 ? Math.round((flaggedEntries.length / allEntries.length) * 100) : 0,
            severity_counts: severityCounts,
            top_issues: Object.entries(codeCounts).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([code, count]) => ({ code, count })),
          },
          flagged_by_bill: params.summary_only ? undefined : Object.fromEntries(byBill),
          _meta: {
            hc_court_ids: [...HC_COURT_IDS],
            standards_note: "HC = Harris County Probate Court fee standards (March 2025). Rate caps apply only to HC matters whose description contains 'guardianship' or 'appointment'. General = billing hygiene (block billing, vague entries, clerical, duplicates).",
            severity_key: {
              strike: "Non-compensable — recommend striking entirely",
              reduce: "Reduce — entry overbilled or block-billed",
              review: "Needs human review — may be fine with justification",
              rephrase: "OK but should be rephrased for clarity",
            },
          },
          interactive_review_instructions: [
            "IMPORTANT: After showing the summary, ask the user if they want to interactively review and fix flagged entries one by one.",
            "If YES, present flagged entries ONE AT A TIME using this format for each entry:",
            "",
            "---",
            "**Entry [N] of [total]** | [severity emoji: 🔴 strike, 🟠 reduce, 🟡 review, 🔵 rephrase]",
            "",
            "📋 **Matter:** [matter_number] — [matter_description]",
            "👤 **Timekeeper:** [name] | 📅 **Date:** [date]",
            "⏱️ **Hours:** [hours] | 💰 **Rate:** $[rate]/hr | **Amount:** $[amount]",
            "",
            "📝 **Current Description:**",
            "> [full current note text]",
            "",
            "⚠️ **Issues Found:**",
            "- [flag code]: [flag message]",
            "",
            "✏️ **Suggested Action:** [suggested_action]",
            "📋 **Suggested Revised Description:**",
            "> [suggested_description — if provided]",
            "",
            "**What would you like to do?**",
            "1️⃣ **Accept** suggested revision",
            "2️⃣ **Skip** — leave unchanged",
            "3️⃣ **Custom** — type your own revision",
            "---",
            "",
            "RULES FOR INTERACTIVE REVIEW:",
            "- Wait for the user's response before moving to the next entry.",
            "- If user picks 1 (Accept): call apply_entry_revision with the activity_id and suggested changes (new_note, new_rate, new_hours as applicable). Confirm success, then show the next entry.",
            "- If user picks 2 (Skip): acknowledge and immediately show the next entry.",
            "- If user picks 3 (Custom) or types a custom description: call apply_entry_revision with whatever the user typed, confirm success, then show the next entry.",
            "- If user types a number or short response, interpret it as the corresponding option.",
            "- After each entry is processed, show a running tally: '[N] reviewed, [accepted] accepted, [skipped] skipped, [custom] custom edits'.",
            "- After ALL entries are done, show a final summary of all changes made.",
            "- NEVER present more than one entry at a time. This prevents crashes from losing progress.",
            "- Each accepted change is saved immediately via apply_entry_revision — no batching.",
          ],
        };

        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ error: true, message: err.message, status: err.response?.status, clio_error: err.response?.data }) }],
          isError: true,
        };
      }
    }
  );

  // ============================================================
  //  download_bill_audit — Excel export of audit results
  // ============================================================
  server.tool(
    "download_bill_audit",
    "Generate a CSV audit report of draft bill time entries for a responsible attorney. Includes all entries with flag annotations, severity ratings, and a summary. Same data as audit_draft_bills but in CSV format.",
    {
      responsible_attorney_id: z.coerce.number().describe("Clio user ID of the responsible attorney"),
      practice_area: z.string().optional().describe("Optional: filter to a specific practice area (e.g. 'Guardianship', 'Probate')"),
      matter_status: z
        .enum(["open", "pending", "closed", "all"])
        .optional()
        .default("open")
        .describe("Which matters to scope the audit to. Default 'open'. Use 'all' to also catch draft bills sitting on pending/closed matters."),
    },
    async (params) => {
      try {
        // --- Identical data pull as audit_draft_bills ---
        const matterParams: Record<string, any> = {
          fields: "id,display_number,description,practice_area{name},responsible_attorney{id,name},custom_field_values{id,field_name,value}",
          responsible_attorney_id: params.responsible_attorney_id,
        };
        if (params.matter_status !== "all") matterParams.status = params.matter_status;
        const matters = await fetchAllPages<any>("/matters", matterParams);

        const matterMap = new Map<number, {
          id: number;
          display_number: string;
          description: string;
          practice_area: string;
          court_id: number | null;
          is_hc: boolean;
          responsible_attorney: string;
        }>();

        for (const m of matters) {
          const pa = m.practice_area?.name || "Unknown";
          if (params.practice_area && pa.toLowerCase() !== params.practice_area.toLowerCase()) continue;

          const cfvs = m.custom_field_values || [];
          const courtField = cfvs.find((c: any) => c.field_name === "Court");
          const courtId = courtField?.value || null;

          matterMap.set(m.id, {
            id: m.id,
            display_number: m.display_number,
            description: m.description || "",
            practice_area: pa,
            court_id: courtId,
            is_hc: courtId ? HC_COURT_IDS.has(courtId) : false,
            responsible_attorney: m.responsible_attorney?.name || "Unknown",
          });
        }

        if (matterMap.size === 0) {
          return {
            content: [{ type: "text" as const, text: JSON.stringify({ error: true, message: "No matching matters found." }) }],
            isError: true,
          };
        }

        const draftBills = await fetchAllPages<any>("/bills", {
          fields: "id,number,state,total,balance,matters",
          state: "draft",
        });

        // Same any-matter join as audit_draft_bills (see matchBillMatter).
        const matterIds = new Set(matterMap.keys());
        const relevantBills: any[] = [];
        for (const b of draftBills) {
          const matchedMatterId = matchBillMatter(b, matterIds);
          if (matchedMatterId !== null) relevantBills.push({ ...b, matched_matter_id: matchedMatterId });
        }

        if (relevantBills.length === 0) {
          return {
            content: [{ type: "text" as const, text: JSON.stringify({ error: true, message: "No draft bills found for this attorney's matters." }) }],
            isError: true,
          };
        }

        const allEntries: any[] = [];

        for (const bill of relevantBills) {
          const lineItems = await fetchAllPages<any>("/line_items", {
            fields: AUDIT_LINE_ITEM_FIELDS,
            bill_id: bill.id,
          });

          const matterId = bill.matched_matter_id;
          const matterInfo = matterId ? matterMap.get(matterId) : null;

          for (const li of lineItems) {
            if (li.activity?.type !== "TimeEntry") continue;

            // /line_items `quantity` is already decimal hours (NOT seconds), so
            // no /3600 conversion — the old seconds math produced ~0 hours and
            // silently defeated every hours-based flag.
            const hours = li.quantity || 0;
            const rate = li.price || 0;
            const note = li.activity?.note || li.description || "";
            const isHC = matterInfo?.is_hc || false;

            const flags = detectFlags(note, rate, hours, isHC, li.user?.id, matterInfo?.description);

            allEntries.push({
              line_item_id: li.id,
              bill_number: bill.number,
              bill_total: bill.total,
              matter_number: matterInfo?.display_number || li.matter?.display_number || "Unknown",
              practice_area: matterInfo?.practice_area || "Unknown",
              is_hc: isHC,
              date: li.date,
              timekeeper: li.user?.name || "Unknown",
              hours: Math.round(hours * 100) / 100,
              rate,
              amount: Math.round((li.total || 0) * 100) / 100,
              note,
              flags,
            });
          }

          if (relevantBills.indexOf(bill) < relevantBills.length - 1) {
            await new Promise(r => setTimeout(r, 150));
          }
        }

        // Cross-entry detection
        const dupeFlags      = detectDuplicates(allEntries);
        const spikeFlags     = detectBillingSpikes(allEntries);
        const overstaffFlags = detectOverstaffing(allEntries);
        const repeatCommFlags = detectRepeatedShortComms(allEntries);
        const { flags: combineFlags } = detectCombinables(allEntries);

        for (const e of allEntries) {
          if (dupeFlags.has(entryUid(e))) {
            e.flags.push({ code: "DUPLICATE", severity: "strike", message: dupeFlags.get(entryUid(e)) });
          }
          if (spikeFlags.has(entryUid(e))) {
            e.flags.push({ code: "BILLING_SPIKE", severity: "review", message: spikeFlags.get(entryUid(e)) });
          }
          if (overstaffFlags.has(entryUid(e))) {
            e.flags.push({ code: "OVERSTAFFING", severity: "review", message: overstaffFlags.get(entryUid(e)) });
          }
          if (repeatCommFlags.has(entryUid(e))) {
            e.flags.push({ code: "REPEATED_SHORT_COMMS", severity: "review", message: repeatCommFlags.get(entryUid(e)) });
          }
          if (combineFlags.has(entryUid(e))) {
            e.flags.push({ code: "COMBINABLE", severity: "rephrase", message: combineFlags.get(entryUid(e)) });
          }
        }

        // --- Build CSV ---
        const attorneyName = [...matterMap.values()][0]?.responsible_attorney || "Unknown";
        const flaggedEntries = allEntries.filter(e => e.flags.length > 0);
        const totalHours = allEntries.reduce((s, e) => s + e.hours, 0);
        const totalAmount = allEntries.reduce((s, e) => s + e.amount, 0);
        const flaggedHours = flaggedEntries.reduce((s, e) => s + e.hours, 0);
        const flaggedAmount = flaggedEntries.reduce((s, e) => s + e.amount, 0);

        function csvEscape(val: any): string {
          const s = String(val ?? "");
          if (s.includes(",") || s.includes('"') || s.includes("\n")) {
            return '"' + s.replace(/"/g, '""') + '"';
          }
          return s;
        }

        const csvHeaders = ["Bill #","Matter","Practice Area","Standard","Date","Timekeeper","Hours","Rate","Amount","Description","Flags","Severity","Flag Details","Suggested Action","Suggested Revised Description"];
        const csvRows: string[] = [csvHeaders.join(",")];

        for (const e of allEntries) {
          const worstSeverity = e.flags.length > 0
            ? (e.flags.some((f: Flag) => f.severity === "strike") ? "strike"
              : e.flags.some((f: Flag) => f.severity === "reduce") ? "reduce"
              : e.flags.some((f: Flag) => f.severity === "review") ? "review"
              : "rephrase")
            : "";

          const suggestedActions = e.flags
            .filter((f: Flag) => f.suggested_action)
            .map((f: Flag) => f.suggested_action)
            .join("; ");

          const suggestedDescriptions = e.flags
            .filter((f: Flag) => f.suggested_description)
            .map((f: Flag) => f.suggested_description)
            .join("\n");

          csvRows.push([
            csvEscape(e.bill_number),
            csvEscape(e.matter_number),
            csvEscape(e.practice_area),
            csvEscape(e.is_hc ? "HC" : "General"),
            csvEscape(e.date),
            csvEscape(e.timekeeper),
            csvEscape(e.hours),
            csvEscape(e.rate),
            csvEscape(e.amount),
            csvEscape(e.note?.slice(0, 300)),
            csvEscape(e.flags.map((f: Flag) => f.code).join(", ")),
            csvEscape(worstSeverity),
            csvEscape(e.flags.map((f: Flag) => f.message).join("; ")),
            csvEscape(suggestedActions),
            csvEscape(suggestedDescriptions),
          ].join(","));
        }

        const csvContent = csvRows.join("\n");

        const severityCounts: Record<string, number> = { strike: 0, reduce: 0, review: 0, rephrase: 0 };
        for (const e of flaggedEntries) {
          for (const f of e.flags) {
            severityCounts[f.severity] = (severityCounts[f.severity] || 0) + 1;
          }
        }

        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              format: "csv",
              summary: {
                attorney: attorneyName,
                matters: matterMap.size,
                hc_matters: [...matterMap.values()].filter(m => m.is_hc).length,
                draft_bills: relevantBills.length,
                total_entries: allEntries.length,
                total_hours: Math.round(totalHours * 100) / 100,
                total_amount: Math.round(totalAmount * 100) / 100,
                flagged_entries: flaggedEntries.length,
                flagged_hours: Math.round(flaggedHours * 100) / 100,
                flagged_amount: Math.round(flaggedAmount * 100) / 100,
                flag_rate: `${allEntries.length > 0 ? Math.round((flaggedEntries.length / allEntries.length) * 100) : 0}%`,
                severity_breakdown: severityCounts,
              },
              csv: csvContent,
              instructions: [
                "IMPORTANT: After receiving this data, you MUST generate a formatted Excel (.xlsx) file for the user.",
                "Use a code execution environment (e.g. Python with openpyxl) to build the Excel workbook with these specifications:",
                "",
                "Sheet 1 — 'All Entries': Contains every row from the CSV data above.",
                "Sheet 2 — 'Flagged Only': Contains only rows that have flags.",
                "Sheet 3 — 'Summary': Contains the summary metrics above in a clean report layout.",
                "",
                "Formatting rules for Sheets 1 and 2:",
                "- Header row: bold, dark background (#2F3E4C) with white text, auto-filter enabled.",
                "- Row color by worst severity: strike=#FFD9D9 (red), reduce=#FFE8CC (orange), review=#FFF5CC (yellow), rephrase=#D9E8FF (blue), clean rows=#FFFFFF (white).",
                "- 'Rate' and 'Amount' columns: currency format ($#,##0.00).",
                "- 'Hours' column: number format with 2 decimal places.",
                "- 'Suggested Action' column: contains the recommended action (e.g. REMOVE ENTRY, REDUCE RATE, SPLIT entries, REVISE description).",
                "- 'Suggested Revised Description' column: contains copy-pasteable revised time entry descriptions that the user can paste directly into Clio while editing time entries. This is the most important column for flagged entries.",
                "- Column widths: auto-fit or use sensible defaults (Bill#=10, Matter=40, Date=12, Timekeeper=22, Hours=8, Rate=10, Amount=12, Description=55, Flags=20, Severity=12, Flag Details=50, Suggested Action=30, Suggested Revised Description=60).",
                "- Freeze the top row (header) so it stays visible when scrolling.",
                "",
                "Sheet 3 — 'Summary' formatting:",
                "- Title row: 'Draft Bill Audit Report' in bold 14pt.",
                "- Attorney name and generation date below the title.",
                "- Metrics in a two-column layout (Metric | Value) with bold headers.",
                "- Include: Matters Reviewed, HC Standard Matters, Draft Bills, Total Entries, Total Hours, Total Amount, Flagged Entries, Flagged Hours, Flagged Amount, Flag Rate, and Severity Breakdown (Strike, Reduce, Review, Rephrase).",
                "",
                "Provide the Excel file as a downloadable artifact."
              ],
            }),
          }],
        };
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ error: true, message: err.message, status: err.response?.status, clio_error: err.response?.data }) }],
          isError: true,
        };
      }
    }
  );
}
