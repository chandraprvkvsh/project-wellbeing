import { SettingsSchema, getSettings, updateSettings } from "@/server/settings";
import { parseJson, route } from "@/server/http";
import { AppError } from "@/server/errors";
import { checkModelAvailable } from "@/server/ai/models";

export const dynamic = "force-dynamic";

export const GET = route(async () => getSettings());

export const PUT = route(async ({ req }) => {
  const patch = await parseJson(req, SettingsSchema.partial().strict());
  if (patch.model !== undefined) {
    const current = await getSettings();
    if (patch.model.trim() !== current.model) {
      // a typo'd model id would make every chat fail: refuse it up front when the API can tell us it does not exist
      const check = await checkModelAvailable(patch.model.trim());
      if (!check.ok) throw new AppError("validation_failed", check.reason);
    }
    patch.model = patch.model.trim();
  }
  return updateSettings(patch);
});
