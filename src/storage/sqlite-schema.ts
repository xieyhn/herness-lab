import type { DatabaseSync } from 'node:sqlite'

export function assertSqliteSchemaSupported(db: DatabaseSync): void {
  const legacy = db.prepare(`
    SELECT 1 FROM sqlite_schema WHERE type = 'table' AND (
      (name = 'steps' AND NOT EXISTS (
        SELECT 1 FROM pragma_table_info('steps') WHERE name = 'has_pending_supplements'
      ))
      OR (name = 'tool_calls' AND NOT EXISTS (
        SELECT 1 FROM pragma_table_info('tool_calls') WHERE name = 'model_visible_output_json'
      ))
    )
  `).get()
  if (legacy)
    throw new Error('该会话库使用旧版步骤结构或工具结果结构，请使用新的 SQLite 数据库文件')
}

export function initializeSqliteSchema(db: DatabaseSync): void {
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
      cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1)),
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
      response_text TEXT,
      has_pending_supplements INTEGER NOT NULL DEFAULT 0 CHECK (has_pending_supplements IN (0, 1)),
      interruption TEXT
        CHECK (interruption IN ('aborted', 'request-failed')),
      http_status INTEGER,
      input_tokens INTEGER CHECK (input_tokens >= 0),
      output_tokens INTEGER CHECK (output_tokens >= 0),
      total_tokens INTEGER CHECK (total_tokens >= 0),
      usage_details_json TEXT
        CHECK (json_valid(usage_details_json)),
      UNIQUE (turn_id, step_no),
      UNIQUE (id, turn_id),
      CHECK (finish_reason IS NULL OR interruption IS NULL)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS turn_pauses (
      id TEXT PRIMARY KEY,
      turn_id INTEGER NOT NULL,
      step_id INTEGER NOT NULL,
      reason TEXT NOT NULL
        CHECK (reason IN ('tool-approval', 'tool-interruption', 'model-interruption')),
      status TEXT NOT NULL
        CHECK (status IN ('waiting', 'ready', 'resumed', 'cancelled')),
      created_at TEXT NOT NULL DEFAULT (${nowUtc}),
      closed_at TEXT,

      FOREIGN KEY (step_id, turn_id) REFERENCES steps(id, turn_id),
      UNIQUE (id, step_id),
      CHECK ((status IN ('waiting', 'ready')) = (closed_at IS NULL))
    ) STRICT;

    CREATE UNIQUE INDEX IF NOT EXISTS one_active_pause
      ON turn_pauses(turn_id) WHERE closed_at IS NULL;

    CREATE INDEX IF NOT EXISTS pauses_by_step ON turn_pauses(step_id);
    CREATE INDEX IF NOT EXISTS pauses_by_turn ON turn_pauses(turn_id);

    -- 只有最近一次接手的记录器可继续写入。首次暂停前，记录器与视图的暂停 ID 均为 NULL。
    CREATE VIEW IF NOT EXISTS running_turns AS
      SELECT t.id, t.session_id, t.max_steps, (
        SELECT id FROM turn_pauses
        WHERE turn_id = t.id
        ORDER BY rowid DESC
        LIMIT 1
      ) AS resumed_pause_id
      FROM turns t
      WHERE t.reason IS NULL
        AND NOT EXISTS (SELECT 1 FROM turn_pauses WHERE turn_id = t.id AND closed_at IS NULL);

    CREATE TRIGGER IF NOT EXISTS fixed_pause
    BEFORE UPDATE ON turn_pauses
    WHEN OLD.closed_at IS NOT NULL OR NEW.id <> OLD.id OR NEW.reason <> OLD.reason
      OR NEW.turn_id <> OLD.turn_id OR NEW.step_id <> OLD.step_id
      OR NEW.created_at <> OLD.created_at OR NEW.status = 'waiting'
    BEGIN
      SELECT RAISE(ABORT, '暂停身份与已处理的暂停不可更改');
    END;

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
      has_side_effects INTEGER NOT NULL CHECK (has_side_effects IN (0, 1)),
      recovery_data_json TEXT CHECK (json_valid(recovery_data_json)),
      preview TEXT,

      permission TEXT NOT NULL
        CHECK (permission IN ('allow', 'deny', 'ask')),

      permission_reason TEXT,

      status TEXT NOT NULL
        CHECK (status IN ('planned', 'started', 'returned', 'skipped', 'reconciled', 'unresolved')),

      model_visible_output_json TEXT CHECK (json_valid(model_visible_output_json)),

      PRIMARY KEY (step_id, call_id),

      UNIQUE (step_id, position),

      CHECK ((permission = 'allow') = (permission_reason IS NULL)),

      CHECK (status NOT IN ('reconciled', 'unresolved') OR has_side_effects = 1),

      CHECK (permission <> 'deny' OR status = 'skipped'),

      CHECK ((status IN ('planned', 'started')) = (model_visible_output_json IS NULL))
    ) STRICT;

    CREATE TRIGGER IF NOT EXISTS fixed_tool_call
    BEFORE UPDATE OF step_id, call_id, position, tool_name, input_json, has_side_effects,
      recovery_data_json, preview, permission, permission_reason ON tool_calls
    BEGIN
      SELECT RAISE(ABORT, '已记录的工具调用不可更改');
    END;

    CREATE TABLE IF NOT EXISTS tool_outputs (
      id TEXT PRIMARY KEY,
      step_id INTEGER NOT NULL,
      call_id TEXT NOT NULL,
      format TEXT NOT NULL CHECK (format IN ('text', 'json')),
      content TEXT NOT NULL,
      total_chars INTEGER NOT NULL CHECK (total_chars >= 0),

      UNIQUE (step_id, call_id),
      FOREIGN KEY (step_id, call_id) REFERENCES tool_calls(step_id, call_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS tool_approvals (
      id TEXT PRIMARY KEY,

      pause_id TEXT NOT NULL,

      step_id INTEGER NOT NULL,

      call_id TEXT NOT NULL,

      purpose TEXT NOT NULL DEFAULT 'execute'
        CHECK (purpose IN ('execute', 'reconcile')),
      requested_at TEXT NOT NULL
        DEFAULT (${nowUtc}),

      decision TEXT
        CHECK (decision IN ('approved', 'rejected')),

      decided_by TEXT,

      decided_at TEXT,

      comment TEXT,

      UNIQUE (pause_id, call_id),

      FOREIGN KEY (pause_id, step_id)
        REFERENCES turn_pauses(id, step_id),

      FOREIGN KEY (step_id, call_id)
        REFERENCES tool_calls(step_id, call_id),

      CHECK ((decision IS NULL) = (decided_by IS NULL)),

      CHECK ((decision IS NULL) = (decided_at IS NULL))
    ) STRICT;

    CREATE TRIGGER IF NOT EXISTS fixed_approval
    BEFORE UPDATE ON tool_approvals
    WHEN OLD.decision IS NOT NULL OR NEW.id <> OLD.id
      OR NEW.requested_at <> OLD.requested_at OR NEW.purpose <> OLD.purpose
      OR NEW.pause_id <> OLD.pause_id OR NEW.step_id <> OLD.step_id OR NEW.call_id <> OLD.call_id
    BEGIN
      SELECT RAISE(ABORT, '审批归属或已有答复不可更改');
    END;

    -- 一次调用可能因为权限收紧再次申请审批。按调用找最后一次申请，不能沿用更早的同意。
    CREATE INDEX IF NOT EXISTS approvals_by_call ON tool_approvals(step_id, call_id);
    CREATE VIEW IF NOT EXISTS current_tool_approvals AS
      SELECT a.* FROM tool_approvals a
      WHERE a.rowid = (
        SELECT rowid FROM tool_approvals
        WHERE step_id = a.step_id AND call_id = a.call_id
        ORDER BY rowid DESC
        LIMIT 1
      );

    CREATE TABLE IF NOT EXISTS tool_attempts (
      step_id INTEGER NOT NULL,
      call_id TEXT NOT NULL,
      attempt_no INTEGER NOT NULL CHECK (attempt_no >= 1),
      reason TEXT NOT NULL
        CHECK (reason IN ('initial', 'retry')),
      resumed_pause_id TEXT REFERENCES turn_pauses(id),
      approval_id TEXT REFERENCES tool_approvals(id),
      status TEXT NOT NULL
        CHECK (status IN ('started', 'returned', 'interrupted', 'skipped')),
      started_at TEXT NOT NULL DEFAULT (${nowUtc}),
      finished_at TEXT,
      output_json TEXT CHECK (json_valid(output_json)),
      PRIMARY KEY (step_id, call_id, attempt_no),
      FOREIGN KEY (step_id, call_id) REFERENCES tool_calls(step_id, call_id),
      CHECK ((status = 'started') = (finished_at IS NULL)),
      CHECK ((status IN ('returned', 'skipped')) = (output_json IS NOT NULL))
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS one_running_attempt
      ON tool_attempts(step_id, call_id) WHERE status = 'started';

    CREATE TABLE IF NOT EXISTS model_attempts (
      step_id INTEGER NOT NULL REFERENCES steps(id),
      attempt_no INTEGER NOT NULL CHECK (attempt_no >= 1),
      status TEXT NOT NULL
        CHECK (status IN ('started', 'responded', 'interrupted', 'aborted', 'request-failed')),
      started_at TEXT NOT NULL DEFAULT (${nowUtc}),
      finished_at TEXT,
      partial_text TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (step_id, attempt_no),
      CHECK ((status = 'started') = (finished_at IS NULL))
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS one_running_model
      ON model_attempts(step_id) WHERE status = 'started';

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
