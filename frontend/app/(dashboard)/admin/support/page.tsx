'use client';

import { useState } from 'react';
import {
  Alert, Box, Button, Card, CardContent, Chip, Dialog, DialogActions, DialogContent, DialogTitle, Stack, TextField, Typography,
} from '@mui/material';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import ProtectedRoute from '../../../../components/auth/ProtectedRoute';
import { NO_CACHE } from '../../../../lib/api/allowances';
import { ApiError, openPrivateFile } from '../../../../lib/api/client';
import { supportApi, type QueueItem } from '../../../../lib/api/support';
import { UserRole } from '../../../../lib/types/user';
import { formatDateTime, formatKes } from '../../../../lib/utils/money';

const errorText = (e: unknown) => (e instanceof ApiError ? e.message : 'Something went wrong. Try again.');
const kindLabel = (k: string) => (k === 'MEDICAL' ? 'Medical' : 'School fees');

type Dialog =
  | { kind: 'approve'; item: QueueItem; overCap: boolean }
  | { kind: 'reject'; item: QueueItem }
  | { kind: 'rejectDoc'; item: QueueItem }
  | null;

function ItemCard({ item, onAction }: { item: QueueItem; onAction: (d: Dialog) => void }) {
  const qc = useQueryClient();
  const [err, setErr] = useState('');
  const accept = useMutation({
    mutationFn: () => supportApi.review(item.id, 'ACCEPTED'),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['support-queue'] }),
    onError: (e) => setErr(errorText(e)),
  });
  const who = `${item.first_name} ${item.last_name}`;
  const open = (id: string) => openPrivateFile(supportApi.documentPath(id)).catch((e) => setErr(errorText(e)));

  let header: React.ReactNode;
  let body: React.ReactNode;
  let actions: React.ReactNode;
  if (item.type === 'RECEIPT_OVERDUE' || item.type === 'RECEIPT_DUE') {
    const overdue = item.type === 'RECEIPT_OVERDUE';
    header = <Chip size="small" color={overdue ? 'error' : 'default'} label={overdue ? 'Receipt overdue' : 'Receipt not yet in'} />;
    body = (
      <Typography variant="body2">
        {kindLabel(item.kind)} payment of {formatKes(item.amount_cents)} on {formatDateTime(item.paid_at)}.
        {item.receipt_due_at ? ` Due ${formatDateTime(item.receipt_due_at)}.` : ' Needed before the next fee payment.'}
        {item.receipt_status === 'REJECTED' ? ' The last receipt was not accepted.' : ''}
      </Typography>
    );
  } else if (item.type === 'DOCUMENT') {
    header = (
      <>
        <Chip size="small" color="info" label={item.doc_type === 'STATEMENT' ? 'Fee statement to check' : 'Receipt to check'} />
        {item.duplicate && <Chip size="small" color="warning" label={item.duplicate_other_student ? 'Possible duplicate (another student)' : 'Possible duplicate'} />}
      </>
    );
    body = (
      <Typography variant="body2">
        {kindLabel(item.kind)} · {formatKes(item.amount_cents)} · uploaded {formatDateTime(item.uploaded_at)} ·{' '}
        <Button size="small" onClick={() => open(item.id)}>Open {item.file_name}</Button>
        {item.duplicate && <Typography variant="caption" display="block" color="warning.main">The same file was uploaded before. Check it is not being reused.</Typography>}
      </Typography>
    );
    actions = (
      <>
        <Button size="small" variant="contained" color="success" onClick={() => accept.mutate()} disabled={accept.isPending}>Accept</Button>
        <Button size="small" variant="outlined" color="error" onClick={() => onAction({ kind: 'rejectDoc', item })}>Reject</Button>
      </>
    );
  } else {
    const overCap = !!item.over_cap_now;
    header = (
      <>
        <Chip size="small" color="primary" label={`${kindLabel(item.kind)} request`} />
        {overCap && <Chip size="small" color="warning" label="Over monthly limit" />}
        {item.needs_statement && <Chip size="small" color="warning" label="No fee statement yet" />}
        {!item.payout_verified && <Chip size="small" color="error" label="Payout number not verified" />}
      </>
    );
    body = (
      <>
        <Typography variant="body2" mb={0.5}>{item.reason}</Typography>
        <Typography variant="caption" color="text.secondary">
          {formatKes(item.amount_cents)} · requested {formatDateTime(item.created_at)}
          {item.kind === 'MEDICAL' && ` · already approved this month ${formatKes(item.medical_used_cents)} of ${formatKes(item.cap_cents)}`}
        </Typography>
      </>
    );
    actions = (
      <>
        <Button size="small" variant="contained" onClick={() => onAction({ kind: 'approve', item, overCap })} disabled={item.needs_statement || !item.payout_verified}>
          {overCap ? 'Approve over limit…' : 'Approve and pay'}
        </Button>
        <Button size="small" variant="outlined" color="error" onClick={() => onAction({ kind: 'reject', item })}>Reject</Button>
      </>
    );
  }
  return (
    <Card variant="outlined" data-testid={`queue-${item.type}-${item.id}`} sx={item.type === 'RECEIPT_OVERDUE' ? { borderColor: 'error.main' } : undefined}>
      <CardContent>
        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" mb={1}>
          <Typography variant="subtitle1" fontWeight={700}>{who}</Typography>
          {header}
        </Stack>
        {body}
        {actions && <Stack direction="row" spacing={1} mt={1.5}>{actions}</Stack>}
        {err && <Alert severity="error" sx={{ mt: 1 }} onClose={() => setErr('')}>{err}</Alert>}
      </CardContent>
    </Card>
  );
}

export default function AdminSupportPage() {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({ queryKey: ['support-queue'], queryFn: supportApi.queue, ...NO_CACHE });
  const [dialog, setDialog] = useState<Dialog>(null);
  const [text, setText] = useState('');
  const [done, setDone] = useState<string>('');
  const refresh = () => {
    for (const k of ['support-queue', 'funding', 'payouts']) qc.invalidateQueries({ queryKey: [k] });
  };
  const act = useMutation({
    mutationFn: async (d: NonNullable<Dialog>) => {
      if (d.kind === 'approve') return supportApi.approve(d.item.id, d.overCap ? { overCapNote: text.trim() } : { note: text.trim() || undefined });
      if (d.kind === 'reject') return supportApi.reject(d.item.id, text.trim());
      return supportApi.review(d.item.id, 'REJECTED', text.trim());
    },
    onSuccess: (res, d) => {
      const name = `${d.item.first_name} ${d.item.last_name}`;
      if (d.kind === 'approve') {
        const r = res as { payout: { status: string; simulated: number } | null; payoutsDisabledReason: string | null };
        setDone(r.payoutsDisabledReason || !r.payout
          ? `Approved ${name}. Payments are not switched on, so it is queued.`
          : `Approved ${name}. Payment ${r.payout.status === 'PAID' ? 'sent' : r.payout.status.toLowerCase().replace('_', ' ')}${r.payout.simulated ? ' (SIMULATED)' : ''}.`);
      } else setDone(`Done: ${name}.`);
      setDialog(null);
      setText('');
      refresh();
    },
  });

  const needsText = dialog && (dialog.kind !== 'approve' || dialog.overCap);
  const minLen = dialog?.kind === 'approve' ? 5 : 3;

  return (
    <ProtectedRoute allowedRoles={[UserRole.ADMIN_LEVEL_1, UserRole.SUPERADMIN]}>
      <Box maxWidth={900}>
        <Typography variant="h5" fontWeight={700} mb={1}>Medical and fees</Typography>
        <Typography variant="body2" color="text.secondary" mb={2}>
          Overdue receipts first, then documents to check, then requests to decide. Upkeep never appears here: it needs no approval.
        </Typography>
        {data && (
          <Stack direction="row" spacing={1} mb={2} flexWrap="wrap">
            <Chip color={data.counts.overdueReceipts ? 'error' : 'default'} label={`${data.counts.overdueReceipts} overdue receipts`} />
            <Chip label={`${data.counts.documents} documents`} />
            <Chip label={`${data.counts.requests} requests`} />
          </Stack>
        )}
        {done && <Alert severity="success" sx={{ mb: 2 }} onClose={() => setDone('')}>{done}</Alert>}
        {isLoading ? <Typography>Loading…</Typography> : !data?.items.length ? (
          <Typography color="text.secondary">Nothing waiting.</Typography>
        ) : (
          <Stack spacing={1.5}>
            {data.items.map((item) => <ItemCard key={`${item.type}-${item.id}`} item={item} onAction={(d) => { setText(''); act.reset(); setDialog(d); }} />)}
          </Stack>
        )}
      </Box>
      <Dialog open={!!dialog} onClose={() => setDialog(null)} fullWidth maxWidth="sm">
        {dialog && (
          <>
            <DialogTitle>
              {dialog.kind === 'approve' ? (dialog.overCap ? 'Separate approval: over the monthly medical limit' : 'Approve and pay')
                : dialog.kind === 'reject' ? 'Reject request' : 'Reject document'}
            </DialogTitle>
            <DialogContent>
              <Typography variant="body2" mb={2}>
                {dialog.item.first_name} {dialog.item.last_name} · {kindLabel(dialog.item.kind)} · {formatKes(dialog.item.amount_cents)}
              </Typography>
              {dialog.kind === 'approve' && dialog.overCap && (
                <Alert severity="warning" sx={{ mb: 2 }}>
                  Already approved this month: {formatKes(dialog.item.medical_used_cents)} of {formatKes(dialog.item.cap_cents)}.
                  This is a separate approval and your note is recorded.
                </Alert>
              )}
              <TextField
                autoFocus fullWidth multiline minRows={2}
                label={dialog.kind === 'approve' ? (dialog.overCap ? 'Why is the extra amount approved?' : 'Note (optional)') : 'Reason (the student sees this)'}
                value={text} onChange={(e) => setText(e.target.value)}
              />
              {act.isError && <Alert severity="error" sx={{ mt: 2 }}>{errorText(act.error)}</Alert>}
            </DialogContent>
            <DialogActions>
              <Button onClick={() => setDialog(null)}>Cancel</Button>
              <Button
                variant="contained"
                color={dialog.kind === 'approve' ? 'primary' : 'error'}
                disabled={act.isPending || (!!needsText && text.trim().length < minLen)}
                onClick={() => act.mutate(dialog)}
              >
                {dialog.kind === 'approve' ? (dialog.overCap ? 'Approve over limit' : 'Approve') : 'Reject'}
              </Button>
            </DialogActions>
          </>
        )}
      </Dialog>
    </ProtectedRoute>
  );
}
