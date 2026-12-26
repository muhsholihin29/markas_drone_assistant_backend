// src/routes/dashboardRoutes.js
const express = require('express');
const router = express.Router();
const dashboardController = require('../controllers/dashboardController');
const monitor = require('../controllers/priceMonitorController');

// Definisi Route: GET /dashboard
router.get('/', dashboardController.getDashboardData);
router.get('/prices', monitor.list);
router.get('/prices/opportunities', monitor.opportunities);
router.post('/prices/history', monitor.history);
router.post('/prices', monitor.update);

module.exports = router;
