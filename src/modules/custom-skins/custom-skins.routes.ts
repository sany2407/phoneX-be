import { Router } from 'express';
import { authenticate } from '../../middleware/auth.middleware';
import { uploadSingle } from '../../middleware/upload.middleware';
import {
  getAvailableModelsController,
  getCustomSkinPriceController,
  uploadCustomSkinImageController,
  addCustomSkinToCartController,
} from './custom-skins.controller';

const router = Router();

/**
 * @swagger
 * /custom-skins/available-models:
 *   get:
 *     tags: [Custom Skins]
 *     summary: Get all device models that support custom skins
 *     responses:
 *       200:
 *         description: List of device models with pricing
 */
router.get('/available-models', getAvailableModelsController);

/**
 * @swagger
 * /custom-skins/price/{deviceModelId}:
 *   get:
 *     tags: [Custom Skins]
 *     summary: Get custom skin price for a specific device model
 *     parameters:
 *       - in: path
 *         name: deviceModelId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Custom skin pricing
 *       404:
 *         description: Custom skin not available for this device
 */
router.get('/price/:deviceModelId', getCustomSkinPriceController);

/**
 * @swagger
 * /custom-skins/upload:
 *   post:
 *     tags: [Custom Skins]
 *     summary: Upload custom skin image
 *     description: Customer uploads their own design/photo
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [image]
 *             properties:
 *               image:
 *                 type: string
 *                 format: binary
 *                 description: JPEG, PNG or WebP — max 5 MB
 *     responses:
 *       200:
 *         description: Image uploaded successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 url: { type: string }
 *                 publicId: { type: string }
 */
router.post('/upload', authenticate, uploadSingle, uploadCustomSkinImageController);

/**
 * @swagger
 * /custom-skins/add-to-cart:
 *   post:
 *     tags: [Custom Skins]
 *     summary: Add custom skin to cart
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [deviceModelId, customImageUrl]
 *             properties:
 *               deviceModelId: { type: string }
 *               customImageUrl: { type: string, description: "URL from /upload" }
 *               quantity: { type: integer, default: 1 }
 *     responses:
 *       201:
 *         description: Custom skin added to cart
 *       404:
 *         description: Custom skin not available for this device model
 */
router.post('/add-to-cart', authenticate, addCustomSkinToCartController);

export default router;
