// Caller holds the parent stock/bundle lock in the same transaction.
module.exports = async function syncMarketplaceLinks(client, type, id, input) {
    if (input === undefined) return;
    const links = typeof input === 'string' ? JSON.parse(input) : input;
    if (!Array.isArray(links)) throw new Error('Daftar marketplace tidak valid');

    const bundle = type === 'Bundle';
    const table = bundle ? 'bundle_marketplace_links' : 'marketplace_links';
    const owner = bundle ? ['bundle_id'] : ['item_type', 'item_id'];
    const keys = bundle ? [id] : [type, id];
    const where = owner.map((col, i) => `${col}=$${i+1}`).join(' AND ');
    const {rows} = await client.query(`SELECT * FROM ${table} WHERE ${where} FOR UPDATE`, keys);
    const remaining = new Set(rows);
    const fields = ['platform', 'url', 'platform_price', 'admin_fee_pct', 'flat_fee'];
    if (bundle) fields.push('label');

    // Some clients omit IDs. Match unchanged URLs before considering new listings.
    const matches = links.map(link => {
        const row = rows.find(r => r.id === Number(link.id));
        if (row && !remaining.delete(row)) throw new Error('ID marketplace ganda');
        return row;
    });
    for (const [i, link] of links.entries()) {
        const values = [link.platform, link.url, link.platform_price || null,
            link.admin_fee_pct || 0, link.flat_fee || 0];
        if (bundle) values.push(link.label ?? null);
        const candidates = [...remaining].filter(r =>
            r.platform === link.platform && (r.url || '') === (link.url || ''));
        const row = matches[i] || candidates.find(r =>
            Number(r.platform_price) === Number(link.platform_price)) || candidates[0];
        if (row) {
            remaining.delete(row);
            const updates = fields.map((col, j) => `${col}=$${j+1}`);
            await client.query(`UPDATE ${table} SET ${updates.join(',')} WHERE id=$${values.length+1}`,
                [...values, row.id]);
        } else {
            const cols = [...owner, ...fields];
            await client.query(`INSERT INTO ${table} (${cols.join(',')})
                VALUES (${cols.map((_, j) => '$'+(j+1)).join(',')})`, [...keys, ...values]);
        }
    }
    if (remaining.size) {
        await client.query(`DELETE FROM ${table} WHERE id = ANY($1::int[])`,
            [[...remaining].map(r => r.id)]);
    }
};
