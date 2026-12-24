const express = require('express');
const router = express.Router();
const transactionController = require('../controllers/transactionController');
const combo = require('../controllers/comboStockController');

router.get('/package-sales', combo.getPackageSales);
router.post('/:id/sale-refunds', combo.refundSale);
router.post('/:id/purchase-returns', combo.returnPurchase);
router.post('/:id/cancel-purchase', combo.cancelPurchase);
router.post('/:id/receive-stock', combo.receivePurchase);
router.post('/:id/amend-pending-sale', combo.amendPendingSale);

// GET /api/v1/transactions
router.get('/', transactionController.getTransactions);
// GET /api/v1/transactions/:id
router.get('/:id', transactionController.getTransactionDetails);
// DELETE /api/v1/transactions/:id
router.delete('/:id', transactionController.deleteTransaction);
// POST /api/v1/transactions/sale
router.post('/sale', transactionController.createSale);
// PATCH /api/v1/transactions/:id/status
router.patch('/:id/status', transactionController.updateTransactionStatus);

module.exports = router;
