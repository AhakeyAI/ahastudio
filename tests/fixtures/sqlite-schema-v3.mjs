import { SCHEMA_PLAN } from '../../dist-electron/persistence/sqlite/upgrade.js';
// A hypothetical Schema v3 for upgrade tests only. Production stays at v2 (SCHEMA_PLAN).
// app-state.db gains a table with a seeded row; runtime.db gains a column on `workstreams`.
// `failRuntime` makes the runtime step fail after its DDL ran, to prove the step rolls back as a whole.
export function schemaV3({ failRuntime = false } = {}) {
  return {
    target: 3,
    steps: [...SCHEMA_PLAN.steps, {
      to: 3,
      migrate: {
        'app-state': db => {
          db.exec("CREATE TABLE upgrade_notes(id INTEGER PRIMARY KEY, note TEXT NOT NULL) STRICT; INSERT INTO upgrade_notes(note) VALUES ('v3')");
        },
        runtime: db => {
          db.exec("ALTER TABLE workstreams ADD COLUMN v3_label TEXT NOT NULL DEFAULT 'v3'");
          if (failRuntime) throw new Error('injected runtime step failure');
        },
      },
      verify: {
        'app-state': db => {
          if (db.prepare('SELECT note FROM upgrade_notes').get()?.note !== 'v3') throw new Error('upgrade_notes missing');
        },
        runtime: db => {
          if (!db.prepare("SELECT 1 FROM pragma_table_info('workstreams') WHERE name='v3_label'").get()) throw new Error('v3_label missing');
        },
      },
    }],
  };
}

// A hypothetical Schema v4 on top of v3 (app-state.db gains a second note); `failV4` fails its runtime step.
export function schemaV4({ failV4 = false } = {}) {
  const previous = schemaV3().steps;
  return {
    target: 4,
    steps: [...previous, {
      to: 4,
      migrate: {
        'app-state': db => { db.exec("INSERT INTO upgrade_notes(note) VALUES ('v4')"); },
        runtime: db => {
          db.exec("ALTER TABLE workstreams ADD COLUMN v4_label TEXT NOT NULL DEFAULT 'v4'");
          if (failV4) throw new Error('injected v4 runtime step failure');
        },
      },
    }],
  };
}

/** Test-side plan selector: `{ v4: true, ... }` is Schema v4, anything else Schema v3. */
export const schemaPlan = (options = {}) => (options.v4 ? schemaV4(options) : schemaV3(options));
