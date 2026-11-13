export interface RegisterDto {
  name: string;
  email: string;
  phone?: string;
  password: string;
}

export interface LoginDto {
  email: string;
  password: string;
}

/** Google Identity Services hands the browser a signed ID token (JWT). */
export interface GoogleAuthDto {
  credential: string;
}

export interface RefreshTokenDto {
  refreshToken: string;
}

export interface ForgotPasswordDto {
  email: string;
}

export interface ResetPasswordDto {
  token: string;
  password: string;
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
}
