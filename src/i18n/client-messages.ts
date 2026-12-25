import type en from "../../messages/en.json";

/**
 * Which message namespaces each part of the tree ships to the browser. The
 * whole catalog is >100 KB and would otherwise be inlined into every page.
 *
 * tests/unit/client-messages.test.ts walks the import graph from every page
 * and fails when a client component can reach a namespace its route does not
 * list here — a missing one would render raw keys.
 */
type Namespace = keyof typeof en;
/** A namespace, or a dotted path to one group or key inside it. */
export type MessagePath = Namespace | `${Namespace}.${string}`;

/** In the root layout, so available everywhere (error boundary included). */
export const BASE_MESSAGES = ["Brand", "Common", "Errors", "Feedback"] as const satisfies
  readonly Namespace[];

/**
 * Extras on top of BASE_MESSAGES, keyed by route; "chrome" is the signed-in
 * shell the root layout mounts beside the page. Page and chrome are siblings,
 * so a page must list a namespace even when the chrome has it too.
 */
export const SCOPED_MESSAGES = {
  chrome: [
    "Devices",
    "NavBar",
    "Notifications.card.noDevices",
    "Notifications.runtime",
    "PwaInstall",
  ],
  "/": ["Home", "ImageEditor", "PdfPreview", "ReceiptGrid", "Shoebox", "Viewer"],
  "/activity": ["Notifications.activity", "Notifications.push"],
  "/admin": ["Admin", "Esign"],
  "/approvals": ["Approvals", "Esign"],
  "/catalog-drafts": ["CatalogDrafts"],
  "/claims/[id]": [
    "AddReceipts",
    "Esign",
    "ImageEditor",
    "ManualEntry",
    "PdfPreview",
    "Positions.builtin",
    "ReceiptGrid",
    "Review",
    "Viewer",
  ],
  "/finance": ["Approvals", "Esign", "Finance"],
  "/members": ["Esign", "Members", "Positions.builtin"],
  "/ministries": ["Ministries", "Positions.builtin"],
  "/positions": ["Positions"],
  "/profile": [
    "Connections",
    "Devices",
    "Esign",
    "Identity",
    "NavBar.signOut",
    "Notifications",
    "Profile",
  ],
  "/search": ["ImageEditor", "PdfPreview", "Search", "Viewer"],
  "/signin": ["SignIn"],
  "/teams": ["Teams"],
  "/v/[token]": ["Verify"],
  "/vouch": ["Esign", "Vouch", "VouchScan"],
} as const satisfies Record<string, readonly MessagePath[]>;

export type MessageScope = keyof typeof SCOPED_MESSAGES;

type MessageTree = { [key: string]: unknown };

/** The subset of a catalog at `paths`, keeping its nesting. */
export function pickMessages(messages: MessageTree, paths: readonly string[]): MessageTree {
  const out: MessageTree = {};
  for (const path of paths) {
    const keys = path.split(".");
    const last = keys.pop()!;
    let from: MessageTree | undefined = messages;
    let to = out;
    for (const key of keys) {
      from = from?.[key] as MessageTree | undefined;
      to = (to[key] ??= {}) as MessageTree;
    }
    if (from && last in from) to[last] = from[last];
  }
  return out;
}
