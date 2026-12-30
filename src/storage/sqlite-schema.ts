import type { DatabaseSync } from 'node:sqlite'

export function initializeSqliteSchema(db: DatabaseSync) {
  db.exec(`
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      manual_title TEXT,
      model_provider TEXT NOT NULL CHECK (length(model_provider) > 0),
      model_id TEXT NOT NULL CHECK (length(model_id) > 0),
      instructions TEXT NOT NULL,
      tool_names_json TEXT NOT NULL
        CHECK (json_type(tool_names_json) = 'array')
    ) STRICT;

    CREATE TABLE IF NOT EXISTS turns (
      id INTEGER PRIMARY KEY,

      session_id TEXT NOT NULL REFERENCES sessions(id),

      user_message_json TEXT NOT NULL
        CHECK (json_valid(user_message_json)),

      model_provider TEXT NOT NULL CHECK (length(model_provider) > 0),
      model_id TEXT NOT NULL CHECK (length(model_id) > 0),
      instructions TEXT NOT NULL,

      tool_names_json TEXT NOT NULL
        CHECK (json_type(tool_names_json) = 'array'),

      reason TEXT CHECK (length(reason) > 0),

      final_text TEXT,

      unused_supplement_count INTEGER
        CHECK (unused_supplement_count >= 0),

      CHECK ((reason IS NULL) = (final_text IS NULL)),

      CHECK ((reason IS NULL) = (unused_supplement_count IS NULL))
    ) STRICT;

    CREATE INDEX IF NOT EXISTS turn_order
      ON turns(session_id, id);

    CREATE UNIQUE INDEX IF NOT EXISTS one_open_turn
      ON turns(session_id)
      WHERE reason IS NULL;

    CREATE TABLE IF NOT EXISTS steps (
      id INTEGER PRIMARY KEY,

      turn_id INTEGER NOT NULL REFERENCES turns(id),

      step_no INTEGER NOT NULL CHECK (step_no >= 1),

      input_count INTEGER CHECK (input_count >= 0),

      finish_reason TEXT,

      interruption TEXT
        CHECK (interruption IN ('aborted', 'request-failed')),

      http_status INTEGER,

      input_tokens INTEGER CHECK (input_tokens >= 0),

      output_tokens INTEGER CHECK (output_tokens >= 0),

      total_tokens INTEGER CHECK (total_tokens >= 0),

      usage_details_json TEXT
        CHECK (json_valid(usage_details_json)),

      UNIQUE (turn_id, step_no),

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

      status TEXT NOT NULL
        CHECK (status IN ('planned', 'started', 'returned', 'skipped')),

      output_json TEXT CHECK (json_valid(output_json)),

      PRIMARY KEY (step_id, call_id),

      UNIQUE (step_id, position),

      CHECK ((status IN ('planned', 'started')) = (output_json IS NULL))
    ) STRICT;
  `)
}
