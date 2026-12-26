Read PLAN.md, your earlier allowance plan if available, the schema, the payment code and the frontend. Do not edit any files yet. Where this file differs from earlier instructions, this file wins.

CONTEXT
20 to 60 adult university and TVET students. They withdraw for themselves. The app is an installable PWA built from the existing web frontend, not a native app.

ALLOWANCE RULES
- Upkeep: KSh 6,000 a month, no receipt. Unused money rolls over until the allowance end date. Admin-configurable limits: at most 2 withdrawals a month, minimum KSh 500 (or the remaining balance if lower).
- Medical/emergency: up to KSh 4,000 a month with a reason. Receipt due in 7 days. No rollover. A missing or rejected receipt means the next medical withdrawal needs admin approval.
- Larger emergencies: one-off admin approval and a receipt.
- Fees: approved per term or semester from a fee statement, paid to the school, receipt required before the next fee payment.
- One ACTIVE allowance per student, enforced in the database.
- Proof of enrolment each term or semester. If it lapses, pause the allowance for review.
- Each student has their own dates and fee periods.

SAFETY
- Server enforces all rules. Atomic balance check, idempotency keys, verified and de-duplicated webhooks.
- processing and under_review reduce the balance.
- Withdrawals need a PIN or one-time code with limited attempts.
- Changing a payout number freezes withdrawals until an admin verifies it.
- One person cannot both approve an allowance and verify its payout number.
- Payouts stay mocked until I confirm the organisation's payment account. No real money.

PWA
- Web manifest, icons, service worker, install prompt, iPhone "Add to Home Screen" instructions.
- Cache only static files. Never cache balances, receipts, personal data or authenticated API responses.
- Never queue or auto-retry withdrawals offline.
- Show processing status clearly and block double taps.
- Prompt users to update when a new version is available.
- Mobile-first screens that work on slow connections.

ADMIN
- Review queue with overdue receipts first.
- Monthly and yearly summaries per student.

ORDER
Phase 0: fix risks in the live payment flow. Then allowances and ledger, payouts with a mock, receipts and fees, screens, PWA, and a 5-student pilot for one month.

OUTPUT
An updated phased plan with tests for each phase, and your open questions. Then wait for my approval.
