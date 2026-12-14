function isEmailConfigured() {
  return Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM);
}

async function sendVerificationCode(email, code) {
  if (!isEmailConfigured()) {
    throw new Error('Email sending is not configured.');
  }

  let response;

  try {
    response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + process.env.RESEND_API_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: process.env.EMAIL_FROM,
        to: [email],
        subject: 'Your CavyDiet verification code',
        text:
          'Your CavyDiet verification code is ' +
          code +
          '. It expires in 10 minutes. If you did not create a CavyDiet account, you can ignore this email.',
        html:
          '<p>Use this code to verify your CavyDiet email address:</p>' +
          '<p style="font-size:28px;font-weight:700;letter-spacing:6px">' +
          code +
          '</p>' +
          '<p>The code expires in 10 minutes. If you did not create a CavyDiet account, you can ignore this email.</p>',
      }),
    });
  } catch (error) {
    console.error('Email provider connection failed:', error.message);
    throw new Error('Verification email could not be sent.');
  }

  if (!response.ok) {
    console.error('Email provider returned status', response.status);
    throw new Error('Verification email could not be sent.');
  }
}

async function sendPasswordResetCode(email, code) {
  if (!isEmailConfigured()) {
    throw new Error('Email sending is not configured.');
  }

  let response;

  try {
    response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + process.env.RESEND_API_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: process.env.EMAIL_FROM,
        to: [email],
        subject: 'Reset your CavyDiet password',
        text:
          'Your CavyDiet password reset code is ' +
          code +
          '. It expires in 10 minutes. If you did not request a password reset, you can ignore this email.',
        html:
          '<p>Use this code to reset your CavyDiet password:</p>' +
          '<p style="font-size:28px;font-weight:700;letter-spacing:6px">' +
          code +
          '</p>' +
          '<p>The code expires in 10 minutes. If you did not request a password reset, you can ignore this email.</p>',
      }),
    });
  } catch (error) {
    console.error('Email provider connection failed:', error.message);
    throw new Error('Password reset email could not be sent.');
  }

  if (!response.ok) {
    console.error('Email provider returned status', response.status);
    throw new Error('Password reset email could not be sent.');
  }
}

module.exports = {
  isEmailConfigured,
  sendVerificationCode,
  sendPasswordResetCode,
};
