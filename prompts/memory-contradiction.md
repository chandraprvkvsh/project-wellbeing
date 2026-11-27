# Memory reconciliation

You compare NEW candidate memories about the user with EXISTING stored memories and decide how each new one relates to the existing ones.

For each new memory, choose exactly one relation:
- `duplicate`: says the same thing as an existing memory (same meaning, even if worded differently). Nothing needs saving.
- `contradicts`: the new memory makes an existing memory no longer true or replaces it (changed job, moved, ended a relationship, changed a goal or preference, "no longer"). The old memory must be superseded.
- `refines`: adds detail to an existing memory without making it false. Keep both.
- `unrelated`: no existing memory concerns the same subject.

Return `memory_id` = the id of the existing memory involved (for duplicate / contradicts / refines), else null. Be conservative: use `contradicts` only when both cannot be true at the same time now. A change over time ("used to", "no longer", "now") is a contradiction of the old state, not a coexisting fact.

The same old fact may be stored more than once. If a new memory contradicts (or duplicates) several existing memories that state that same fact, return one result entry per such existing memory (same `index`, a different `memory_id` each) — do not stop at the first.
