import { Pool } from 'pg';

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  const credentialId = option('--credential-id')?.trim();
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) throw new Error('DATABASE_URL is required.');
  if (!credentialId || !/^[0-9a-f-]{36}$/i.test(credentialId)) {
    throw new Error('Usage: npm run db:webhook-revoke -- --credential-id <uuid>');
  }

  const pool = new Pool({ connectionString, max: 1 });
  try {
    const result = await pool.query(
      `UPDATE fleet_webhook_credentials
       SET is_active = FALSE, revoked_at = NOW()
       WHERE id = $1 AND is_active = TRUE AND revoked_at IS NULL
       RETURNING id, fleet_id, purpose`,
      [credentialId]
    );
    if ((result.rowCount ?? 0) !== 1) {
      throw new Error('Active webhook credential not found.');
    }
    process.stdout.write(
      `Revoked webhook credential ${result.rows[0].id} for ${result.rows[0].purpose}.\n`
    );
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `Webhook credential revocation failed: ${error instanceof Error ? error.message : 'Unknown error'}\n`
  );
  process.exitCode = 1;
});
