/**
 * Atomically replace one bill's status_updates history.
 *
 * The delete and insert run in a single transaction: if the insert fails, the
 * delete rolls back and the bill keeps its previous history. Without this, a
 * failed insert left the bill with NO history — and the classifier and dead-bill
 * check that run next both read status_updates as their source of truth.
 *
 * Takes the Kysely instance as a parameter (no db import) so it is unit-testable.
 *
 * @param {import('kysely').Kysely<any>} database
 * @param {number|string} billId
 * @param {Array<object>} rows status_updates rows for this bill (empty = just clear)
 * @returns {Promise<number>} number of rows inserted
 */
export async function replaceStatusUpdates(database, billId, rows) {
  return database.transaction().execute(async (trx) => {
    await trx.deleteFrom('status_updates').where('bill_id', '=', billId).execute();
    if (!rows?.length) return 0;
    await trx.insertInto('status_updates').values(rows).execute();
    return rows.length;
  });
}
