# Payment and Deployment Rules

## Working rules
- Work one phase at a time, on a branch. After each phase: run tests, report
  changes, results and what could not be verified, then stop until told
  "start phase N". The phases are listed in `PHASES.md`.
- Never push, merge, deploy, touch production data or secrets, or send real
  money without explicit approval.
- No secrets or personal data in code, logs, tests, docs or prompts.

## Provider
- Paystack only. Do not build or extend IntaSend.
- Keep the old IntaSend webhook and past records until it is confirmed no
  IntaSend payments are pending. Then propose removal.
- All provider calls go through `workers/services/providers/`.
- Webhooks must be signature-verified, de-duplicated and idempotent.
- Phase 2 uses Paystack TEST mode, local only. Mock is the default. Tests must
  reject keys that do not start with `sk_test_`.

## Allowance rules (the server enforces all of them)
- Only students who are registered AND approved by the one admin can request
  or receive money.
- Upkeep: KSh 6,000 a month, one withdrawal, window 6th to 13th
  (Africa/Nairobi). Admin can change it. Unused money carries over. No admin
  approval. Paid automatically after the student's request, once funded. The
  organisation pays transfer fees.
- Medical/emergency: admin approval, up to KSh 4,000 a month. More needs
  separate approval. Receipt within 7 days.
- Fees: admin approval, paid to the student. Receipt required before the next
  fee payment.
- One active allowance per student. Admin can pause with a reason.
- Atomic balance check, unique payout reference. A timeout stays "processing";
  never blindly resend.
- Do not hard-code the student count (31 today).

## Deployment
- Frontend: Vercel. Backend: Cloudflare Workers, D1, KV, R2, Queues.
- Production secrets via `wrangler secret put`. Never commit them.
- Check the live schema read-only before writing migrations. Back up before
  destructive migrations.
- Frontend never caches balances or queues requests offline.
