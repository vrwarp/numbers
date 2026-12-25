-- DropIndex
DROP INDEX "AuditEvent_action_idx";

-- DropIndex
DROP INDEX "AuditEvent_reimbursementId_idx";

-- DropIndex
DROP INDEX "Embedding_model_userId_idx";

-- DropIndex
DROP INDEX "EmbeddingJob_status_priority_nextAttemptAt_idx";

-- DropIndex
DROP INDEX "ExtractionJob_status_priority_nextAttemptAt_idx";

-- DropIndex
DROP INDEX "ExtractionLog_reimbursementId_idx";

-- DropIndex
DROP INDEX "LedgerEventMirror_ledgerId_idx";

-- DropIndex
DROP INDEX "NotificationJob_targetId_idx";

-- CreateIndex
CREATE INDEX "AuditEvent_reimbursementId_createdAt_idx" ON "AuditEvent"("reimbursementId", "createdAt");

-- CreateIndex
CREATE INDEX "AuditEvent_action_createdAt_idx" ON "AuditEvent"("action", "createdAt");

-- CreateIndex
CREATE INDEX "AuditEvent_createdAt_idx" ON "AuditEvent"("createdAt");

-- CreateIndex
CREATE INDEX "EmbeddingJob_status_priority_createdAt_idx" ON "EmbeddingJob"("status", "priority", "createdAt");

-- CreateIndex
CREATE INDEX "ExtractionJob_status_priority_createdAt_idx" ON "ExtractionJob"("status", "priority", "createdAt");

-- CreateIndex
CREATE INDEX "ExtractionLog_reimbursementId_createdAt_idx" ON "ExtractionLog"("reimbursementId", "createdAt");

-- CreateIndex
CREATE INDEX "ExtractionLog_createdAt_status_kind_idx" ON "ExtractionLog"("createdAt", "status", "kind");

-- CreateIndex
CREATE INDEX "LineItem_receiptId_idx" ON "LineItem"("receiptId");

-- CreateIndex
CREATE INDEX "ReimbursementReceipt_receiptId_idx" ON "ReimbursementReceipt"("receiptId");
