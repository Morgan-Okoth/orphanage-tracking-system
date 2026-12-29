Work ONE phase at a time. After each: run tests, report what changed, results and what you could not verify, then STOP until I say "start phase N". Work on a branch. Never push, merge, deploy, touch production data or secrets, or send real money without my explicit approval.

CURRENT STATE
Phase 0 (safety fixes) is merged into main. Deployment is not confirmed.

PAYMENT PROVIDER
Use Paystack only. Do not build or extend IntaSend. In Prep, list every IntaSend reference in code, config, screens and docs, and update PLAN.md to say Paystack. Keep the old IntaSend webhook and past records until I confirm no IntaSend payments are pending; then propose removal.

RULES
- Only students registered AND approved by the one admin can request or receive money.
- Upkeep: KSh 6,000 a month, one withdrawal, window 6th to 13th (Africa/Nairobi), admin can change it. Unused money carries over. No admin approval; paid automatically after the student's request once funded. Organisation pays transfer fees.
- Medical/emergency: admin approval, up to KSh 4,000 a month (more needs separate approval), receipt within 7 days.
- Fees: admin approval, paid to the student, receipt required before the next fee payment.
- One active allowance per student. Admin can pause with a reason.
- Server enforces all rules. Atomic balance check, unique payout reference, verified and de-duplicated webhooks. A timeout stays processing; never blindly resend.
- 31 students now; do not hard-code.

PHASES
Prep: verify Phase 0 deployment (read-only). Save these rules to PLAN.md and .kiro/steering/. No secrets or personal data.
1: allowances, ledger, account approval, PIN, audit log. Check the live schema read-only before writing migrations.
2: Paystack TEST mode, local only (mock default; test rejects non sk_test_ keys). Test double taps, repeated webhooks, timeout, low balance, reversal.
3: medical and fee approvals, private receipts, monthly export.
4: student and admin screens, installable PWA. Never cache balances or queue requests offline.
5: live pilot with 5 students, only after Paystack and the director approve.

NOW: do Prep only.
