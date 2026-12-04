-- CreateIndex (PostgreSQL GIN Full-Text Search index for hybrid pgvector + tsvector RRF retrieval)
CREATE INDEX IF NOT EXISTS "document_chunks_content_tsv_idx"
  ON "document_chunks" USING GIN (to_tsvector('english', "content"));
