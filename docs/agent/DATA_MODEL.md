# Data model reference

Schema: `prisma/schema.prisma`. SQLite. After editing: `npx prisma migrate dev --name <name>`
and commit the generated migration. IDs are cuid strings.

## State machines

```
Receipt.status:        "unassigned" ──(claim PDF generated)──▶ "processed"
Reimbursement.status:  "draft"      ──(PDF generated)────────▶ "generated"   (frozen)
                          ◀──────────(revert to draft)──────────┘  (both transitions reversed)
```

- Any owned receipt can join a new claim regardless of status (multi-claim receipts are a
  feature); `processed` only records that ≥1 generated claim holds it.
- Deleting a draft claim cascades its line items and join rows; receipts revert to being
  selectable (their status never left `unassigned` — status changes only at PDF generation).
- `generated` claims: line-item PATCH/split/merge → 409; DELETE claim → 409; PDF re-download allowed.
- POST `/api/reimbursements/[id]/revert` (generated only, 409 else) is the escape hatch for
  mistakes noticed before the printed form is filed: claim → draft, its receipts →
  unassigned, AuditEvent(revert-to-draft). Rows keep `isVerified` — values were frozen at
  generation, so the attestations hold until edited.
- `Reimbursement.archivedAt` is NOT a status: POST/DELETE `/api/reimbursements/[id]/archive`
  sets/clears it on a `generated` claim whose printed form was turned in, moving it to the
  collapsed Archived section of `/claims`. Receipts stay `processed`; the packet and QR link
  keep working. Revert and submit clear it, so only `generated` claims are ever archived.

## Tables

### User
`id, firebaseUid?, email(unique), fullName?, mailingAddress?, role("member"),
esignAllowed(false), approvalsPaused(false), financePaused(false), adminPaused(false),
locale("en"), printIncludeReceipts(false), printIncludeCertificate(false), createdAt`
- Upserted by email at login (`/api/auth/session` after Firebase ID-token verification;
  the test-login route creates rows with `firebaseUid` NULL).
- `role` = `member | approver | secretary | chairman | treasurer | admin` — the
  VERIFIED roster mirror (docs/ESIGN_DESIGN.md §5.5): written only from
  signature-verified GRANT_ROLE/REVOKE_ROLE replay (highest active grant by
  `ROLE_RANK`, a capability chain), never by hand. Gates app surfaces (queues,
  pickers, admin); the roster is the signed truth. Chairman/secretary/treasurer
  are the executive officers (A11): all approver-or-above
  (`APPROVER_PLUS_ROLES`) and all role managers (`ROLE_MANAGER_ROLES`, the vouch
  screen's role controls); finance stays treasurer/admin.
- `esignAllowed` — A8 rollout allowlist flag (admin-managed app gate; never validity).
- `approvalsPaused` / `financePaused` / `adminPaused` — A10 self-service duty pauses,
  toggled by the member on their own profile (audited `update-availability`). App
  routing only: paused approvers leave the picker and refuse NEW submissions but keep
  already-assigned claims; paused treasurers lose queue+mark-paid; paused admins fail
  `isAppAdmin()` everywhere. Never a role change, invisible to ledger validity, and
  independent of the role — the flags survive role churn.
- `fullName`/`mailingAddress` are stamped onto the PDF; empty is allowed (PDF prints email /
  blank), dashboard nudges the user.
- `printIncludeReceipts` / `printIncludeCertificate` — the treasurer batch-print toolbar's
  two content toggles (docs/ESIGN_DESIGN.md §6.1), persisted so the choice follows the
  account across devices. Both default OFF (lean CFCC-forms-only output). Plain UI
  preference: read/written via `GET`/`PATCH /api/profile`, not audited, and never trusted
  by the print route (which re-derives ids/content per request).

### Receipt
`id, userId, filePath, originalFilePath?, mimeType, originalName, sizeBytes, status, note,
merchant, purchaseDate, extractedTotalCents?, extractedRefundCents?, extractedSummary,
annotatedAt?, annotationSource, fileSha256, createdAt`
- A receipt may join ANY number of claims (a purchase split across filings).
  `status="processed"` is a cache meaning "on ≥1 GENERATED claim", maintained at PDF
  generation and revert (revert releases a receipt only if no other generated claim holds
  it). Processed receipts stay selectable in the Shoebox; every claim consumes the SAME
  stored annotation (below) — the AI reads each receipt once, not once per claim.
- `note` is the user's optional description (set at upload, editable via PATCH any time,
  never touched by the AI). Shown on the Shoebox card, both review headers, and appended to
  the PDF appendix page label.
- `filePath` is RELATIVE to `DATA_DIR` (e.g. `uploads/<userId>/<id>.jpg`). Resolve/read only
  through `src/lib/storage.ts` (traversal guard).
- `originalFilePath` is NULL until the rotate/crop tool first overwrites `filePath`, at which
  point the pristine upload is copied to a sidecar (`<id>.orig.<ext>`) so the editor's "Restore
  original" can put it back. Stays set across further edits (it always points at the first
  upload); deleted alongside the receipt.
- `mimeType` after upload is only `image/jpeg` (everything raster is converted) or
  `application/pdf`.
- `merchant`/`purchaseDate`/`extracted*Cents`/`extractedSummary` + `annotatedAt`/
  `annotationSource` are THE ANNOTATION — stamped by the background worker shortly after
  upload (`annotationSource:"ai"`), by claim creation inline for receipts the worker hasn't
  reached, or by the manual-entry dialog (`"manual"`, which the worker never overwrites).
  `annotatedAt` NULL = never annotated → claim creation extracts inline. An image edit
  clears an AI annotation (and re-queues the read); a manual one survives it.
  `purchaseDate` is a transcription string ("YYYY-MM-DD" or "") — never arithmetic.
  `extractedTotalCents − extractedRefundCents` is the suggested row amount; the review UI
  renders this derivation so the human verifies it against what they actually paid.
- Delete is blocked (409) while any `reimbursement_receipts` row references it; deletion also
  removes the receipt's `ExtractionJob` row.

### Reimbursement
`id, userId, status, totalCents, singleMinistry, claimMinistry, claimEvent, claimDescription,
publicToken?, createdAt, updatedAt`
- **Invariant**: `totalCents == Σ amountCents of its non-excluded line items`. Recomputed in
  the line-items PATCH route and at PDF generation. If you add a mutation path, recompute.
- `singleMinistry` (default `true`; existing claims were migrated to `false`): the claim uses
  one ministry/event for every row. `claimMinistry`/`claimEvent` are the claim-level values;
  the claim PATCH route MIRRORS them onto every non-excluded row whenever they change (or the
  mode turns on), un-verifying and audit-logging each touched row. This is a **mirror, not a
  lock**: `LineItem.ministry` stays the source of truth for the PDF, and direct row PATCHes
  are still accepted (the UI just doesn't offer them in single mode). Rows created later
  (add-receipts) or un-excluded inherit the claim values at that moment. Switching multi →
  single without an explicit value adopts `mostCommonMinistryEvent(rows)`.
- `claimDescription`: the user's one-sentence "what is this claim for" — the input to the
  suggestion call (`POST …/suggest`), kept as a human-readable claim note.
- `publicToken` (unique, NULL until first PDF generation): 24 random bytes base64url — the
  capability credential behind `GET /c/<token>`, which serves the claim's latest stored packet
  (`generated/<userId>/<claimId>.pdf`) with no sign-in. NEVER derive it from the claim id.
  It is minted once and kept through revert/re-generate cycles so a QR printed on any earlier
  version keeps resolving to the newest packet.

### LineItem
`id, reimbursementId, receiptId, description, amountCents(Int), ministry, event,
isVerified, isExcluded, sortOrder, originalDescription?, originalAmountCents?`
- ONE row per receipt at claim creation (`description` composed as
  "Merchant MM/DD — summary"; `amountCents` = printed total − refunds). More rows per receipt
  exist only via Split — the multi-ministry mechanism (Merge up is the undo). There is no
  quantity column.
- `amountCents` is the ROW TOTAL. Negative ⇒ net refund (UI renders red + REFUND badge; PDF
  prints minus values; no other special-casing).
- `ministry` starts `""` — the AI never assigns one (the suggestion feature only proposes; a
  human applies it via the claim PATCH); the user must pick during review, per row or through
  single-ministry mode's claim-level control. Usually one of the budget categories in
  `MINISTRY_GROUPS` (`src/lib/ministries.ts`), but PATCH accepts any string ≤100 chars (the
  UI's "Other…" option) and refuses `isVerified:true` while it is empty.
- `event` is optional free text (default `""`, ≤100 chars, never required). Printed with
  the ministry on the PDF's "For Ministry / Event" column via `formatMinistryEvent`
  (`"<ministry> — <event>"`).
- **Verification semantics** (the core product rule):
  - PDF gate: every row with `isExcluded=false` must have `isVerified=true` and a
    non-empty `ministry`.
  - Any content change (description/amountCents/ministry/event) resets `isVerified=false`
    unless the same patch explicitly sets `isVerified`.
  - Excluding sets the row aside entirely (no verification needed, not on the PDF, out of all
    totals). UI also sets `isVerified:false` when toggling exclusion.
- **original\* columns**: frozen copy of the AI extraction at claim creation. NULL ⇒ row was
  human-created: the second half of a split, or a failed-extraction/manual placeholder (the AI
  produced nothing to freeze; an empty `description` on such a row is the review UI's cue to
  prompt for manual entry). Never update them after creation — they are the baseline for the
  corrections diff.
- `sortOrder`: unique-ish ints per claim, renumbered contiguously after splits/merges. Display order
  = `sortOrder asc` within receipt groups.

### ReimbursementReceipt (join)
`@@id([reimbursementId, receiptId])` — a claim bundles many receipts. Cascade-deletes with
either side.

### ExtractionLog (telemetry — one row per AI call, success or error)
`id, userId, reimbursementId?, kind("receipt"|"suggestion"), receiptId?, model, prompt,
receiptsJson?, rawResponse?, parsedJson?, status("success"|"error"), errorMessage?,
durationMs, createdAt`
- `reimbursementId` is `SetNull` on claim deletion — logs must outlive claims. `receiptId`
  is a plain string (no FK) for the same reason.
- `kind="receipt"` (vision extraction): `receiptsJson` = metadata array `{id, name, mimeType}`
  — NEVER store image bytes; `parsedJson` = the receipt-level result `{merchant, purchaseDate,
  totalAmount, refundAmount, summary, receiptId}`. Written by the background annotation
  worker (`src/lib/extraction/worker.ts`, `reimbursementId` NULL) and by the claim-building
  routes for inline calls via `src/lib/claims.ts` (success and failure branches); failure
  meta comes from `ExtractionError.meta` (`src/lib/ai/extract.ts`). A claim that consumes a
  stored annotation ADOPTS the receipt's still-unlinked logs (stamps its id onto their
  `reimbursementId`) — the tuning UI stays complete without a second call; a later claim
  reusing the same annotation gets no logs (they already belong to the first).
- `kind="suggestion"` (text-only ministry suggestion): `receiptsJson` NULL, the user's
  sentence travels inside `prompt`, `parsedJson` = `{ministry, event, rationale}`. Written by
  `POST /api/reimbursements/[id]/suggest` (success and failure).
- `model` is `"mock"` under AI_MOCK.

### AuditEvent (telemetry — human actions)
`id, userId, reimbursementId?, lineItemId?, action, detail(JSON string), createdAt`
- `action="update"`: detail `{"changes":{field:{from,to}}}` from `computeLineItemChanges` —
  only actually-changed fields, includes isVerified/isExcluded toggles. Rows touched by a
  single-ministry fan-out get the same shape plus `source:"claim-ministry"`.
- `action="update-claim"`: detail `{"changes":{field:{from,to}}}` over the claim-level review
  settings (singleMinistry/claimMinistry/claimEvent/claimDescription).
- `action="split"`: detail `{description, totalCents, firstAmountCents, secondAmountCents,
  newLineItemId}`.
- `action="merge"`: detail `{description, mergedLineItemId, mergedDescription,
  mergedAmountCents, targetAmountCents, resultAmountCents}` — undo-split; the merged row is
  deleted, so this is its only record (`lineItemId` points at the surviving row).
- `action="add-receipt"`: detail `{addedReceipts: [{receiptId, originalName, description,
  amountCents}]}` — receipts appended to a draft claim after creation
  (`POST /api/reimbursements/[id]/receipts`; one line item each, same AI extraction as create).
- `action="manual-entry"`: detail `{receiptId, merchant, changes}` — the user filled in a
  failed-extraction placeholder by hand (`PATCH /api/reimbursements/[id]/receipts/[receiptId]`);
  `changes` is the `computeLineItemChanges` diff (empty → composed description/amount).
- `action="remove-receipt"`: detail `{receiptId, originalName, removedLineItems[]}` — a
  receipt pulled out of a draft claim (its rows are deleted, so this is their only record).
- `action="revert-to-draft"`: detail `{receiptIds}` — a generated claim unfrozen.
- `action="archive-claim"` / `"unarchive-claim"`: detail `{}` — `archivedAt` set / cleared
  by the owner (the implicit clear on revert/submit is covered by those events).
- `action="retry-annotation"`: detail `{receiptIds}` — an admin re-queued failed
  background-annotation jobs (`POST /api/admin/extraction-jobs`).
- `action="restore-receipt-image"`: detail `{receiptId, originalName}` — the stored image was
  reset to the pristine upload (`/api/receipts/[id]/edit` with `{restore:true}` and no transform).
- `action="edit-receipt-image"`: detail `{receiptId, originalName, rotate, crop}` (plus
  `fromOriginal:true` when the transform was applied to a staged reset) — the stored image was
  rotated/cropped (`/api/receipts/[id]/edit`); `reimbursementId` is set when
  the edit was made from a claim's review screen.
- `lineItemId` is a plain string (no FK) so events survive line-item deletion;
  `reimbursementId` is `SetNull`.
- If you add a new mutation route, emit an AuditEvent — the tuning pipeline assumes the trail
  is complete.

### EmbeddingSettings / Embedding / EmbeddingJob (semantic search — docs/SEARCH_DESIGN.md)
- `EmbeddingSettings`: single row, admin-editable backend config (endpoint/key/model/
  dim/queryPrefix/minScoreMilli). Seeded once from `EMBEDDING_*` config; thereafter the
  DB row is authoritative. The admin GET returns a key FINGERPRINT, never the key.
  Model/dim change = wipe both tables + rebuild sweep.
- `Embedding`: one vector per (kind, targetId, model); denormalized userId/year so
  search scans one table join-free; `sourceSha256` = fingerprint of the FULL embedding
  input rebuilt from DB columns (receipt: fileSha256‖note‖merchant‖purchaseDate;
  claim: composite text). No FKs — routes delete alongside targets, the sweep GCs.
- `EmbeddingJob`: durable queue; upsert-per-(kind,targetId,model) with `generation++`
  (the worker's terminal write is generation-conditional — racing enqueues never lose);
  draft debounce = `nextAttemptAt = now + EMBEDDING_DRAFT_IDLE_MS`; `failedSourceSha256`
  keeps failed jobs stable until content changes. Receipt gains `fileSha256` (stamped at
  upload/edit/restore + lazily at first embed).

### ExtractionJob (background annotation queue)
`id, receiptId(unique), userId, status("queued"|"running"|"done"|"failed"), generation,
priority(0 live | 1 backfill), attempts, nextAttemptAt, leaseExpiresAt?, lastError,
failedFileSha256, createdAt, updatedAt`
- Same crash/race discipline as EmbeddingJob: enqueue-upsert bumps `generation` and resets
  attempts; the worker's finalize is generation-conditional; expired leases (5 min) are
  reclaimed. Enqueued at upload and image-edit; superseded (done + generation++) by manual
  entry and by claim-time inline extraction; deleted with the receipt; sweep GCs orphans and
  backfills never-annotated receipts at priority 1.
- Quota failures re-queue after the cooldown WITHOUT burning `attempts`; real errors back off
  exponentially and go terminal `failed` after 5, stamping `failedFileSha256` so the sweep
  retries only if the file changes. The worker paces itself to ≤1 provider call per
  `EXTRACTION_PACE_MS` (default 60s) so user-initiated calls keep the RPM headroom.

### SearchHistory (recent searches — docs/SEARCH_DESIGN.md §7)
`id, userId, query, createdAt, updatedAt` — unique `(userId, query)`, indexed
`(userId, updatedAt)`. Per-user recent-search history backing the "Recent searches"
dropdown, synced across the member's devices. One row per distinct query; a re-search
upserts and bumps `updatedAt` (float-to-top). Written best-effort by `POST /api/search`
(never gates the search); read/cleared via `GET`/`DELETE /api/search/history`. Pruned to
a 90-day window on write and re-filtered on read. Strictly owner-scoped (invariant 2) —
the user's own history shown back to them, NOT telemetry, so it never lands in
`ExtractionLog` (the queries-are-PII rule for logs is unchanged).

### PushToken / NotificationJob (push notifications — docs/NOTIFICATIONS_DESIGN.md)

- `PushToken`: one FCM registration token = one browser-profile-on-a-device.
  `token` unique; `locale` is LIVE (re-captured by every §7.7 ping, never a
  registration snapshot); liveness = `max(lastSeenAt, lastSendOkAt)` within
  180 d — a successful send counts, because glance-only devices never open the
  app. Sign-out deletes the row (§8.6); explicit re-registration re-parents a
  token to the signed-in user, background pings never steal. Tokens are never
  returned by any GET (device list = labels + timestamps).
- `NotificationJob`: outbox + the recipient's activity record in one row.
  Created UNCONDITIONALLY of push preferences (invariant 12 — the activity
  list is parity for push-less users); preferences/duties are consulted only
  by the worker at send time. `dedupeKey` unique
  (`{kind}:{targetId}:{recipient}:{submitSeq}`; server-derived buckets for
  hints/self-test) makes reconcile replays and route retries no-ops. Statuses
  `queued|running|sent|failed|skipped`; the §7.3 age gate skips any job whose
  event (`payloadJson.occurredAt`) outlived its kind's TTL. `payloadJson`
  carries event params only — localized text is composed at send/render time,
  never stored. Pruned at 90 d; user-cascade; deleted claims render as "a
  deleted claim" (never a dead deep link).
- `User.notify*` columns: master + per-category switches + discreet previews
  (send-time only) and `notifyUiStateJson` (per-account nudge dismissals +
  iOS onboarding resume step — deliberately server-side, §8.2/§8.4).

### McpToken / CatalogDraft (MCP backend — docs/MCP_DESIGN.md)

- `McpToken`: a personal access token an AI assistant presents to the MCP
  backend. The raw secret (`nmbr_pat_…`, 256-bit random) is shown ONCE at
  creation and NEVER stored — only its SHA-256 hash (`tokenHash`, unique) is
  kept, so a DB read can never reveal a live token. `prefix` is a non-secret
  display hint; `scopesJson` is the owner-chosen capability subset
  (`receipts:read | claims:read | claims:draft | catalog:read |
  catalog:draft` — never any signing scope). `lastUsedAt` is a fire-and-forget
  touch, at most once a minute per token (never gates a request); `revokedAt`/`expiresAt` fail verification
  forever/after. Owner-scoped like everything else; no GET returns the secret.
- `CatalogDraft`: a proposed edit to church master data (a Ministry, Team, or
  Position) STAGED by an assistant over MCP — because those edits need an
  elevated role and are consequential, the assistant never writes them. `entity`
  + `operation` (`create|update|archive|delete`) + `targetId` (null for create)
  + `proposedJson` (validated per entity; descriptive fields + budget codes
  only — membership/holders are never draftable) + `note`. `status`
  `pending|applied|discarded`; a human with the entity's manage role applies
  (re-checked, `AuditEvent(apply-catalog-draft)`) or discards it on the Proposed
  Changes page. Author must hold the manage role at BOTH draft and apply time.

## Corrections diff (derived, not stored)

`GET /api/extraction-logs/[id]` computes per item: for each non-null `original*` field
(description, amountCents) that differs from the current value →
`corrections[field] = {from: original, to: current}`, plus `humanCreated: original* IS NULL`.
Tuning workflow reads these to find systematic model errors — "how often is the printed total
misread" is the crispest metric now that amounts are transcriptions.
