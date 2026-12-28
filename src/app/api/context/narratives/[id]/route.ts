import { z } from 'zod';
import { route } from '@/server/http';
import { queryOne } from '@/server/db';
import { LOCAL_USER_ID } from '@/server/config';
import { AppError } from '@/server/errors';
export const dynamic = "force-dynamic";
export const GET = route<{ id: string }>(async ({ params }) => {
  const id = z.string().uuid().parse(params.id);
  const source = await queryOne<{ content: string }>('SELECT content FROM context_narratives WHERE batch_id=$1 AND user_id=$2', [id, LOCAL_USER_ID]);
  if (!source) throw new AppError('not_found', 'The original story is unavailable for this older interview.');
  return { text: source.content };
});
