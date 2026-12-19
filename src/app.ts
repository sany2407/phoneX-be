import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import rateLimit from 'express-rate-limit';
import { setupSwagger } from './config/swagger';
import { errorMiddleware } from './middleware/error.middleware';
import { env } from './config/env';
import apiRouter from './routes/index';

const app = express();

// Behind nginx: trust exactly one proxy hop so req.ip is the real client.
// Without this the rate limiter keys every request to the nginx socket and
// one visitor can exhaust the quota for everybody.
app.set('trust proxy', 1);

// Security
app.use(helmet());
// CORS_ORIGIN accepts a comma-separated list so the deployed storefront and
// local development can both talk to this API.
const corsOrigins = env.CORS_ORIGIN.split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);
app.use(cors({
  origin: corsOrigins,
  credentials: true,
}));

// Rate limiting — tunable per environment, because a frontend build alone
// costs ~66 requests against the catalogue endpoints.
const limiter = rateLimit({
  windowMs: env.RATE_LIMIT_WINDOW_MINUTES * 60 * 1000,
  max: env.RATE_LIMIT_MAX,
  message: { success: false, message: 'Too many requests, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.path === '/v1/health',
});
app.use('/api', limiter);

// Stricter rate limits on sensitive auth endpoints
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10,
  message: { success: false, message: 'Too many attempts, please try again after 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api/v1/auth/login', authLimiter);
app.use('/api/v1/auth/register', authLimiter);
app.use('/api/v1/auth/forgot-password', authLimiter);
app.use('/api/v1/auth/reset-password', authLimiter);
app.use('/api/v1/coupons/validate', authLimiter);

// Raw body for Razorpay webhook (must be before express.json())
app.use('/api/v1/payments/webhook', express.raw({ type: 'application/json' }));

// Body parsing
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Logging
if (env.NODE_ENV !== 'test') {
  app.use(morgan('dev'));
}

// Swagger docs
setupSwagger(app);

// API routes
app.use('/api/v1', apiRouter);

// 404 handler
app.use((_req, res) => {
  res.status(404).json({ success: false, message: 'Route not found' });
});

// Global error handler (must be last)
app.use(errorMiddleware);

export default app;
