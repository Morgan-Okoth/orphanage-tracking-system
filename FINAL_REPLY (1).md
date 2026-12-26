This replaces all earlier prompts, plans and replies. If anything conflicts, this file wins.

GOALS
1. Low transaction cost.
2. No delayed upkeep: once the account is funded, students are paid without the admin sending money.

USERS
31 adult university and TVET students today (may reach 60; do not hard-code). ONE admin.

RULES
- Upkeep: KSh 6,000 per active student per month, one withdrawal a month, no admin approval, no receipt. Student requests with a PIN and Paystack pays their verified M-Pesa number.
- Window: 6th to 13th (Africa/Nairobi); admin can change it with notice. Unrequested money carries over.
- Medical/emergency: request with reason, admin approval, then automatic payout. Up to KSh 4,000 a month; more needs a separate approval. Receipt within 7 days.
- Fees: request with fee statement, admin approval, paid to the student. Receipt required before the next fee payment.
- Admin can pause a student with a recorded reason. One active allowance per student.
- Low balance: show "awaiting funds". Warn the admin before the 6th if funds cannot cover all due upkeep and transfer fees.
- App: installable PWA from the existing frontend.

SAFETY
- Server enforces all rules. Atomic balance check. Unique payout reference.
- Save the withdrawal before calling Paystack. A timeout stays "processing" and is verified, never blindly resent.
- Verify webhook signatures, ignore duplicates, handle failures and reversals.
- Payout number is verified by the admin, and again after any change.
- Audit log, notification for every payment, monthly export for a view-only person.
- Never cache balances or API data; never queue requests offline.

PHASES
0. Disable the old payout endpoint; fix payment read access checks, duplicate webhooks, public stats, service worker caching, offline drafts on logout.
1. Allowances and ledger.
2. Paystack TEST mode, local only, reusing the existing Paystack code.
3. Approvals for medical and fees, receipts.
4. Screens and PWA.
5. Live pilot with 5 students, only after I confirm the Paystack account is approved.

PAYSTACK TEST MODE (phase 2)
- Modes: mock (default), test, live. Test mode rejects any key not starting sk_test_.
- Key lives in workers/.dev.vars; confirm it is gitignored. Never print keys.
- Test double taps, repeated webhooks, timeout, insufficient balance and reversal.

NOW
Do Phase 0 only, with tests. Then stop and report what changed, the test results and what you could not verify. Show an updated plan for the later phases. Do not start Phase 1, deploy, change production secrets or data, or send real money.
