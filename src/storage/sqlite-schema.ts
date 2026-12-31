import type { DatabaseSync } from 'node:sqlite'

export function initializeSqliteSchema(db: DatabaseSync) {
  const nowUtc = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`

  db.exec(`
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL CHECK (length(trim(profile_id)) > 0),
      created_at TEXT NOT NULL DEFAULT (${nowUtc}),
      updated_at TEXT NOT NULL DEFAULT (${nowUtc}),
      last_activity_at TEXT NOT NULL DEFAULT (${nowUtc}),
      manual_title TEXT,
      model_provider TEXT NOT NULL CHECK (length(model_provider) > 0),
      model_id TEXT NOT NULL CHECK (length(model_id) > 0)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS sessions_by_activity
      ON sessions(last_activity_at DESC);

    CREATE TRIGGER IF NOT EXISTS session_details_changed
    AFTER UPDATE OF manual_title, model_provider, model_id ON sessions
    WHEN NEW.manual_title IS NOT OLD.manual_title
      OR NEW.model_provider IS NOT OLD.model_provider
      OR NEW.model_id IS NOT OLD.model_id
    BEGIN
      UPDATE sessions SET updated_at = ${nowUtc} WHERE id = NEW.id;
    END;

    CREATE TABLE IF NOT EXISTS turns (
      id INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      turn_no INTEGER NOT NULL CHECK (turn_no >= 1),
      user_message_json TEXT NOT NULL
        CHECK (json_valid(user_message_json)),
      model_provider TEXT NOT NULL CHECK (length(model_provider) > 0),
      model_id TEXT NOT NULL CHECK (length(model_id) > 0),
      instructions TEXT NOT NULL,
      max_steps INTEGER NOT NULL CHECK (max_steps >= 1),

      tool_policies_json TEXT NOT NULL
        CHECK (json_valid(tool_policies_json) AND json_type(tool_policies_json) = 'object'),

      reason TEXT CHECK (length(reason) > 0),
      final_text TEXT,
      unused_supplement_count INTEGER NOT NULL DEFAULT 0
        CHECK (unused_supplement_count >= 0),

      UNIQUE (session_id, turn_no),

      CHECK ((reason IS NULL) = (final_text IS NULL))
    ) STRICT;

    CREATE UNIQUE INDEX IF NOT EXISTS one_open_turn
      ON turns(session_id)
      WHERE reason IS NULL;

    CREATE TABLE IF NOT EXISTS steps (
      id INTEGER PRIMARY KEY,
      turn_id INTEGER NOT NULL REFERENCES turns(id),
      step_no INTEGER NOT NULL CHECK (step_no >= 1),
      input_count INTEGER CHECK (input_count >= 0),
      finish_reason TEXT,
      pause_reason TEXT
        CHECK (pause_reason IN ('tool-approval')),

      interruption TEXT
        CHECK (interruption IN ('aborted', 'request-failed')),
      http_status INTEGER,
      input_tokens INTEGER CHECK (input_tokens >= 0),
      output_tokens INTEGER CHECK (output_tokens >= 0),
      total_tokens INTEGER CHECK (total_tokens >= 0),
      usage_details_json TEXT
        CHECK (json_valid(usage_details_json)),
      UNIQUE (turn_id, step_no),
      CHECK (pause_reason IS NULL OR finish_reason IS 'tool-calls'),
      CHECK (finish_reason IS NULL OR interruption IS NULL)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS messages (
      step_id INTEGER NOT NULL REFERENCES steps(id),

      position INTEGER NOT NULL CHECK (position >= 0),

      source TEXT NOT NULL
        CHECK (source IN ('inbox', 'model')),

      message_json TEXT NOT NULL
        CHECK (json_valid(message_json)),

      PRIMARY KEY (step_id, position)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS tool_calls (
      step_id INTEGER NOT NULL REFERENCES steps(id),

      call_id TEXT NOT NULL,

      position INTEGER NOT NULL CHECK (position >= 0),

      tool_name TEXT NOT NULL,

      input_json TEXT NOT NULL CHECK (json_valid(input_json)),

      permission TEXT NOT NULL
        CHECK (permission IN ('allow', 'deny', 'ask')),

      permission_reason TEXT,

      status TEXT NOT NULL
        CHECK (status IN ('planned', 'started', 'returned', 'skipped')),

      output_json TEXT CHECK (json_valid(output_json)),

      PRIMARY KEY (step_id, call_id),

      UNIQUE (step_id, position),

      CHECK ((permission = 'allow') = (permission_reason IS NULL)),

      CHECK (permission <> 'deny' OR status = 'skipped'),

      CHECK ((status IN ('planned', 'started')) = (output_json IS NULL))
    ) STRICT;

    CREATE TRIGGER IF NOT EXISTS fixed_tool_call
    BEFORE UPDATE OF step_id, call_id, position, tool_name, input_json, permission, permission_reason ON tool_calls
    BEGIN
      SELECT RAISE(ABORT, '已记录的工具调用不可更改');
    END;

    CREATE TABLE IF NOT EXISTS tool_approvals (
      id TEXT PRIMARY KEY,

      step_id INTEGER NOT NULL,

      call_id TEXT NOT NULL,

      requested_at TEXT NOT NULL
        DEFAULT (${nowUtc}),

      decision TEXT
        CHECK (decision IN ('approved', 'rejected')),

      decided_by TEXT,

      decided_at TEXT,

      comment TEXT,

      UNIQUE (step_id, call_id),

      FOREIGN KEY (step_id, call_id)
        REFERENCES tool_calls(step_id, call_id),

      CHECK ((decision IS NULL) = (decided_by IS NULL)),

      CHECK ((decision IS NULL) = (decided_at IS NULL))
    ) STRICT;

    CREATE TRIGGER IF NOT EXISTS fixed_approval
    BEFORE UPDATE ON tool_approvals
    WHEN OLD.decision IS NOT NULL OR NEW.id <> OLD.id
      OR NEW.step_id <> OLD.step_id OR NEW.call_id <> OLD.call_id
    BEGIN
      SELECT RAISE(ABORT, '审批归属或已有答复不可更改');
    END;

    CREATE TABLE IF NOT EXISTS inherited_turns (
      session_id TEXT NOT NULL REFERENCES sessions(id),

      turn_id INTEGER NOT NULL REFERENCES turns(id),

      PRIMARY KEY (session_id, turn_id)
    ) STRICT;

    CREATE VIEW IF NOT EXISTS session_turns AS
      SELECT t.session_id AS visible_session_id, t.*
      FROM turns t

      UNION ALL

      SELECT i.session_id AS visible_session_id, t.*
      FROM inherited_turns i
      JOIN turns t ON t.id = i.turn_id;
  `)
}
