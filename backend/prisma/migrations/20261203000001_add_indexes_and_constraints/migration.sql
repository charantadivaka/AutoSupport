-- CreateIndex
CREATE INDEX "messages_conversationId_createdAt_idx" ON "messages"("conversationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "document_chunks_documentId_chunkIndex_key" ON "document_chunks"("documentId", "chunkIndex");

-- CreateIndex
CREATE INDEX "tickets_conversationId_idx" ON "tickets"("conversationId");

-- CreateIndex (pgvector HNSW cosine distance index for <=> similarity queries)
CREATE INDEX "document_chunks_embedding_hnsw_idx"
  ON "document_chunks" USING hnsw ("embedding" vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- CreateIndex (enforce at most one active ticket per conversation at the database level)
CREATE UNIQUE INDEX "tickets_one_active_per_conversation_idx"
  ON "tickets"("conversationId")
  WHERE "conversationId" IS NOT NULL
    AND "status" IN ('OPEN', 'IN_PROGRESS', 'WAITING_FOR_CUSTOMER');
