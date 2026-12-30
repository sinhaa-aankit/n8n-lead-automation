import { DatabaseSync } from 'node:sqlite';

/**
 * SQLite through Node's built-in driver (node:sqlite): no native build step.
 * Email is the natural key: UNIQUE + COLLATE NOCASE, so "Ann@x.com" and "ann@x.com" are one contact.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS contacts (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  email            TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  name             TEXT    NOT NULL,
  company          TEXT,
  phone            TEXT,
  budget           INTEGER CHECK (budget IS NULL OR budget >= 0),
  source           TEXT,
  message          TEXT,
  submissions      INTEGER NOT NULL DEFAULT 1,
  created_at       TEXT    NOT NULL,
  updated_at       TEXT    NOT NULL,
  sync_claimed_at  TEXT,
  synced_at        TEXT
);
CREATE TABLE IF NOT EXISTS error_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  workflow      TEXT,
  stage         TEXT,
  message       TEXT NOT NULL,
  execution_id  TEXT,
  lead_email    TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS error_log_created ON error_log (created_at);
`;

export function openDatabase(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
}

const CONTACT_COLUMNS = `id, email, name, company, phone, budget, source, message, submissions,
  created_at AS createdAt, updated_at AS updatedAt, sync_claimed_at AS syncClaimedAt, synced_at AS syncedAt`;

/**
 * Data access for contacts and the error log. All writes are single statements or run inside
 * BEGIN IMMEDIATE, so concurrent requests cannot interleave a read and a write.
 */
export class ContactStore {
  /** @param {DatabaseSync} db @param {{ claimTtlMs: number, now?: () => Date }} opts */
  constructor(db, opts) {
    this.db = db;
    this.claimTtlMs = opts.claimTtlMs;
    this.now = opts.now ?? (() => new Date());
    this.byEmail = db.prepare(`SELECT ${CONTACT_COLUMNS} FROM contacts WHERE email = ?`);
    this.byId = db.prepare(`SELECT ${CONTACT_COLUMNS} FROM contacts WHERE id = ?`);
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Create or update a contact by email, and decide whether the caller should run the
   * downstream steps (sheet row, Slack alert). That decision is the "claim":
   *
   * - a new contact is claimed at once;
   * - an existing contact whose downstream steps never finished (synced_at is null) can be
   *   claimed again once the previous claim is older than claimTtlMs, so a failed run can be
   *   retried by sending the lead again;
   * - otherwise the lead is a duplicate and the caller skips the downstream steps.
   *
   * Because the read and the write happen in one IMMEDIATE transaction, two identical leads
   * arriving at the same moment produce one contact and exactly one claim.
   */
  upsert(lead) {
    return this.transaction(() => {
      const now = this.now();
      const iso = now.toISOString();
      const existing = this.byEmail.get(lead.email);

      if (!existing) {
        const { lastInsertRowid } = this.db
          .prepare(
            `INSERT INTO contacts (email, name, company, phone, budget, source, message,
               created_at, updated_at, sync_claimed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            lead.email,
            lead.name,
            lead.company ?? null,
            lead.phone ?? null,
            lead.budget ?? null,
            lead.source ?? null,
            lead.message ?? null,
            iso,
            iso,
            iso,
          );
        return { contact: this.byId.get(lastInsertRowid), created: true, claimed: true };
      }

      const claimExpired =
        !existing.syncClaimedAt ||
        now.getTime() - Date.parse(existing.syncClaimedAt) >= this.claimTtlMs;
      const claimed = !existing.syncedAt && claimExpired;

      // New non-empty values win; empty fields never erase what we already know.
      this.db
        .prepare(
          `UPDATE contacts SET
             name = COALESCE(?, name), company = COALESCE(?, company), phone = COALESCE(?, phone),
             budget = COALESCE(?, budget), source = COALESCE(?, source), message = COALESCE(?, message),
             submissions = submissions + 1, updated_at = ?,
             sync_claimed_at = CASE WHEN ? THEN ? ELSE sync_claimed_at END
           WHERE id = ?`,
        )
        .run(
          lead.name ?? null,
          lead.company ?? null,
          lead.phone ?? null,
          lead.budget ?? null,
          lead.source ?? null,
          lead.message ?? null,
          iso,
          claimed ? 1 : 0,
          iso,
          existing.id,
        );
      return { contact: this.byId.get(existing.id), created: false, claimed };
    });
  }

  /** Idempotent: marking an already-synced contact keeps the first timestamp. */
  markSynced(id) {
    this.db
      .prepare('UPDATE contacts SET synced_at = COALESCE(synced_at, ?) WHERE id = ?')
      .run(this.now().toISOString(), id);
    return this.byId.get(id) ?? null;
  }

  get(id) {
    return this.byId.get(id) ?? null;
  }

  findByEmail(email) {
    return this.byEmail.get(email) ?? null;
  }

  list({ limit = 100 } = {}) {
    return this.db
      .prepare(`SELECT ${CONTACT_COLUMNS} FROM contacts ORDER BY id DESC LIMIT ?`)
      .all(limit);
  }

  logError(entry) {
    const { lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO error_log (workflow, stage, message, execution_id, lead_email, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.workflow ?? null,
        entry.stage ?? null,
        entry.message,
        entry.executionId ?? null,
        entry.leadEmail ?? null,
        this.now().toISOString(),
      );
    return Number(lastInsertRowid);
  }

  listErrors({ limit = 100 } = {}) {
    return this.db
      .prepare(
        `SELECT id, workflow, stage, message, execution_id AS executionId, lead_email AS leadEmail,
           created_at AS createdAt FROM error_log ORDER BY id DESC LIMIT ?`,
      )
      .all(limit);
  }

  stats() {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS contacts, COALESCE(SUM(submissions), 0) AS submissions,
           COUNT(synced_at) AS synced FROM contacts`,
      )
      .get();
    const errors = this.db.prepare('SELECT COUNT(*) AS n FROM error_log').get().n;
    return {
      contacts: row.contacts,
      submissions: row.submissions,
      duplicateSubmissions: row.submissions - row.contacts,
      synced: row.synced,
      errors,
    };
  }
}
