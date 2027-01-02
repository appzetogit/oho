import jwt from 'jsonwebtoken';
import { env } from '../../../config/env.js';
import { ApiError } from '../../../utils/ApiError.js';

// The phone apps. Admin and every other login keep the short JWT_EXPIRES_IN. An
// account that is blocked, deleted or signed out from the server
// (tokensValidAfter) is still refused on its next request, whatever this says.
const APP_ROLES = new Set(['user', 'driver']);

export const signAccessToken = ({ sub, role }) =>
  jwt.sign({ role }, env.jwtSecret, {
    subject: sub,
    expiresIn: APP_ROLES.has(role) ? env.jwtAppExpiresIn : env.jwtExpiresIn,
  });

export const verifyAccessToken = (token) => {
  try {
    return jwt.verify(token, env.jwtSecret);
  } catch (error) {
    if (error?.name === 'TokenExpiredError') {
      throw new ApiError(401, 'jwt expired');
    }

    if (error?.name === 'JsonWebTokenError' || error?.name === 'NotBeforeError') {
      throw new ApiError(401, 'Invalid authorization token');
    }

    throw error;
  }
};
