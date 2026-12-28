/** Child process for the kill-mid-ingest test: `tsx tests/helpers/ingest-child.ts <sourceId>` — ingests with live embeddings, then exits. */
import "../setup";
import { closePool } from "@/server/db";
import { ingestSource } from "@/server/rag";

const id = process.argv[2];
ingestSource(id)
  .then((r) => {
    console.log(JSON.stringify({ done: true, status: r.status, chunks: r.chunks }));
    return closePool();
  })
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
