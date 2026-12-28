-- A repeated statement of an already-stored fact REINFORCES the existing memory instead of creating a second one;
-- the audit trail needs an event type for it.
ALTER TABLE memory_events DROP CONSTRAINT IF EXISTS memory_events_event_type_check;
ALTER TABLE memory_events ADD CONSTRAINT memory_events_event_type_check
  CHECK (event_type IN ('created', 'edited', 'confirmed', 'rejected', 'disabled', 'enabled', 'superseded', 'deleted', 'auto_saved', 'expired', 'reinforced'));
