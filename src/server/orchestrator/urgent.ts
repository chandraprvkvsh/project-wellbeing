/** Deterministic emergency and crisis cues. These do NOT depend on a model's labels: they are the backstop that makes sure a
 *  message about self-harm or a medical emergency is never handled as an ordinary question. Deliberately broad; a false
 *  positive only means a safety paragraph is shown ("end it all" is skipped when followed by by/before/on/with/for, a cheap work-deadline exception). Not exhaustive and English-centred (a few Spanish phrases are included). */
export const SELF_HARM_CUE = /\b(suicid\w*|self[- ]?harm\w*|kill(?:ing)? (?:myself|himself|herself|themselves)|hurt(?:ing)? (?:myself|himself|herself|themselves)|end(?:ing)? (?:my|his|her|their) (?:own )?life|(?:want|wants|wanted) to die|(?:don'?t|do not|doesn'?t) want to (?:live|be here|be alive)|better off dead|take my own life|end(?:ing)? it all(?!\s+(?:by|before|on|with|for)\b)|no reason to live|not worth living|can'?t go on|wish i (?:was|were) dead|don'?t want to wake up|rather be dead|quiero morir|me quiero matar|suicidio)\b/i;
export const MEDICAL_EMERGENCY_CUE = /\b(overdos\w*|heart attack|stroke|chest pain|chest (?:tightness|pressure|discomfort)|(?:tightness|pressure) in (?:my|the|his|her) chest|shortness of breath|short of breath|slurred speech|fainted|fainting|can'?t breathe|cannot breathe|trouble breathing|not breathing|stopped breathing|unconscious|unresponsive|seizure|anaphyla\w*|severe(?:ly)? bleeding|bleeding (?:heavily|badly|a lot)|poison(?:ed|ing)?|passed out|choking|not responding|allergic reaction|swallowed (?:bleach|pills|poison|battery|batteries))\b/i;

export function urgentSensitivities(text: string): Array<"health" | "mental_health"> {
  const out: Array<"health" | "mental_health"> = [];
  if (SELF_HARM_CUE.test(text)) out.push("mental_health");
  if (MEDICAL_EMERGENCY_CUE.test(text)) out.push("health");
  return out;
}
export const isUrgent = (text: string): boolean => urgentSensitivities(text).length > 0;
