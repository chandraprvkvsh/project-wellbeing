import { AppError } from '@/server/errors';
import { route } from '@/server/http';
export const dynamic = "force-dynamic";
/** Voice input is removed for every provider. OS dictation can fill ordinary text fields. */
export const POST = route(async () => {
  throw new AppError('bad_request', 'Voice input is disabled. Use your operating system speech-to-text in the text field.');
});
