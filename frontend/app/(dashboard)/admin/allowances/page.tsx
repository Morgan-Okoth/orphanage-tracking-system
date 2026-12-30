'use client';

import { useEffect, useState } from 'react';
import {
  Alert, Box, Button, Card, CardContent, Chip, Dialog, DialogActions, DialogContent, DialogTitle, Grid,
  Paper, Stack, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, TextField, Typography,
} from '@mui/material';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import ProtectedRoute from '../../../../components/auth/ProtectedRoute';
import { SimulatedChip, useDemoStatus } from '../../../../components/demo/Simulated';
import { allowancesApi, NO_CACHE, type AdminStudentRow, type Funding } from '../../../../lib/api/allowances';
import { ApiError } from '../../../../lib/api/client';
import { UserRole } from '../../../../lib/types/user';
import { formatKes, ordinal } from '../../../../lib/utils/money';

const ADMIN = [UserRole.ADMIN_LEVEL_1, UserRole.SUPERADMIN];
const errorText = (e: unknown) => (e instanceof ApiError ? e.message : 'Something went wrong. Try again.');

type Prompt =
  | { kind: 'verify'; s: AdminStudentRow }
  | { kind: 'unverify' | 'pause' | 'resetPin'; s: AdminStudentRow }
  | null;

const PROMPT_TEXT = {
  verify: { title: 'Verify payout number', label: 'Number you confirmed with the student', help: 'Call or meet the student and type the number they confirm. It must match the number on file.', button: 'Verify' },
  unverify: { title: 'Remove verification', label: 'Reason', help: 'Withdrawals stop until the number is verified again.', button: 'Remove' },
  pause: { title: 'Pause allowance', label: 'Reason (the student sees this)', help: 'No new months are credited while paused. The current balance stays.', button: 'Pause' },
  resetPin: { title: 'Reset PIN', label: 'Reason', help: 'The student sets a new PIN with their account password.', button: 'Reset PIN' },
} as const;

function FundingCard() {
  const { data: f } = useQuery({ queryKey: ['funding'], queryFn: allowancesApi.funding, ...NO_CACHE });
  if (!f) return null;
  const sev = ({ OK: 'success', LOW: 'warning', SHORTFALL: 'error', DISABLED: 'info' } as const)[f.level];
  const msg: Record<Funding['level'], string> = {
    OK: 'Enough funds for queued payouts and this month’s upkeep.',
    LOW: `Enough for what is queued, but ${formatKes(f.shortfallMonthCents)} short if every student withdraws this month.`,
    SHORTFALL: `${formatKes(f.shortfallNowCents)} short for payouts already waiting. ${f.awaitingFundsCount} payout(s) are waiting for funds.`,
    DISABLED: 'Payments are not switched on. Requests are recorded and queued; nothing is sent.',
  };
  return (
    <Card variant="outlined">
      <CardContent>
        <Stack direction="row" spacing={1} alignItems="center" mb={1}>
          <Typography variant="h6">Funding</Typography>
          {f.simulated && <SimulatedChip />}
        </Stack>
        <Alert severity={sev} sx={{ mb: 2 }} data-testid="funding-level">{msg[f.level]}</Alert>
        <Grid container spacing={2}>
          {[
            ['Available', formatKes(f.balanceCents)],
            ['Queued now', formatKes(f.queuedCents)],
            [`Upkeep due this month (${f.upkeepStudentsWithBalance})`, formatKes(f.upkeepDueThisMonthCents)],
            ['Processing', String(f.processingCount)],
          ].map(([k, v]) => (
            <Grid item xs={6} md={3} key={k}>
              <Typography variant="caption" color="text.secondary">{k}</Typography>
              <Typography variant="subtitle1" fontWeight={700}>{v}</Typography>
            </Grid>
          ))}
        </Grid>
        <Typography variant="caption" color="text.secondary">Figures include transfer fees, which the organisation pays.</Typography>
      </CardContent>
    </Card>
  );
}

function SettingsCard() {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ['allowance-settings'], queryFn: allowancesApi.settings, ...NO_CACHE });
  const [amount, setAmount] = useState('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  useEffect(() => {
    if (data) {
      setAmount(String(data.upkeepMonthlyKes)); setStart(String(data.windowStartDay)); setEnd(String(data.windowEndDay));
    }
  }, [data]);
  const mut = useMutation({
    mutationFn: () => allowancesApi.updateSettings({ upkeepMonthlyKes: Number(amount), windowStartDay: Number(start), windowEndDay: Number(end) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['allowance-settings'] }),
  });
  return (
    <Card variant="outlined">
      <CardContent>
        <Typography variant="h6" mb={1}>Upkeep settings</Typography>
        {data && (
          <Typography variant="body2" color="text.secondary" mb={2}>
            Now: {formatKes(data.upkeepMonthlyCents)} a month, requests from the {ordinal(data.windowStartDay)} to the {ordinal(data.windowEndDay)} (Nairobi time).
            A new amount applies to months credited after the change.
          </Typography>
        )}
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
          <TextField label="Monthly amount (KSh)" value={amount} onChange={(e) => setAmount(e.target.value.replace(/\D/g, ''))} inputProps={{ inputMode: 'numeric' }} />
          <TextField label="Window opens (day)" value={start} onChange={(e) => setStart(e.target.value.replace(/\D/g, ''))} inputProps={{ inputMode: 'numeric' }} />
          <TextField label="Window closes (day)" value={end} onChange={(e) => setEnd(e.target.value.replace(/\D/g, ''))} inputProps={{ inputMode: 'numeric' }} />
        </Stack>
        {mut.isError && <Alert severity="error" sx={{ mt: 2 }}>{errorText(mut.error)}</Alert>}
        {mut.isSuccess && <Alert severity="success" sx={{ mt: 2 }}>Saved.</Alert>}
        <Button sx={{ mt: 2 }} variant="contained" onClick={() => mut.mutate()} disabled={!amount || !start || !end || mut.isPending}>Save settings</Button>
      </CardContent>
    </Card>
  );
}

function DemoControls() {
  const qc = useQueryClient();
  const { data: demo } = useDemoStatus();
  const [date, setDate] = useState('');
  const [floatKes, setFloatKes] = useState('');
  const refresh = () => {
    for (const k of ['demo-status', 'admin-students', 'funding', 'payouts']) qc.invalidateQueries({ queryKey: [k] });
  };
  const clock = useMutation({ mutationFn: () => allowancesApi.setDemoDate(date), onSuccess: refresh });
  const reset = useMutation({ mutationFn: () => allowancesApi.resetDemoClock(), onSuccess: refresh });
  const fl = useMutation({ mutationFn: () => allowancesApi.setDemoFloat(Number(floatKes)), onSuccess: refresh });
  if (!demo?.demo) return null;
  return (
    <Card variant="outlined" sx={{ borderColor: '#b71c1c', borderWidth: 2 }}>
      <CardContent>
        <Stack direction="row" spacing={1} alignItems="center" mb={1}>
          <Typography variant="h6">Demo controls</Typography>
          <SimulatedChip />
        </Stack>
        <Typography variant="body2" color="text.secondary" mb={2}>
          Local demo only. Demo date is now the {ordinal(demo.nairobiDay ?? 0)} ({demo.period}).
          Move it into the window to show a request, or lower the simulated float to show “waiting for funds”.
        </Typography>
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} alignItems={{ sm: 'center' }}>
          <TextField type="date" label="Demo date" value={date} onChange={(e) => setDate(e.target.value)} InputLabelProps={{ shrink: true }} />
          <Button variant="outlined" onClick={() => clock.mutate()} disabled={!date || clock.isPending}>Set date</Button>
          <Button onClick={() => reset.mutate()} disabled={reset.isPending}>Use real date</Button>
        </Stack>
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} alignItems={{ sm: 'center' }} mt={2}>
          <TextField label="Simulated float (KSh)" value={floatKes} onChange={(e) => setFloatKes(e.target.value.replace(/\D/g, ''))} inputProps={{ inputMode: 'numeric' }} />
          <Button variant="outlined" onClick={() => fl.mutate()} disabled={!floatKes || fl.isPending}>Set float</Button>
        </Stack>
        {[clock, reset, fl].some((m) => m.isError) && <Alert severity="error" sx={{ mt: 2 }}>{errorText([clock, reset, fl].find((m) => m.isError)?.error)}</Alert>}
      </CardContent>
    </Card>
  );
}

function StudentStatus({ s }: { s: AdminStudentRow }) {
  const chips: Array<[string, 'default' | 'success' | 'warning' | 'error' | 'info']> = [];
  if (s.account_status === 'PENDING') chips.push(['Awaiting approval', 'warning']);
  else if (s.account_status !== 'ACTIVE') chips.push([s.account_status.toLowerCase(), 'error']);
  else if (!s.approved) chips.push(['Needs approval confirmation', 'warning']);
  else chips.push(['Approved', 'success']);
  if (s.account_status === 'ACTIVE') {
    chips.push(s.pin_locked ? ['PIN locked', 'error'] : s.pin_set ? ['PIN set', 'default'] : ['No PIN', 'default']);
    chips.push(s.payout_verified ? ['Number verified', 'success'] : s.payout_phone ? ['Number to verify', 'warning'] : ['No number', 'default']);
    if (s.allowance_status) chips.push([s.allowance_status === 'ACTIVE' ? 'Allowance active' : 'Paused', s.allowance_status === 'ACTIVE' ? 'success' : 'warning']);
  }
  return (
    <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap' }}>
      {chips.map(([l, c]) => <Chip key={l} size="small" label={l} color={c} variant={c === 'default' ? 'outlined' : 'filled'} />)}
      {s.pause_reason && <Typography variant="caption" width="100%" color="text.secondary">Paused: {s.pause_reason}</Typography>}
    </Box>
  );
}

function StudentsTable() {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({ queryKey: ['admin-students'], queryFn: allowancesApi.students, ...NO_CACHE });
  const [prompt, setPrompt] = useState<Prompt>(null);
  const [value, setValue] = useState('');
  const [lastError, setLastError] = useState('');

  const act = useMutation({
    mutationFn: async (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => {
      setPrompt(null); setValue(''); setLastError('');
      for (const k of ['admin-students', 'funding']) qc.invalidateQueries({ queryKey: [k] });
    },
    onError: (e) => setLastError(errorText(e)),
  });

  const submitPrompt = () => {
    if (!prompt) return;
    const s = prompt.s;
    const fn = {
      verify: () => allowancesApi.verifyNumber(s.id, value),
      unverify: () => allowancesApi.unverifyNumber(s.id, value),
      pause: () => allowancesApi.pause(s.allowance_id!, value),
      resetPin: () => allowancesApi.resetPin(s.id, value),
    }[prompt.kind];
    act.mutate(fn);
  };

  const actions = (s: AdminStudentRow) => {
    const b: Array<[string, () => void, 'contained' | 'outlined' | 'text']> = [];
    const run = (fn: () => Promise<unknown>) => () => act.mutate(fn);
    const ask = (kind: NonNullable<Prompt>['kind']) => () => { setValue(kind === 'verify' ? s.payout_phone ?? '' : ''); setLastError(''); setPrompt({ kind, s } as Prompt); };
    if (s.account_status === 'PENDING') b.push(['Approve account', run(() => allowancesApi.approveAccount(s.id)), 'contained']);
    if (s.account_status === 'ACTIVE' && !s.approved) b.push(['Confirm approval', run(() => allowancesApi.confirmApproval(s.id)), 'contained']);
    if (s.account_status === 'ACTIVE') {
      if (s.payout_phone && !s.payout_verified) b.push(['Verify number', ask('verify'), 'contained']);
      if (s.approved && !s.allowance_id) b.push(['Create allowance', run(() => allowancesApi.createAllowance(s.id)), 'contained']);
      if (s.allowance_status === 'ACTIVE') b.push(['Pause', ask('pause'), 'outlined']);
      if (s.allowance_status === 'PAUSED') b.push(['Resume', run(() => allowancesApi.resume(s.allowance_id!)), 'contained']);
      if (s.payout_verified) b.push(['Unverify number', ask('unverify'), 'text']);
      if (s.pin_set) b.push(['Reset PIN', ask('resetPin'), 'text']);
    }
    return b;
  };

  const t = prompt ? PROMPT_TEXT[prompt.kind] : null;
  return (
    <Card variant="outlined">
      <CardContent>
        <Typography variant="h6" mb={1}>Students</Typography>
        {lastError && !prompt && <Alert severity="error" sx={{ mb: 2 }} onClose={() => setLastError('')}>{lastError}</Alert>}
        {isLoading ? <Typography>Loading…</Typography> : (
          <TableContainer component={Paper} variant="outlined">
            <Table size="small">
              <TableHead>
                <TableRow><TableCell>Student</TableCell><TableCell>Status</TableCell><TableCell>Payout number</TableCell><TableCell>Balance</TableCell><TableCell>Actions</TableCell></TableRow>
              </TableHead>
              <TableBody>
                {(data ?? []).map((s) => (
                  <TableRow key={s.id} data-testid={`student-${s.id}`}>
                    <TableCell><Typography fontWeight={600}>{s.first_name} {s.last_name}</Typography><Typography variant="caption" color="text.secondary">{s.email}</Typography></TableCell>
                    <TableCell><StudentStatus s={s} /></TableCell>
                    <TableCell>{s.payout_phone ? `+${s.payout_phone}` : '—'}</TableCell>
                    <TableCell>{s.balance_cents === null ? '—' : formatKes(s.balance_cents)}</TableCell>
                    <TableCell>
                      <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
                        {actions(s).map(([label, onClick, variant]) => (
                          <Button key={label} size="small" variant={variant} onClick={onClick} disabled={act.isPending}>{label}</Button>
                        ))}
                      </Box>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
        <Typography variant="caption" color="text.secondary" display="block" mt={1}>
          Upkeep needs no approval per request: once a student is approved, verified and has an allowance, they request it themselves in the window.
        </Typography>
      </CardContent>
      <Dialog open={!!prompt} onClose={() => setPrompt(null)} fullWidth maxWidth="xs">
        {t && prompt && (
          <>
            <DialogTitle>{t.title}: {prompt.s.first_name} {prompt.s.last_name}</DialogTitle>
            <DialogContent>
              <Typography variant="body2" color="text.secondary" mb={2}>{t.help}</Typography>
              <TextField autoFocus fullWidth label={t.label} value={value} onChange={(e) => setValue(e.target.value)} />
              {lastError && <Alert severity="error" sx={{ mt: 2 }}>{lastError}</Alert>}
            </DialogContent>
            <DialogActions>
              <Button onClick={() => setPrompt(null)}>Cancel</Button>
              <Button variant="contained" onClick={submitPrompt} disabled={value.trim().length < 3 || act.isPending}>{t.button}</Button>
            </DialogActions>
          </>
        )}
      </Dialog>
    </Card>
  );
}

export default function AdminAllowancesPage() {
  return (
    <ProtectedRoute allowedRoles={ADMIN}>
      <Box>
        <Typography variant="h5" fontWeight={700} mb={2}>Allowances</Typography>
        <Stack spacing={2}>
          <DemoControls />
          <FundingCard />
          <StudentsTable />
          <SettingsCard />
        </Stack>
      </Box>
    </ProtectedRoute>
  );
}
