import crypto from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { Pool, PoolClient } from 'pg';

const ADVISORY_LOCK_KEY = 'austonix-dockguard-schema-migrations';

async function inTransaction<T>(client: PoolClient, operation: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    const value = await operation();
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

async function migrate(): Promise<void> {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) {
    throw new Error('DATABASE_URL is required to run database migrations.');
  }

  const root = process.cwd();
  const pool = new Pool({ connectionString, max: 1 });
  const client = await pool.connect();

  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [ADVISORY_LOCK_KEY]);

    const schemaSql = await readFile(path.join(root, 'db', 'schema.sql'), 'utf8');
    await inTransaction(client, async () => {
      await client.query(schemaSql);
    });

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        file_name TEXT NOT NULL UNIQUE,
        checksum_sha256 TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const migrationsDirectory = path.join(root, 'db', 'migrations');
    const files = (await readdir(migrationsDirectory))
      .filter((file) => /^\d+_[a-z0-9_-]+\.sql$/i.test(file))
      .sort();

    for (const fileName of files) {
      const version = fileName.match(/^(\d+)/)?.[1];
      if (!version) throw new Error(`Invalid migration filename: ${fileName}`);

      const sql = await readFile(path.join(migrationsDirectory, fileName), 'utf8');
      const checksum = crypto.createHash('sha256').update(sql).digest('hex');

      await inTransaction(client, async () => {
        const previous = await client.query<{ file_name: string; checksum_sha256: string }>(
          'SELECT file_name, checksum_sha256 FROM schema_migrations WHERE version = $1 FOR UPDATE',
          [version]
        );

        if (previous.rowCount) {
          const applied = previous.rows[0];
          if (applied.file_name !== fileName || applied.checksum_sha256 !== checksum) {
            throw new Error(
              `Applied migration ${version} differs from ${fileName}; create a new forward migration instead of editing an applied migration.`
            );
          }
          return;
        }

        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (version, file_name, checksum_sha256) VALUES ($1, $2, $3)',
          [version, fileName, checksum]
        );
      });
      process.stdout.write(`Database migration ${fileName} verified/applied.\n`);
    }

    process.stdout.write(`Database schema ready; processed ${files.length} versioned migration(s).\n`);
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtext($1))', [ADVISORY_LOCK_KEY]).catch(() => undefined);
    client.release();
    await pool.end();
  }
}

migrate().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Unknown migration failure';
  process.stderr.write(`Database migration failed: ${message}\n`);
  process.exitCode = 1;
});
