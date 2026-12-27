import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATION_LOCK_KEY = 'tomato_live_schema_migrations_v1';

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Applies versioned SQL migrations safely across concurrent API replicas using a
 * PostgreSQL session-level advisory lock, checksum verification, and per-migration transactions.
 */
export async function runMigrations(
  databaseUrlOrPool: string | pg.Pool,
  migrationsDir = join(__dirname, 'migrations')
): Promise<MigrationResult> {
  const ownsPool = typeof databaseUrlOrPool === 'string';
  const pool = ownsPool ? new pg.Pool({ connectionString: databaseUrlOrPool }) : databaseUrlOrPool;
  const client = await pool.connect();

  const applied: string[] = [];
  const skipped: string[] = [];

  try {
    // Serialize schema initialization across all concurrently starting replicas
    await client.query(`SELECT pg_advisory_lock(hashtext($1))`, [MIGRATION_LOCK_KEY]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const existingRes = await client.query(`SELECT version, checksum FROM schema_migrations`);
    const existingMap = new Map<string, string>();
    for (const row of existingRes.rows) {
      existingMap.set(String(row.version), String(row.checksum));
    }

    const files = (await readdir(migrationsDir))
      .filter((f) => f.endsWith('.sql'))
      .sort((a, b) => a.localeCompare(b));

    for (const file of files) {
      const sql = await readFile(join(migrationsDir, file), 'utf8');
      const normalized = sql.replace(/\r\n/g, '\n');
      const checksum = sha256(normalized);

      const recordedChecksum = existingMap.get(file);
      if (recordedChecksum) {
        if (recordedChecksum !== checksum) {
          throw new Error(
            `Migration checksum mismatch for ${file}: expected ${recordedChecksum}, got ${checksum}. Migrations are immutable once applied.`
          );
        }
        skipped.push(file);
        continue;
      }

      await client.query('BEGIN');
      try {
        await client.query(normalized);
        await client.query(`INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)`, [
          file,
          checksum,
        ]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }

    return { applied, skipped };
  } finally {
    try {
      await client.query(`SELECT pg_advisory_unlock(hashtext($1))`, [MIGRATION_LOCK_KEY]);
    } catch {
      // Connection may already be broken
    }
    client.release();
    if (ownsPool) {
      await pool.end();
    }
  }
}

if (
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith('migrate.ts') ||
  process.argv[1]?.endsWith('migrate.js')
) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is required to run migrations');
    process.exit(1);
  }
  runMigrations(url)
    .then((res) => {
      console.log(
        `Migrations complete. Applied: [${res.applied.join(', ')}], Skipped: [${res.skipped.join(', ')}]`
      );
      process.exit(0);
    })
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exit(1);
    });
}
