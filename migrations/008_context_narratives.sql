-- Original interview text is an archive, never automatically trusted as approved personal evidence.
CREATE TABLE context_narratives (
  batch_id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX context_narratives_user ON context_narratives(user_id);
