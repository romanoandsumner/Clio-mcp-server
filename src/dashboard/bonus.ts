// ============================================================
// Bonus computation (extracted from download_dashboard_update).
// Pure bracket math — given each month's per-initials collections and the bonus
// config, computes per-attorney YTD/bracket/bonus-earned. No workbook access, so
// it's unit-testable and type-checked.
// ============================================================
import { round2 } from "../utils/num";
import { MONTH_NAMES_FULL } from "../domain/roster";

export type BonusAttorney = {
  ini: string; salary: number; associate: string; paralegal: string;
  paraSalary: number; legalAsst: number; payroll: number;
  // Fixed base target ("Target" column on the Bonus Config sheet). When > 0 it
  // IS the base target and the salary/overhead formula is not used.
  target?: number;
};

// ── The firm's bonus attribution model (single source of truth) ──
//
// TARGETS — partners use the agreed 2026 team-cost targets from Paul's
// memo "2026 Partner Bonus: Corrections to How We Measure the Targets"
// (Sept 28, 2026; accepted at the Oct 20 bonus meeting) and its workbook
// "2026 Partner Bonus - How It Works and Partner Tabs" (Box: Admin > Practice
// Growth > Traction > Bonus & Profit Sharing Redevelopment). Each target =
// actual 2026 pay of the partner + associate + paralegal, a $10,000/associate-FTE
// planned bonus, actual employer taxes/benefits, and overhead of $831,759
// (Baker Tilly, 12 mo. to June 2026) ÷ 7.895 fee-earner FTEs = $105,349 per
// share × shares carried (1 partner + 1 per associate FTE + 0.5 per paralegal
// FTE). Provisional: trued up in December on actual 2026 overhead — edit the
// Target column on the Bonus Config sheet; no code change needed.
//
// COLLECTIONS — NOT Paul's Rule B (responsible-attorney based). Credit is the
// SUM OF INDIVIDUAL col-N collections (by WORKING timekeeper, so regardless of
// whose matter) of exactly the people whose cost sits in the target:
//   - PAR: own + NAF (associate) + ACA (paralegal) + SKH and JAD (Sara Hebert
//     and Josh Dunegan, former).
//   - KES: own + JPB (associate, Mar 31–Jul 31 — his cost is in Paul's KES
//     target, so his collections, tail included, credit KES) + SAB and AFL
//     (paralegals; Anna's tail keeps crediting KES until it stops) + EAH and
//     LSH (Elizabeth Hagelstein, Lindsey Hebert, former). Elissa Silguero (EDS)
//     was firm staff: her collections credit no one.
//   - NRN: own + TBS (associate) + TMW (paralegal, from Dec 2026) + AKG
//     (paralegal through Oct 2026; her tail keeps crediting NRN) + NSJ, ASC and CWW
//     (Naiymah Jackson, Amy Coli and Christopher Winiecki, former).
//   - CWW is split by matter (BONUS_MATTER_SPLITS): Chris was Nick's associate
//     until Oct 2025, then did contract work for Kenny. His collections on
//     Kenny's matters credit KES (as "CWW@KES"); everything else — his Nick-era
//     tail and his contract work on Nick's own matters — credits NRN. (Checked
//     against Jan–Aug 2026: none of his pre-cutover invoices are on Kenny's
//     matters, so routing by responsible attorney matches the cutover.)
//   - FORMER STAFF: each partner keeps the tail collections of their own former
//     staff (listed in the paralegal field), like Anna's. Other former billers
//     credit no one.
//   - Associates (NAF, TBS) are unchanged: own collections only, against the
//     salary + payroll + overhead-share formula. The same dollars count for
//     the associate and the partner.
//   - MNH (departing) rolls up to nobody: neither her collections nor her
//     cost go to any partner (MNH_SPLIT_AMONG is empty).
export const FIRM_BONUS_ATTORNEYS: BonusAttorney[] = [
  { ini: "PAR", salary: 332340, associate: "NAF", paralegal: "ACA,SKH,JAD", paraSalary: 80000, legalAsst: 0, payroll: 0.17, target: 919899 },
  { ini: "KES", salary: 332340, associate: "JPB", paralegal: "SAB,AFL,EAH,LSH,CWW@KES", paraSalary: 75000, legalAsst: 0, payroll: 0.17, target: 743161 },
  { ini: "NRN", salary: 255000, associate: "TBS", paralegal: "TMW,AKG,NSJ,ASC,CWW", paraSalary: 75000, legalAsst: 0, payroll: 0.17, target: 845606 },
  { ini: "NAF", salary: 130000, associate: "", paralegal: "",        paraSalary: 0,     legalAsst: 0, payroll: 0.17 },
  { ini: "MNH", salary: 110000, associate: "", paralegal: "",        paraSalary: 0,     legalAsst: 0, payroll: 0.17 },
  { ini: "TBS", salary: 167500, associate: "", paralegal: "",        paraSalary: 0,     legalAsst: 0, payroll: 0.17 },
];

// No shared-associate split: MNH's collections and cost go to no partner.
export const MNH_SPLIT_AMONG: string[] = [];

// Route one timekeeper's collections by RESPONSIBLE ATTORNEY: the part on
// `responsible`'s matters moves from `ini` to the synthetic key `creditKey`,
// which that partner lists in their credit fields.
export type MatterSplit = { ini: string; responsible: string; creditKey: string };
export const BONUS_MATTER_SPLITS: MatterSplit[] = [
  { ini: "CWW", responsible: "KES", creditKey: "CWW@KES" },
];

/**
 * Apply BONUS_MATTER_SPLITS to per-month col-N collections (returns a copy).
 * @param amounts monthName -> creditKey -> $ of `ini`'s collections on `responsible`'s matters
 * The moved amount is capped at what `ini` has that month, so the firm total is unchanged.
 */
export function applyMatterSplits(
  monthCollections: Record<string, Record<string, number>>,
  splits: MatterSplit[],
  amounts: Record<string, Record<string, number>>,
): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const [mn, mc] of Object.entries(monthCollections)) {
    const row = { ...mc };
    for (const sp of splits) {
      const moved = Math.min(Math.max(0, amounts[mn]?.[sp.creditKey] ?? 0), row[sp.ini] ?? 0);
      if (!moved) continue;
      row[sp.ini] = round2((row[sp.ini] ?? 0) - moved);
      row[sp.creditKey] = round2((row[sp.creditKey] ?? 0) + moved);
    }
    out[mn] = row;
  }
  return out;
}
export type BonusBracket = { width: number; rate: number };
export type BonusRow = {
  month: string; collections: number; ytd: number; bracket: string;
  toNext: number; bonusEarned: number; cumBonus: number;
};
export type BonusData = Record<string, { baseTarget: number; rows: BonusRow[] }>;

// Sum collections for a (possibly multi-initial) associate/paralegal field.
// Accepts a single initial ("AFL") or a comma/plus/slash list ("SAB,AFL").
function parseInitials(field: string | undefined): string[] {
  if (!field) return [];
  return field.split(/[,+/]/).map((s) => s.trim().toUpperCase()).filter(Boolean);
}

function sumByInitials(mc: Record<string, number>, field: string | undefined): number {
  return parseInitials(field).reduce((sum, ini) => sum + (mc[ini] || 0), 0);
}

// FULLY LOADED cost of a partner's associate(s): each associate's salary +
// payroll on it + their overhead share, read from the associate's own config
// row (so sheet salary edits flow through). A partner earns on an associate's
// collections only after that associate has covered their full cost.
// An associate with no bonus row contributes no cost.
function associateCost(atty: BonusAttorney, all: BonusAttorney[], overheadShare: number): number {
  return parseInitials(atty.associate).reduce((sum, ini) => {
    const a = all.find((x) => x.ini.toUpperCase() === ini);
    return a ? sum + a.salary * (1 + a.payroll) + overheadShare : sum;
  }, 0);
}

/**
 * Reconcile the Bonus Config read from the workbook sheet against the code
 * defaults (the firm's comp decisions).
 *
 * WHY: download_dashboard_update reads the "Bonus Config" sheet and then
 * REWRITES it from what it read, so a stale sheet silently self-perpetuates —
 * that is exactly how earlier attribution fixes never took effect: the sheet
 * still carried pre-decision mappings (PAR crediting JPB, KES crediting TBS,
 * AFL's tail dropped) and overrode the corrected defaults on every run. The
 * current model lives in FIRM_BONUS_ATTORNEYS: partners credit own +
 * associate + paralegal collections, associates credit their own only.
 *
 * RULES:
 * - The ROSTER (which attorneys have bonus rows) and the ATTRIBUTION fields
 *   (associate / paralegal credit lists) come from the code defaults.
 * - The COMP numbers (salary, paraSalary, legalAsst, payroll, target) stay
 *   sheet-editable: a positive sheet value wins over the default; blank/zero
 *   falls back to the default (so a half-filled row can't zero out a salary).
 * - Sheet rows for attorneys not in the defaults are dropped (e.g. JPB's
 *   stale standalone row); every divergence is reported in `notes`.
 */
export function reconcileBonusConfig(
  sheetRows: BonusAttorney[],
  defaults: BonusAttorney[],
): { attorneys: BonusAttorney[]; notes: string[] } {
  const notes: string[] = [];
  const byIni = new Map(sheetRows.map((r) => [r.ini.toUpperCase(), r]));
  const attorneys = defaults.map((def) => {
    const s = byIni.get(def.ini.toUpperCase());
    if (!s) {
      notes.push(`${def.ini}: no sheet row — using code defaults`);
      return { ...def };
    }
    const norm = (f: string) => f.split(/[,+/]/).map((x) => x.trim().toUpperCase()).filter(Boolean).join(",");
    if (norm(s.associate) !== norm(def.associate)) {
      notes.push(`${def.ini}: sheet associate "${s.associate || "(none)"}" overridden by firm config "${def.associate || "(none)"}"`);
    }
    if (norm(s.paralegal) !== norm(def.paralegal)) {
      notes.push(`${def.ini}: sheet paralegal "${s.paralegal || "(none)"}" overridden by firm config "${def.paralegal || "(none)"}"`);
    }
    return {
      ...def,
      salary: s.salary > 0 ? s.salary : def.salary,
      paraSalary: s.paraSalary > 0 ? s.paraSalary : def.paraSalary,
      legalAsst: s.legalAsst > 0 ? s.legalAsst : def.legalAsst,
      payroll: s.payroll > 0 ? s.payroll : def.payroll,
      target: (s.target ?? 0) > 0 ? s.target : def.target,
    };
  });
  const dropped = sheetRows.filter((r) => !defaults.some((d) => d.ini.toUpperCase() === r.ini.toUpperCase()));
  for (const r of dropped) notes.push(`${r.ini}: stale sheet row dropped (not in the firm bonus roster)`);
  return { attorneys, notes };
}

/**
 * Compute per-attorney bonus rows from monthly collections.
 * @param monthCollections monthName -> initials -> collected $ (individual, col N)
 * @param configAttorneys  bonus config (salary/associate/paralegal/etc.)
 * @param opts.firmOverhead/numAttorneys  overhead split inputs
 * @param opts.brackets    incremental bonus brackets (width + marginal rate)
 * @param opts.mnhSplitAmong initials that share MNH's collections equally
 */
export function computeBonusData(
  monthCollections: Record<string, Record<string, number>>,
  configAttorneys: BonusAttorney[],
  opts: { firmOverhead: number; numAttorneys: number; brackets: BonusBracket[]; mnhSplitAmong: string[] },
): BonusData {
  const { firmOverhead, numAttorneys, brackets, mnhSplitAmong } = opts;
  const overheadShare = firmOverhead / numAttorneys;
  const bonusData: BonusData = {};

  for (const atty of configAttorneys) {
    const baseTarget = (atty.target ?? 0) > 0
      ? atty.target!
      : atty.salary + atty.paraSalary + atty.legalAsst + (atty.payroll * (atty.salary + atty.paraSalary))
        + associateCost(atty, configAttorneys, overheadShare) + overheadShare;
    const bracketCeilings = [baseTarget, baseTarget + brackets[1].width, baseTarget + brackets[1].width + brackets[2].width];
    const rows: BonusRow[] = [];
    let ytd = 0;
    let cumBonus = 0;

    for (let mi = 0; mi < 12; mi++) {
      const mn = MONTH_NAMES_FULL[mi];
      const mc = monthCollections[mn];
      if (!mc) { rows.push({ month: mn, collections: 0, ytd, bracket: "-", toNext: 0, bonusEarned: 0, cumBonus }); continue; }

      // Attributed collections = own + associate(s) + paralegal(s) + MNH split.
      // associate/paralegal may list MULTIPLE initials (comma/plus/slash separated) —
      // e.g. an attorney who keeps crediting a former paralegal's ongoing collections
      // in addition to their current one (KES = "SAB,AFL").
      let collections = mc[atty.ini] || 0;
      collections += sumByInitials(mc, atty.associate);
      collections += sumByInitials(mc, atty.paralegal);
      if (mnhSplitAmong.includes(atty.ini)) {
        collections += (mc["MNH"] || 0) / mnhSplitAmong.length;
      }
      collections = round2(collections);

      const prevYtd = ytd;
      ytd = round2(ytd + collections);

      // Bracket label
      let bracket = "Bracket 1";
      if (ytd > bracketCeilings[2]) bracket = "Bracket 4";
      else if (ytd > bracketCeilings[1]) bracket = "Bracket 3";
      else if (ytd > bracketCeilings[0]) bracket = "Bracket 2";

      // To next bracket
      let toNext = 0;
      if (ytd <= bracketCeilings[0]) toNext = round2(bracketCeilings[0] - ytd + 0.01);
      else if (ytd <= bracketCeilings[1]) toNext = round2(bracketCeilings[1] - ytd + 0.01);
      else if (ytd <= bracketCeilings[2]) toNext = round2(bracketCeilings[2] - ytd + 0.01);

      // Bonus earned this month (incremental bracket calculation)
      let bonusEarned = 0;
      let remaining = collections;
      let cursor = prevYtd;
      for (let bi = 0; bi < brackets.length && remaining > 0; bi++) {
        const ceil = bi < bracketCeilings.length ? bracketCeilings[bi] : Infinity;
        const space = Math.max(0, ceil - cursor);
        const inBracket = Math.min(remaining, space);
        bonusEarned += inBracket * brackets[bi].rate;
        cursor += inBracket;
        remaining -= inBracket;
      }
      if (remaining > 0) bonusEarned += remaining * brackets[brackets.length - 1].rate;
      bonusEarned = round2(bonusEarned);
      cumBonus = round2(cumBonus + bonusEarned);

      rows.push({ month: mn, collections, ytd, bracket, toNext, bonusEarned, cumBonus });
    }
    bonusData[atty.ini] = { baseTarget: round2(baseTarget), rows };
  }
  return bonusData;
}

/**
 * §4.2 of the 2026 Partner Bonus Plan (Unanimous Written Consent, Nov 2026): a
 * fee received on a contingency-fee matter earns NO bonus until the Members
 * decide in writing how it is treated. The same hold applies to associate
 * bonuses (NRN, Nov 19 2026). Splits each month's per-initials collections into
 * the part that counts (`net`) and the contingency part held out (`held`).
 *
 * `contingency` is monthName -> initials -> $ collected on contingency matters
 * (a subset of that person's col-N collections). The held amount is capped at
 * what the person has that month, so `net + held` always equals the input and
 * no figure can go negative.
 */
export function holdOutContingency(
  monthCollections: Record<string, Record<string, number>>,
  contingency: Record<string, Record<string, number>>,
): { net: Record<string, Record<string, number>>; held: Record<string, Record<string, number>> } {
  const net: Record<string, Record<string, number>> = {};
  const held: Record<string, Record<string, number>> = {};
  for (const [mn, mc] of Object.entries(monthCollections)) {
    net[mn] = { ...mc };
    held[mn] = {};
    for (const [ini, amt] of Object.entries(contingency[mn] ?? {})) {
      const have = Math.max(0, mc[ini] ?? 0);
      const h = round2(Math.min(Math.max(0, amt), have));
      if (!h) continue;
      net[mn][ini] = round2(have - h);
      held[mn][ini] = h;
    }
  }
  return { net, held };
}
