import { Pool } from 'pg';
import { createFleetWebhookCredential, type WebhookPurpose } from '../src/middleware/auth';

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  const fleetSlug = option('--fleet')?.trim().toLowerCase();
  const purpose = option('--purpose')?.trim().toUpperCase() as WebhookPurpose | undefined;
  const label = option('--label')?.trim();
  const expiresInDaysRaw = option('--expires-days');
  const expiresInDays = expiresInDaysRaw === undefined ? 90 : Number(expiresInDaysRaw);
  const connectionString = process.env.DATABASE_URL?.trim();

  if (!connectionString) throw new Error('DATABASE_URL is required.');
  if (!fleetSlug || !purpose || !label) {
    throw new Error(
      'Usage: npm run db:webhook-credential -- --fleet <fleet-slug> --purpose <INBOUND_EMAIL|USSD|QR> --label <name> [--expires-days 90]'
    );
  }

  const pool = new Pool({ connectionString, max: 1 });
  try {
    const fleet = await pool.query<{ id: string }>(
      'SELECT id FROM fleets WHERE slug = $1 LIMIT 1',
      [fleetSlug]
    );
    if ((fleet.rowCount ?? 0) !== 1) throw new Error('Fleet not found.');

    const credential = await createFleetWebhookCredential(pool, {
      fleetId: fleet.rows[0].id,
      purpose,
      label,
      expiresInDays,
    });

    process.stdout.write(
      [
        'Webhook credential created. Copy the token now; it is not stored in plaintext and cannot be retrieved later.',
        `Fleet: ${fleetSlug}`,
        `Purpose: ${purpose}`,
        `Credential ID: ${credential.credentialId}`,
        `Expires: ${credential.expiresAt}`,
        `Bearer token: ${credential.rawToken}`,
        'Webhook requests must include X-DockGuard-Timestamp (Unix seconds) and a fresh X-DockGuard-Nonce (16-128 URL-safe characters).',
        '',
      ].join('\n')
    );
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `Webhook credential creation failed: ${error instanceof Error ? error.message : 'Unknown error'}\n`
  );
  process.exitCode = 1;
});
