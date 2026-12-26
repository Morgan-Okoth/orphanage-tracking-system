FINAL_REPLY.md still applies. Verify Phase 0 before I commit it.

DO NOW
1. Run the duplicate and simultaneous webhook tests against local D1, not mocks.
2. Confirm that /payments/initiate is disabled and that a student cannot read another student's payment.
3. Summarise the 31 edited files and flag any change outside Phase 0.
4. Report what passed, what failed and what you could not verify. Give me the exact commit and deploy commands for Workers and frontend, but do not run them.

ANSWERS FOR LATER PHASES
1. Money missed in the 6th to 13th window carries over to the next window. The admin can extend a window.
2. The organisation pays the transfer fee. The student receives the full KSh 6,000.
3. View-only person: not yet named. Use a monthly export with no login.
4. Fix the 11 failing frontend tests in a separate task and commit. Delete one only if what it tests no longer exists.

ADD TO THE PHASE 1 PLAN: ACCOUNT APPROVAL
- Only a student who has registered AND been approved by the admin may request or receive any money: upkeep, medical, emergency or fees.
- Enforce this on the server at every request and again just before payout.
- Pending, rejected and suspended accounts get nothing. Paused students and unverified payout numbers are blocked from payment too.
- Before approving, the admin checks the student against the organisation's list, current proof of enrolment and ownership of the M-Pesa number. Record who approved and when.
- Lapsed enrolment pauses the account.
- Add tests for each blocked state.

CORRECTION TO YOUR PHASE 1 PLAN
Upkeep is paid automatically only after the student requests it. Never send it to everyone on the 6th.

DO NOT
Commit, deploy, start Phase 1, change production data or secrets, or send money.
