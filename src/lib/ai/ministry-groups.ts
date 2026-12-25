/**
 * The built-in chart of accounts. Import it through "@/lib/ministries", which
 * documents and re-exports it; a leaf module because both that file and
 * ministry-defaults.ts derive module-level constants from it. The PURE call is
 * what lets the bundler prove the file free of side effects (see
 * ministry-defaults.ts); a bare array of objects doesn't qualify.
 */
export const MINISTRY_GROUPS = /* @__PURE__ */ (() =>
  [
    {
      label: "Administration & General Expense",
      options: [
        "210 Sunday Guest Speaker Honorarium",
        "212 Dues and Registration",
        "215 Gifts and Appreciation",
        "237 Office Supplies",
        "239 Office Equipment",
        "245 Drinking Water",
        "250 Luncheon Catering",
        "253 Kitchen Equipment & Supplies",
        "255 Holy Communion Supplies",
        "260 Copier & Reproduction",
        "265 Janitorial & Cleaning",
        "266 Gardening",
        "270 Security System",
        "283 Media, Audio, Visual System",
      ],
    },
    {
      label: "Education",
      options: [
        "300 Children Sunday School",
        "311 CE Classes - English Adult",
        "315 Children Friday Night Program",
        "320 VBS",
        "330 Misc. Children Program (Summer Program, etc.)",
        "340 Nursery / Toddler Program",
        "355 Library - Mandarin",
        "356 Library - English",
        "371 Leadership Development - English",
        "375 Literature Subscription",
      ],
    },
    {
      label: "Fellowships & Ministries",
      options: [
        "400 Churchwide Celebration/Outreach",
        "410 Choir/Worship Team - Mandarin",
        "425 Caring - Mandarin",
        "431 English Small Group - Family & Int. Gen.",
        "432 English Evangelical/Caring Outreach",
        "433 English Neighborhood & Community Ministry",
        "434 English MERGE",
        "435 English TRANSPARENT",
        "439 Caring - English",
        "440 Youth Fellowship (aka Footprint)",
        "450 Joshua Fellowship - Mandarin",
      ],
    },
    {
      label: "Retreats Expense",
      options: ["470 Summer Retreat", "471 Youth Retreat", "481 TRANSPARENT Retreat"],
    },
    {
      label: "Property Rental & Maintenance",
      options: [
        "525 Landscape Improvement",
        "530 Building Maintenance, Repair & Misc.",
        "535 Property Rental",
        "540 Building Renovation",
      ],
    },
    {
      label: "Missions",
      options: [
        "811 Short Term Mission Trip 2",
        "813 Short Term Mission Trip 4",
        "850 Mission Org & Missionary Support, Regular",
      ],
    },
  ] as const)();
