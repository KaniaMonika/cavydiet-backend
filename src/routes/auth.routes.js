const express = require('express');
const bcrypt = require('bcrypt');
const pool = require('../db');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const authMiddleware = require('../middleware/auth.middleware');
const {
  isEmailConfigured,
  sendVerificationCode,
  sendPasswordResetCode,
} = require('../services/email.service');
const router = express.Router();
const { rateLimit } = require('express-rate-limit');
const uploadDirectory = path.join(__dirname, '../uploads/piggies');

const registerLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many registration attempts. Please try again later.' },
});

const resendVerificationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many code requests. Please try again later.' },
});

const verifyEmailLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many verification attempts. Please try again later.' },
});

const forgotPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many reset requests. Please try again later.' },
});

const resetPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many reset attempts. Please try again later.' },
});

const deleteAccountLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many account deletion attempts. Please try again later.' },
});

const CODE_COOLDOWN_SECONDS = 60;
const CODE_MAX_ATTEMPTS = 5;
const PASSWORD_RESET_COOLDOWN_SECONDS = 60;
const PASSWORD_RESET_MAX_ATTEMPTS = 5;

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function createVerificationCodeHash(email, code) {
  if (!process.env.JWT_SECRET) {
    throw new Error('JWT_SECRET is not configured.');
  }

  return crypto
    .createHmac('sha256', process.env.JWT_SECRET)
    .update(email + ':' + code)
    .digest('hex');
}

async function saveVerificationCode(connection, email, codeHash) {
  await connection.query(
    `
    INSERT INTO email_verification_codes
      (email, code_hash, attempts, created_at, expires_at)
    VALUES (?, ?, 0, UTC_TIMESTAMP(), DATE_ADD(UTC_TIMESTAMP(), INTERVAL 10 MINUTE))
    ON DUPLICATE KEY UPDATE
      code_hash = ?,
      attempts = 0,
      created_at = UTC_TIMESTAMP(),
      expires_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 10 MINUTE)
    `,
    [email, codeHash, codeHash]
  );
}

function createPasswordResetCodeHash(email, code) {
  if (!process.env.JWT_SECRET) {
    throw new Error('JWT_SECRET is not configured.');
  }

  return crypto
    .createHmac('sha256', process.env.JWT_SECRET)
    .update('password-reset:' + email + ':' + code)
    .digest('hex');
}

async function savePasswordResetCode(connection, email, codeHash) {
  await connection.query(
    `
    INSERT INTO password_reset_codes
      (email, code_hash, attempts, created_at, expires_at)
    VALUES (?, ?, 0, UTC_TIMESTAMP(), DATE_ADD(UTC_TIMESTAMP(), INTERVAL 10 MINUTE))
    ON DUPLICATE KEY UPDATE
      code_hash = ?,
      attempts = 0,
      created_at = UTC_TIMESTAMP(),
      expires_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 10 MINUTE)
    `,
    [email, codeHash, codeHash]
  );
}

const invalidVerificationResponse = {
  message: 'The verification code is invalid or has expired.',
};

const invalidPasswordResetResponse = {
  message: 'The reset code is invalid or has expired.',
};

// Register a new account and send its email verification code.
router.post('/register', registerLimiter, async (req, res) => {
  let connection;

  try {
    const { username, email, password } = req.body;
    const normalizedEmail = normalizeEmail(email);

    if (!username || !normalizedEmail || !password) {
      return res.status(400).json({
        message: 'Username, email and password are required',
      });
    }

    if (username.trim().length < 3) {
      return res.status(400).json({
        message: 'Username must be at least 3 characters long',
      });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    if (!emailRegex.test(normalizedEmail)) {
      return res.status(400).json({
        message: 'Invalid email address',
      });
    }

    if (password.length < 6) {
      return res.status(400).json({
        message: 'Password must be at least 6 characters long',
      });
    }

    if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
      return res.status(400).json({
        message: 'Password must contain at least one letter and one number',
      });
    }

    if (!isEmailConfigured()) {
      return res.status(503).json({
        message: 'Email verification is not configured yet. Please try again later.',
      });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = createVerificationCodeHash(normalizedEmail, code);

    connection = await pool.getConnection();
    await connection.beginTransaction();

    await connection.query(
      `
      INSERT INTO users
        (username, email, password_hash, email_verified_at)
      VALUES (?, ?, ?, NULL)
      `,
      [username.trim(), normalizedEmail, hashedPassword]
    );

    await saveVerificationCode(connection, normalizedEmail, codeHash);
    await connection.commit();

    let emailSent = true;

    try {
      await sendVerificationCode(normalizedEmail, code);
    } catch (error) {
      emailSent = false;
      console.error('Registration verification email failed:', error.message);
      await connection
        .query(
          'DELETE FROM email_verification_codes WHERE email = ? AND code_hash = ?',
          [normalizedEmail, codeHash]
        )
        .catch(() => {});
    }

    res.status(201).json({
      message: emailSent
        ? 'Account created. Check your email for the verification code.'
        : 'Account created, but the verification email could not be sent. Request a new code.',
      requiresEmailVerification: true,
      email: normalizedEmail,
      emailSent,
    });
  } catch (error) {
    if (connection) {
      await connection.rollback().catch(() => {});
    }

    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({
        message: 'Username or email already exists',
      });
    }

    console.error('Registration error:', error.message);

    return res.status(500).json({
      message: 'Registration failed',
    });
  } finally {
    if (connection) connection.release();
  }
});

// Resend a code without revealing whether an email address has an account.
router.post(
  '/resend-verification',
  resendVerificationLimiter,
  async (req, res) => {
    const email = normalizeEmail(req.body.email);

    if (!email) {
      return res.status(400).json({ message: 'Email is required.' });
    }

    if (!isEmailConfigured()) {
      return res.status(503).json({
        message: 'Email verification is not configured yet. Please try again later.',
      });
    }

    let connection;

    try {
      const [users] = await pool.query(
        'SELECT id, email_verified_at FROM users WHERE email = ?',
        [email]
      );

      if (users.length === 0 || users[0].email_verified_at) {
        return res.json({
          message: 'If this account needs verification, a code has been sent.',
        });
      }

      const [codes] = await pool.query(
        `
        SELECT TIMESTAMPDIFF(SECOND, created_at, UTC_TIMESTAMP()) AS age_seconds
        FROM email_verification_codes
        WHERE email = ?
        `,
        [email]
      );

      if (codes.length > 0 && Number(codes[0].age_seconds) < CODE_COOLDOWN_SECONDS) {
        return res.status(429).json({
          message: 'Please wait a minute before requesting another code.',
        });
      }

      const code = String(crypto.randomInt(100000, 1000000));
      const codeHash = createVerificationCodeHash(email, code);

      connection = await pool.getConnection();
      await connection.beginTransaction();
      await saveVerificationCode(connection, email, codeHash);
      await connection.commit();

      try {
        await sendVerificationCode(email, code);
      } catch (error) {
        console.error('Resend verification delivery failed:', error.message);
        await pool
          .query(
            'DELETE FROM email_verification_codes WHERE email = ? AND code_hash = ?',
            [email, codeHash]
          )
          .catch(() => {});
        return res.status(502).json({
          message: 'The verification email could not be sent. Please try again later.',
        });
      }

      return res.json({
        message: 'If this account needs verification, a code has been sent.',
      });
    } catch (error) {
      if (connection) {
        await connection.rollback().catch(() => {});
      }

      console.error('Resend verification error:', error.message);

      return res.status(500).json({
        message: 'Could not resend the verification code.',
      });
    } finally {
      if (connection) connection.release();
    }
  }
);

// Verify the code and mark the account's email address as confirmed.
router.post('/verify-email', verifyEmailLimiter, async (req, res) => {
  const email = normalizeEmail(req.body.email);
  const code = typeof req.body.code === 'string' ? req.body.code.trim() : '';

  if (!email || !/^\d{6}$/.test(code)) {
    return res.status(400).json(invalidVerificationResponse);
  }

  let connection;

  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();

    const [users] = await connection.query(
      'SELECT id, email_verified_at FROM users WHERE email = ? FOR UPDATE',
      [email]
    );

    if (users.length === 0) {
      await connection.rollback();
      return res.status(400).json(invalidVerificationResponse);
    }

    if (users[0].email_verified_at) {
      await connection.commit();
      return res.json({ message: 'Email address is already verified.' });
    }

    const [codes] = await connection.query(
      `
      SELECT code_hash, attempts, expires_at > UTC_TIMESTAMP() AS is_valid
      FROM email_verification_codes
      WHERE email = ?
      FOR UPDATE
      `,
      [email]
    );

    if (codes.length === 0) {
      await connection.commit();
      return res.status(400).json(invalidVerificationResponse);
    }

    const verification = codes[0];

    if (Number(verification.attempts) >= CODE_MAX_ATTEMPTS) {
      await connection.commit();
      return res.status(429).json({
        message: 'Too many incorrect codes. Request a new code and try again.',
      });
    }

    if (!verification.is_valid) {
      await connection.query(
        'DELETE FROM email_verification_codes WHERE email = ?',
        [email]
      );
      await connection.commit();
      return res.status(400).json(invalidVerificationResponse);
    }

    const submittedHash = createVerificationCodeHash(email, code);
    const hashesMatch = crypto.timingSafeEqual(
      Buffer.from(verification.code_hash, 'hex'),
      Buffer.from(submittedHash, 'hex')
    );

    if (!hashesMatch) {
      const nextAttempts = Number(verification.attempts) + 1;
      await connection.query(
        'UPDATE email_verification_codes SET attempts = ? WHERE email = ?',
        [nextAttempts, email]
      );
      await connection.commit();

      if (nextAttempts >= CODE_MAX_ATTEMPTS) {
        return res.status(429).json({
          message: 'Too many incorrect codes. Request a new code and try again.',
        });
      }

      return res.status(400).json(invalidVerificationResponse);
    }

    await connection.query(
      'UPDATE users SET email_verified_at = UTC_TIMESTAMP() WHERE id = ?',
      [users[0].id]
    );
    await connection.query(
      'DELETE FROM email_verification_codes WHERE email = ?',
      [email]
    );
    await connection.commit();

    return res.json({ message: 'Email address verified successfully.' });
  } catch (error) {
    if (connection) {
      await connection.rollback().catch(() => {});
    }

    console.error('Email verification error:', error.message);
    return res.status(500).json({
      message: 'Could not verify the email address.',
    });
  } finally {
    if (connection) connection.release();
  }
});

const genericPasswordResetMessage =
  'If an account exists for this email, a password reset code has been sent.';

// Request a password reset code without revealing whether the email is registered.
router.post('/forgot-password', forgotPasswordLimiter, async (req, res) => {
  const email = normalizeEmail(req.body.email);

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ message: 'Enter a valid email address.' });
  }

  if (!isEmailConfigured()) {
    return res.status(503).json({
      message: 'Password reset is temporarily unavailable. Please try again later.',
    });
  }

  let connection;

  try {
    const [users] = await pool.query(
      'SELECT id FROM users WHERE email = ?',
      [email]
    );

    if (users.length > 0) {
      const [existingCodes] = await pool.query(
        `
        SELECT TIMESTAMPDIFF(SECOND, created_at, UTC_TIMESTAMP()) AS age_seconds
        FROM password_reset_codes
        WHERE email = ?
        `,
        [email]
      );

      const canSendCode =
        existingCodes.length === 0 ||
        Number(existingCodes[0].age_seconds) >= PASSWORD_RESET_COOLDOWN_SECONDS;

      if (canSendCode) {
        const code = String(crypto.randomInt(100000, 1000000));
        const codeHash = createPasswordResetCodeHash(email, code);

        connection = await pool.getConnection();
        await connection.beginTransaction();
        await savePasswordResetCode(connection, email, codeHash);
        await connection.commit();

        try {
          await sendPasswordResetCode(email, code);
        } catch (emailError) {
          console.error('Password reset email failed:', emailError.message);
          await pool
            .query(
              'DELETE FROM password_reset_codes WHERE email = ? AND code_hash = ?',
              [email, codeHash]
            )
            .catch(() => {});
        }
      }
    }

    return res.json({ message: genericPasswordResetMessage });
  } catch (error) {
    if (connection) {
      await connection.rollback().catch(() => {});
    }

    console.error('Forgot password error:', error.message);
    return res.status(500).json({
      message: 'Could not process the password reset request.',
    });
  } finally {
    if (connection) connection.release();
  }
});

// Verify the emailed code and replace the account password.
router.post('/reset-password', resetPasswordLimiter, async (req, res) => {
  const email = normalizeEmail(req.body.email);
  const code = typeof req.body.code === 'string' ? req.body.code.trim() : '';
  const newPassword =
    typeof req.body.newPassword === 'string' ? req.body.newPassword : '';

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6}$/.test(code)) {
    return res.status(400).json(invalidPasswordResetResponse);
  }

  if (newPassword.length < 6) {
    return res.status(400).json({
      message: 'Password must be at least 6 characters long.',
    });
  }

  if (!/[A-Za-z]/.test(newPassword) || !/[0-9]/.test(newPassword)) {
    return res.status(400).json({
      message: 'Password must contain at least one letter and one number.',
    });
  }

  let connection;

  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();

    const [users] = await connection.query(
      'SELECT id FROM users WHERE email = ? FOR UPDATE',
      [email]
    );

    if (users.length === 0) {
      await connection.rollback();
      return res.status(400).json(invalidPasswordResetResponse);
    }

    const [resetCodes] = await connection.query(
      `
      SELECT code_hash, attempts, expires_at > UTC_TIMESTAMP() AS is_valid
      FROM password_reset_codes
      WHERE email = ?
      FOR UPDATE
      `,
      [email]
    );

    if (resetCodes.length === 0) {
      await connection.rollback();
      return res.status(400).json(invalidPasswordResetResponse);
    }

    const resetCode = resetCodes[0];

    if (
      Number(resetCode.attempts) >= PASSWORD_RESET_MAX_ATTEMPTS ||
      !resetCode.is_valid
    ) {
      if (!resetCode.is_valid) {
        await connection.query(
          'DELETE FROM password_reset_codes WHERE email = ?',
          [email]
        );
        await connection.commit();
      } else {
        await connection.rollback();
      }

      return res.status(400).json(invalidPasswordResetResponse);
    }

    const storedHash = Buffer.from(resetCode.code_hash, 'hex');
    const submittedHash = Buffer.from(
      createPasswordResetCodeHash(email, code),
      'hex'
    );
    const hashesMatch =
      storedHash.length === submittedHash.length &&
      crypto.timingSafeEqual(storedHash, submittedHash);

    if (!hashesMatch) {
      await connection.query(
        'UPDATE password_reset_codes SET attempts = attempts + 1 WHERE email = ?',
        [email]
      );
      await connection.commit();
      return res.status(400).json(invalidPasswordResetResponse);
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);

    await connection.query(
      `
      UPDATE users
      SET password_hash = ?, password_changed_at = UTC_TIMESTAMP()
      WHERE id = ?
      `,
      [passwordHash, users[0].id]
    );
    await connection.query(
      'DELETE FROM password_reset_codes WHERE email = ?',
      [email]
    );

    await connection.commit();

    return res.json({
      message: 'Password has been reset. You can now sign in with your new password.',
    });
  } catch (error) {
    if (connection) {
      await connection.rollback().catch(() => {});
    }

    console.error('Reset password error:', error.message);
    return res.status(500).json({
      message: 'Could not reset the password. Please try again later.',
    });
  } finally {
    if (connection) connection.release();
  }
});

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    message: 'Too many login attempts. Please try again later.',
  },
});

// Authenticate user credentials and log in
router.post('/login', loginLimiter, async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    const { password } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        message: 'Email and password are required',
      });
    }

    const [users] = await pool.query(
      'SELECT * FROM users WHERE email = ?',
      [email]
    );

    if (users.length === 0) {
      return res.status(401).json({
        message: 'Invalid email or password',
      });
    }

    const user = users[0];

    // Compare provided password with the stored hash
    const passwordMatches = await bcrypt.compare(
      password,
      user.password_hash
    );

    if (!passwordMatches) {
      return res.status(401).json({
        message: 'Invalid email or password',
      });
    }

    if (!user.email_verified_at) {
      return res.status(403).json({
        code: 'EMAIL_NOT_VERIFIED',
        message: 'Please verify your email address before signing in.',
      });
    }

    const token = jwt.sign(
      {
        id: user.id,
        email: user.email,
      },
      process.env.JWT_SECRET,
      {
        expiresIn: '1h',
      }
    );

    res.json({
      message: 'Login successful',
      token,
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
      },
    });

  } catch (error) {
    console.error('Login error:', error);

return res.status(500).json({
  message: 'Login failed',
});
  }
});

// Change authenticated user's password
router.put(
  '/change-password',
  authMiddleware,
  async (req, res) => {
    try {
      const { currentPassword, newPassword } = req.body;
      const userId = req.user.id;

      if (!currentPassword || !newPassword) {
        return res.status(400).json({
          message: 'Current password and new password are required',
        });
      }

      if (newPassword.length < 6) {
        return res.status(400).json({
          message: 'New password must be at least 6 characters long',
        });
      }

      if (
        !/[A-Za-z]/.test(newPassword) ||
        !/[0-9]/.test(newPassword)
      ) {
        return res.status(400).json({
          message:
            'New password must contain at least one letter and one number',
        });
      }

      const [users] = await pool.query(
        `
        SELECT id, password_hash
        FROM users
        WHERE id = ?
        `,
        [userId]
      );

      if (users.length === 0) {
        return res.status(404).json({
          message: 'User not found',
        });
      }

      const user = users[0];

      const passwordMatches = await bcrypt.compare(
        currentPassword,
        user.password_hash
      );

      if (!passwordMatches) {
        return res.status(401).json({
          message: 'Current password is incorrect',
        });
      }

      const sameAsCurrentPassword = await bcrypt.compare(
        newPassword,
        user.password_hash
      );

      if (sameAsCurrentPassword) {
        return res.status(400).json({
          message:
            'New password must be different from current password',
        });
      }

      const hashedPassword = await bcrypt.hash(newPassword, 10);

      await pool.query(
        `
        UPDATE users
        SET
          password_hash = ?,
          password_changed_at = CURRENT_TIMESTAMP
        WHERE id = ?
        `,
        [hashedPassword, userId]
      );

      return res.json({
        message: 'Password changed successfully',
      });
    } catch (error) {
      console.error('Change password error:', error);

      return res.status(500).json({
        message: 'Failed to change password',
      });
    }
  }
);

// Get authenticated user's account details
router.get('/me', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.id;

    const [users] = await pool.query(
      `
      SELECT
        id,
        username,
        email,
        password_changed_at
      FROM users
      WHERE id = ?
      `,
      [userId]
    );

    if (users.length === 0) {
      return res.status(404).json({
        message: 'User not found',
      });
    }

    return res.json(users[0]);
  } catch (error) {
    console.error('Get user details error:', error);

    return res.status(500).json({
      message: 'Failed to load user details',
    });
  }
});

router.put(
  '/change-username',
  authMiddleware,
  async (req, res) => {
    try {
      const userId = req.user.id;
      const username =
        typeof req.body.username === 'string'
          ? req.body.username.trim()
          : '';

      if (username.length < 3) {
        return res.status(400).json({
          message: 'Username must be at least 3 characters long',
        });
      }

      if (username.length > 50) {
        return res.status(400).json({
          message: 'Username cannot exceed 50 characters',
        });
      }

      const [result] = await pool.query(
        `
        UPDATE users
        SET username = ?
        WHERE id = ?
        `,
        [username, userId]
      );

      if (result.affectedRows === 0) {
        return res.status(404).json({
          message: 'User not found',
        });
      }

      return res.json({
        message: 'Username changed successfully',
        username,
      });
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({
          message: 'This username is already taken',
        });
      }

      console.error('Change username error:', error);

      return res.status(500).json({
        message: 'Failed to change username',
      });
    }
  }
);

// Permanently delete the authenticated account and its user-owned data.
router.delete(
  '/account',
  authMiddleware,
  deleteAccountLimiter,
  async (req, res) => {
    const currentPassword =
      typeof req.body.currentPassword === 'string'
        ? req.body.currentPassword
        : '';

    if (!currentPassword) {
      return res.status(400).json({
        message: 'Current password is required',
      });
    }

    const userId = req.user.id;
    let connection;
    let photoUrls = [];

    try {
      connection = await pool.getConnection();
      await connection.beginTransaction();

      const [users] = await connection.query(
        `
        SELECT id, email, password_hash
        FROM users
        WHERE id = ?
        FOR UPDATE
        `,
        [userId]
      );

      if (users.length === 0) {
        await connection.rollback();
        return res.status(404).json({
          message: 'User not found',
        });
      }

      const user = users[0];
      const passwordMatches = await bcrypt.compare(
        currentPassword,
        user.password_hash
      );

      if (!passwordMatches) {
        await connection.rollback();
        return res.status(401).json({
          message: 'Current password is incorrect',
        });
      }

      const [piggies] = await connection.query(
        `
        SELECT gp.photo_url
        FROM guinea_pigs gp
        INNER JOIN herds h ON h.id = gp.herd_id
        WHERE h.user_id = ?
        `,
        [userId]
      );

      photoUrls = piggies
        .map((piggy) => piggy.photo_url)
        .filter(
          (photoUrl) =>
            typeof photoUrl === 'string' &&
            photoUrl.startsWith('/uploads/piggies/')
        );

      // Remove child records first; the shared foods catalogue is preserved.
      await connection.query(
        `
        DELETE FROM meal_items
        WHERE meal_id IN (
          SELECT m.id
          FROM meals m
          INNER JOIN herds h ON h.id = m.herd_id
          WHERE h.user_id = ?
        )
        `,
        [userId]
      );

      await connection.query(
        `
        DELETE FROM health_check
        WHERE guinea_pig_id IN (
          SELECT gp.id
          FROM guinea_pigs gp
          INNER JOIN herds h ON h.id = gp.herd_id
          WHERE h.user_id = ?
        )
        `,
        [userId]
      );

      await connection.query(
        `
        DELETE FROM meals
        WHERE herd_id IN (
          SELECT id
          FROM herds
          WHERE user_id = ?
        )
        `,
        [userId]
      );

      await connection.query(
        `
        DELETE gp
        FROM guinea_pigs gp
        INNER JOIN herds h ON h.id = gp.herd_id
        WHERE h.user_id = ?
        `,
        [userId]
      );

      await connection.query(
        'DELETE FROM herds WHERE user_id = ?',
        [userId]
      );

      await connection.query(
        'DELETE FROM email_verification_codes WHERE email = ?',
        [user.email]
      );

      const [deleteResult] = await connection.query(
        'DELETE FROM users WHERE id = ?',
        [userId]
      );

      if (deleteResult.affectedRows === 0) {
        await connection.rollback();
        return res.status(404).json({
          message: 'User not found',
        });
      }

      await connection.commit();

      for (const photoUrl of photoUrls) {
        const fileName = path.basename(photoUrl);

        try {
          await fs.unlink(path.join(uploadDirectory, fileName));
        } catch (cleanupError) {
          if (cleanupError.code !== 'ENOENT') {
            console.error('Failed to remove account image:', cleanupError);
          }
        }
      }

      return res.json({
        message: 'Account and associated data deleted successfully',
      });
    } catch (error) {
      if (connection) {
        await connection.rollback().catch(() => {});
      }

      console.error('Delete account error:', error);

      return res.status(500).json({
        message: 'Failed to delete account',
      });
    } finally {
      if (connection) connection.release();
    }
  }
);

module.exports = router;
