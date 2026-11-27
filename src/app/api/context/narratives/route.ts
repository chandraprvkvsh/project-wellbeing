import { route } from '@/server/http';
import { queryRows } from '@/server/db';
import { LOCAL_USER_ID } from '@/server/config';
export const dynamic = "force-dynamic";
export const GET = route(async () => ({ stories: await queryRows<{ batchId: string; createdAt: string; characters: number }>(
  'SELECT batch_id AS "batchId", created_at AS "createdAt", length(content) AS characters FROM context_narratives WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100', [LOCAL_USER_ID],
) }));
