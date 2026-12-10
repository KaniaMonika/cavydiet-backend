# Email verification setup

The API sends six-digit verification codes through the Resend email API. No
mailbox is required for `no-reply@cavydiet.com`; the sending domain must be
verified with Resend.

## Before deploying

1. In Resend, add and verify the domain used for the sender address. Add the
   DNS records Resend provides at the domain registrar.
2. In Render, set these environment variables on the backend service:
   - `RESEND_API_KEY`: the API key created in Resend.
   - `EMAIL_FROM`: for example, `Cavy Diet <no-reply@cavydiet.com>`.
3. Back up the Aiven database.
4. Run `migrations/2026-12-07-email-verification.sql` once against the
   CavyDiet database. It adds verification state and marks existing accounts
   as verified so they can continue to sign in.
5. Deploy the backend after the migration and environment variables are in
   place. Then rebuild the Android app with EAS so the verification screen is
   included.

Do not put the Resend API key in the mobile app or commit it to source control.
