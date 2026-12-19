import crypto from 'crypto';
import { OAuth2Client, type TokenPayload } from 'google-auth-library';
import prisma from '../../config/database';
import { env } from '../../config/env';
import { hashPassword, comparePassword } from '../../utils/password';
import { signAccessToken, signRefreshToken, verifyRefreshToken } from '../../utils/jwt';
import { AppError } from '../../middleware/error.middleware';
import { RegisterDto, LoginDto, GoogleAuthDto, AuthTokens } from './auth.types';

const googleClient = new OAuth2Client();

async function generateTokens(userId: string, email: string, role: string): Promise<AuthTokens> {
  const accessToken = signAccessToken({ userId, email, role });
  const refreshToken = signRefreshToken({ userId });

  // Store refresh token in DB (expires in 7 days)
  await prisma.refreshToken.create({
    data: {
      token: refreshToken,
      userId,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    },
  });

  return { accessToken, refreshToken };
}

export async function register(dto: RegisterDto) {
  const existing = await prisma.user.findUnique({ where: { email: dto.email } });
  if (existing) {
    throw new AppError('An account with this email already exists', 409);
  }

  const passwordHash = await hashPassword(dto.password);

  const user = await prisma.user.create({
    data: {
      name: dto.name,
      email: dto.email,
      phone: dto.phone,
      passwordHash,
      cart: { create: {} },
      wishlist: { create: {} },
    },
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
      role: true,
      createdAt: true,
    },
  });

  const tokens = await generateTokens(user.id, user.email, user.role);
  return { user, ...tokens };
}

export async function login(dto: LoginDto) {
  const user = await prisma.user.findUnique({ where: { email: dto.email } });
  if (!user || !user.isActive) {
    throw new AppError('Invalid email or password', 401);
  }

  // Google-created accounts have no password until they set one.
  if (!user.passwordHash) {
    throw new AppError(
      'This account uses Google sign-in. Continue with Google, or use “Forgot password” to set a password.',
      401
    );
  }

  const valid = await comparePassword(dto.password, user.passwordHash);
  if (!valid) {
    throw new AppError('Invalid email or password', 401);
  }

  const tokens = await generateTokens(user.id, user.email, user.role);
  return {
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      role: user.role,
    },
    ...tokens,
  };
}

/**
 * Sign in (or register) with a Google ID token.
 *
 * The token's audience is checked against our client id, so only tokens minted
 * for this app are accepted. Existing email/password accounts are linked on
 * the first Google sign-in because Google has verified ownership of the same
 * email — the password keeps working.
 */
export async function googleLogin(dto: GoogleAuthDto) {
  const clientId = env.GOOGLE_CLIENT_ID;
  if (!clientId) {
    throw new AppError('Google sign-in is not configured', 503);
  }

  let payload: TokenPayload | undefined;
  try {
    const ticket = await googleClient.verifyIdToken({
      idToken: dto.credential,
      audience: clientId,
    });
    payload = ticket.getPayload();
  } catch {
    throw new AppError('Invalid or expired Google credential', 401);
  }

  if (!payload?.sub || !payload.email) {
    throw new AppError('Google did not return an email address for this account', 401);
  }
  if (!payload.email_verified) {
    throw new AppError('Your Google email address is not verified', 401);
  }

  const { user, isNewUser } = await findOrCreateGoogleUser({
    sub: payload.sub,
    email: payload.email,
    name: payload.name,
  });

  if (!user.isActive) {
    throw new AppError('This account has been deactivated. Please contact support.', 403);
  }

  const tokens = await generateTokens(user.id, user.email, user.role);
  return {
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      role: user.role,
    },
    ...tokens,
    isNewUser,
  };
}

async function findOrCreateGoogleUser(payload: { sub: string; email: string; name?: string }) {
  const email = payload.email.toLowerCase();
  const fallbackName = email.split('@')[0];

  const byGoogleId = await prisma.user.findUnique({ where: { googleId: payload.sub } });
  if (byGoogleId) return { user: byGoogleId, isNewUser: false };

  const byEmail = await prisma.user.findUnique({ where: { email } });
  if (byEmail) {
    if (!byEmail.isActive) {
      throw new AppError('This account has been deactivated. Please contact support.', 403);
    }
    const linked = await prisma.user.update({
      where: { id: byEmail.id },
      data: { googleId: payload.sub },
    });
    return { user: linked, isNewUser: false };
  }

  try {
    const created = await prisma.user.create({
      data: {
        name: payload.name?.trim() || fallbackName,
        email,
        googleId: payload.sub,
        cart: { create: {} },
        wishlist: { create: {} },
      },
    });
    return { user: created, isNewUser: true };
  } catch {
    // Concurrent first sign-in: another request won the create race.
    const existing = await prisma.user.findFirst({
      where: { OR: [{ googleId: payload.sub }, { email }] },
    });
    if (!existing) {
      throw new AppError('Could not sign in with Google. Please try again.', 500);
    }
    if (!existing.isActive) {
      throw new AppError('This account has been deactivated. Please contact support.', 403);
    }
    if (!existing.googleId) {
      const linked = await prisma.user.update({
        where: { id: existing.id },
        data: { googleId: payload.sub },
      });
      return { user: linked, isNewUser: false };
    }
    return { user: existing, isNewUser: false };
  }
}

export async function refreshToken(token: string) {
  // Verify token signature
  let payload: { userId: string };
  try {
    payload = verifyRefreshToken(token);
  } catch {
    throw new AppError('Invalid refresh token', 401);
  }

  // Check token exists in DB and not expired
  const stored = await prisma.refreshToken.findUnique({ where: { token } });
  if (!stored || stored.expiresAt < new Date()) {
    if (stored) await prisma.refreshToken.delete({ where: { token } });
    throw new AppError('Refresh token expired or invalid', 401);
  }

  const user = await prisma.user.findUnique({ where: { id: payload.userId } });
  if (!user || !user.isActive) {
    throw new AppError('User not found or inactive', 401);
  }

  // Rotate: delete old, issue new
  await prisma.refreshToken.delete({ where: { token } });
  const tokens = await generateTokens(user.id, user.email, user.role);
  return tokens;
}

export async function logout(refreshToken: string) {
  await prisma.refreshToken.deleteMany({ where: { token: refreshToken } });
}

export async function forgotPassword(email: string) {
  const user = await prisma.user.findUnique({ where: { email } });
  // Always return success to avoid user enumeration
  if (!user) return;

  const resetToken = crypto.randomBytes(32).toString('hex');
  const resetTokenHash = crypto.createHash('sha256').update(resetToken).digest('hex');

  await prisma.user.update({
    where: { id: user.id },
    data: {
      resetToken: resetTokenHash,
      resetTokenExp: new Date(Date.now() + 15 * 60 * 1000), // 15 minutes
    },
  });

  // In production: send email. For now, log the token.
  console.log(`Password reset token for ${email}: ${resetToken}`);
  return resetToken; // Return for testing purposes
}

export async function resetPassword(token: string, newPassword: string) {
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

  const user = await prisma.user.findFirst({
    where: {
      resetToken: tokenHash,
      resetTokenExp: { gt: new Date() },
    },
  });

  if (!user) {
    throw new AppError('Invalid or expired reset token', 400);
  }

  const passwordHash = await hashPassword(newPassword);

  await prisma.user.update({
    where: { id: user.id },
    data: {
      passwordHash,
      resetToken: null,
      resetTokenExp: null,
    },
  });

  // Invalidate all refresh tokens
  await prisma.refreshToken.deleteMany({ where: { userId: user.id } });
}

export async function getMe(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
      role: true,
      isActive: true,
      createdAt: true,
    },
  });
  if (!user) throw new AppError('User not found', 404);
  return user;
}

export async function updateMe(userId: string, data: { name?: string; phone?: string }) {
  if (!data.name && !data.phone) throw new AppError('Nothing to update', 400);
  return prisma.user.update({
    where: { id: userId },
    data,
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
      role: true,
      isActive: true,
      createdAt: true,
    },
  });
}
