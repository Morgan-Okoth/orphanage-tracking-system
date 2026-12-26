Read PLAN.md, the database schema and the current payment code first. Do not edit any files yet.

GOAL
Replace per-withdrawal admin approval with admin-approved allowances per beneficiary.

RULES
- Upkeep: KSh 6,000 a month. Withdraw any time, in parts. No approval, no receipt. Unused money rolls over until the allowance end date.
- Medical/emergency: up to KSh 4,000 a month, paid instantly with a stated reason. Receipt due within 7 days. No rollover. If a receipt is missing or rejected, the next medical withdrawal needs admin approval.
- Larger emergencies: one-off admin approval, receipt required.
- Fees: admin approves an amount per term from an uploaded fee statement. Pay the school directly. Receipt required. The next fee payment is blocked until the receipt is verified.
- Limits are admin settings. Log who changed them and when.

SAFETY
- Enforce every rule on the server.
- Check the balance and create the withdrawal atomically in D1.
- Use an idempotency key on every payout.
- processing and under_review reduce the balance. Restore it only on confirmed failure.
- Verify webhooks and ignore duplicates.
- Block payouts the funded wallet cannot cover.
- Changing a payout number freezes withdrawals until an admin verifies it.
- Store receipts privately and flag reused files.
- Do not send real payments during development.

FIRST OUTPUT
1. How the current flow works, with file and line references.
2. Schema changes and a migration that keeps existing data.
3. Phased plan with tests for each phase.
4. Anything unclear or unsupported by IntaSend, including school payments.
Then stop and wait for my approval.
