const express = require('express');
const router = express.Router();
const inventoryController = require('../controllers/inventoryController');
const multer = require('multer');
const combo = require('../controllers/comboStockController');

router.get('/stocks/drones/:id/package-history', combo.getPackageHistory);
router.post('/stock-cost-adjustments', combo.adjustCost);
router.post('/stocks/drones/:id/split', combo.split);
router.post('/stocks/drones/:id/reverse-split', combo.reverseSplit);
router.post('/confirm-package', combo.confirmPackage);
router.get('/purchase-lots', combo.purchaseLots);
router.post('/stocks/accessory_items/:id/package-position', combo.moveAccessory);

// Konfigurasi Multer (Simpan di memory atau disk sementara)
const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, 'uploads/') // Pastikan folder 'uploads' sudah dibuat manual: mkdir uploads
    },
    filename: function (req, file, cb) {
        // Penamaan file unik
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9)
        cb(null, file.fieldname + '-' + uniqueSuffix + '.jpg')
    }
})

const upload = multer({ storage: storage });

// ✅ Tambahkan middleware 'upload.array' atau 'upload.any' sebelum controller
// 'images' adalah key yang dikirim dari Flutter: request.files.add(..fromPath('images', ..))
router.post('/stocks', upload.array('images'), inventoryController.createStock);

router.get('/stocks', inventoryController.getStockItems);
router.put('/stocks/:id', upload.array('images'), inventoryController.updateStock); // Update
router.delete('/stocks/:id', inventoryController.deleteStock); // Delete
router.post('/stocks/:itemType/:itemId/adjustment', inventoryController.addStockAdjustment);
router.get('/stocks/:itemType/:id', inventoryController.getStockDetail);
router.get('/stocks/available-accessories', inventoryController.getAvailableAccessories);

module.exports = router;
