// A hypothetical Schema v2 for upgrade tests only. Production stays at v1 (SCHEMA_PLAN).
// app-state.db gains a table with a seeded row; runtime.db gains a column on `workstreams`.
// `failRuntime` makes the runtime step fail after its DDL ran, to prove the step rolls back as a whole.
export function schemaV2({ failRuntime = false } = {}) {
  return {
    target: 2,
    steps: [{
      to: 2,
      migrate: {
        'app-state': db => {
          db.exec("CREATE TABLE upgrade_notes(id INTEGER PRIMARY KEY, note TEXT NOT NULL) STRICT; INSERT INTO upgrade_notes(note) VALUES ('v2')");
        },
        runtime: db => {
          db.exec("ALTER TABLE workstreams ADD COLUMN v2_label TEXT NOT NULL DEFAULT 'v2'");
          if (failRuntime) throw new Error('injected runtime step failure');
        },
      },
      verify: {
        'app-state': db => {
          if (db.prepare('SELECT note FROM upgrade_notes').get()?.note !== 'v2') throw new Error('upgrade_notes missing');
        },
        runtime: db => {
          if (!db.prepare("SELECT 1 FROM pragma_table_info('workstreams') WHERE name='v2_label'").get()) throw new Error('v2_label missing');
        },
      },
    }],
  };
}

// A hypothetical Schema v3 on top of v2 (app-state.db gains a second note); `failV3` fails its runtime step.
export function schemaV3({ failV3 = false } = {}) {
  const [v2] = schemaV2().steps;
  return {
    target: 3,
    steps: [v2, {
      to: 3,
      migrate: {
        'app-state': db => { db.exec("INSERT INTO upgrade_notes(note) VALUES ('v3')"); },
        runtime: db => {
          db.exec("ALTER TABLE workstreams ADD COLUMN v3_label TEXT NOT NULL DEFAULT 'v3'");
          if (failV3) throw new Error('injected v3 runtime step failure');
        },
      },
    }],
  };
}

/** Test-side plan selector: `{ v3: true, ... }` is Schema v3, anything else Schema v2. */
export const schemaPlan = (options = {}) => (options.v3 ? schemaV3(options) : schemaV2(options));
