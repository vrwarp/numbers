import type { MinistryEntry } from "../ministries";
import { MINISTRY_GROUPS } from "./ministry-groups";

/**
 * The built-in catalog's guidance text and everything derived from it. Import
 * it through "@/lib/ministries", which re-exports it; it lives apart only so
 * that ~10 KB of prose stays out of the pages that use the small helpers there
 * (claim review above all). That needs both modules to be side-effect free,
 * hence the PURE annotations on their module-level calls.
 */

/**
 * Default per-category guidance, keyed by account code. Fed to the AI-suggest
 * prompt (and pre-filled into the treasurer's editor) to disambiguate
 * look-alike categories; inferred from the church's 2019–2021 QuickBooks
 * transaction history. Plain data, never printed on the form or translated.
 * Codes absent from the transaction history carry a best-guess note inferred
 * from the category name and its neighbors.
 */
export const DEFAULT_MINISTRY_DESCRIPTIONS: Record<string, string> = /* @__PURE__ */ (() => ({
  // Administration & General Expense
  "210":
    "Honoraria for guest speakers at worship services and special meetings: Sunday pulpit supply for the English or Chinese service (typically a flat per-Sunday check), plus occasional Friday/Saturday evangelistic or missionary speakers; the check sometimes goes to the speaker's organization instead. Speakers for classes, workshops, or retreats belong to the hosting program's category.",
  "212":
    "Registration fees and membership dues for conferences, conventions, and training events church workers attend (e.g. a church workers convention). Retreat registrations go under Retreats Expense instead.",
  "215":
    "Gifts and appreciation for staff and volunteers: Christmas/year-end gift cards for pastoral and office staff, ordination gifts, retiring-deacon appreciation. Funeral or bereavement flowers belong under Caring; food for church-wide celebrations under 400.",
  "237":
    "Consumable office supplies: printer paper, ink and toner, envelopes, stationery, stamps, small software licenses (e.g. Microsoft 365), key copies, annual fire-extinguisher service. Durable machines are 239 Office Equipment; the copier lease and per-copy billing are 260.",
  "239":
    "Durable office hardware: computers (e.g. replacing an office or secretary PC), printers, monitors, shredders, office furniture and similar equipment purchases. Consumables like paper and ink are 237 Office Supplies.",
  "245":
    "Bottled drinking-water delivery for the church building (5-gallon bottles / fountain service), typically a small monthly invoice from the water vendor.",
  "250":
    "Catering and food for church luncheons, receptions, and refreshments: Chinese New Year, Mother's Day and Father's Day lunches, farewell and ceremony receptions (including cakes), monthly congregational refreshments, choir lunches, lunches for volunteer work crews. Refreshments bought as supplies for a specific ministry's event usually follow that event's own category.",
  "253":
    "Kitchen consumables and equipment for the church kitchen: bulk warehouse (e.g. Costco) runs for paper goods, paper towels, rice, coffee, cookware and cleaning supplies, plus kitchen equipment service such as range-hood maintenance.",
  "255":
    "Communion elements and supplies for both English and Chinese services: bread, juice, cups, and communion ware such as trays and plates.",
  "260":
    "Copier lease and reproduction: the monthly copier lease invoice and per-copy/maintenance billing from the copier vendor. Printer ink and paper are 237 Office Supplies.",
  "265": "Contracted janitorial and cleaning service for the church buildings, usually a fixed monthly invoice.",
  "266":
    "Routine gardening and lawn-care service, billed per visit or monthly, plus small yard clean-up extras. Larger one-time landscape projects are 525 Landscape Improvement.",
  "270":
    "Security and alarm system: quarterly alarm-monitoring fees, alarm repairs and battery service, and city/county alarm permits.",
  "283":
    "Worship media and audio/visual: sound gear (microphones, mixers, drum parts, in-ear monitors), media-room hardware (storage drives, cables, batteries), piano tuning, projection and streaming equipment, video/music licensing (e.g. CVLI, CCLI), church website domain renewals, and printing of the church journal/publication.",
  // Education
  "300":
    "Sunday-morning children's ministry (e.g. \"The Rock\"): quarterly curriculum and teaching materials, snacks, children's books, graduation gifts, Easter kids' events, teacher appreciation, kids' class Zoom licenses, parent-workshop speaker honoraria, volunteer background checks. The Friday-night kids program is 315; one-off seasonal kids events are 330.",
  "311":
    "English adult Christian-education classes: teaching subscriptions (e.g. RightNow Media), study guides and class materials for the English congregation's adult classes.",
  "315":
    "The Friday-night children's program (e.g. \"Shining Stars\"): weekly curriculum, snacks, goodie bags, family fun nights, Trunk-or-Treat family outreach night, care packages, Christmas stockings. Sunday children's classes are 300; VBS is 320.",
  "320": "Vacation Bible School: VBS curriculum, decorations, crafts, snacks, and supplies for the annual VBS week.",
  "330":
    "One-off and seasonal children's events outside the weekly programs: Harvest Festival candy and materials for kids, holiday goodie-bag drop-offs, summer program supplies.",
  "340": "Sunday nursery / toddler care: paid hourly nursery workers during services, and nursery supplies.",
  "355":
    "Chinese-language books for the church library, including pastoral and preaching reference books that return to the library after use. Magazine and devotional subscriptions belong in 375.",
  "356":
    "English-language books for the church library, including pastors' and leaders' book orders.",
  "371":
    "Leadership training and development for the English congregation: leaders' retreats and workshops — refreshments, materials, training resources, and babysitting during leaders' retreats.",
  "375":
    "Annual subscriptions to Christian magazines and devotionals distributed to the congregation (e.g. mission-organization magazines, Daily Bread, Walk Thru The Bible). Library book purchases are 355/356.",
  // Fellowships & Ministries
  "400":
    "Church-wide celebrations and outreach spanning congregations: Chinese New Year celebration, ordination receptions, Harvest Festival, Thanksgiving feast, anniversary publications, baptism and baby-dedication supplies.",
  "410":
    "Mandarin choir/worship team: instruments and sound gear (e.g. in-ear monitors), sheet music, and music licensing for the Chinese congregation's worship.",
  "425":
    "Caring ministry for the Mandarin congregation: funeral and bereavement flowers, Mother's Day flowers and decorations, hospital visits, member care. English-side caring is 439.",
  "431":
    "English family & intergenerational small groups (e.g. \"Roots\"): study-book sets, group gatherings and event babysitting, baby-dedication receptions.",
  "432":
    "English congregation evangelistic and caring outreach: the recurring English Café / Crossing coffee-and-cake hospitality, Easter and Thanksgiving outreach, Christmas cookie outreach, Harvest Festival outreach, baptism gifts. One-off neighborhood or community events are 433.",
  "433":
    "English-led neighborhood and community ministry: community events serving the neighborhood, such as a BBQ at the partner elementary school. The recurring café hospitality and seasonal outreach events are 432.",
  "434":
    "MERGE, an English fellowship group: gatherings, food (e.g. dumpling night), and study-book sets.",
  "435":
    "TRANSPARENT, the English young-adult fellowship: gatherings and food, study-book sets, outreach BBQs, Zoom licenses, activity supplies (e.g. secret-santa shipping). Its dedicated retreat is 481.",
  "439":
    "Caring ministry for the English congregation: gift Bibles and care gift bags, flowers, care packages, meals and support for members in grief, illness, or need. Mandarin-side caring is 425.",
  "440":
    "Footprint(s), the youth fellowship: Friday-night food and snacks, counselor dinners and training, study books, program materials, care packages, senior send-off, seasonal outreach parties, volunteer background checks (e.g. Protect My Ministry). Youth retreats are 471.",
  "450":
    "Joshua Fellowship, a Mandarin-speaking fellowship group: gatherings, food, study materials, and speakers charged to its budget.",
  // Retreats Expense
  "470":
    "The church-wide summer retreat: venue deposits and balance payments (e.g. university campus), speaker honoraria plus their airfare and lodging, children's care workers, lifeguard, registration refunds, publicity and materials. Youth-specific retreats are 471; the young-adult TRANSPARENT retreat is 481.",
  "471":
    "Youth retreats and conferences (retreat aka \"Bigfoot\"): venue payments, speaker honoraria, bus rental, registration fees, and shared costs with partner churches (e.g. a winter youth conference).",
  "481":
    "The TRANSPARENT young-adult retreat: venue deposits and payments (camp / conference center), speaker honoraria, nursery care, food, and retreat supplies.",
  // Property Rental & Maintenance
  "525":
    "One-time landscape improvement projects such as paving or repaving the grounds, new plantings, and irrigation. Routine mowing and gardening service is 266; tree removal and yard repairs have historically been booked to 530.",
  "530":
    "Building repairs and upkeep: plumbing and drain-rooter work, toilet and faucet repairs, fence and parking-lot repairs, light-bulb replacement, A/C repair, tree removal, monthly pest-control service. Renovation projects are 540; janitorial service is 265.",
  "535":
    "Rent the church pays for space it uses: school facility rental for worship services (e.g. via Facilitron), portable/modular building lease, overflow parking-lot rental.",
  "540":
    "Capital renovation and construction on church buildings — contractor work that upgrades or remodels rather than repairs (repairs are 530).",
  // Missions
  "811":
    "A designated short-term mission trip (trip slot 2 — e.g. the Taiwan STM): team travel, trip materials, and donations to host churches or ministries (e.g. VBS materials and gifts for children at the destination).",
  "813":
    "A designated short-term mission trip (trip slot 4 — e.g. a pastor's mission trip): team travel, trip materials, and donations to the hosts.",
  "850":
    "Regular budgeted support to mission organizations and missionaries, usually semiannual checks to each organization. One-time or surplus-designated mission gifts and short-term trip costs are separate.",
}))();

/** The built-in list as catalog entries — the seed the treasurer's editor
 *  starts from and the fallback the loader serves while the table is empty.
 *  Every default option carries a 3-digit code, so the parse always succeeds. */
export const DEFAULT_MINISTRY_ENTRIES: MinistryEntry[] = /* @__PURE__ */ MINISTRY_GROUPS.flatMap((g, gi) =>
  g.options.map((opt, oi) => {
    const m = opt.match(/^(\d{3})\s+(.*)$/);
    const code = m ? m[1] : "";
    return {
      code,
      name: m ? m[2] : opt,
      group: g.label,
      description: DEFAULT_MINISTRY_DESCRIPTIONS[code] ?? "",
      active: true,
      sortOrder: gi * 100 + oi,
    };
  })
);

/**
 * Merge the built-in defaults into an edited catalog (the treasurer's "Load
 * defaults" action). Non-destructive: a row whose code matches a default gets
 * the default description only when its own is blank, and nothing else about
 * existing rows changes — treasurer-authored text always wins, and archived
 * categories stay archived (a code present on ANY row, active or archived,
 * counts as present, so loading defaults never resurrects one). Defaults whose
 * codes are absent entirely come back in `missing`, in default-list order, for
 * the caller to append as new rows.
 */
export function mergeDefaultMinistries<T extends { code: string; description: string }>(
  rows: readonly T[]
): { rows: T[]; missing: MinistryEntry[]; filled: number } {
  const byCode = new Map(DEFAULT_MINISTRY_ENTRIES.map((e) => [e.code, e]));
  let filled = 0;
  const merged = rows.map((r) => {
    const def = byCode.get(r.code);
    if (!def || !def.description || r.description.trim() !== "") return r;
    filled += 1;
    return { ...r, description: def.description };
  });
  const present = new Set(rows.map((r) => r.code));
  const missing = DEFAULT_MINISTRY_ENTRIES.filter((e) => !present.has(e.code));
  return { rows: merged, missing, filled };
}
