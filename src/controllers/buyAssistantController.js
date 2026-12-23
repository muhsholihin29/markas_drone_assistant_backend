const comboStock = require('../services/comboStock');
const db = require('../config/db');
const uploadToImgBB = require('../libraries/imageUploader');

/**
 * POST /api/v1/buy-assistant
 * Multipart Request (form-data)
 *
 * Text Fields:
 *   type              - 'Drone' | 'Accessory'
 *   source_platform   - Tokopedia / Shopee / Facebook / dll
 *   link              - Link listing marketplace
 *   price             - Harga yang diminta seller
 *   status            - Active / Watchlist / Bought / Skipped / Sold (default: Active)
 *
 *   -- Khusus Drone --
 *   drone_model_id    - drone_models.id
 *   sub_model_id      - (opsional) drone_sub_models.id
 *   completeness      - Kelengkapan unit
 *   location          - Lokasi seller
 *   seller_reputation - Reputasi seller
 *
 *   -- Khusus Accessory --
 *   accessory_id      - accessories.id
 *
 *   -- Shared --
 *   condition         - New / Bekas
 *   condition_score   - Skor kondisi (1-5)
 *   notes             - Catatan tambahan
 *
 *   -- Analysis (opsional) --
 *   fair_price            - Harga wajar
 *   price_score           - Skor harga (1-5)
 *   analysis_condition_score - Skor kondisi untuk analisis
 *   completeness_score    - Skor kelengkapan (1-5)
 *   profit_prediction     - Prediksi keuntungan
 *   buy_recommendation    - BUY / SKIP / HOLD
 *
 * Files:
 *   images            - Gambar listing (multiple, khusus Drone disimpan JSONB)
 */
const createBuyAssistant = async function (req, res) {
    console.log("--------------------------------------------------");
    console.log("DEBUG: BUY ASSISTANT - REQ.BODY:");
    console.log(req.body);
    console.log("DEBUG: BUY ASSISTANT - REQ.FILES:");
    console.log(req.files);
    console.log("--------------------------------------------------");

    const client = await db.pool.connect();

    try {
        await client.query('BEGIN');

        const type = req.body.type;
        const source_platform = req.body.source_platform || null;
        const link = req.body.link || null;
        const price = parseFloat(req.body.price) || 0;
        const status = req.body.status || 'Active';
        const title = req.body.title || null;
        const description = req.body.description || null;
        const condition = req.body.condition || null;
        const condition_score = req.body.condition_score ? parseInt(req.body.condition_score) : null;
        const notes = req.body.notes || null;
        const author_id = req.body.author_id || null;

        // A. INSERT ke market_items (tabel induk) — item manual tidak perlu antre detail worker
        const marketItemRes = await client.query(
            "INSERT INTO market_items (item_type, source_platform, link, price, status, detail_status, title, description, author_id) " +
            "VALUES ($1, $2, $3, $4, $5, 'completed', $6, $7, $8) RETURNING id",
            [type, source_platform, link, price, status, title, description, author_id]
        );

        const marketItemId = marketItemRes.rows[0].id;

        // B. INSERT ke tabel detail sesuai type
        if (type === 'Drone') {
            const drone_model_id = req.body.drone_model_id ? parseInt(req.body.drone_model_id) : null;
            const sub_model_id = req.body.sub_model_id ? parseInt(req.body.sub_model_id) : null;
            const completeness = req.body.completeness || null;
            const location = req.body.location || null;
            const seller_reputation = req.body.seller_reputation || null;

            // Upload gambar ke ImgBB dan kumpulkan URL sebagai JSONB array
            const imageUrls = [];
            if (req.files && req.files.length > 0) {
                for (var i = 0; i < req.files.length; i++) {
                    var imageUrl = await uploadToImgBB(req.files[i].path);
                    imageUrls.push(imageUrl);
                }
            }

            const imagesJson = imageUrls.length > 0 ? JSON.stringify(imageUrls) : null;

            await client.query(
                'INSERT INTO market_drones (id, drone_model_id, sub_model_id, condition, condition_score, completeness, location, seller_reputation, images, notes) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
                [
                    marketItemId,
                    drone_model_id,
                    sub_model_id,
                    condition,
                    condition_score,
                    completeness,
                    location,
                    seller_reputation,
                    imagesJson,
                    notes
                ]
            );
        } else if (type === 'Accessory') {
            const accessory_id = req.body.accessory_id ? parseInt(req.body.accessory_id) : null;

            await client.query(
                'INSERT INTO market_accessories ' +
                '(id, accessory_id, condition, condition_score, notes) ' +
                'VALUES ($1, $2, $3, $4, $5)',
                [
                    marketItemId,
                    accessory_id,
                    condition,
                    condition_score,
                    notes
                ]
            );

            if (req.files && req.files.length > 0) {
                for (let j = 0; j < req.files.length; j++) {
                    const accImageUrl = await uploadToImgBB(req.files[j].path);

                    await client.query(
                        'INSERT INTO item_images (item_type, item_id, image_url) VALUES ($1, $2, $3)',
                        ['MarketAccessory', marketItemId, accImageUrl]
                    );
                }
            }
        } else {
            throw new Error('Invalid type. Use "Drone" or "Accessory".');
        }

        // C. INSERT market_analysis (opsional — jika data analisis dikirim)
        const fair_price = req.body.fair_price;
        const price_score = req.body.price_score;
        const analysis_condition_score = req.body.analysis_condition_score;
        const completeness_score = req.body.completeness_score;
        const profit_prediction = req.body.profit_prediction;
        const buy_recommendation = req.body.buy_recommendation;

        const hasAnalysis = fair_price || price_score || completeness_score ||
            profit_prediction || buy_recommendation;

        let analysisId = null;

        if (hasAnalysis) {
            const analysisRes = await client.query(
                'INSERT INTO market_analysis ' +
                '(market_item_id, fair_price, price_score, condition_score, ' +
                ' completeness_score, profit_prediction, buy_recommendation) ' +
                'VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
                [
                    marketItemId,
                    fair_price ? parseFloat(fair_price) : null,
                    price_score ? parseInt(price_score) : null,
                    analysis_condition_score ? parseInt(analysis_condition_score) : null,
                    completeness_score ? parseInt(completeness_score) : null,
                    profit_prediction ? parseFloat(profit_prediction) : null,
                    buy_recommendation || null
                ]
            );

            analysisId = analysisRes.rows[0].id;
        }

        await client.query('COMMIT');

        res.status(201).json({
            message: 'Data Buy Assistant berhasil disimpan',
            market_item_id: marketItemId,
            type: type,
            analysis_id: analysisId
        });

    } catch (err) {
        await client.query('ROLLBACK');
        console.error("Buy Assistant Create Error:", err);
        res.status(500).json({error: err.message});
    } finally {
        client.release();
    }
};

/**
 * Helper untuk mengekstrak metadata pintar dari notes & teks listing
 */
function parseHunterNotesMetadata(row) {
    const rawNotes = String(row.notes || '');
    const title = String(row.title || '');
    const desc = String(row.description || '');
    const loc = String(row.location || '');
    const platform = String(row.source_platform || '');
    const combinedLower = `${title}\n${desc}\n${loc}`.toLowerCase();

    // 1. Price Drop Badge
    let priceDropBadge = null;
    const dropMatch = rawNotes.match(/\[📉\s*TURUN HARGA:\s*([^\]]+)\]/i);
    if (dropMatch) {
        priceDropBadge = `📉 Turun Harga: ${dropMatch[1].trim()}`;
    }

    // 2. Shipping Zone & Badge
    let shippingZone = 'ASK_SHIPPING';
    let shippingBadge = '';

    if (/AREA COD JATIM/i.test(rawNotes)) {
        shippingZone = 'LOCAL_COD';
        const m = rawNotes.match(/\[✅\s*AREA COD JATIM[^\]]*\]/i);
        shippingBadge = m ? m[0].slice(1, -1) : `✅ COD Jatim (${loc || 'Lokal'})`;
    } else if (/BISA KIRIM\/REKBER/i.test(rawNotes)) {
        shippingZone = 'REKBER_SHIPPABLE';
        shippingBadge = `📦 Bisa Rekber (${loc || 'Luar Kota'})`;
    } else if (/WAJIB COD LUAR KOTA/i.test(rawNotes)) {
        shippingZone = 'COD_ONLY_OUT_OF_TOWN';
        shippingBadge = `⛔ Wajib COD (${loc || 'Luar Kota'})`;
    } else {
        const isHomeBase = /\b(surabaya|sby|sidoarjo|sda|gresik|mojokerto|pasuruan|pandaan|malang|mlg|batu|waru|rungkut|gubeng)\b/i.test(combinedLower);
        const isMarketplace = /\b(shopee|tokopedia|tiktok)\b/i.test(platform);
        const hasRekber = isMarketplace || /\b(rekber|via shopee|via tokped|via tokopedia|link shopee|checkout shopee|bisa kirim|siap kirim|kirim-kirim|kirim2)\b/i.test(combinedLower);
        const hasStrictCod = !hasRekber && /\b(cod only|wajib cod|khusus cod|hanya cod|tidak terima kirim|gak bisa kirim|no kirim)\b/i.test(combinedLower);

        if (isHomeBase) {
            shippingZone = 'LOCAL_COD';
            shippingBadge = `✅ COD Jatim${loc ? ` (${loc})` : ''}`;
        } else if (hasRekber) {
            shippingZone = 'REKBER_SHIPPABLE';
            shippingBadge = `📦 Bisa Rekber${loc ? ` (${loc})` : ''}`;
        } else if (hasStrictCod) {
            shippingZone = 'COD_ONLY_OUT_OF_TOWN';
            shippingBadge = `⛔ Wajib COD${loc ? ` (${loc})` : ' Luar Kota'}`;
        } else {
            shippingZone = 'ASK_SHIPPING';
            shippingBadge = loc ? `💬 ${loc} · Tanya Rekber` : '💬 Tanya Lokasi & Rekber';
        }
    }

    // 3. Clean prose notes (strip system bracket tags at start)
    const cleanNotes = rawNotes
        .replace(/\[[^\]]+\]\s*/g, '')
        .trim();

    return {
        priceDropBadge,
        shippingZone,
        shippingBadge,
        cleanNotes: cleanNotes.length > 0 ? cleanNotes : null
    };
}

/**
 * Helper untuk format row Buy Assistant menjadi response object konsisten
 */
function formatBuyAssistantRow(row) {
    let imageUrls = [];
    if (row.images) {
        if (typeof row.images === 'string') {
            try {
                const parsed = JSON.parse(row.images);
                if (Array.isArray(parsed)) {
                    imageUrls = parsed;
                } else if (parsed) {
                    imageUrls = [parsed];
                }
            } catch (e) {
                imageUrls = [row.images];
            }
        } else if (Array.isArray(row.images)) {
            imageUrls = row.images;
        } else if (typeof row.images === 'object' && row.images !== null) {
            imageUrls = Object.values(row.images);
        }
    }

    imageUrls = imageUrls
        .map(item => {
            if (typeof item === 'string') return item;
            if (item && typeof item === 'object' && item.url) return item.url;
            return item ? String(item) : null;
        })
        .filter(url => typeof url === 'string' && url.trim().length > 0);

    const meta = parseHunterNotesMetadata(row);

    return {
        id: row.id,
        type: row.type,
        source_platform: row.source_platform || null,
        link: row.link || null,
        price: row.price || 0,
        status: row.status || null,
        detail_status: row.detail_status || 'completed',
        title: row.title || null,
        description: row.description || null,
        drone_model_id: row.drone_model_id || null,
        model_name: row.model_name || null,
        sub_model_id: row.sub_model_id === null || row.sub_model_id === undefined ? null : Number(row.sub_model_id),
        sub_model_name: row.sub_model_name || null,
        drone_name: row.sub_model_name || row.model_name || row.title || null,
        completeness: row.completeness || null,
        location: row.location || null,
        seller_reputation: row.seller_reputation || null,
        accessory_id: row.accessory_id || null,
        accessory_name: row.accessory_name || row.title || null,
        condition: row.condition || 'Bekas',
        condition_score: row.condition_score || 4,
        notes: row.notes || null,
        clean_notes: meta.cleanNotes,
        shipping_zone: meta.shippingZone,
        shipping_badge: meta.shippingBadge,
        price_drop_badge: meta.priceDropBadge,
        fair_price: row.fair_price || null,
        price_score: row.price_score || null,
        analysis_condition_score: row.analysis_condition_score || null,
        completeness_score: row.completeness_score || null,
        profit_prediction: row.profit_prediction || null,
        buy_recommendation: row.buy_recommendation || null,
        image_urls: imageUrls,
        created_at: row.created_at || null,
        author_id: row.author_id || null,
        author_name: row.author_name || null,
        author_url: row.author_url || null
    };
}

/**
 * Real-time Warehouse Stock, Aging, DIO, Orphan Accessory Synergy & Liquid Cash Enrichment
 */
async function enrichBuyAssistantRows(rows) {
    if (!rows || rows.length === 0) return [];

    try {
        const [
            walletRes,
            droneModelInvRes,
            droneSubInvRes,
            accInvRes,
            orphanAccRes,
            droneSalesRes,
            subSalesRes
        ] = await Promise.all([
            db.query(`
                SELECT
                    COALESCE(SUM(CASE
                        WHEN type IN ('SALE', 'CAPITAL_INJECTION', 'LOAN_TAKEN', 'REFUND', 'PURCHASE_RETURN') AND status = 'SUCCESS' THEN ABS(total_amount)
                        WHEN type IN ('PURCHASE', 'LOAN_REPAYMENT', 'REPAIR', 'PRIVE', 'SALE_REFUND') AND status IN ('SUCCESS', 'PROCESS') THEN -ABS(total_amount)
                        ELSE 0
                    END), 0)::float AS cash_available,
                    COALESCE(SUM(CASE
                        WHEN type IN ('SALE', 'REFUND') AND status = 'PROCESS' THEN ABS(total_amount)
                        ELSE 0
                    END), 0)::float AS pending_cash
                FROM transactions
            `),
            db.query(`
                SELECT
                    model_id,
                    COUNT(id) FILTER (WHERE status = 'Ready')::int AS ready_qty,
                    COUNT(id) FILTER (WHERE status = 'Repair')::int AS repair_qty,
                    COALESCE(MAX(GREATEST(0, CURRENT_DATE - COALESCE(purchase_date, created_at::date))) FILTER (WHERE status = 'Ready'), 0)::int AS max_aging_days
                FROM drones
                WHERE status IN ('Ready', 'Repair') AND model_id IS NOT NULL
                GROUP BY model_id
            `),
            db.query(`
                SELECT
                    sub_model_id,
                    COUNT(id) FILTER (WHERE status = 'Ready')::int AS ready_qty,
                    COUNT(id) FILTER (WHERE status = 'Repair')::int AS repair_qty,
                    COALESCE(MAX(GREATEST(0, CURRENT_DATE - COALESCE(purchase_date, created_at::date))) FILTER (WHERE status = 'Ready'), 0)::int AS max_aging_days
                FROM drones
                WHERE status IN ('Ready', 'Repair') AND sub_model_id IS NOT NULL
                GROUP BY sub_model_id
            `),
            db.query(`
                SELECT
                    accessory_id,
                    COUNT(id) FILTER (WHERE status = 'Ready')::int AS ready_qty,
                    COUNT(id) FILTER (WHERE status = 'Repair')::int AS repair_qty,
                    COALESCE(MAX(GREATEST(0, CURRENT_DATE - COALESCE(purchase_date, created_at::date))) FILTER (WHERE status = 'Ready'), 0)::int AS max_aging_days
                FROM accessory_items
                WHERE status IN ('Ready', 'Repair') AND accessory_id IS NOT NULL
                GROUP BY accessory_id
            `),
            db.query(`
                SELECT
                    ai.accessory_id,
                    a.name,
                    COUNT(ai.id)::int AS ready_qty
                FROM accessory_items ai
                JOIN accessories a ON a.id = ai.accessory_id
                WHERE ai.status = 'Ready' AND ai.drone_id IS NULL
                GROUP BY ai.accessory_id, a.name
            `),
            db.query(`
                SELECT
                    d.model_id,
                    PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ti.price)::float AS median_sell,
                    ROUND(AVG(GREATEST(1, t.date::date - COALESCE(d.purchase_date, d.created_at::date)))::numeric, 1)::float AS avg_dio
                FROM transactions t
                JOIN transaction_items ti ON ti.transaction_id = t.id
                JOIN drones d ON ti.item_type = 'Drone' AND ti.item_id = d.id
                WHERE t.type = 'SALE' AND t.status IN ('SUCCESS', 'PROCESS')
                  AND t.date >= CURRENT_DATE - INTERVAL '8 months'
                GROUP BY d.model_id
            `),
            db.query(`
                SELECT
                    d.sub_model_id,
                    PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ti.price)::float AS median_sell,
                    ROUND(AVG(GREATEST(1, t.date::date - COALESCE(d.purchase_date, d.created_at::date)))::numeric, 1)::float AS avg_dio
                FROM transactions t
                JOIN transaction_items ti ON ti.transaction_id = t.id
                JOIN drones d ON ti.item_type = 'Drone' AND ti.item_id = d.id
                WHERE t.type = 'SALE' AND t.status IN ('SUCCESS', 'PROCESS')
                  AND d.sub_model_id IS NOT NULL
                  AND t.date >= CURRENT_DATE - INTERVAL '8 months'
                GROUP BY d.sub_model_id
            `)
        ]);

        const wallet = walletRes.rows[0] || { cash_available: 0, pending_cash: 0 };
        const modelInvMap = new Map(droneModelInvRes.rows.map(r => [Number(r.model_id), r]));
        const subInvMap = new Map(droneSubInvRes.rows.map(r => [Number(r.sub_model_id), r]));
        const accInvMap = new Map(accInvRes.rows.map(r => [Number(r.accessory_id), r]));
        const modelSalesMap = new Map(droneSalesRes.rows.map(r => [Number(r.model_id), r]));
        const subSalesMap = new Map(subSalesRes.rows.map(r => [Number(r.sub_model_id), r]));
        const orphanAccs = orphanAccRes.rows || [];

        return rows.map(item => {
            let stockReadyQty = 0;
            let modelReadyQty = 0;
            let stockRepairQty = 0;
            let stockMaxAgingDays = 0;
            let avgDioDays = null;
            let storeMedianSellPrice = null;
            const synergyAccessories = [];

            if (item.type === 'Drone') {
                const mInv = item.drone_model_id ? modelInvMap.get(Number(item.drone_model_id)) : null;
                const sInv = item.sub_model_id ? subInvMap.get(Number(item.sub_model_id)) : null;
                const mSales = item.drone_model_id ? modelSalesMap.get(Number(item.drone_model_id)) : null;
                const sSales = item.sub_model_id ? subSalesMap.get(Number(item.sub_model_id)) : null;

                modelReadyQty = mInv ? mInv.ready_qty : 0;
                stockReadyQty = sInv ? sInv.ready_qty : modelReadyQty;
                stockRepairQty = sInv ? sInv.repair_qty : (mInv ? mInv.repair_qty : 0);
                stockMaxAgingDays = Math.max(
                    sInv ? sInv.max_aging_days : 0,
                    (!sInv && mInv) ? mInv.max_aging_days : 0
                );
                avgDioDays = (sSales && sSales.avg_dio) ? sSales.avg_dio : (mSales ? mSales.avg_dio : null);
                storeMedianSellPrice = (sSales && sSales.median_sell) ? sSales.median_sell : (mSales ? mSales.median_sell : null);

                // Check loose accessory synergy if Drone Only / Basic / 1 Battery / Tanpa Goggles
                const specText = `${item.title || ''} ${item.sub_model_name || ''} ${item.completeness || ''}`.toLowerCase();
                const isIncompleteOrBasic = /\b(only|tanpa remote|tanpa goggles|basic|1 bat|1 battery|single)\b/i.test(specText);
                const mNameLow = String(item.model_name || item.drone_name || '').toLowerCase();

                if (isIncompleteOrBasic && mNameLow && orphanAccs.length > 0) {
                    for (const oa of orphanAccs) {
                        const aLow = String(oa.name || '').toLowerCase();
                        const match =
                            aLow.includes(mNameLow) ||
                            (mNameLow.includes('mini 4') && (aLow.includes('mini 4') || aLow.includes('mini 3') || aLow.includes('rc2'))) ||
                            (mNameLow.includes('mini 3') && (aLow.includes('mini 3') || aLow.includes('dji rc'))) ||
                            (mNameLow.includes('mini 5') && (aLow.includes('mini 5') || aLow.includes('rc2'))) ||
                            (mNameLow.includes('air 3') && (aLow.includes('air 3') || aLow.includes('rc2'))) ||
                            (mNameLow.includes('avata 2') && (aLow.includes('avata 2') || aLow.includes('goggles 3') || aLow.includes('goggles n3') || aLow.includes('motion 3')));
                        if (match) {
                            synergyAccessories.push(`${oa.name} (${oa.ready_qty} Ready)`);
                        }
                    }
                }
            } else if (item.type === 'Accessory' && item.accessory_id) {
                const aInv = accInvMap.get(Number(item.accessory_id));
                stockReadyQty = aInv ? aInv.ready_qty : 0;
                modelReadyQty = stockReadyQty;
                stockRepairQty = aInv ? aInv.repair_qty : 0;
                stockMaxAgingDays = aInv ? aInv.max_aging_days : 0;
            }

            const refPrice = item.fair_price || storeMedianSellPrice || 0;
            let minTargetProfit = item.type === 'Accessory' ? 200000 : 500000;
            if (item.type === 'Drone') {
                if (stockReadyQty >= 2 || modelReadyQty >= 3 || stockMaxAgingDays > 90) {
                    minTargetProfit = 1200000;
                } else if (stockReadyQty === 0 && modelReadyQty === 0 && avgDioDays && avgDioDays <= 21) {
                    minTargetProfit = 400000;
                }
            }
            const maxSafeBuyPrice = refPrice > minTargetProfit
                ? Math.round((refPrice - minTargetProfit) / 50000) * 50000
                : null;

            return {
                ...item,
                stock_ready_qty: stockReadyQty,
                model_ready_qty: modelReadyQty,
                stock_repair_qty: stockRepairQty,
                stock_max_aging_days: stockMaxAgingDays,
                avg_dio_days: avgDioDays,
                store_median_sell_price: storeMedianSellPrice,
                max_safe_buy_price: maxSafeBuyPrice,
                synergy_accessories: synergyAccessories.slice(0, 3),
                liquid_cash_available: wallet.cash_available,
                pending_escrow_cash: wallet.pending_cash
            };
        });
    } catch (enrichErr) {
        console.warn('BuyAssistant enrichment fallback:', enrichErr.message);
        return rows;
    }
}

/**
 * Base query SQL untuk mengambil data Buy Assistant (Drone & Accessory)
 */
const BUY_ASSISTANT_BASE_QUERY = `
    SELECT
        mi.id,
        mi.item_type                          AS type,
        mi.source_platform                    AS source_platform,
        mi.link,
        mi.price::float,
        mi.status,
        CASE WHEN mi.source_platform = 'Facebook Marketplace' THEN COALESCE(mi.detail_status, 'completed') ELSE 'completed' END AS detail_status,
        mi.title,
        mi.description,
        mi.created_at,
        COALESCE(mi.author_id, fp.author_id)  AS author_id,
        fp.author_name                        AS author_name,
        fp.author_url                         AS author_url,

        md.drone_model_id                     AS drone_model_id,
        dm.model_name                         AS model_name,
        md.sub_model_id::int                  AS sub_model_id,
        dsm.name                              AS sub_model_name,
        md.completeness,
        md.location,
        md.seller_reputation                  AS seller_reputation,
        md.condition,
        md.condition_score                    AS condition_score,
        md.notes,
        md.images,

        NULL::int                             AS accessory_id,
        NULL::varchar                         AS accessory_name,

        ma.fair_price::float                  AS fair_price,
        ma.price_score                        AS price_score,
        ma.condition_score                    AS analysis_condition_score,
        ma.completeness_score                 AS completeness_score,
        ma.profit_prediction::float           AS profit_prediction,
        ma.buy_recommendation                 AS buy_recommendation

    FROM market_items mi
    JOIN market_drones md ON md.id = mi.id
    LEFT JOIN drone_models dm ON dm.id = md.drone_model_id
    LEFT JOIN drone_sub_models dsm ON dsm.id = md.sub_model_id
    LEFT JOIN market_analysis ma ON ma.market_item_id = mi.id
    LEFT JOIN facebook_posts fp ON fp.post_url = mi.link
    WHERE mi.item_type = 'Drone'
      AND NOT EXISTS (
          SELECT 1 FROM blocked_users bu
          WHERE bu.is_active = true
            AND bu.user_id = COALESCE(mi.author_id, fp.author_id)
            AND LOWER(bu.platform) = LOWER(CASE WHEN mi.source_platform ILIKE '%facebook%' THEN 'facebook' ELSE mi.source_platform END)
      )

    UNION ALL

    SELECT
        mi.id,
        mi.item_type                          AS type,
        mi.source_platform                    AS source_platform,
        mi.link,
        mi.price::float,
        mi.status,
        CASE WHEN mi.source_platform = 'Facebook Marketplace' THEN COALESCE(mi.detail_status, 'completed') ELSE 'completed' END AS detail_status,
        mi.title,
        mi.description,
        mi.created_at,
        COALESCE(mi.author_id, fp.author_id)  AS author_id,
        fp.author_name                        AS author_name,
        fp.author_url                         AS author_url,

        NULL::int                             AS drone_model_id,
        NULL::varchar                         AS model_name,
        NULL::int                             AS sub_model_id,
        NULL::varchar                         AS sub_model_name,
        NULL::varchar                         AS completeness,
        mac.location                          AS location,
        NULL::varchar                         AS seller_reputation,
        mac.condition,
        mac.condition_score                   AS condition_score,
        mac.notes,
        (SELECT json_agg(image_url) FROM item_images WHERE item_type = 'MarketAccessory' AND item_id = mi.id)::jsonb AS images,

        mac.accessory_id                      AS accessory_id,
        a.name                                AS accessory_name,

        ma.fair_price::float                  AS fair_price,
        ma.price_score                        AS price_score,
        ma.condition_score                    AS analysis_condition_score,
        ma.completeness_score                 AS completeness_score,
        ma.profit_prediction::float           AS profit_prediction,
        ma.buy_recommendation                 AS buy_recommendation

    FROM market_items mi
    JOIN market_accessories mac ON mac.id = mi.id
    LEFT JOIN accessories a ON a.id = mac.accessory_id
    LEFT JOIN market_analysis ma ON ma.market_item_id = mi.id
    LEFT JOIN facebook_posts fp ON fp.post_url = mi.link
    WHERE mi.item_type = 'Accessory'
      AND NOT EXISTS (
          SELECT 1 FROM blocked_users bu
          WHERE bu.is_active = true
            AND bu.user_id = COALESCE(mi.author_id, fp.author_id)
            AND LOWER(bu.platform) = LOWER(CASE WHEN mi.source_platform ILIKE '%facebook%' THEN 'facebook' ELSE mi.source_platform END)
      )
`;

/**
 * GET /api/v1/buy-assistant/recommendations
 */
const getRecommendations = async function (req, res) {
    try {
        const statusFilter = req.query.status || null;
        const typeFilter = req.query.type || null;
        const recommendationFilter = req.query.recommendation || req.query.buy_recommendation || null;
        const startDateFilter = req.query.start_date || null;
        const endDateFilter = req.query.end_date || null;

        const conditions = [];
        const params = [];
        let paramIndex = 1;

        if (statusFilter && statusFilter !== 'All' && statusFilter !== 'Semua') {
            const statuses = Array.isArray(statusFilter)
                ? statusFilter
                : String(statusFilter).split(',').map(s => s.trim()).filter(Boolean);

            if (statuses.length === 1) {
                conditions.push('status = $' + paramIndex);
                params.push(statuses[0]);
                paramIndex++;
            } else if (statuses.length > 1) {
                conditions.push('status = ANY($' + paramIndex + ')');
                params.push(statuses);
                paramIndex++;
            }
        }

        if (recommendationFilter && recommendationFilter !== 'All' && recommendationFilter !== 'Semua') {
            const rawRecs = Array.isArray(recommendationFilter)
                ? recommendationFilter
                : String(recommendationFilter).split(',').map(s => s.trim().toUpperCase()).filter(Boolean);

            // Normalize synonyms between scraper-ku ('PASS' / 'CONSIDER') and legacy UI ('SKIP' / 'HOLD')
            const expandedRecs = new Set();
            for (const r of rawRecs) {
                expandedRecs.add(r);
                if (r === 'SKIP' || r === 'PASS') {
                    expandedRecs.add('SKIP');
                    expandedRecs.add('PASS');
                }
                if (r === 'CONSIDER' || r === 'HOLD') {
                    expandedRecs.add('CONSIDER');
                    expandedRecs.add('HOLD');
                }
            }
            const recs = Array.from(expandedRecs);

            if (recs.length === 1) {
                conditions.push('UPPER(buy_recommendation) = $' + paramIndex);
                params.push(recs[0]);
                paramIndex++;
            } else if (recs.length > 1) {
                conditions.push('UPPER(buy_recommendation) = ANY($' + paramIndex + ')');
                params.push(recs);
                paramIndex++;
            }
        }

        if (typeFilter && typeFilter !== 'All' && typeFilter !== 'Semua') {
            conditions.push('type = $' + paramIndex);
            params.push(typeFilter);
            paramIndex++;
        }

        if (startDateFilter) {
            conditions.push('created_at >= $' + paramIndex);
            params.push(startDateFilter);
            paramIndex++;
        }

        if (endDateFilter) {
            conditions.push('created_at <= $' + paramIndex);
            params.push(endDateFilter);
            paramIndex++;
        }

        let fullQuery = 'SELECT * FROM (' + BUY_ASSISTANT_BASE_QUERY + ') AS combined';

        if (conditions.length > 0) {
            fullQuery += ' WHERE ' + conditions.join(' AND ');
        }

        fullQuery += ' ORDER BY created_at DESC';

        const result = await db.query(fullQuery, params);
        const formattedRows = result.rows.map(formatBuyAssistantRow);
        const enrichedRows = await enrichBuyAssistantRows(formattedRows);

        res.status(200).json(enrichedRows);

    } catch (err) {
        console.error("Get Recommendations Error:", err);
        res.status(500).json({ error: err.message });
    }
};

/**
 * GET /api/v1/buy-assistant/:id
 * Get detail satu item Buy Assistant
 */
const getBuyAssistantDetail = async function (req, res) {
    try {
        const marketItemId = req.params.id;

        const query = 'SELECT * FROM (' + BUY_ASSISTANT_BASE_QUERY + ') AS combined WHERE id = $1';
        const result = await db.query(query, [marketItemId]);

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Buy Assistant item not found' });
        }

        const formatted = formatBuyAssistantRow(result.rows[0]);
        const [enriched] = await enrichBuyAssistantRows([formatted]);
        res.status(200).json(enriched || formatted);

    } catch (err) {
        console.error("Get Buy Assistant Detail Error:", err);
        res.status(500).json({ error: err.message });
    }
};

const updateBuyAssistant = async function (req, res) {
    const marketItemId = req.params.id;

    const client = await db.pool.connect();

    try {
        await client.query('BEGIN');

        const itemRes = await client.query(
            'SELECT id, item_type FROM market_items WHERE id = $1',
            [marketItemId]
        );

        if (itemRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Buy Assistant item not found' });
        }

        const currentType = itemRes.rows[0].item_type;
        const newType = req.body.type || currentType;

        const source_platform = req.body.source_platform || null;
        const link = req.body.link || null;
        const price = req.body.price !== undefined ? (parseFloat(req.body.price) || 0) : null;
        const status = req.body.status || null;
        const title = req.body.title !== undefined ? req.body.title : null;
        const description = req.body.description !== undefined ? req.body.description : null;
        const author_id = req.body.author_id !== undefined ? req.body.author_id : null;

        const existingMarketItemRes = await client.query(
            `SELECT
                mi.item_type,
                mi.source_platform,
                mi.link,
                mi.price::float AS price,
                mi.status,
                mi.title,
                mi.description,
                md.drone_model_id,
                md.sub_model_id::int AS sub_model_id,
                md.condition AS drone_condition,
                md.condition_score AS drone_condition_score,
                mac.accessory_id,
                mac.condition AS acc_condition,
                mac.condition_score AS acc_condition_score,
                ma.fair_price::float AS fair_price,
                ma.buy_recommendation
             FROM market_items mi
             LEFT JOIN market_drones md ON md.id = mi.id
             LEFT JOIN market_accessories mac ON mac.id = mi.id
             LEFT JOIN market_analysis ma ON ma.market_item_id = mi.id
             WHERE mi.id = $1`,
            [marketItemId]
        );

        const oldSnap = existingMarketItemRes.rows[0] || {};

        await client.query(
            `UPDATE market_items
             SET item_type = $1,
                 source_platform = COALESCE($2, source_platform),
                 link = COALESCE($3, link),
                 price = COALESCE($4, price),
                 status = COALESCE($5, status),
                 title = COALESCE($6, title),
                 description = COALESCE($7, description),
                 author_id = COALESCE($8, author_id),
                 updated_at = NOW()
             WHERE id = $9`,
            [newType, source_platform, link, price, status, title, description, author_id, marketItemId]
        );

        if (currentType === 'Drone' && newType === 'Drone') {
            const drone_model_id = req.body.drone_model_id !== undefined ? (req.body.drone_model_id ? parseInt(req.body.drone_model_id) : null) : undefined;
            const sub_model_id = req.body.sub_model_id !== undefined ? (req.body.sub_model_id ? parseInt(req.body.sub_model_id) : null) : undefined;
            const completeness = req.body.completeness !== undefined ? req.body.completeness : undefined;
            const location = req.body.location !== undefined ? req.body.location : undefined;
            const seller_reputation = req.body.seller_reputation !== undefined ? req.body.seller_reputation : undefined;
            const condition = req.body.condition !== undefined ? req.body.condition : undefined;
            const condition_score = req.body.condition_score !== undefined ? (req.body.condition_score ? parseInt(req.body.condition_score) : null) : undefined;
            const notes = req.body.notes !== undefined ? req.body.notes : undefined;

            const oldImagesRes = await client.query(
                'SELECT images FROM market_drones WHERE id = $1',
                [marketItemId]
            );

            let finalImages = null;
            if (req.files && req.files.length > 0) {
                const imageUrls = [];
                for (let i = 0; i < req.files.length; i++) {
                    const imageUrl = await uploadToImgBB(req.files[i].path);
                    imageUrls.push(imageUrl);
                }
                finalImages = JSON.stringify(imageUrls);
            }

            const existingDroneRes = await client.query(
                'SELECT id FROM market_drones WHERE id = $1',
                [marketItemId]
            );

            if (existingDroneRes.rows.length > 0) {
                await client.query(
                    `UPDATE market_drones
                     SET drone_model_id = COALESCE($1, drone_model_id),
                         sub_model_id = COALESCE($2, sub_model_id),
                         completeness = COALESCE($3, completeness),
                         location = COALESCE($4, location),
                         seller_reputation = COALESCE($5, seller_reputation),
                         condition = COALESCE($6, condition),
                         condition_score = COALESCE($7, condition_score),
                         notes = COALESCE($8, notes),
                         images = COALESCE($9, images)
                     WHERE id = $10`,
                    [
                        drone_model_id,
                        sub_model_id,
                        completeness,
                        location,
                        seller_reputation,
                        condition,
                        condition_score,
                        notes,
                        finalImages,
                        marketItemId
                    ]
                );
            } else {
                await client.query(
                    `INSERT INTO market_drones
                     (id, drone_model_id, sub_model_id, completeness, location, seller_reputation, condition, condition_score, notes, images)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
                    [
                        marketItemId,
                        drone_model_id !== undefined ? drone_model_id : null,
                        sub_model_id !== undefined ? sub_model_id : null,
                        completeness !== undefined ? completeness : null,
                        location !== undefined ? location : null,
                        seller_reputation !== undefined ? seller_reputation : null,
                        condition !== undefined ? condition : null,
                        condition_score !== undefined ? condition_score : null,
                        notes !== undefined ? notes : null,
                        finalImages
                    ]
                );
            }

            await client.query('DELETE FROM market_accessories WHERE id = $1', [marketItemId]);

        } else if (currentType === 'Accessory' && newType === 'Accessory') {
            const accessory_id = req.body.accessory_id !== undefined ? (req.body.accessory_id ? parseInt(req.body.accessory_id) : null) : undefined;
            const condition = req.body.condition !== undefined ? req.body.condition : undefined;
            const condition_score = req.body.condition_score !== undefined ? (req.body.condition_score ? parseInt(req.body.condition_score) : null) : undefined;
            const notes = req.body.notes !== undefined ? req.body.notes : undefined;

            const existingAccessoryRes = await client.query(
                'SELECT id FROM market_accessories WHERE id = $1',
                [marketItemId]
            );

            if (existingAccessoryRes.rows.length > 0) {
                await client.query(
                    `UPDATE market_accessories
                     SET accessory_id = COALESCE($1, accessory_id),
                         condition = COALESCE($2, condition),
                         condition_score = COALESCE($3, condition_score),
                         notes = COALESCE($4, notes)
                     WHERE id = $5`,
                    [accessory_id, condition, condition_score, notes, marketItemId]
                );
            } else {
                await client.query(
                    `INSERT INTO market_accessories
                     (id, accessory_id, condition, condition_score, notes)
                     VALUES ($1, $2, $3, $4, $5)`,
                    [
                        marketItemId,
                        accessory_id !== undefined ? accessory_id : null,
                        condition !== undefined ? condition : null,
                        condition_score !== undefined ? condition_score : null,
                        notes !== undefined ? notes : null
                    ]
                );
            }

            await client.query('DELETE FROM market_drones WHERE id = $1', [marketItemId]);

            if (req.files && req.files.length > 0) {
                await client.query(
                    `DELETE FROM item_images
                     WHERE item_type = 'MarketAccessory' AND item_id = $1`,
                    [marketItemId]
                );

                for (let j = 0; j < req.files.length; j++) {
                    const accImageUrl = await uploadToImgBB(req.files[j].path);
                    await client.query(
                        'INSERT INTO item_images (item_type, item_id, image_url) VALUES ($1, $2, $3)',
                        ['MarketAccessory', marketItemId, accImageUrl]
                    );
                }
            }

        } else {
            await client.query('DELETE FROM market_drones WHERE id = $1', [marketItemId]);
            await client.query('DELETE FROM market_accessories WHERE id = $1', [marketItemId]);

            if (newType === 'Drone') {
                const drone_model_id = req.body.drone_model_id ? parseInt(req.body.drone_model_id) : null;
                const sub_model_id = req.body.sub_model_id ? parseInt(req.body.sub_model_id) : null;
                const completeness = req.body.completeness || null;
                const location = req.body.location || null;
                const seller_reputation = req.body.seller_reputation || null;
                const condition = req.body.condition || null;
                const condition_score = req.body.condition_score ? parseInt(req.body.condition_score) : null;
                const notes = req.body.notes || null;

                const imageUrls = [];
                if (req.files && req.files.length > 0) {
                    for (let i = 0; i < req.files.length; i++) {
                        const imageUrl = await uploadToImgBB(req.files[i].path);
                        imageUrls.push(imageUrl);
                    }
                }

                const imagesJson = imageUrls.length > 0 ? JSON.stringify(imageUrls) : null;

                await client.query(
                    'INSERT INTO market_drones (id, drone_model_id, sub_model_id, condition, condition_score, completeness, location, seller_reputation, images, notes) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
                    [
                        marketItemId,
                        drone_model_id,
                        sub_model_id,
                        condition,
                        condition_score,
                        completeness,
                        location,
                        seller_reputation,
                        imagesJson,
                        notes
                    ]
                );
            } else if (newType === 'Accessory') {
                const accessory_id = req.body.accessory_id ? parseInt(req.body.accessory_id) : null;
                const condition = req.body.condition || null;
                const condition_score = req.body.condition_score ? parseInt(req.body.condition_score) : null;
                const notes = req.body.notes || null;

                await client.query(
                    'INSERT INTO market_accessories (id, accessory_id, condition, condition_score, notes) VALUES ($1, $2, $3, $4, $5)',
                    [marketItemId, accessory_id, condition, condition_score, notes]
                );

                if (req.files && req.files.length > 0) {
                    for (let j = 0; j < req.files.length; j++) {
                        const accImageUrl = await uploadToImgBB(req.files[j].path);
                        await client.query(
                            'INSERT INTO item_images (item_type, item_id, image_url) VALUES ($1, $2, $3)',
                            ['MarketAccessory', marketItemId, accImageUrl]
                        );
                    }
                }
            }
        }

        const fair_price = req.body.fair_price;
        const price_score = req.body.price_score;
        const analysis_condition_score = req.body.analysis_condition_score;
        const completeness_score = req.body.completeness_score;
        const profit_prediction = req.body.profit_prediction;
        const buy_recommendation = req.body.buy_recommendation;

        const hasAnalysis = fair_price || price_score || completeness_score || profit_prediction || buy_recommendation;

        const existingAnalysisRes = await client.query(
            'SELECT id FROM market_analysis WHERE market_item_id = $1',
            [marketItemId]
        );

        if (hasAnalysis) {
            if (existingAnalysisRes.rows.length > 0) {
                await client.query(
                    `UPDATE market_analysis
                     SET fair_price = COALESCE($1, fair_price),
                         price_score = COALESCE($2, price_score),
                         condition_score = COALESCE($3, condition_score),
                         completeness_score = COALESCE($4, completeness_score),
                         profit_prediction = COALESCE($5, profit_prediction),
                         buy_recommendation = COALESCE($6, buy_recommendation)
                     WHERE market_item_id = $7`,
                    [
                        fair_price ? parseFloat(fair_price) : null,
                        price_score ? parseInt(price_score) : null,
                        analysis_condition_score ? parseInt(analysis_condition_score) : null,
                        completeness_score ? parseInt(completeness_score) : null,
                        profit_prediction ? parseFloat(profit_prediction) : null,
                        buy_recommendation || null,
                        marketItemId
                    ]
                );
            } else {
                await client.query(
                    `INSERT INTO market_analysis
                     (market_item_id, fair_price, price_score, condition_score, completeness_score, profit_prediction, buy_recommendation)
                     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                    [
                        marketItemId,
                        fair_price ? parseFloat(fair_price) : null,
                        price_score ? parseInt(price_score) : null,
                        analysis_condition_score ? parseInt(analysis_condition_score) : null,
                        completeness_score ? parseInt(completeness_score) : null,
                        profit_prediction ? parseFloat(profit_prediction) : null,
                        buy_recommendation || null
                    ]
                );
            }
        } else if (existingAnalysisRes.rows.length > 0 && req.body.clear_analysis === 'true') {
            await client.query(
                'DELETE FROM market_analysis WHERE market_item_id = $1',
                [marketItemId]
            );
        }

        // D. AUTO-CAPTURE AI FEEDBACK LOOP (When user corrects classification or valuation from Frontend)
        const updatedSnapRes = await client.query(
            `SELECT
                mi.item_type,
                mi.title,
                mi.description,
                mi.price::float AS price,
                md.drone_model_id,
                md.sub_model_id::int AS sub_model_id,
                md.condition AS drone_condition,
                md.condition_score AS drone_condition_score,
                md.notes AS drone_notes,
                mac.accessory_id,
                mac.condition AS acc_condition,
                mac.condition_score AS acc_condition_score,
                mac.notes AS acc_notes,
                ma.fair_price::float AS fair_price,
                ma.buy_recommendation
             FROM market_items mi
             LEFT JOIN market_drones md ON md.id = mi.id
             LEFT JOIN market_accessories mac ON mac.id = mi.id
             LEFT JOIN market_analysis ma ON ma.market_item_id = mi.id
             WHERE mi.id = $1`,
            [marketItemId]
        );
        const newSnap = updatedSnapRes.rows[0] || {};

        const oldCond = oldSnap.item_type === 'Accessory' ? oldSnap.acc_condition : oldSnap.drone_condition;
        const oldCondScore = oldSnap.item_type === 'Accessory' ? oldSnap.acc_condition_score : oldSnap.drone_condition_score;
        const newCond = newSnap.item_type === 'Accessory' ? newSnap.acc_condition : newSnap.drone_condition;
        const newCondScore = newSnap.item_type === 'Accessory' ? newSnap.acc_condition_score : newSnap.drone_condition_score;

        const classificationChanged =
            oldSnap.item_type !== newSnap.item_type ||
            (oldSnap.drone_model_id || null) !== (newSnap.drone_model_id || null) ||
            (oldSnap.sub_model_id || null) !== (newSnap.sub_model_id || null) ||
            (oldSnap.accessory_id || null) !== (newSnap.accessory_id || null) ||
            (oldSnap.fair_price || null) !== (newSnap.fair_price || null) ||
            (oldSnap.buy_recommendation || null) !== (newSnap.buy_recommendation || null) ||
            Boolean(req.body.feedback_reason);

        let feedbackId = null;
        if (classificationChanged && req.body.skip_ai_feedback !== 'true') {
            const feedbackReason = req.body.feedback_reason || req.body.notes || null;
            const fbInsert = await client.query(
                `INSERT INTO ai_classification_feedback (
                    market_item_id, title, description_snippet, listing_price,
                    original_item_type, original_model_id, original_sub_model_id, original_accessory_id,
                    original_condition, original_condition_score, original_fair_price, original_recommendation,
                    corrected_item_type, corrected_model_id, corrected_sub_model_id, corrected_accessory_id,
                    corrected_condition, corrected_condition_score, corrected_fair_price, corrected_recommendation,
                    feedback_reason, is_active
                ) VALUES (
                    $1, $2, $3, $4,
                    $5, $6, $7, $8,
                    $9, $10, $11, $12,
                    $13, $14, $15, $16,
                    $17, $18, $19, $20,
                    $21, true
                ) RETURNING id`,
                [
                    marketItemId,
                    newSnap.title || oldSnap.title || null,
                    (newSnap.description || oldSnap.description || '').substring(0, 500) || null,
                    newSnap.price || oldSnap.price || null,
                    oldSnap.item_type || null,
                    oldSnap.drone_model_id || null,
                    oldSnap.sub_model_id || null,
                    oldSnap.accessory_id || null,
                    oldCond || null,
                    oldCondScore || null,
                    oldSnap.fair_price || null,
                    oldSnap.buy_recommendation || null,
                    newSnap.item_type || null,
                    newSnap.drone_model_id || null,
                    newSnap.sub_model_id || null,
                    newSnap.accessory_id || null,
                    newCond || null,
                    newCondScore || null,
                    newSnap.fair_price || null,
                    newSnap.buy_recommendation || null,
                    feedbackReason
                ]
            );
            feedbackId = fbInsert.rows[0].id;

            // Optional: Also update master catalog default_sell_price if requested
            if (
                (req.body.update_master_price === true || req.body.update_master_price === 'true') &&
                newSnap.fair_price &&
                newSnap.fair_price > 0
            ) {
                if (newSnap.item_type === 'Drone' && newSnap.sub_model_id) {
                    await client.query(
                        `UPDATE drone_sub_models SET default_sell_price = $1 WHERE id = $2`,
                        [newSnap.fair_price, newSnap.sub_model_id]
                    );
                } else if (newSnap.item_type === 'Accessory' && newSnap.accessory_id) {
                    await client.query(
                        `UPDATE accessories SET default_est_sell_price = $1 WHERE id = $2`,
                        [newSnap.fair_price, newSnap.accessory_id]
                    );
                }
            }
        }

        await client.query('COMMIT');

        res.status(200).json({
            message: 'Data Buy Assistant berhasil diperbarui',
            market_item_id: marketItemId,
            type: newType,
            ai_feedback_recorded: Boolean(feedbackId),
            ai_feedback_id: feedbackId
        });

    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Buy Assistant Update Error:', err);
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
};

const deleteBuyAssistant = async function (req, res) {
    const marketItemId = req.params.id;
    const client = await db.pool.connect();

    try {
        await client.query('BEGIN');

        const itemRes = await client.query(
            'SELECT id, item_type FROM market_items WHERE id = $1',
            [marketItemId]
        );

        if (itemRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Buy Assistant item not found' });
        }

        const itemType = itemRes.rows[0].item_type;

        await client.query(
            'DELETE FROM market_analysis WHERE market_item_id = $1',
            [marketItemId]
        );

        if (itemType === 'Drone') {
            await client.query(
                'DELETE FROM market_drones WHERE id = $1',
                [marketItemId]
            );
        } else if (itemType === 'Accessory') {
            await client.query(
                'DELETE FROM market_accessories WHERE id = $1',
                [marketItemId]
            );
            await client.query(
                `DELETE FROM item_images
                 WHERE item_type = 'MarketAccessory' AND item_id = $1`,
                [marketItemId]
            );
        } else {
            await client.query('DELETE FROM market_drones WHERE id = $1', [marketItemId]);
            await client.query('DELETE FROM market_accessories WHERE id = $1', [marketItemId]);
            await client.query(
                `DELETE FROM item_images
                 WHERE item_type = 'MarketAccessory' AND item_id = $1`,
                [marketItemId]
            );
        }

        await client.query(
            'DELETE FROM market_items WHERE id = $1',
            [marketItemId]
        );

        await client.query('COMMIT');

        res.status(200).json({
            message: 'Data Buy Assistant berhasil dihapus',
            market_item_id: marketItemId
        });

    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Buy Assistant Delete Error:', err);
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
};

/**
 * POST /api/v1/buy-assistant/block-user
 * Memblokir seller/user dan memindahkan listingnya ke 'Skipped'
 */
const blockUser = async function (req, res) {
    const {
        market_item_id,
        user_id,
        user_name,
        platform = 'facebook',
        profile_url,
        reason
    } = req.body;

    if (!user_id) {
        return res.status(400).json({ error: 'user_id wajib diisi untuk memblokir user' });
    }

    const normalizedPlatform = (platform || 'facebook').toLowerCase();
    const client = await db.pool.connect();

    try {
        await client.query('BEGIN');

        // 1. Upsert into blocked_users
        const blockResult = await client.query(
            `INSERT INTO blocked_users (user_id, user_name, platform, profile_url, reason, is_active, updated_at)
             VALUES ($1, $2, $3, $4, $5, true, NOW())
             ON CONFLICT (platform, user_id)
             DO UPDATE SET
                 user_name = COALESCE(EXCLUDED.user_name, blocked_users.user_name),
                 profile_url = COALESCE(EXCLUDED.profile_url, blocked_users.profile_url),
                 reason = COALESCE(EXCLUDED.reason, blocked_users.reason),
                 is_active = true,
                 updated_at = NOW()
             RETURNING *`,
            [
                String(user_id).trim(),
                user_name ? String(user_name).trim() : null,
                normalizedPlatform,
                profile_url ? String(profile_url).trim() : null,
                reason ? String(reason).trim() : null
            ]
        );

        const blockedUser = blockResult.rows[0];

        // 2. Jika market_item_id disertakan, pastikan author_id terisi jika sebelumnya null, dan set status ke 'Skipped'
        if (market_item_id) {
            await client.query(
                `UPDATE market_items
                 SET status = 'Skipped',
                     author_id = COALESCE(author_id, $1),
                     updated_at = NOW()
                 WHERE id = $2`,
                [String(user_id).trim(), market_item_id]
            );
        }

        // 3. Update semua listing lain dari author_id ini menjadi 'Skipped'
        await client.query(
            `UPDATE market_items
             SET status = 'Skipped',
                 updated_at = NOW()
             WHERE author_id = $1 AND status != 'Skipped'`,
            [String(user_id).trim()]
        );

        // 4. Update listing yang terhubung lewat facebook_posts jika ada
        await client.query(
            `UPDATE market_items mi
             SET status = 'Skipped',
                 author_id = COALESCE(mi.author_id, $1),
                 updated_at = NOW()
             FROM facebook_posts fp
             WHERE mi.link = fp.post_url
               AND fp.author_id = $1
               AND mi.status != 'Skipped'`,
            [String(user_id).trim()]
        );

        await client.query('COMMIT');

        res.status(200).json({
            message: `User ${blockedUser.user_name || blockedUser.user_id} berhasil diblokir`,
            data: blockedUser
        });

    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Block User Error:', err);
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
};

/**
 * GET /api/v1/buy-assistant/blocked-users
 * Mengambil daftar user yang sedang diblokir
 */
const getBlockedUsers = async function (req, res) {
    try {
        const result = await db.query(
            `SELECT id, user_id, user_name, platform, profile_url, reason, is_active, created_at, updated_at
             FROM blocked_users
             WHERE is_active = true
             ORDER BY updated_at DESC`
        );
        res.status(200).json(result.rows);
    } catch (err) {
        console.error('Get Blocked Users Error:', err);
        res.status(500).json({ error: err.message });
    }
};

/**
 * POST /api/v1/buy-assistant/unblock-user/:id or DELETE /api/v1/buy-assistant/blocked-users/:id
 * Membuka blokir user
 */
const unblockUser = async function (req, res) {
    const id = req.params.id;
    try {
        const result = await db.query(
            `UPDATE blocked_users
             SET is_active = false, updated_at = NOW()
             WHERE id = $1 OR user_id = $1
             RETURNING *`,
            [id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Data blocked user tidak ditemukan' });
        }

        res.status(200).json({
            message: 'User berhasil di-unblock',
            data: result.rows[0]
        });
    } catch (err) {
        console.error('Unblock User Error:', err);
        res.status(500).json({ error: err.message });
    }
};

/**
 * POST /api/v1/buy-assistant/:id/feedback
 * Menyimpan koreksi/feedback evaluasi AI dari Frontend sekaligus memperbarui item & opsional harga katalog master
 */
const submitAIFeedback = async function (req, res) {
    const marketItemId = parseInt(req.params.id);
    if (!marketItemId || isNaN(marketItemId)) {
        return res.status(400).json({ error: 'ID market item tidak valid' });
    }

    const {
        type,
        drone_model_id,
        sub_model_id,
        accessory_id,
        condition,
        condition_score,
        fair_price,
        buy_recommendation,
        status,
        feedback_reason,
        update_master_price = false,
        update_sub_model_rule = null
    } = req.body || {};

    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');

        // 1. Ambil state sebelum dikoreksi
        const oldRes = await client.query(
            `SELECT
                mi.id,
                mi.item_type,
                mi.title,
                mi.description,
                mi.price::float AS price,
                mi.status,
                md.drone_model_id,
                md.sub_model_id::int AS sub_model_id,
                md.condition AS drone_condition,
                md.condition_score AS drone_condition_score,
                mac.accessory_id,
                mac.condition AS acc_condition,
                mac.condition_score AS acc_condition_score,
                ma.fair_price::float AS fair_price,
                ma.buy_recommendation
             FROM market_items mi
             LEFT JOIN market_drones md ON md.id = mi.id
             LEFT JOIN market_accessories mac ON mac.id = mi.id
             LEFT JOIN market_analysis ma ON ma.market_item_id = mi.id
             WHERE mi.id = $1`,
            [marketItemId]
        );

        if (oldRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Market item tidak ditemukan' });
        }

        const oldSnap = oldRes.rows[0];
        const newType = type || oldSnap.item_type || 'Drone';
        const newModelId = drone_model_id !== undefined ? (drone_model_id ? parseInt(drone_model_id) : null) : oldSnap.drone_model_id;
        const newSubModelId = sub_model_id !== undefined ? (sub_model_id ? parseInt(sub_model_id) : null) : oldSnap.sub_model_id;
        const newAccId = accessory_id !== undefined ? (accessory_id ? parseInt(accessory_id) : null) : oldSnap.accessory_id;
        const oldCond = oldSnap.item_type === 'Accessory' ? oldSnap.acc_condition : oldSnap.drone_condition;
        const oldCondScore = oldSnap.item_type === 'Accessory' ? oldSnap.acc_condition_score : oldSnap.drone_condition_score;
        const newCond = condition !== undefined ? condition : oldCond;
        const newCondScore = condition_score !== undefined ? (condition_score ? parseInt(condition_score) : null) : oldCondScore;
        const newFairPrice = fair_price !== undefined && fair_price !== null && fair_price !== '' ? parseFloat(fair_price) : oldSnap.fair_price;
        const itemPrice = oldSnap.price || 0;
        const newProfit = newFairPrice && itemPrice > 0 ? Math.round(newFairPrice - itemPrice) : 0;
        const newRec = buy_recommendation || oldSnap.buy_recommendation || (newProfit >= 500000 ? 'BUY' : 'CONSIDER');
        const newStatus = status || (newRec === 'BUY' ? 'Watchlist' : (newRec === 'PASS' || newRec === 'SKIP' ? 'Skipped' : oldSnap.status));

        // 2. Update market_items
        await client.query(
            `UPDATE market_items SET item_type = $1, status = $2, updated_at = NOW() WHERE id = $3`,
            [newType, newStatus, marketItemId]
        );

        // 3. Update detail table
        if (newType === 'Drone') {
            await client.query(
                `UPDATE market_drones
                 SET drone_model_id = $1,
                     sub_model_id = $2,
                     condition = COALESCE($3, condition),
                     condition_score = COALESCE($4, condition_score),
                     notes = CASE WHEN $5::text IS NOT NULL THEN $5 ELSE notes END
                 WHERE id = $6`,
                [newModelId, newSubModelId, newCond, newCondScore, feedback_reason || null, marketItemId]
            );
        } else if (newType === 'Accessory') {
            await client.query(
                `UPDATE market_accessories
                 SET accessory_id = $1,
                     condition = COALESCE($2, condition),
                     condition_score = COALESCE($3, condition_score),
                     notes = CASE WHEN $4::text IS NOT NULL THEN $4 ELSE notes END
                 WHERE id = $5`,
                [newAccId, newCond, newCondScore, feedback_reason || null, marketItemId]
            );
        }

        // 4. Update market_analysis
        const existingAnalysis = await client.query(`SELECT id FROM market_analysis WHERE market_item_id = $1`, [marketItemId]);
        if (existingAnalysis.rows.length > 0) {
            await client.query(
                `UPDATE market_analysis
                 SET fair_price = COALESCE($1, fair_price),
                     condition_score = COALESCE($2, condition_score),
                     profit_prediction = $3,
                     buy_recommendation = $4
                 WHERE market_item_id = $5`,
                [newFairPrice, newCondScore, newProfit, newRec, marketItemId]
            );
        } else {
            await client.query(
                `INSERT INTO market_analysis (market_item_id, fair_price, price_score, condition_score, completeness_score, profit_prediction, buy_recommendation)
                 VALUES ($1, $2, 6, $3, 5, $4, $5)`,
                [marketItemId, newFairPrice || 0, newCondScore || 4, newProfit, newRec]
            );
        }

        // 5. Insert into ai_classification_feedback
        const fbRes = await client.query(
            `INSERT INTO ai_classification_feedback (
                market_item_id, title, description_snippet, listing_price,
                original_item_type, original_model_id, original_sub_model_id, original_accessory_id,
                original_condition, original_condition_score, original_fair_price, original_recommendation,
                corrected_item_type, corrected_model_id, corrected_sub_model_id, corrected_accessory_id,
                corrected_condition, corrected_condition_score, corrected_fair_price, corrected_recommendation,
                feedback_reason, is_active
            ) VALUES (
                $1, $2, $3, $4,
                $5, $6, $7, $8,
                $9, $10, $11, $12,
                $13, $14, $15, $16,
                $17, $18, $19, $20,
                $21, true
            ) RETURNING *`,
            [
                marketItemId,
                oldSnap.title || null,
                (oldSnap.description || '').substring(0, 500) || null,
                oldSnap.price || null,
                oldSnap.item_type || null,
                oldSnap.drone_model_id || null,
                oldSnap.sub_model_id || null,
                oldSnap.accessory_id || null,
                oldCond || null,
                oldCondScore || null,
                oldSnap.fair_price || null,
                oldSnap.buy_recommendation || null,
                newType,
                newModelId,
                newSubModelId,
                newAccId,
                newCond,
                newCondScore,
                newFairPrice,
                newRec,
                feedback_reason || null
            ]
        );

        // 6. Optional: Update master catalog default_sell_price or sub-model rule description
        if ((update_master_price === true || update_master_price === 'true') && newFairPrice && newFairPrice > 0) {
            if (newType === 'Drone' && newSubModelId) {
                await client.query(
                    `UPDATE drone_sub_models SET default_sell_price = $1 WHERE id = $2`,
                    [newFairPrice, newSubModelId]
                );
            } else if (newType === 'Accessory' && newAccId) {
                await client.query(
                    `UPDATE accessories SET default_est_sell_price = $1 WHERE id = $2`,
                    [newFairPrice, newAccId]
                );
            }
        }

        if (update_sub_model_rule && newSubModelId) {
            await client.query(
                `UPDATE drone_sub_models
                 SET description = CASE
                     WHEN description IS NULL OR LENGTH(TRIM(description)) = 0 THEN $1
                     ELSE description || ' | ' || $1
                 END
                 WHERE id = $2`,
                [String(update_sub_model_rule).trim(), newSubModelId]
            );
        }

        await client.query('COMMIT');

        res.status(201).json({
            message: 'Koreksi & Feedback AI berhasil disimpan untuk pembelajaran evaluasi berikutnya',
            feedback: fbRes.rows[0]
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Submit AI Feedback Error:', err);
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
};

/**
 * GET /api/v1/buy-assistant/ai-feedbacks
 * Mengambil riwayat koreksi/feedback evaluasi AI
 */
const getAIFeedbacks = async function (req, res) {
    try {
        const limit = Math.min(parseInt(req.query.limit) || 50, 200);
        const result = await db.query(
            `SELECT
                f.*,
                dm_orig.model_name AS original_model_name,
                dsm_orig.name AS original_sub_model_name,
                dm_corr.model_name AS corrected_model_name,
                dsm_corr.name AS corrected_sub_model_name,
                acc_corr.name AS corrected_accessory_name
             FROM ai_classification_feedback f
             LEFT JOIN drone_models dm_orig ON dm_orig.id = f.original_model_id
             LEFT JOIN drone_sub_models dsm_orig ON dsm_orig.id = f.original_sub_model_id
             LEFT JOIN drone_models dm_corr ON dm_corr.id = f.corrected_model_id
             LEFT JOIN drone_sub_models dsm_corr ON dsm_corr.id = f.corrected_sub_model_id
             LEFT JOIN accessories acc_corr ON acc_corr.id = f.corrected_accessory_id
             WHERE f.is_active = true
             ORDER BY f.created_at DESC
             LIMIT $1`,
            [limit]
        );
        res.status(200).json(result.rows);
    } catch (err) {
        console.error('Get AI Feedbacks Error:', err);
        res.status(500).json({ error: err.message });
    }
};

/**
 * DELETE /api/v1/buy-assistant/ai-feedbacks/:feedbackId
 * Menonaktifkan rule/feedback koreksi AI
 */
const deleteAIFeedback = async function (req, res) {
    const feedbackId = parseInt(req.params.feedbackId);
    try {
        const result = await db.query(
            `UPDATE ai_classification_feedback
             SET is_active = false, updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [feedbackId]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Data feedback AI tidak ditemukan' });
        }
        res.status(200).json({
            message: 'Feedback AI berhasil dihapus/dinonaktifkan',
            data: result.rows[0]
        });
    } catch (err) {
        console.error('Delete AI Feedback Error:', err);
        res.status(500).json({ error: err.message });
    }
};

/**
 * GET /api/v1/buy-assistant/context
 * Ringkasan kas likuid, escrow, antrean cek detail, blacklist & AI rules
 */
const getHunterContext = async function (req, res) {
    try {
        // Normalize legacy non-Marketplace rows so FB Group / manual entries never inflate Antre Cek Detail
        await db.query(`
            UPDATE market_items
            SET detail_status = 'completed'
            WHERE detail_status = 'pending'
              AND source_platform IS DISTINCT FROM 'Facebook Marketplace'
        `);

        const [walletRes, pendingDetailRes, blockedRes, fbRes] = await Promise.all([
            db.query(`
                SELECT
                    COALESCE(SUM(CASE
                        WHEN type IN ('SALE', 'CAPITAL_INJECTION', 'LOAN_TAKEN', 'REFUND', 'PURCHASE_RETURN') AND status = 'SUCCESS' THEN ABS(total_amount)
                        WHEN type IN ('PURCHASE', 'LOAN_REPAYMENT', 'REPAIR', 'PRIVE', 'SALE_REFUND') AND status IN ('SUCCESS', 'PROCESS') THEN -ABS(total_amount)
                        ELSE 0
                    END), 0)::float AS cash_available,
                    COALESCE(SUM(CASE
                        WHEN type IN ('SALE', 'REFUND') AND status = 'PROCESS' THEN ABS(total_amount)
                        ELSE 0
                    END), 0)::float AS pending_cash
                FROM transactions
            `),
            db.query(`
                SELECT COUNT(id)::int AS cnt
                FROM market_items
                WHERE detail_status = 'pending'
                  AND source_platform = 'Facebook Marketplace'
                  AND status IN ('Active', 'Watchlist')
            `),
            db.query(`SELECT COUNT(id)::int AS cnt FROM blocked_users WHERE is_active = true`),
            db.query(`SELECT COUNT(id)::int AS cnt FROM ai_classification_feedback WHERE is_active = true`)
        ]);

        const wallet = walletRes.rows[0] || { cash_available: 0, pending_cash: 0 };
        res.status(200).json({
            cash_available: wallet.cash_available || 0,
            pending_cash: wallet.pending_cash || 0,
            pending_detail_count: (pendingDetailRes.rows[0] || {}).cnt || 0,
            blocked_users_count: (blockedRes.rows[0] || {}).cnt || 0,
            ai_feedbacks_count: (fbRes.rows[0] || {}).cnt || 0
        });
    } catch (err) {
        console.error('Get Hunter Context Error:', err);
        res.status(500).json({ error: err.message });
    }
};

/**
 * POST /api/v1/buy-assistant/:id/execute-purchase
 * 1-Click Konversi Prospek Buy Assistant -> Stok Gudang (drones / accessory_items) + Transaksi PURCHASE
 */
const executePurchaseFromProspect = async function (req, res) {
    const marketItemId = parseInt(req.params.id);
    if (!marketItemId || isNaN(marketItemId)) {
        return res.status(400).json({ error: 'ID prospek tidak valid' });
    }

    const {
        deal_price,
        est_sell_price,
        stock_status = 'Ready',
        transaction_status = 'SUCCESS',
        serial_number,
        platform,
        condition,
        condition_score,
        notes,
        type: overrideType,
        drone_model_id: overrideModelId,
        sub_model_id: overrideSubModelId,
        accessory_id: overrideAccessoryId,
        force = false
    } = req.body || {};

    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');
        await comboStock.lockInventory(client);

        const prospectRes = await client.query(
            `SELECT
                mi.id,
                mi.item_type,
                mi.source_platform,
                mi.link,
                mi.price::float AS price,
                mi.status,
                mi.title,
                md.drone_model_id,
                dm.model_name,
                dm.default_est_sell_price AS model_default_sell,
                md.sub_model_id::int AS sub_model_id,
                dsm.name AS sub_model_name,
                dsm.default_sell_price AS sub_default_sell,
                md.condition AS drone_condition,
                md.condition_score AS drone_condition_score,
                md.completeness,
                md.images AS drone_images,
                md.notes AS drone_notes,
                mac.accessory_id,
                acc.name AS accessory_name,
                acc.default_est_sell_price AS acc_default_sell,
                mac.condition AS acc_condition,
                mac.condition_score AS acc_condition_score,
                mac.notes AS acc_notes,
                ma.fair_price::float AS fair_price
             FROM market_items mi
             LEFT JOIN market_drones md ON md.id = mi.id
             LEFT JOIN drone_models dm ON dm.id = md.drone_model_id
             LEFT JOIN drone_sub_models dsm ON dsm.id = md.sub_model_id
             LEFT JOIN market_accessories mac ON mac.id = mi.id
             LEFT JOIN accessories acc ON acc.id = mac.accessory_id
             LEFT JOIN market_analysis ma ON ma.market_item_id = mi.id
             WHERE mi.id = $1
             FOR UPDATE OF mi`,
            [marketItemId]
        );

        if (prospectRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Prospek Buy Assistant tidak ditemukan' });
        }

        const p = prospectRes.rows[0];
        if (p.status === 'Bought' && !force) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Prospek ini sudah pernah dieksekusi menjadi stok (status Bought).' });
        }

        const itemType = overrideType || p.item_type || 'Drone';
        const finalDealPrice = deal_price !== undefined && deal_price !== null && deal_price !== ''
            ? parseFloat(deal_price)
            : (parseFloat(p.price) || 0);

        if (!finalDealPrice || finalDealPrice <= 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Harga deal kulakan harus lebih besar dari Rp 0.' });
        }

        const fallbackSell = parseFloat(p.fair_price)
            || parseFloat(p.sub_default_sell)
            || parseFloat(p.model_default_sell)
            || parseFloat(p.acc_default_sell)
            || Math.round((finalDealPrice * 1.15) / 50000) * 50000;

        const finalSellPrice = est_sell_price !== undefined && est_sell_price !== null && est_sell_price !== ''
            ? parseFloat(est_sell_price)
            : fallbackSell;

        const finalStockStatus = stock_status === 'Repair' ? 'Repair' : 'Ready';
        const finalTrxStatus = transaction_status === 'PROCESS' ? 'PROCESS' : 'SUCCESS';
        const finalSerial = (serial_number && String(serial_number).trim().length > 0)
            ? String(serial_number).trim()
            : `BA-${marketItemId}`;
        const finalPlatform = platform || p.source_platform || 'Direct';

        const rawCond = condition || (itemType === 'Accessory' ? p.acc_condition : p.drone_condition) || 'Bekas';
        const normalizedCond = /^(new|baru)$/i.test(String(rawCond).trim()) ? 'Baru' : 'Bekas';
        const finalCondScore = condition_score !== undefined && condition_score !== null
            ? parseInt(condition_score)
            : ((itemType === 'Accessory' ? p.acc_condition_score : p.drone_condition_score) || 4);

        const userNotes = notes !== undefined && notes !== null && String(notes).trim().length > 0
            ? String(notes).trim()
            : [
                p.completeness ? `Kelengkapan: ${p.completeness}` : null,
                p.link ? `Sumber: ${p.link}` : null
              ].filter(Boolean).join(' | ');

        let stockItemId = null;
        let displayItemName = p.title || `Item #${marketItemId}`;

        if (itemType === 'Drone') {
            let subModelId = overrideSubModelId !== undefined
                ? (overrideSubModelId ? parseInt(overrideSubModelId) : null)
                : p.sub_model_id;
            let modelId = overrideModelId !== undefined
                ? (overrideModelId ? parseInt(overrideModelId) : null)
                : p.drone_model_id;

            if (!modelId && subModelId) {
                const smLookup = await client.query(`SELECT model_id, name FROM drone_sub_models WHERE id = $1`, [subModelId]);
                if (smLookup.rows.length > 0) {
                    modelId = smLookup.rows[0].model_id;
                    displayItemName = smLookup.rows[0].name;
                }
            } else {
                displayItemName = p.sub_model_name || p.model_name || displayItemName;
            }

            if (!modelId) {
                await client.query('ROLLBACK');
                return res.status(400).json({
                    error: 'Model Drone belum terpetakan pada listing ini. Silakan pilih Paket Sub-Model Drone terlebih dahulu.'
                });
            }

            const droneInsert = await client.query(
                `INSERT INTO drones
                 (model_id, sub_model_id, serial_number, purchase_price, est_sell_price, status, condition, condition_score, notes, purchase_date)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CURRENT_DATE)
                 RETURNING id`,
                [
                    modelId,
                    subModelId || null,
                    finalSerial,
                    finalDealPrice,
                    finalSellPrice,
                    finalStockStatus,
                    normalizedCond,
                    finalCondScore,
                    userNotes || null
                ]
            );
            stockItemId = droneInsert.rows[0].id;

            // Copy listing images to item_images for Drone
            let imgList = [];
            if (Array.isArray(p.drone_images)) {
                imgList = p.drone_images;
            } else if (typeof p.drone_images === 'string') {
                try {
                    const parsed = JSON.parse(p.drone_images);
                    if (Array.isArray(parsed)) imgList = parsed;
                } catch (_) {}
            }
            for (const img of imgList.slice(0, 8)) {
                const url = typeof img === 'string' ? img : (img && img.url ? img.url : null);
                if (url && String(url).trim().startsWith('http')) {
                    await client.query(
                        `INSERT INTO item_images (item_type, item_id, image_url) VALUES ('Drone', $1, $2)`,
                        [stockItemId, String(url).trim()]
                    );
                }
            }
        } else if (itemType === 'Accessory') {
            const accId = overrideAccessoryId !== undefined
                ? (overrideAccessoryId ? parseInt(overrideAccessoryId) : null)
                : p.accessory_id;

            if (!accId) {
                await client.query('ROLLBACK');
                return res.status(400).json({
                    error: 'Katalog Aksesoris belum terpetakan pada listing ini. Silakan pilih Katalog Aksesoris terlebih dahulu.'
                });
            }

            const accLookup = await client.query(`SELECT name FROM accessories WHERE id = $1`, [accId]);
            if (accLookup.rows.length > 0) {
                displayItemName = accLookup.rows[0].name;
            }

            const accInsert = await client.query(
                `INSERT INTO accessory_items
                 (accessory_id, drone_id, serial_number, purchase_price, est_sell_price, status, condition, condition_score, notes, purchase_date)
                 VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, $8, CURRENT_DATE)
                 RETURNING id`,
                [
                    accId,
                    finalSerial,
                    finalDealPrice,
                    finalSellPrice,
                    finalStockStatus,
                    normalizedCond,
                    finalCondScore,
                    userNotes || null
                ]
            );
            stockItemId = accInsert.rows[0].id;

            // Copy MarketAccessory images if any
            await client.query(
                `INSERT INTO item_images (item_type, item_id, image_url)
                 SELECT 'Accessory', $1, image_url
                 FROM item_images
                 WHERE item_type = 'MarketAccessory' AND item_id = $2`,
                [stockItemId, marketItemId]
            );
        } else {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Tipe item tidak valid.' });
        }

        // Insert PURCHASE transaction + transaction_items
        const trxNotes = `Kulakan Buy Assistant #${marketItemId}: ${displayItemName} (${finalSerial})`;
        const trxRes = await client.query(
            `INSERT INTO transactions (type, date, total_amount, total_cogs, notes, platform, status)
             VALUES ('PURCHASE', CURRENT_DATE, $1, 0, $2, $3, $4)
             RETURNING id`,
            [finalDealPrice, trxNotes, finalPlatform, finalTrxStatus]
        );
        const transactionId = trxRes.rows[0].id;

        await client.query(
            `INSERT INTO transaction_items (transaction_id, item_type, item_id, price, quantity)
             VALUES ($1, $2, $3, $4, 1)`,
            [transactionId, itemType, stockItemId, finalDealPrice]
        );

        await comboStock.recordPurchase(client, transactionId);

        // Mark prospect as Bought & update final agreed price
        await client.query(
            `UPDATE market_items
             SET status = 'Bought',
                 price = $1,
                 updated_at = NOW()
             WHERE id = $2`,
            [finalDealPrice, marketItemId]
        );

        await client.query('COMMIT');

        res.status(201).json({
            message: `Berhasil diakuisisi! ${displayItemName} masuk ke Gudang (${finalStockStatus}) & tercatat di Ledger (${finalTrxStatus}).`,
            market_item_id: marketItemId,
            stock_item_id: stockItemId,
            item_type: itemType,
            transaction_id: transactionId,
            deal_price: finalDealPrice,
            est_sell_price: finalSellPrice,
            stock_status: finalStockStatus,
            transaction_status: finalTrxStatus
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Execute Purchase From Prospect Error:', err);
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
};

function _dedupNormalizeText(title, description) {
    const tStr = String(title || '').trim();
    let dStr = String(description || '').trim();
    if (dStr) {
        dStr = dStr.split(/\n\s*(?:Semua\s+tanggapan:|All\s+reactions:|Lihat\s+(?:komentar|\d+\s+balasan)|Komentari(?:\s+sebagai)?\b|Tulis\s+komentar\b)/i)[0];
    }
    let combined = `${tStr} ${dStr}`.trim();
    if (!combined) return '';
    combined = combined.replace(/https?:\/\/\S+/gi, ' ');
    combined = combined.replace(/\b(?:baru\s+terdaftar|newly\s+listed|lihat\s+selengkapnya|see\s+more|di\s*tawarkan\s+oleh|stok\s+ada|in\s+stock|bagikan\s+postingan|membagikan\s+postingan|sangat\s+responsif|ikuti|follow)\b/gi, ' ');
    combined = combined.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    return combined;
}

function _dedupExtractCcSig(text) {
    if (!text) return '';
    const lower = String(text).toLowerCase().replace(/https?:\/\/\S+/gi, ' ');
    const multiMatch = lower.match(/\bcc\s*[:=\-]?\s*(\d{1,3})\s*[\-/,&\s]+\s*(\d{1,3})(?:\s*[\-/,&\s]+\s*(\d{1,3}))?(?:\s*[\-/,&\s]+\s*(\d{1,3}))?\b/i);
    if (multiMatch) {
        const nums = multiMatch.slice(1).filter(Boolean).map(Number).filter(n => n <= 500);
        if (nums.length >= 2) {
            return nums.sort((a, b) => a - b).join('-');
        }
    }
    const singleRegex = /\b(?:cc|cycle\s*count|cycles?)\s*(?:bat(?:erai|re|rai|t)?)?\s*[:=\-]?\s*(\d{1,3})\b/gi;
    const singles = [];
    let m;
    while ((m = singleRegex.exec(lower)) !== null) {
        const val = Number(m[1]);
        if (!Number.isNaN(val) && val <= 500) singles.push(val);
    }
    return singles.length > 0 ? singles.sort((a, b) => a - b).join('-') : '';
}

function _dedupComputeSim(normA, normB) {
    if (!normA || !normB) return 0;
    if (normA === normB) return 1;

    const lenRatio = Math.min(normA.length, normB.length) / Math.max(normA.length, normB.length);
    const setA = new Set(normA.split(' ').filter(Boolean));
    const setB = new Set(normB.split(' ').filter(Boolean));
    if (setA.size === 0 || setB.size === 0) return 0;

    let inter = 0;
    for (const w of setA) {
        if (setB.has(w)) inter++;
    }
    const union = setA.size + setB.size - inter;
    const jaccard = union > 0 ? inter / union : 0;

    if (lenRatio >= 0.55) {
        const containment = inter / Math.min(setA.size, setB.size);
        return Math.max(jaccard, jaccard * 0.55 + containment * 0.45);
    }
    return jaccard;
}

function _dedupNormalizeSeller(row) {
    const genericIds = new Set(['', 'none', 'null', 'unknown', 'user', 'profile', 'profile_php', 'facebook_user', 'pengguna_facebook', 'fb_user', 'marketplace_user']);
    const genericNames = new Set(['', 'none', 'null', 'unknown', 'facebook user', 'pengguna facebook', 'detail penjual', 'seller details', 'informasi penjual', 'anonymous']);

    let aid = row.author_id ? String(row.author_id).trim().toLowerCase() : '';
    if (aid.startsWith('fb_')) {
        const slug = aid.slice(3).replace(/[^a-z0-9]+/g, ' ').trim();
        if (slug.length < 5 || genericNames.has(slug)) aid = '';
    } else if (genericIds.has(aid) || aid.length < 3) {
        aid = '';
    }

    let sname = row.author_name || row.seller_reputation || '';
    sname = String(sname).toLowerCase().replace(/\([^)]*bergabung[^)]*\)/gi, ' ').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (sname.length < 5 || genericNames.has(sname)) sname = '';

    return { aid: aid || null, sname: sname || null };
}

function _dedupPricesCompatible(p1, p2, strictClose) {
    const v1 = parseFloat(p1) || 0;
    const v2 = parseFloat(p2) || 0;
    if (v1 < 100000 || v2 < 100000) return true;
    const diff = Math.abs(v1 - v2);
    if (strictClose) return diff <= 100000;
    return diff <= Math.max(200000, Math.min(v1, v2) * 0.08);
}

function _dedupScoreMaster(row) {
    const statusMap = { Bought: 5, Sold: 4, Watchlist: 4, Active: 2, Skipped: 0, Expired: 0 };
    const statusRank = statusMap[row.status] ?? 1;
    const detailDone = (row.detail_status || 'completed') === 'completed' ? 1 : 0;
    const hasPrice = (parseFloat(row.price) || 0) >= 100000 ? 1 : 0;
    const hasVariant = (row.sub_model_id || row.accessory_id || row.drone_model_id) ? 1 : 0;
    const imgCount = Array.isArray(row.image_urls) ? Math.min(row.image_urls.length, 5) : 0;
    const descScore = Math.min(String(row.description || '').length, 800) / 80;
    const isMpDone = String(row.source_platform || '').toLowerCase().includes('marketplace') && detailDone ? 1 : 0;
    return statusRank * 100000 + detailDone * 10000 + hasPrice * 1000 + hasVariant * 100 + imgCount * 10 + Math.floor(descScore) + isMpDone * 0.5;
}

function _isDuplicatePair(a, b) {
    if (!a || !b || a.id === b.id) return null;
    if (a.status === 'Bought' && b.status === 'Bought') return null;

    if (a.created_at && b.created_at) {
        const diffDays = Math.abs(new Date(a.created_at) - new Date(b.created_at)) / (1000 * 60 * 60 * 24);
        if (diffDays > 21) return null;
    }

    if (a._ccSig && b._ccSig && a._ccSig !== b._ccSig) {
        return null;
    }

    if (a._normFull.length >= 50 && b._normFull.length >= 50 && _dedupPricesCompatible(a.price, b.price, false)) {
        const sim = _dedupComputeSim(a._normFull, b._normFull);
        if (sim >= 0.85) {
            return `konten mirip ${(sim * 100).toFixed(0)}%`;
        }
    }

    const sameSeller = Boolean(
        (a._seller.aid && b._seller.aid && a._seller.aid === b._seller.aid) ||
        (a._seller.sname && b._seller.sname && a._seller.sname === b._seller.sname)
    );
    if (sameSeller && _dedupPricesCompatible(a.price, b.price, true)) {
        if (a.type === b.type) {
            if (a.type === 'Drone' && a.sub_model_id && b.sub_model_id && Number(a.sub_model_id) === Number(b.sub_model_id)) {
                return 'seller & sub-model sama';
            }
            if (a.type === 'Drone' && !a.sub_model_id && !b.sub_model_id && a.drone_model_id && b.drone_model_id && Number(a.drone_model_id) === Number(b.drone_model_id)) {
                return 'seller & model sama';
            }
            if (a.type === 'Accessory' && a.accessory_id && b.accessory_id && Number(a.accessory_id) === Number(b.accessory_id)) {
                return 'seller & aksesoris sama';
            }
        }
        if (a._normTitle.length >= 8 && b._normTitle.length >= 8) {
            const titleSim = _dedupComputeSim(a._normTitle, b._normTitle);
            if (titleSim >= 0.78) {
                return `seller & judul mirip ${(titleSim * 100).toFixed(0)}%`;
            }
        }
    }

    return null;
}

/**
 * POST /api/v1/buy-assistant/deduplicate
 * Menggabungkan listing ganda lintas FB Group & Marketplace menjadi 1 Master terbaik + soft-skip kloningan.
 */
const deduplicateListings = async function (req, res) {
    const client = await db.pool.connect();
    try {
        const query = `
            SELECT * FROM (${BUY_ASSISTANT_BASE_QUERY}) AS combined
            WHERE status IN ('Active', 'Watchlist', 'Bought')
            ORDER BY created_at DESC
            LIMIT 600
        `;
        const result = await client.query(query);
        const rawRows = result.rows.map(formatBuyAssistantRow);

        if (rawRows.length < 2) {
            return res.status(200).json({
                message: 'Tidak ada duplikat ditemukan.',
                merged_groups: 0,
                skipped_duplicates: 0
            });
        }

        const prepared = rawRows.map(r => ({
            ...r,
            _normFull: _dedupNormalizeText(r.title, r.description),
            _normTitle: _dedupNormalizeText(r.title, ''),
            _ccSig: _dedupExtractCcSig(`${r.title || ''}\n${r.description || ''}`),
            _seller: _dedupNormalizeSeller(r),
            _masterScore: _dedupScoreMaster(r)
        }));

        // Sort best-quality Masters first so every cluster anchor is the highest-quality card
        prepared.sort((a, b) => b._masterScore - a._masterScore || b.id - a.id);

        const assignedLoserIds = new Set();
        const mergePlans = []; // { winner, losers: [{ item, reason }] }

        for (let i = 0; i < prepared.length; i++) {
            const master = prepared[i];
            if (assignedLoserIds.has(master.id)) continue;

            const losers = [];
            for (let j = i + 1; j < prepared.length; j++) {
                const cand = prepared[j];
                if (assignedLoserIds.has(cand.id) || cand.status === 'Bought') continue;
                const reason = _isDuplicatePair(master, cand);
                if (reason) {
                    assignedLoserIds.add(cand.id);
                    losers.push({ item: cand, reason });
                }
            }
            if (losers.length > 0) {
                mergePlans.push({ winner: master, losers });
            }
        }

        if (mergePlans.length === 0) {
            return res.status(200).json({
                message: 'Semua listing sudah bersih, tidak ditemukan listing ganda.',
                merged_groups: 0,
                skipped_duplicates: 0
            });
        }

        await client.query('BEGIN');

        let totalSkipped = 0;
        for (const plan of mergePlans) {
            const winner = plan.winner;
            const loserIds = plan.losers.map(l => l.item.id);

            // Backfill author_id / description onto winner from clones if winner lacks them
            const donorAuthor = plan.losers.map(l => l.item.author_id).find(Boolean) || null;
            const donorDesc = plan.losers
                .map(l => l.item.description)
                .filter(d => d && String(d).trim().length >= 20)
                .sort((x, y) => String(y).length - String(x).length)[0] || null;

            await client.query(
                `UPDATE market_items
                 SET author_id = COALESCE(author_id, $1),
                     description = CASE
                         WHEN description IS NULL OR LENGTH(TRIM(description)) < 15 THEN COALESCE($2, description)
                         ELSE description
                     END,
                     updated_at = NOW()
                 WHERE id = $3`,
                [donorAuthor, donorDesc, winner.id]
            );

            await client.query(
                `UPDATE market_items
                 SET status = 'Skipped',
                     detail_status = CASE WHEN detail_status = 'pending' THEN 'skipped' ELSE detail_status END,
                     updated_at = NOW()
                 WHERE id = ANY($1::int[])
                   AND status != 'Bought'`,
                [loserIds]
            );
            totalSkipped += loserIds.length;
        }

        await client.query('COMMIT');

        res.status(200).json({
            message: `Berhasil merapikan ${totalSkipped} listing ganda dari ${mergePlans.length} grup duplikat.`,
            merged_groups: mergePlans.length,
            skipped_duplicates: totalSkipped
        });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('Deduplicate Listings Error:', err);
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
};

module.exports = {
    createBuyAssistant: createBuyAssistant,
    getRecommendations: getRecommendations,
    getHunterContext: getHunterContext,
    getBuyAssistantDetail: getBuyAssistantDetail,
    updateBuyAssistant: updateBuyAssistant,
    deleteBuyAssistant: deleteBuyAssistant,
    blockUser: blockUser,
    getBlockedUsers: getBlockedUsers,
    unblockUser: unblockUser,
    submitAIFeedback: submitAIFeedback,
    getAIFeedbacks: getAIFeedbacks,
    deleteAIFeedback: deleteAIFeedback,
    executePurchaseFromProspect: executePurchaseFromProspect,
    deduplicateListings: deduplicateListings
};
