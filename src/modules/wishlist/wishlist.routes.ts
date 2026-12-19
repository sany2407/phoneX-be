import { Router } from 'express';
import { authenticate } from '../../middleware/auth.middleware';
import { getWishlistController, addToWishlistController, removeFromWishlistController } from './wishlist.controller';

const router = Router();

router.use(authenticate);

/**
 * @swagger
 * /wishlist:
 *   get:
 *     tags: [Wishlist]
 *     summary: Get current user's wishlist
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Wishlist with items
 */
router.get('/', getWishlistController);

/**
 * @swagger
 * /wishlist/{productId}:
 *   post:
 *     tags: [Wishlist]
 *     summary: Add product to wishlist (idempotent)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: productId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       201:
 *         description: Added to wishlist
 */
router.post('/:productId', addToWishlistController);

/**
 * @swagger
 * /wishlist/{productId}:
 *   delete:
 *     tags: [Wishlist]
 *     summary: Remove product from wishlist
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: productId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Removed from wishlist
 */
router.delete('/:productId', removeFromWishlistController);

export default router;
