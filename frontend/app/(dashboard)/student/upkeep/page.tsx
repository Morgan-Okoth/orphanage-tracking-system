'use client';

import { useState } from 'react';
import {
  Alert, Box, Button, Card, CardContent, Chip, Dialog, DialogActions, DialogContent, DialogTitle,
  Stack, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, TextField, Typography, Paper,
} from '@mui/material';
import LockIcon from '@mui/icons-material/Lock';
import PhoneAndroidIcon from '@mui/icons-material/PhoneAndroid';
import AccountBalanceWalletIcon from '@mui/icons-material/AccountBalanceWallet';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import ProtectedRoute from '../../../../components/auth/ProtectedRoute';
import { PayoutStatusChip, SimulatedChip } from '../../../../components/demo/Simulated';
import { allowancesApi, NO_CACHE, type StudentSummary, type WithdrawResult } from '../../../../lib/api/allowances';
import { ApiError } from '../../../../lib/api/client';
import { UserRole } from '../../../../lib/types/user';
import { formatDateTime, formatKes, formatPeriod, ordinal } from '../../../../lib/utils/money';

const errorText = (e: unknown) => (e instanceof ApiError ? e.message : e ? 'Something went wrong. Try again.' : '');
const pinProps = { type: 'password', inputMode: 'numeric' as const, autoComplete: 'off', maxLength: 4, pattern: '[0-9]*' };
const onlyDigits = (v: string) => v.replace(/\D/g, '').slice(0, 4);

/** Why the request button is off. Display only: the server enforces every rule. */
function blockedReason(s: StudentSummary): string | null {
  if (!s.approved) return 'Your account is waiting for admin approval.';
  if (!s.allowance) return 'You do not have an upkeep allowance yet. The admin sets it up.';
  if (s.allowance.status === 'PAUSED') return `Your allowance is paused${s.allowance.pauseReason ? `: ${s.allowance.pauseReason}` : '.'}`;
  if (!s.pin.set) return 'Set your withdrawal PIN first.';
  if (s.pin.locked) return 'Your PIN is locked after too many wrong tries. Ask the admin to reset it.';
  if (!s.payoutNumber.phone) return 'Add your payout number first.';
  if (!s.payoutNumber.verified) return 'Your payout number is waiting for the admin to verify it.';
  if (s.withdrawalThisMonth) return `You have already requested upkeep for ${formatPeriod(s.period)}.`;
  if (!s.window.open) return `Upkeep requests open on the ${ordinal(s.window.startDay)} and close on the ${ordinal(s.window.endDay)} of each month.`;
  if (s.balanceCents <= 0) return 'There is no balance to withdraw.';
  return null;
}

function PinCard({ s }: { s: StudentSummary }) {
  const qc = useQueryClient();
  const [password, setPassword] = useState('');
  const [pin, setPin] = useState('');
  const [pin2, setPin2] = useState('');
  const [changeOpen, setChangeOpen] = useState(false);
  const [cur, setCur] = useState('');
  const [next, setNext] = useState('');

  const setMut = useMutation({
    mutationFn: () => allowancesApi.setPin(password, pin),
    onSuccess: () => {
      setPassword(''); setPin(''); setPin2('');
      qc.invalidateQueries({ queryKey: ['allowance-summary'] });
    },
  });
  const changeMut = useMutation({
    mutationFn: () => allowancesApi.changePin(cur, next),
    onSuccess: () => {
      setChangeOpen(false); setCur(''); setNext('');
      qc.invalidateQueries({ queryKey: ['allowance-summary'] });
    },
  });

  return (
    <Card variant="outlined">
      <CardContent>
        <Stack direction="row" spacing={1} alignItems="center" mb={1}>
          <LockIcon color="primary" />
          <Typography variant="h6">Withdrawal PIN</Typography>
          {s.pin.set && <Chip size="small" color={s.pin.locked ? 'error' : 'success'} label={s.pin.locked ? 'Locked' : 'Set'} />}
        </Stack>
        {!s.pin.set ? (
          <Stack spacing={2} component="form" onSubmit={(e) => { e.preventDefault(); setMut.mutate(); }}>
            <Typography variant="body2" color="text.secondary">
              Choose a 4-digit PIN. You will need it for every withdrawal. Avoid 1234, 0000 and similar.
            </Typography>
            <TextField label="Account password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
            <TextField label="New PIN" value={pin} onChange={(e) => setPin(onlyDigits(e.target.value))} inputProps={pinProps} required />
            <TextField label="Repeat PIN" value={pin2} onChange={(e) => setPin2(onlyDigits(e.target.value))} inputProps={pinProps} required
              error={pin2.length === 4 && pin2 !== pin} helperText={pin2.length === 4 && pin2 !== pin ? 'PINs do not match' : ' '} />
            {setMut.isError && <Alert severity="error">{errorText(setMut.error)}</Alert>}
            <Button type="submit" variant="contained" disabled={!password || pin.length !== 4 || pin !== pin2 || setMut.isPending}>
              Set PIN
            </Button>
          </Stack>
        ) : (
          <Stack spacing={1}>
            <Typography variant="body2" color="text.secondary">
              {s.pin.locked ? 'Too many wrong PINs. Wait 30 minutes or ask the admin to reset it.' : 'Your PIN is set.'}
            </Typography>
            <Box><Button size="small" onClick={() => setChangeOpen(true)} disabled={s.pin.locked}>Change PIN</Button></Box>
          </Stack>
        )}
      </CardContent>
      <Dialog open={changeOpen} onClose={() => setChangeOpen(false)} fullWidth maxWidth="xs">
        <DialogTitle>Change PIN</DialogTitle>
        <DialogContent>
          <Stack spacing={2} mt={1}>
            <TextField label="Current PIN" value={cur} onChange={(e) => setCur(onlyDigits(e.target.value))} inputProps={pinProps} />
            <TextField label="New PIN" value={next} onChange={(e) => setNext(onlyDigits(e.target.value))} inputProps={pinProps} />
            {changeMut.isError && <Alert severity="error">{errorText(changeMut.error)}</Alert>}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setChangeOpen(false)}>Cancel</Button>
          <Button variant="contained" onClick={() => changeMut.mutate()} disabled={cur.length !== 4 || next.length !== 4 || changeMut.isPending}>Change</Button>
        </DialogActions>
      </Dialog>
    </Card>
  );
}

function PayoutNumberCard({ s }: { s: StudentSummary }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [phone, setPhone] = useState('');
  const [pin, setPin] = useState('');
  const mut = useMutation({
    mutationFn: () => allowancesApi.setPayoutNumber(phone, pin),
    onSuccess: () => {
      setOpen(false); setPhone(''); setPin('');
      qc.invalidateQueries({ queryKey: ['allowance-summary'] });
    },
  });
  return (
    <Card variant="outlined">
      <CardContent>
        <Stack direction="row" spacing={1} alignItems="center" mb={1}>
          <PhoneAndroidIcon color="primary" />
          <Typography variant="h6">Payout number</Typography>
          {s.payoutNumber.phone && (
            <Chip size="small" color={s.payoutNumber.verified ? 'success' : 'warning'} label={s.payoutNumber.verified ? 'Verified' : 'Waiting for admin'} />
          )}
        </Stack>
        <Typography variant="body1" mb={1}>{s.payoutNumber.phone ? `+${s.payoutNumber.phone}` : 'No number yet'}</Typography>
        <Typography variant="body2" color="text.secondary" mb={1}>
          Money is sent only to a number the admin has checked with you. A new number must be checked again.
        </Typography>
        <Button size="small" variant="outlined" onClick={() => setOpen(true)} disabled={!s.pin.set || s.pin.locked}>
          {s.payoutNumber.phone ? 'Change number' : 'Add number'}
        </Button>
        {!s.pin.set && <Typography variant="caption" display="block" color="text.secondary">Set your PIN first.</Typography>}
      </CardContent>
      <Dialog open={open} onClose={() => setOpen(false)} fullWidth maxWidth="xs">
        <DialogTitle>Payout number</DialogTitle>
        <DialogContent>
          <Stack spacing={2} mt={1}>
            <TextField label="M-Pesa number" placeholder="0712 345 678" value={phone} onChange={(e) => setPhone(e.target.value)} inputProps={{ inputMode: 'tel' }} />
            <TextField label="PIN" value={pin} onChange={(e) => setPin(onlyDigits(e.target.value))} inputProps={pinProps} />
            {mut.isError && <Alert severity="error">{errorText(mut.error)}</Alert>}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setOpen(false)}>Cancel</Button>
          <Button variant="contained" onClick={() => mut.mutate()} disabled={phone.length < 9 || pin.length !== 4 || mut.isPending}>Save</Button>
        </DialogActions>
      </Dialog>
    </Card>
  );
}

function ResultMessage({ result }: { result: WithdrawResult }) {
  const p = result.payout;
  const amount = formatKes(result.withdrawal.amount_cents);
  if (result.payoutsDisabledReason || !p) {
    return <Alert severity="info">Request received for {amount}. It is queued; payments are not switched on yet, so nothing has been sent.</Alert>;
  }
  const sim = p.simulated ? ' This is a SIMULATED payment: no real money was sent.' : '';
  switch (p.status) {
    case 'PAID': return <Alert severity="success" action={p.simulated ? <SimulatedChip /> : undefined}>{amount} sent to your payout number.{sim}</Alert>;
    case 'AWAITING_FUNDS': return <Alert severity="warning">Request received for {amount}. It will be sent as soon as the organisation has funds.{sim}</Alert>;
    case 'PROCESSING': return <Alert severity="info">{amount} is being processed. Please do not request again; the status will update here.{sim}</Alert>;
    case 'FAILED': return <Alert severity="error">The payment failed ({p.last_error ?? 'unknown reason'}). The money is back in your balance.{sim}</Alert>;
    default: return <Alert severity="info">Request received for {amount}.{sim}</Alert>;
  }
}

function BalanceCard({ s }: { s: StudentSummary }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [pin, setPin] = useState('');
  const [result, setResult] = useState<WithdrawResult | null>(null);
  const mut = useMutation({
    mutationFn: () => allowancesApi.withdraw(pin),
    onSuccess: (r) => {
      setResult(r); setOpen(false); setPin('');
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ['allowance-summary'] });
      qc.invalidateQueries({ queryKey: ['allowance-withdrawals'] });
    },
  });
  const blocked = blockedReason(s);

  return (
    <Card variant="outlined" sx={{ borderColor: 'primary.main' }}>
      <CardContent>
        <Stack direction="row" spacing={1} alignItems="center" mb={1}>
          <AccountBalanceWalletIcon color="primary" />
          <Typography variant="h6">Upkeep</Typography>
          {s.allowance && <Chip size="small" label={s.allowance.status === 'ACTIVE' ? 'Active' : 'Paused'} color={s.allowance.status === 'ACTIVE' ? 'success' : 'warning'} />}
        </Stack>
        <Typography variant="overline" color="text.secondary">Available to withdraw</Typography>
        <Typography variant="h3" fontWeight={700} data-testid="balance">{formatKes(s.balanceCents)}</Typography>
        <Typography variant="body2" color="text.secondary" mb={2}>
          Includes any unused money from earlier months. You take the whole amount in one request, once a month,
          between the {ordinal(s.window.startDay)} and the {ordinal(s.window.endDay)}.
          {' '}The window is {s.window.open ? <strong>open now</strong> : 'closed now'}.
        </Typography>
        {result && <Box mb={2}><ResultMessage result={result} /></Box>}
        {blocked && <Alert severity="info" sx={{ mb: 2 }}>{blocked}</Alert>}
        <Button fullWidth size="large" variant="contained" disabled={!s.canWithdraw || mut.isPending} onClick={() => { mut.reset(); setOpen(true); }}>
          Request {formatKes(s.balanceCents)}
        </Button>
      </CardContent>
      <Dialog open={open} onClose={() => !mut.isPending && setOpen(false)} fullWidth maxWidth="xs">
        <DialogTitle>Confirm upkeep request</DialogTitle>
        <DialogContent>
          <Typography mb={2}>
            Send <strong>{formatKes(s.balanceCents)}</strong> to <strong>+{s.payoutNumber.phone}</strong>?
          </Typography>
          <TextField autoFocus fullWidth label="PIN" value={pin} onChange={(e) => setPin(onlyDigits(e.target.value))} inputProps={pinProps} />
          {mut.isError && <Alert severity="error" sx={{ mt: 2 }}>{errorText(mut.error)}</Alert>}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setOpen(false)} disabled={mut.isPending}>Cancel</Button>
          {/* Disabled while sending, so a double tap cannot fire twice (the server also rejects duplicates). */}
          <Button variant="contained" onClick={() => mut.mutate()} disabled={pin.length !== 4 || mut.isPending}>
            {mut.isPending ? 'Sending…' : 'Confirm'}
          </Button>
        </DialogActions>
      </Dialog>
    </Card>
  );
}

function History() {
  const { data, isLoading } = useQuery({ queryKey: ['allowance-withdrawals'], queryFn: allowancesApi.withdrawals, ...NO_CACHE });
  return (
    <Card variant="outlined">
      <CardContent>
        <Typography variant="h6" mb={1}>History</Typography>
        {isLoading ? <Typography variant="body2">Loading…</Typography> : !data?.length ? (
          <Typography variant="body2" color="text.secondary">No upkeep requests yet.</Typography>
        ) : (
          <TableContainer component={Paper} variant="outlined">
            <Table size="small">
              <TableHead>
                <TableRow><TableCell>Month</TableCell><TableCell>Amount</TableCell><TableCell>Status</TableCell><TableCell>Requested</TableCell></TableRow>
              </TableHead>
              <TableBody>
                {data.map((w) => (
                  <TableRow key={w.id}>
                    <TableCell>{formatPeriod(w.period)}</TableCell>
                    <TableCell>{formatKes(w.amount_cents)}</TableCell>
                    <TableCell>
                      <PayoutStatusChip status={w.payout_status} simulated={w.simulated} />
                      {w.payout_status === 'FAILED' && <Typography variant="caption" display="block" color="text.secondary">Returned to balance</Typography>}
                    </TableCell>
                    <TableCell>{formatDateTime(w.created_at)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </CardContent>
    </Card>
  );
}

export default function StudentUpkeepPage() {
  const { data, isLoading, error } = useQuery({ queryKey: ['allowance-summary'], queryFn: allowancesApi.summary, ...NO_CACHE });
  return (
    <ProtectedRoute allowedRoles={[UserRole.STUDENT]}>
      <Box maxWidth={640} mx="auto">
        <Typography variant="h5" fontWeight={700} mb={2}>My upkeep</Typography>
        {isLoading && <Typography>Loading…</Typography>}
        {error && <Alert severity="error">Could not load your balance. Check your connection and try again. Balances are never shown offline.</Alert>}
        {data && (
          <Stack spacing={2}>
            <BalanceCard s={data} />
            <PinCard s={data} />
            <PayoutNumberCard s={data} />
            <History />
          </Stack>
        )}
      </Box>
    </ProtectedRoute>
  );
}
