import { Request, Response, NextFunction } from 'express';
import * as customSkinsService from './custom-skins.service';
import { uploadToCloudinary } from '../../utils/cloudinary';
import { AppError } from '../../middleware/error.middleware';
import { sendSuccess } from '../../utils/response';

// ─── Public ──────────────────────────────────────────────

export async function getAvailableModelsController(req: Request, res: Response, next: NextFunction) {
  try {
    const models = await customSkinsService.getAvailableCustomSkinModels();
    sendSuccess(res, models);
  } catch (err) { next(err); }
}

export async function getCustomSkinPriceController(req: Request, res: Response, next: NextFunction) {
  try {
    const price = await customSkinsService.getCustomSkinPrice(req.params.deviceModelId);
    sendSuccess(res, price);
  } catch (err) { next(err); }
}

/**
 * Customer uploads their image → stored in Cloudinary → URL returned
 * They then pass this URL when adding to cart
 */
export async function uploadCustomSkinImageController(req: Request, res: Response, next: NextFunction) {
  try {
    const file = req.file;
    if (!file) throw new AppError('No image file provided', 400);

    const userId = req.user!.userId;
    const { url, publicId } = await uploadToCloudinary(
      file.buffer,
      `custom-skins/${userId}`
    );

    sendSuccess(res, { url, publicId }, 200, 'Image uploaded successfully');
  } catch (err) { next(err); }
}

/**
 * Add custom skin to cart
 */
export async function addCustomSkinToCartController(req: Request, res: Response, next: NextFunction) {
  try {
    const item = await customSkinsService.addCustomSkinToCart(
      req.user!.userId,
      req.body
    );
    sendSuccess(res, item, 201, 'Custom skin added to cart');
  } catch (err) { next(err); }
}

// ─── Admin ───────────────────────────────────────────────

export async function listCustomSkinPricesController(req: Request, res: Response, next: NextFunction) {
  try {
    const prices = await customSkinsService.listCustomSkinPrices(
      req.query as Record<string, string>
    );
    sendSuccess(res, prices);
  } catch (err) { next(err); }
}

export async function upsertCustomSkinPriceController(req: Request, res: Response, next: NextFunction) {
  try {
    const price = await customSkinsService.upsertCustomSkinPrice(req.body);
    sendSuccess(res, price, 200, 'Custom skin price saved');
  } catch (err) { next(err); }
}

export async function bulkUpsertCustomSkinPricesController(req: Request, res: Response, next: NextFunction) {
  try {
    const prices = await customSkinsService.bulkUpsertCustomSkinPrices(req.body);
    sendSuccess(res, prices, 200, `Prices set for ${prices.length} device models`);
  } catch (err) { next(err); }
}

export async function updateCustomSkinPriceStatusController(req: Request, res: Response, next: NextFunction) {
  try {
    const price = await customSkinsService.updateCustomSkinPriceStatus(
      req.params.id,
      req.body.isActive
    );
    sendSuccess(res, price, 200, 'Status updated');
  } catch (err) { next(err); }
}

export async function getCustomSkinOrdersController(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await customSkinsService.getCustomSkinOrders(
      req.query as Record<string, string>
    );
    sendSuccess(res, result.orders, 200, undefined, result.pagination);
  } catch (err) { next(err); }
}
