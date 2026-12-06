import { describe, it, expect } from "vitest";
import { computeBonusData, reconcileBonusConfig, applyMatterSplits, FIRM_BONUS_ATTORNEYS, MNH_SPLIT_AMONG, BONUS_MATTER_SPLITS, type BonusBracket, type BonusAttorney } from "../src/dashboard/bonus";

const BRACKETS: BonusBracket[] = [
  { width: 0, rate: 0 },           // base target at 0%
  { width: 50000, rate: 0.05 },
  { width: 50000, rate: 0.10 },
  { width: Infinity, rate: 0.15 },
];

describe("computeBonusData", () => {
  it("brackets: base 100k @0%, then 5%/10% on the next 50k/50k", () => {
    const atty: BonusAttorney = { ini: "ATT", salary: 100000, associate: "", paralegal: "", paraSalary: 0, legalAsst: 0, payroll: 0 };
    const data = computeBonusData(
      { January: { ATT: 100000 }, February: { ATT: 60000 } },
      [atty],
      { firmOverhead: 0, numAttorneys: 1, brackets: BRACKETS, mnhSplitAmong: [] },
    );
    expect(data.ATT.baseTarget).toBe(100000);
    const jan = data.ATT.rows[0], feb = data.ATT.rows[1], mar = data.ATT.rows[2];
    expect(jan).toMatchObject({ month: "January", collections: 100000, ytd: 100000, bracket: "Bracket 1", bonusEarned: 0, cumBonus: 0 });
    // Feb 60k spans 150k (50k@5%=2500) + 10k@10%=1000 => 3500
    expect(feb).toMatchObject({ month: "February", collections: 60000, ytd: 160000, bracket: "Bracket 3", bonusEarned: 3500, cumBonus: 3500 });
    // months with no collections carry YTD + cumBonus, label "-"
    expect(mar).toMatchObject({ month: "March", collections: 0, ytd: 160000, bracket: "-", bonusEarned: 0, cumBonus: 3500 });
  });

  it("baseTarget includes paraSalary, payroll on (salary+para), and overhead share", () => {
    const atty: BonusAttorney = { ini: "X", salary: 100000, associate: "", paralegal: "", paraSalary: 50000, legalAsst: 0, payroll: 0.17 };
    const data = computeBonusData({}, [atty], { firmOverhead: 500000, numAttorneys: 5, brackets: BRACKETS, mnhSplitAmong: [] });
    // 100000 + 50000 + 0 + 0.17*(150000) + 500000/5 = 100000+50000+25500+100000 = 275500
    expect(data.X.baseTarget).toBe(275500);
  });

  it("credits a multi-initial paralegal field (e.g. KES keeps Anna + Stacy)", () => {
    const kes: BonusAttorney = { ini: "KES", salary: 0, associate: "TBS", paralegal: "SAB,AFL", paraSalary: 0, legalAsst: 0, payroll: 0 };
    const data = computeBonusData(
      { January: { KES: 1000, TBS: 500, SAB: 200, AFL: 300 } },
      [kes],
      { firmOverhead: 0, numAttorneys: 1, brackets: BRACKETS, mnhSplitAmong: [] },
    );
    // own 1000 + associate TBS 500 + paralegals SAB 200 + AFL 300 = 2000
    expect(data.KES.rows[0].collections).toBe(2000);
  });

  it("associate cost is fully loaded from the associate's own row (salary + payroll + overhead share); unknown associate adds no cost", () => {
    const p: BonusAttorney = { ini: "P", salary: 100000, associate: "A,ZZZ", paralegal: "", paraSalary: 0, legalAsst: 0, payroll: 0 };
    const a: BonusAttorney = { ini: "A", salary: 50000, associate: "", paralegal: "", paraSalary: 0, legalAsst: 0, payroll: 0.2 };
    const data = computeBonusData({}, [p, a], { firmOverhead: 10000, numAttorneys: 1, brackets: BRACKETS, mnhSplitAmong: [] });
    expect(data.P.baseTarget).toBe(180000); // 100000 + own OH 10000 + A (50000*1.2 + OH 10000); ZZZ has no row → 0
    expect(data.A.baseTarget).toBe(70000);  // 50000*1.2 + 10000 — associate's own row is unchanged
  });

  it("MNH collections split equally among the configured initials", () => {
    const par: BonusAttorney = { ini: "PAR", salary: 100000, associate: "", paralegal: "", paraSalary: 0, legalAsst: 0, payroll: 0 };
    const data = computeBonusData(
      { January: { PAR: 0, MNH: 30000 } },
      [par],
      { firmOverhead: 0, numAttorneys: 1, brackets: BRACKETS, mnhSplitAmong: ["PAR", "KES", "NRN"] },
    );
    expect(data.PAR.rows[0].collections).toBe(10000); // 30000 / 3
  });
});

describe("reconcileBonusConfig", () => {
  const defaults: BonusAttorney[] = [
    { ini: "PAR", salary: 332340, associate: "NAF", paralegal: "ACA",     paraSalary: 80000, legalAsst: 0, payroll: 0.17 },
    { ini: "KES", salary: 332340, associate: "JPB", paralegal: "SAB,AFL", paraSalary: 75000, legalAsst: 0, payroll: 0.17 },
    { ini: "TBS", salary: 167500, associate: "",    paralegal: "",        paraSalary: 0,     legalAsst: 0, payroll: 0.17 },
  ];
  const sheetRow = (o: Partial<BonusAttorney> & { ini: string }): BonusAttorney => ({
    salary: 0, associate: "", paralegal: "", paraSalary: 0, legalAsst: 0, payroll: 0.17, ...o,
  });

  it("attribution (associate/paralegal) comes from the code defaults, not a stale sheet", () => {
    // The exact stale state found live (2026-08): PAR credited JPB, KES credited
    // TBS (double-count — TBS has his own row) and lost AFL's tail.
    const sheet = [
      sheetRow({ ini: "PAR", salary: 332340, associate: "JPB", paralegal: "ACA", paraSalary: 80000 }),
      sheetRow({ ini: "KES", salary: 332340, associate: "TBS", paralegal: "SAB", paraSalary: 75000 }),
      sheetRow({ ini: "TBS", salary: 167500 }),
    ];
    const { attorneys, notes } = reconcileBonusConfig(sheet, defaults);
    const par = attorneys.find((a) => a.ini === "PAR")!;
    const kes = attorneys.find((a) => a.ini === "KES")!;
    expect(par.associate).toBe("NAF");
    expect(kes.associate).toBe("JPB");
    expect(kes.paralegal).toBe("SAB,AFL"); // AFL's tail keeps crediting KES until it stops
    expect(notes.length).toBeGreaterThanOrEqual(3); // PAR assoc, KES assoc, KES para all overridden
  });

  it("comp numbers stay sheet-editable; blank/zero falls back to defaults", () => {
    const sheet = [
      sheetRow({ ini: "PAR", salary: 350000, associate: "NAF", paralegal: "ACA", paraSalary: 82000, payroll: 0.2 }),
      sheetRow({ ini: "KES", salary: 0, associate: "JPB", paralegal: "SAB,AFL", paraSalary: 0 }), // blanks
    ];
    const { attorneys } = reconcileBonusConfig(sheet, defaults);
    const par = attorneys.find((a) => a.ini === "PAR")!;
    const kes = attorneys.find((a) => a.ini === "KES")!;
    expect(par.salary).toBe(350000);   // sheet edit honored
    expect(par.paraSalary).toBe(82000);
    expect(par.payroll).toBe(0.2);
    expect(kes.salary).toBe(332340);   // blank → default
    expect(kes.paraSalary).toBe(75000);
  });

  it("drops stale sheet rows not in the roster (JPB standalone) and keeps roster order", () => {
    const sheet = [
      sheetRow({ ini: "JPB", salary: 110000 }), // terminated — no own bonus row
      sheetRow({ ini: "KES", salary: 332340, associate: "JPB", paralegal: "SAB,AFL", paraSalary: 75000 }),
    ];
    const { attorneys, notes } = reconcileBonusConfig(sheet, defaults);
    expect(attorneys.map((a) => a.ini)).toEqual(["PAR", "KES", "TBS"]);
    expect(notes.some((n) => n.startsWith("JPB:"))).toBe(true);
    expect(notes.some((n) => n.startsWith("PAR: no sheet row"))).toBe(true);
  });

  it("initials-list comparison ignores spacing/separator/case differences", () => {
    const sheet = [
      sheetRow({ ini: "KES", salary: 332340, associate: "jpb", paralegal: "sab, afl", paraSalary: 75000 }),
    ];
    const { notes } = reconcileBonusConfig(sheet, defaults);
    expect(notes.filter((n) => n.startsWith("KES:"))).toEqual([]); // equivalent lists → no override note
  });
});

describe("FIRM_BONUS_ATTORNEYS (firm comp model pin — 2026-10, 9/28/26 memo targets)", () => {
  it("team mapping: PAR←NAF+ACA+SKH+JAD, KES←JPB+SAB,AFL,EAH,LSH, NRN←TBS+TMW,AKG,NSJ,ASC,CWW; associates roll up nothing; no MNH split", () => {
    const byIni = Object.fromEntries(FIRM_BONUS_ATTORNEYS.map((a) => [a.ini, a]));
    expect(FIRM_BONUS_ATTORNEYS.map((a) => a.ini)).toEqual(["PAR", "KES", "NRN", "NAF", "MNH", "TBS"]);
    expect(byIni.PAR.associate).toBe("NAF");
    expect(byIni.KES.associate).toBe("JPB"); // his Mar 31–Jul 31 cost is in Paul's KES target
    expect(byIni.NRN.associate).toBe("TBS");
    for (const ini of ["NAF", "MNH", "TBS"]) expect(byIni[ini].associate).toBe("");
    expect(byIni.PAR.paralegal).toBe("ACA,SKH,JAD"); // + Sara Hebert's and Josh Dunegan's tails
    expect(byIni.KES.paralegal).toBe("SAB,AFL,EAH,LSH,CWW@KES"); // + Anna's, Elizabeth Hagelstein's and Lindsey Hebert's tails (Elissa was firm staff)
    expect(byIni.NRN.paralegal).toBe("TMW,AKG,NSJ,ASC,CWW"); // Taylor (current) + Kaz's tail + + Naiymah Jackson's, Amy Coli's and Christopher Winiecki's tails
    expect(byIni.NAF.paralegal).toBe("");
    expect(byIni.MNH.paralegal).toBe("");
    expect(byIni.TBS.paralegal).toBe("");
    expect(MNH_SPLIT_AMONG).toEqual([]); // MNH's collections and cost go to no partner
  });

  it("partner credit = SUM of own + associate + para individual col N (no MNH); associates own only", () => {
    const data = computeBonusData(
      { January: { PAR: 1000, NAF: 500, ACA: 200, SKH: 5, SAB: 40, AFL: 60, EAH: 7, EDS: 6, LSH: 8, KES: 700, NRN: 800, AKG: 70, NSJ: 3, ASC: 4, CWW: 2, JAD: 1, MNH: 300, JPB: 50, TBS: 90, RT: 1000 } },
      FIRM_BONUS_ATTORNEYS,
      { firmOverhead: 500000, numAttorneys: 5, brackets: BRACKETS, mnhSplitAmong: MNH_SPLIT_AMONG },
    );
    expect(data.PAR.rows[0].collections).toBe(1706); // own 1000 + NAF 500 + ACA 200 + SKH 5 + JAD 1; MNH and RT (no team) excluded
    expect(data.KES.rows[0].collections).toBe(865);  // own 700 + JPB 50 + SAB 40 + AFL 60 + EAH 7 + LSH 8; EDS (firm) excluded
    expect(data.NRN.rows[0].collections).toBe(969);  // own 800 + TBS 90 + AKG 70 + NSJ 3 + ASC 4 + CWW 2
    expect(data.NAF.rows[0].collections).toBe(500);  // own only — unchanged by rolling up to PAR
    expect(data.MNH.rows[0].collections).toBe(300);  // own only — credited to no partner
    expect(data.TBS.rows[0].collections).toBe(90);   // own only — unchanged by rolling up to NRN
  });

  it("partner base targets are the fixed 9/28/26 memo targets; associates keep the salary×1.17 + overhead/5 formula", () => {
    const data = computeBonusData({}, FIRM_BONUS_ATTORNEYS, { firmOverhead: 500000, numAttorneys: 5, brackets: BRACKETS, mnhSplitAmong: MNH_SPLIT_AMONG });
    expect(data.PAR.baseTarget).toBe(919899);
    expect(data.KES.baseTarget).toBe(743161);
    expect(data.NRN.baseTarget).toBe(845606);
    expect(data.NAF.baseTarget).toBe(252100);   // 130000+0.17*130000+100000
    expect(data.MNH.baseTarget).toBe(228700);
    expect(data.TBS.baseTarget).toBe(295975);
  });
});

describe("fixed target", () => {
  it("a positive target replaces the formula; zero/absent falls back to it", () => {
    const fixed: BonusAttorney = { ini: "F", salary: 100000, associate: "", paralegal: "", paraSalary: 0, legalAsst: 0, payroll: 0, target: 150000 };
    const formula: BonusAttorney = { ini: "G", salary: 100000, associate: "", paralegal: "", paraSalary: 0, legalAsst: 0, payroll: 0, target: 0 };
    const data = computeBonusData({ January: { F: 160000 } }, [fixed, formula], { firmOverhead: 0, numAttorneys: 1, brackets: BRACKETS, mnhSplitAmong: [] });
    expect(data.F.baseTarget).toBe(150000);
    expect(data.F.rows[0].bonusEarned).toBe(500); // 10000 over target @5%
    expect(data.G.baseTarget).toBe(100000);
  });

  it("reconcile: a sheet Target edit wins; a blank sheet Target falls back to the code default", () => {
    const defaults: BonusAttorney[] = [{ ini: "PAR", salary: 1, associate: "", paralegal: "", paraSalary: 0, legalAsst: 0, payroll: 0.17, target: 919899 }];
    const row = (target: number): BonusAttorney => ({ ini: "PAR", salary: 1, associate: "", paralegal: "", paraSalary: 0, legalAsst: 0, payroll: 0.17, target });
    expect(reconcileBonusConfig([row(900000)], defaults).attorneys[0].target).toBe(900000); // December true-up edit honored
    expect(reconcileBonusConfig([row(0)], defaults).attorneys[0].target).toBe(919899);
  });
});

describe("matter splits (Chris Winiecki: Nick's until Oct 2025, then contract work for Kenny)", () => {
  it("CWW on Kenny's matters credits KES; the rest of CWW credits NRN; firm total unchanged", () => {
    expect(BONUS_MATTER_SPLITS).toEqual([{ ini: "CWW", responsible: "KES", creditKey: "CWW@KES" }]);
    const mc = applyMatterSplits(
      { January: { KES: 700, NRN: 800, CWW: 1000 } },
      BONUS_MATTER_SPLITS,
      { January: { "CWW@KES": 300 } },
    );
    expect(mc.January).toEqual({ KES: 700, NRN: 800, CWW: 700, "CWW@KES": 300 });
    const data = computeBonusData(mc, FIRM_BONUS_ATTORNEYS, { firmOverhead: 500000, numAttorneys: 5, brackets: BRACKETS, mnhSplitAmong: MNH_SPLIT_AMONG });
    expect(data.KES.rows[0].collections).toBe(1000); // own 700 + CWW on Kenny's matters 300
    expect(data.NRN.rows[0].collections).toBe(1500); // own 800 + rest of CWW 700
  });

  it("caps the moved amount at the timekeeper's col-N figure and leaves months without splits alone", () => {
    const mc = applyMatterSplits(
      { January: { CWW: 100 }, February: { CWW: 50 } },
      BONUS_MATTER_SPLITS,
      { January: { "CWW@KES": 250 } },
    );
    expect(mc.January).toEqual({ CWW: 0, "CWW@KES": 100 });
    expect(mc.February).toEqual({ CWW: 50 });
  });
});
