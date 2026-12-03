-- The SQLite schema Archon 0.17.1 (commit 4bc397da7) creates in a fresh archon.db,
-- read from sqlite_master. Archon is MIT-licensed.

CREATE TABLE remote_agent_codebase_env_vars (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        codebase_id TEXT NOT NULL REFERENCES remote_agent_codebases(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        UNIQUE(codebase_id, key)
      );

CREATE TABLE remote_agent_codebases (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        name TEXT NOT NULL,
        repository_url TEXT,
        default_cwd TEXT NOT NULL,
        default_branch TEXT,
        ai_assistant_type TEXT DEFAULT 'claude',
        kind TEXT NOT NULL DEFAULT 'repo' CHECK (kind IN ('repo', 'folder')),
        commands TEXT DEFAULT '{}',
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );

CREATE TABLE remote_agent_conversations (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        platform_type TEXT NOT NULL,
        platform_conversation_id TEXT NOT NULL,
        ai_assistant_type TEXT DEFAULT 'claude',
        codebase_id TEXT REFERENCES remote_agent_codebases(id) ON DELETE SET NULL,
        cwd TEXT,
        isolation_env_id TEXT,
        title TEXT,
        deleted_at TEXT,
        hidden INTEGER DEFAULT 0,
        user_id TEXT REFERENCES remote_agent_users(id) ON DELETE SET NULL,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        last_activity_at TEXT DEFAULT (datetime('now')),
        UNIQUE(platform_type, platform_conversation_id)
      );

CREATE TABLE remote_agent_install_hold (
        id TEXT PRIMARY KEY,
        set_by TEXT NOT NULL,
        set_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

CREATE TABLE remote_agent_isolation_environments (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        codebase_id TEXT NOT NULL REFERENCES remote_agent_codebases(id) ON DELETE CASCADE,
        workflow_type TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'worktree',
        working_path TEXT NOT NULL,
        branch_name TEXT NOT NULL,
        created_by_platform TEXT,
        created_by_user_id TEXT REFERENCES remote_agent_users(id) ON DELETE SET NULL,
        metadata TEXT DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
        -- Note: uniqueness enforced via partial index below (only active environments)
      );

CREATE TABLE remote_agent_item_asks (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        item_id TEXT NOT NULL REFERENCES remote_agent_items(id),
        run_id TEXT NOT NULL,
        workflow_name TEXT NOT NULL,
        position INTEGER NOT NULL,
        ask TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        closed_as TEXT,
        answer TEXT,
        closed_at TEXT,
        closed_via TEXT,
        closed_by_declared TEXT,
        closed_by_user_id TEXT,
        closed_from_run_id TEXT,
        closed_from_node_path TEXT,
        replaced_by_run_id TEXT
      );

CREATE TABLE remote_agent_item_end_runs (
        end_id TEXT NOT NULL REFERENCES remote_agent_item_ends(id),
        run_id TEXT NOT NULL,
        execution_claim TEXT,
        PRIMARY KEY (end_id, run_id)
      );

CREATE TABLE remote_agent_item_ends (
        -- Recording order; timestamps tie and the id is random.
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16)))),
        item_id TEXT NOT NULL REFERENCES remote_agent_items(id),
        reason TEXT NOT NULL,
        by_declared TEXT,
        by_user_id TEXT,
        via TEXT NOT NULL,
        from_run_id TEXT,
        from_node_path TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

CREATE TABLE remote_agent_item_landings (
        item_id TEXT PRIMARY KEY REFERENCES remote_agent_items(id),
        branch TEXT NOT NULL,
        from_run_id TEXT,
        from_node_path TEXT,
        recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

CREATE TABLE remote_agent_item_links (
        -- Recording order; timestamps tie and the id is random.
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16)))),
        from_item_id TEXT NOT NULL REFERENCES remote_agent_items(id),
        to_item_id TEXT NOT NULL REFERENCES remote_agent_items(id),
        kind TEXT NOT NULL,
        by_declared TEXT,
        by_user_id TEXT,
        via TEXT NOT NULL,
        from_run_id TEXT,
        from_node_path TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        ended_at TEXT,
        ended_by_declared TEXT,
        ended_by_user_id TEXT,
        ended_via TEXT,
        ended_from_run_id TEXT,
        ended_from_node_path TEXT,
        CHECK (from_item_id <> to_item_id),
        CHECK ((ended_at IS NULL) = (ended_via IS NULL))
      );

CREATE TABLE remote_agent_item_merges (
        item_id TEXT PRIMARY KEY REFERENCES remote_agent_items(id),
        change TEXT NOT NULL,
        merge_commit TEXT,
        merged_at TEXT NOT NULL,
        via TEXT NOT NULL,
        from_run_id TEXT,
        from_node_path TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

CREATE TABLE remote_agent_item_priorities (
        item_id TEXT PRIMARY KEY REFERENCES remote_agent_items(id)
      );

CREATE TABLE remote_agent_item_rulings (
        -- Recording order; timestamps tie and the id is random.
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16)))),
        item_id TEXT NOT NULL REFERENCES remote_agent_items(id),
        withdraws TEXT UNIQUE REFERENCES remote_agent_item_rulings(id),
        text TEXT,
        by_declared TEXT,
        by_user_id TEXT,
        via TEXT NOT NULL,
        from_run_id TEXT,
        from_node_path TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        CHECK ((withdraws IS NULL) = (text IS NOT NULL))
      );

CREATE TABLE remote_agent_item_tracker_destinations (
        destination TEXT PRIMARY KEY,
        activated_at TEXT NOT NULL DEFAULT (datetime('now')),
        pass_owner_host TEXT,
        pass_owner_pid INTEGER,
        pass_owner_instance TEXT,
        pass_started_at TEXT,
        pass_requested INTEGER NOT NULL DEFAULT 0
      );

CREATE TABLE remote_agent_item_waits (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        item_id TEXT NOT NULL REFERENCES remote_agent_items(id),
        run_id TEXT NOT NULL,
        workflow_name TEXT NOT NULL,
        position INTEGER NOT NULL,
        event TEXT NOT NULL,
        about TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        deadline_at TEXT NOT NULL,
        closed_as TEXT,
        closed_at TEXT,
        met_by_receipt_id TEXT,
        met_by_binding_id TEXT,
        replaced_by_run_id TEXT,
        subject_kind TEXT,
        subject_number INTEGER
      );

CREATE TABLE remote_agent_items (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        project_key TEXT NOT NULL,
        key TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        title TEXT,
        moved_on_at TEXT,
        moved_on_tie INTEGER,
        UNIQUE(project_key, key)
      );

CREATE TABLE remote_agent_messages (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        conversation_id TEXT NOT NULL REFERENCES remote_agent_conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        metadata TEXT DEFAULT '{}',
        user_id TEXT REFERENCES remote_agent_users(id) ON DELETE SET NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

CREATE TABLE remote_agent_resource_slot_holders (
        resource_key TEXT NOT NULL REFERENCES remote_agent_resource_slots(resource_key),
        holder_kind TEXT NOT NULL CHECK (holder_kind IN ('run', 'attempt')),
        holder_id TEXT NOT NULL,
        acquired_at TEXT NOT NULL DEFAULT (datetime('now')),
        owner_host TEXT,
        owner_pid INTEGER,
        owner_instance TEXT,
        PRIMARY KEY (resource_key, holder_kind, holder_id)
      );

CREATE TABLE remote_agent_resource_slots (
        resource_key TEXT PRIMARY KEY,
        capacity INTEGER NOT NULL DEFAULT 1 CHECK (capacity >= 1),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

CREATE TABLE remote_agent_resource_start_requests (
        queue_position INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        resource_key TEXT NOT NULL REFERENCES remote_agent_resource_slots(resource_key),
        host_id TEXT NOT NULL,
        overlap_policy TEXT NOT NULL CHECK (overlap_policy IN ('skip', 'queue')),
        status TEXT NOT NULL CHECK (status IN ('queued', 'admitted', 'skipped', 'withdrawn')),
        blocker_run_id TEXT,
        blocker_kind TEXT CHECK (blocker_kind IN ('run', 'request')),
        launch TEXT NOT NULL,
        receipt_id TEXT,
        binding_id TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        admitted_at TEXT,
        item_id TEXT REFERENCES remote_agent_items(id),
        start_limit TEXT,
        grants_limit TEXT,
        FOREIGN KEY (receipt_id, binding_id) REFERENCES remote_agent_start_receipt_bindings(receipt_id, binding_id) ON DELETE SET NULL
      );

CREATE TABLE remote_agent_schema_version (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        created_app_version TEXT,
        app_version TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        applied_at TEXT NOT NULL DEFAULT (datetime('now')),
        schema_fingerprint TEXT
      );

CREATE TABLE remote_agent_sessions (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        conversation_id TEXT NOT NULL REFERENCES remote_agent_conversations(id) ON DELETE CASCADE,
        codebase_id TEXT REFERENCES remote_agent_codebases(id) ON DELETE SET NULL,
        ai_assistant_type TEXT NOT NULL DEFAULT 'claude',
        assistant_session_id TEXT,
        active INTEGER DEFAULT 1,
        metadata TEXT DEFAULT '{}',
        started_at TEXT DEFAULT (datetime('now')),
        ended_at TEXT,
        parent_session_id TEXT REFERENCES remote_agent_sessions(id),
        transition_reason TEXT,
        ended_reason TEXT
      );

CREATE TABLE remote_agent_start_limit_resets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id TEXT NOT NULL REFERENCES remote_agent_items(id),
        workflow_name TEXT NOT NULL,
        reset_at TEXT NOT NULL,
        after_position INTEGER NOT NULL,
        queued_ids TEXT NOT NULL
      );

CREATE TABLE remote_agent_start_receipt_bindings (
        receipt_id TEXT NOT NULL REFERENCES remote_agent_start_receipts(id) ON DELETE CASCADE,
        binding_id TEXT NOT NULL,
        binding_revision TEXT,
        host_id TEXT,
        intent TEXT,
        event_input_names TEXT,
        item_key TEXT,
        checkout_from TEXT,
        start_limit TEXT,
        grants_limit TEXT,
        preparation_status TEXT NOT NULL CHECK (preparation_status IN ('pending', 'preparing', 'failed', 'rejected', 'unmatched', 'complete')),
        preparation_owner TEXT,
        preparation_process TEXT,
        preparation_error TEXT,
        forge_refusal TEXT,
        refusal TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (receipt_id, binding_id)
      );

CREATE TABLE remote_agent_start_receipts (
        id TEXT PRIMARY KEY,
        source_instance_id TEXT NOT NULL,
        delivery_id TEXT,
        content_digest TEXT NOT NULL,
        received_at TEXT NOT NULL,
        occurred_at TEXT,
        source_actor TEXT,
        outcome TEXT NOT NULL CHECK (outcome IN ('matched', 'unmatched', 'unsupported', 'malformed')),
        reason TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        item_key TEXT,
        UNIQUE(source_instance_id, delivery_id)
      );

CREATE TABLE remote_agent_state_revisions (
        project_key TEXT NOT NULL,
        name TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        value TEXT,
        operation TEXT NOT NULL,
        writer_kind TEXT NOT NULL CHECK (writer_kind IN ('run', 'operator')),
        writer_run_id TEXT,
        writer_node_path TEXT,
        writer_identity TEXT,
        writer_via TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        lease_run_id TEXT,
        lease_node_path TEXT,
        lease_taken_at TEXT,
        PRIMARY KEY (project_key, name, revision)
      );

CREATE TABLE remote_agent_user_ai_prefs (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        user_id TEXT NOT NULL REFERENCES remote_agent_users(id) ON DELETE CASCADE,
        tiers TEXT,
        aliases TEXT,
        default_provider TEXT,
        default_model TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        UNIQUE(user_id)
      );

CREATE TABLE remote_agent_user_github_tokens (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        user_id TEXT NOT NULL REFERENCES remote_agent_users(id) ON DELETE CASCADE,
        github_user_id INTEGER NOT NULL,
        github_login TEXT NOT NULL,
        access_token_encrypted TEXT NOT NULL,
        refresh_token_encrypted TEXT,
        access_token_expires_at TEXT,
        refresh_token_expires_at TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        UNIQUE(user_id)
      );

CREATE TABLE remote_agent_user_identities (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        user_id TEXT NOT NULL REFERENCES remote_agent_users(id) ON DELETE CASCADE,
        platform TEXT NOT NULL,
        platform_user_id TEXT NOT NULL,
        platform_display_name TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        UNIQUE(platform, platform_user_id)
      );

CREATE TABLE remote_agent_user_provider_keys (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        user_id TEXT NOT NULL REFERENCES remote_agent_users(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        kind TEXT NOT NULL,
        api_key_encrypted TEXT,
        oauth_creds_encrypted TEXT,
        label TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        UNIQUE(user_id, provider)
      );

CREATE TABLE remote_agent_users (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        display_name TEXT,
        email TEXT,
        role TEXT NOT NULL DEFAULT 'admin',
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );

CREATE TABLE remote_agent_web_push_subscriptions (
        id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL REFERENCES remote_agent_users(id) ON DELETE CASCADE,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

CREATE TABLE remote_agent_workflow_event_archive(
  id TEXT,
  workflow_run_id TEXT,
  event_order INT,
  event_type TEXT,
  step_index INT,
  step_name TEXT,
  data TEXT,
  created_at TEXT
);

CREATE TABLE remote_agent_workflow_event_sequence (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      value INTEGER NOT NULL DEFAULT 0
    );

CREATE TABLE remote_agent_workflow_events (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        workflow_run_id TEXT NOT NULL REFERENCES remote_agent_workflow_runs(id) ON DELETE CASCADE,
        event_order INTEGER,
        event_type TEXT NOT NULL,
        step_index INTEGER,
        step_name TEXT,
        data TEXT DEFAULT '{}',
        created_at TEXT DEFAULT (datetime('now'))
      );

CREATE TABLE remote_agent_workflow_node_sessions (
        workflow_name TEXT NOT NULL,
        node_id TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        provider TEXT NOT NULL,
        provider_session_id TEXT NOT NULL,
        last_run_id TEXT REFERENCES remote_agent_workflow_runs(id) ON DELETE SET NULL,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        model TEXT,
        PRIMARY KEY (workflow_name, node_id, scope_key, provider)
      );

CREATE TABLE remote_agent_workflow_run_node_sessions (
        workflow_run_id TEXT NOT NULL REFERENCES remote_agent_workflow_runs(id) ON DELETE CASCADE,
        node_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        provider_session_id TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (workflow_run_id, node_id)
      );

CREATE TABLE remote_agent_workflow_runs (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        origin TEXT,
        conversation_id TEXT NOT NULL REFERENCES remote_agent_conversations(id) ON DELETE CASCADE,
        codebase_id TEXT REFERENCES remote_agent_codebases(id) ON DELETE SET NULL,
        workflow_name TEXT NOT NULL,
        user_message TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        outcome TEXT CHECK (outcome IN ('succeeded', 'failed')),
        current_step_index INTEGER,
        metadata TEXT DEFAULT '{}',
        parent_conversation_id TEXT REFERENCES remote_agent_conversations(id) ON DELETE SET NULL,
        user_id TEXT REFERENCES remote_agent_users(id) ON DELETE SET NULL,
        parent_run_id TEXT REFERENCES remote_agent_workflow_runs(id) ON DELETE SET NULL,
        adopted_from_run_id TEXT REFERENCES remote_agent_workflow_runs(id) ON DELETE SET NULL,
        started_at TEXT DEFAULT (datetime('now')),
        active_phase_started_at TEXT,
        completed_at TEXT,
        last_activity_at TEXT DEFAULT (datetime('now')),
        working_path TEXT,
        output_root TEXT,
        checkout_baseline TEXT,
        item_id TEXT REFERENCES remote_agent_items(id),
        completed_outcome TEXT
      );

CREATE INDEX idx_codebase_env_vars_codebase_id ON remote_agent_codebase_env_vars(codebase_id);

CREATE INDEX idx_conversations_codebase ON remote_agent_conversations(codebase_id) WHERE deleted_at IS NULL;

CREATE INDEX idx_conversations_hidden ON remote_agent_conversations(hidden);

CREATE INDEX idx_conversations_isolation_env_id ON remote_agent_conversations(isolation_env_id);

CREATE INDEX idx_conversations_platform ON remote_agent_conversations(platform_type, platform_conversation_id);

CREATE INDEX idx_conversations_user_id ON remote_agent_conversations(user_id) WHERE user_id IS NOT NULL;

CREATE INDEX idx_isolation_codebase ON remote_agent_isolation_environments(codebase_id);

CREATE INDEX idx_isolation_env_status ON remote_agent_isolation_environments(status);

CREATE INDEX idx_isolation_workflow ON remote_agent_isolation_environments(workflow_type, workflow_id);

CREATE INDEX idx_item_asks_open ON remote_agent_item_asks(item_id, workflow_name) WHERE closed_as IS NULL;

CREATE INDEX idx_item_asks_run_id ON remote_agent_item_asks(run_id);

CREATE INDEX idx_item_ends_item_id ON remote_agent_item_ends(item_id);

CREATE UNIQUE INDEX idx_item_links_active
        ON remote_agent_item_links(from_item_id, to_item_id, kind) WHERE ended_at IS NULL;

CREATE INDEX idx_item_links_from_item_id ON remote_agent_item_links(from_item_id);

CREATE INDEX idx_item_links_to_item_id ON remote_agent_item_links(to_item_id);

CREATE INDEX idx_item_rulings_item_id ON remote_agent_item_rulings(item_id);

CREATE INDEX idx_item_waits_open ON remote_agent_item_waits(workflow_name, event, about) WHERE closed_as IS NULL;

CREATE INDEX idx_item_waits_run_id ON remote_agent_item_waits(run_id);

CREATE INDEX idx_messages_conversation_id ON remote_agent_messages(conversation_id, created_at ASC);

CREATE INDEX idx_resource_start_host_queue
        ON remote_agent_resource_start_requests(host_id, status, resource_key, queue_position);

CREATE INDEX idx_resource_start_item ON remote_agent_resource_start_requests(item_id, status);

CREATE INDEX idx_resource_start_queue
        ON remote_agent_resource_start_requests(resource_key, status, queue_position);

CREATE INDEX idx_resource_start_receipt ON remote_agent_resource_start_requests(receipt_id, binding_id);

CREATE INDEX idx_sessions_active ON remote_agent_sessions(active);

CREATE INDEX idx_sessions_codebase ON remote_agent_sessions(codebase_id);

CREATE INDEX idx_sessions_conversation ON remote_agent_sessions(conversation_id);

CREATE INDEX idx_sessions_conversation_started
        ON remote_agent_sessions(conversation_id, started_at DESC);

CREATE INDEX idx_sessions_parent
        ON remote_agent_sessions(parent_session_id);

CREATE INDEX idx_start_binding_preparation
        ON remote_agent_start_receipt_bindings(host_id, preparation_status, created_at);

CREATE INDEX idx_start_limit_resets_item ON remote_agent_start_limit_resets(item_id, workflow_name);

CREATE INDEX idx_state_revisions_created_at ON remote_agent_state_revisions(created_at);

CREATE INDEX idx_user_identities_user_id
        ON remote_agent_user_identities(user_id);

CREATE UNIQUE INDEX idx_workflow_event_archive_order
          ON remote_agent_workflow_event_archive(event_order);

CREATE INDEX idx_workflow_events_created_at ON remote_agent_workflow_events(created_at);

CREATE INDEX idx_workflow_events_metrics ON remote_agent_workflow_events(created_at)
        WHERE event_type = 'node_completed' AND json_extract(data, '$.structured_output.metrics') IS NOT NULL;

CREATE INDEX idx_workflow_events_order
      ON remote_agent_workflow_events(event_order);

CREATE INDEX idx_workflow_events_run_id ON remote_agent_workflow_events(workflow_run_id);

CREATE UNIQUE INDEX idx_workflow_events_run_order
         ON remote_agent_workflow_events(workflow_run_id, event_order)
         WHERE event_order IS NOT NULL;

CREATE INDEX idx_workflow_events_run_type ON remote_agent_workflow_events(workflow_run_id, event_type);

CREATE INDEX idx_workflow_events_type ON remote_agent_workflow_events(event_type);

CREATE INDEX idx_workflow_node_sessions_scope ON remote_agent_workflow_node_sessions(scope_key);

CREATE INDEX idx_workflow_node_sessions_workflow ON remote_agent_workflow_node_sessions(workflow_name);

CREATE INDEX idx_workflow_runs_adopted_from ON remote_agent_workflow_runs(adopted_from_run_id) WHERE adopted_from_run_id IS NOT NULL;

CREATE INDEX idx_workflow_runs_conversation ON remote_agent_workflow_runs(conversation_id);

CREATE INDEX idx_workflow_runs_item ON remote_agent_workflow_runs(item_id) WHERE item_id IS NOT NULL;

CREATE INDEX idx_workflow_runs_last_activity
        ON remote_agent_workflow_runs(last_activity_at) WHERE status = 'running';

CREATE INDEX idx_workflow_runs_parent_conv ON remote_agent_workflow_runs(parent_conversation_id);

CREATE INDEX idx_workflow_runs_parent_run ON remote_agent_workflow_runs(parent_run_id) WHERE parent_run_id IS NOT NULL;

CREATE INDEX idx_workflow_runs_status ON remote_agent_workflow_runs(status);

CREATE INDEX idx_workflow_runs_user_id ON remote_agent_workflow_runs(user_id) WHERE user_id IS NOT NULL;

CREATE TRIGGER remote_agent_workflow_events_archive
          BEFORE DELETE ON remote_agent_workflow_events
          BEGIN
            INSERT INTO remote_agent_workflow_event_archive
              SELECT * FROM remote_agent_workflow_events WHERE rowid = OLD.rowid;
          END;

CREATE TRIGGER remote_agent_workflow_events_assign_order
         AFTER INSERT ON remote_agent_workflow_events
         BEGIN
           UPDATE remote_agent_workflow_event_sequence SET value = value + 1 WHERE id = 1;
           UPDATE remote_agent_workflow_events
           SET event_order = (SELECT value FROM remote_agent_workflow_event_sequence WHERE id = 1)
           WHERE rowid = NEW.rowid;
         END;

CREATE UNIQUE INDEX unique_active_workflow
        ON remote_agent_isolation_environments (codebase_id, workflow_type, workflow_id)
        WHERE status = 'active';

