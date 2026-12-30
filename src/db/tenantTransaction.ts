import { Pool, PoolClient } from 'pg';

export type FleetTransaction = <T>(
  operation: (client: PoolClient) => Promise<T>
) => Promise<T>;

/**
 * Run tenant-owned database work with a transaction-local fleet identity.
 *
 * PostgreSQL SET LOCAL semantics guarantee the value is restored at COMMIT
 * or ROLLBACK before the pooled connection can be reused by another tenant.
 * This helper does not enable RLS; every tenant query must first be migrated
 * to this boundary and pooled-connection isolation tests must pass.
 */
export async function withFleetTransaction<T>(
  pool: Pool,
  fleetId: string,
  operation: (client: PoolClient) => Promise<T>
): Promise<T> {
  if (typeof fleetId !== 'string' || !fleetId.trim()) {
    throw new Error('Authenticated fleet ID is required for a tenant transaction.');
  }
  if (fleetId.length > 128) {
    throw new Error('Authenticated fleet ID exceeds the supported length.');
  }

  const client = await pool.connect();
  let transactionOpen = false;

  try {
    await client.query('BEGIN');
    transactionOpen = true;

    const context = await client.query<{ fleet_id: string }>(
      `SELECT set_config('app.fleet_id', $1, TRUE) AS fleet_id`,
      [fleetId]
    );
    if (context.rows[0]?.fleet_id !== fleetId) {
      throw new Error('Database failed to establish the requested tenant context.');
    }

    const result = await operation(client);
    await client.query('COMMIT');
    transactionOpen = false;
    return result;
  } catch (error) {
    if (transactionOpen) {
      await client.query('ROLLBACK').catch(() => undefined);
    }
    throw error;
  } finally {
    client.release();
  }
}
