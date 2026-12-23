import { AuthService } from '../services/auth/auth.service.js';

export const syncUser = async (req: any, res: any) => {
  try {
    const verifiedUser = req.user;
    if (!verifiedUser?.id) {
      return res.status(401).json({
        success: false,
        message: 'Unauthorized: Missing verified user identity',
      });
    }

    const { name, email, avatarUrl } = req.body || {};
    const verifiedEmail = typeof verifiedUser.email === 'string' && verifiedUser.email.trim()
      ? verifiedUser.email.trim()
      : (typeof email === 'string' ? email.trim() : '');
    const displayName = typeof name === 'string' && name.trim()
      ? name.trim()
      : (typeof verifiedUser.full_name === 'string' ? verifiedUser.full_name.trim() : verifiedEmail || 'User');

    // Always use verified JWT user ID, never client-supplied req.body.id
    const user = await AuthService.syncUser(verifiedUser.id, displayName, verifiedEmail, avatarUrl);

    return res.status(200).json({
      success: true,
      data: user,
    });
  } catch (error: any) {
    console.error('Error syncing user:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to sync user',
    });
  }
};
