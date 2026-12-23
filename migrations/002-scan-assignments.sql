CREATE TABLE IF NOT EXISTS scan_assignment (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  entryPath TEXT,
  lng REAL,
  lat REAL,
  assigneeId TEXT REFERENCES user(id) ON DELETE SET NULL,
  assignedById TEXT REFERENCES user(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'assigned' CHECK (status IN ('assigned', 'in_progress', 'done')),
  notes TEXT NOT NULL DEFAULT '',
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS scan_assignment_assignee_idx ON scan_assignment(assigneeId);
CREATE INDEX IF NOT EXISTS scan_assignment_status_idx ON scan_assignment(status);
CREATE INDEX IF NOT EXISTS scan_assignment_updated_idx ON scan_assignment(updatedAt DESC);
