'use client';

import { useRef, useState } from 'react';
import {
  Alert, Box, Button, Card, CardContent, Chip, MenuItem, Stack, TextField, Typography,
} from '@mui/material';
import LocalHospitalIcon from '@mui/icons-material/LocalHospital';
import SchoolIcon from '@mui/icons-material/School';
import UploadFileIcon from '@mui/icons-material/UploadFile';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import ProtectedRoute from '../../../../components/auth/ProtectedRoute';
import { PayoutStatusChip } from '../../../../components/demo/Simulated';
import { NO_CACHE } from '../../../../lib/api/allowances';
import { ApiError, openPrivateFile } from '../../../../lib/api/client';
import { supportApi, type SupportKind, type SupportRequestRow } from '../../../../lib/api/support';
import { useOnline } from '../../../../lib/hooks/useOnline';
import { UserRole } from '../../../../lib/types/user';
import { formatDateTime, formatKes } from '../../../../lib/utils/money';

const errorText = (e: unknown) => (e instanceof ApiError ? e.message : e ? 'Something went wrong. Try again.' : '');
const ACCEPT = 'application/pdf,image/jpeg,image/png';

const STATUS: Record<SupportRequestRow['status'], { label: string; color: 'default' | 'info' | 'warning' | 'success' | 'error' }> = {
  SUBMITTED: { label: 'Waiting for admin', color: 'info' },
  APPROVED: { label: 'Approved', color: 'success' },
  REJECTED: { label: 'Not approved', color: 'error' },
  PAID: { label: 'Paid', color: 'success' },
  PAYOUT_FAILED: { label: 'Payment failed', color: 'error' },
  CANCELLED: { label: 'Cancelled', color: 'default' },
};

function receiptLine(r: SupportRequestRow): { text: string; severity: 'warning' | 'info' | 'success' | 'error' } | null {
  if (r.status !== 'PAID') return null;
  switch (r.receipt_status) {
    case 'DUE':
      return r.receipt_overdue
        ? { text: 'Receipt overdue. Upload it now.', severity: 'error' }
        : { text: r.kind === 'MEDICAL' ? `Upload the receipt by ${formatDateTime(r.receipt_due_at)}.` : 'Upload the receipt before your next fee request.', severity: 'warning' };
    case 'REJECTED': {
      const last = r.documents.filter((d) => d.doc_type === 'RECEIPT').pop();
      return { text: `Receipt not accepted${last?.review_note ? `: ${last.review_note}` : ''}. Upload a clearer one.`, severity: 'error' };
    }
    case 'SUBMITTED':
      return { text: 'Receipt submitted. The admin will check it.', severity: 'info' };
    case 'ACCEPTED':
      return { text: 'Receipt accepted.', severity: 'success' };
    default:
      return null;
  }
}

function UploadButton({ r, docType, label }: { r: SupportRequestRow; docType: 'STATEMENT' | 'RECEIPT'; label: string }) {
  const qc = useQueryClient();
  const online = useOnline();
  const input = useRef<HTMLInputElement>(null);
  const [msg, setMsg] = useState<{ text: string; severity: 'success' | 'warning' | 'error' } | null>(null);
  const mut = useMutation({
    mutationFn: (file: File) => supportApi.upload(r.id, docType, file),
    onSuccess: (res) => {
      setMsg(res.duplicate
        ? { text: 'Uploaded. This file was uploaded before, so the admin will check it closely.', severity: 'warning' }
        : { text: 'Uploaded.', severity: 'success' });
      qc.invalidateQueries({ queryKey: ['support-mine'] });
    },
    onError: (e) => setMsg({ text: errorText(e), severity: 'error' }),
    onSettled: () => { if (input.current) input.current.value = ''; },
  });
  return (
    <Box>
      <input
        ref={input}
        type="file"
        accept={ACCEPT}
        hidden
        data-testid={`upload-${docType}-${r.id}`}
        onChange={(e) => { const f = e.target.files?.[0]; if (f) mut.mutate(f); }}
      />
      <Button size="small" variant="contained" startIcon={<UploadFileIcon />} disabled={!online || mut.isPending} onClick={() => input.current?.click()}>
        {mut.isPending ? 'Uploading…' : label}
      </Button>
      <Typography variant="caption" display="block" color="text.secondary">PDF, JPG or PNG, under 10 MB. Only you and the admin can see it.</Typography>
      {msg && <Alert severity={msg.severity} sx={{ mt: 1 }}>{msg.text}</Alert>}
    </Box>
  );
}

function RequestCard({ r }: { r: SupportRequestRow }) {
  const qc = useQueryClient();
  const cancel = useMutation({ mutationFn: () => supportApi.cancel(r.id), onSuccess: () => qc.invalidateQueries({ queryKey: ['support-mine'] }) });
  const s = STATUS[r.status];
  const receipt = receiptLine(r);
  const statements = r.documents.filter((d) => d.doc_type === 'STATEMENT' && d.review_status !== 'REJECTED');
  return (
    <Card variant="outlined" data-testid={`support-${r.id}`}>
      <CardContent>
        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" mb={1}>
          {r.kind === 'MEDICAL' ? <LocalHospitalIcon color="error" /> : <SchoolIcon color="primary" />}
          <Typography variant="subtitle1" fontWeight={700}>{r.kind === 'MEDICAL' ? 'Medical' : 'School fees'} · {formatKes(r.amount_cents)}</Typography>
          <Chip size="small" label={s.label} color={s.color} />
          {r.over_cap ? <Chip size="small" color="warning" label="Over monthly limit" /> : null}
          {r.payout_status && <PayoutStatusChip status={r.payout_status} simulated={r.simulated} />}
        </Stack>
        <Typography variant="body2" mb={1}>{r.reason}</Typography>
        <Typography variant="caption" color="text.secondary">Requested {formatDateTime(r.created_at)}</Typography>
        {r.decision_note && <Alert severity={r.status === 'REJECTED' ? 'error' : 'info'} sx={{ mt: 1 }}>Admin: {r.decision_note}</Alert>}

        {r.kind === 'FEES' && r.status === 'SUBMITTED' && (
          <Box mt={2}>
            {statements.length ? (
              <Alert severity="success">Fee statement uploaded. Waiting for the admin.</Alert>
            ) : (
              <Alert severity="warning" sx={{ mb: 1 }}>Upload your fee statement so the admin can approve this.</Alert>
            )}
            {!statements.length && <UploadButton r={r} docType="STATEMENT" label="Upload fee statement" />}
          </Box>
        )}

        {receipt && (
          <Box mt={2}>
            <Alert severity={receipt.severity} sx={{ mb: 1 }}>{receipt.text}</Alert>
            {['DUE', 'REJECTED', 'SUBMITTED'].includes(r.receipt_status) && (
              <UploadButton r={r} docType="RECEIPT" label={r.receipt_status === 'SUBMITTED' ? 'Add another page' : 'Upload receipt'} />
            )}
          </Box>
        )}

        {r.documents.length > 0 && (
          <Stack direction="row" spacing={1} mt={2} flexWrap="wrap">
            {r.documents.map((d) => (
              <Button key={d.id} size="small" variant="text" onClick={() => openPrivateFile(supportApi.documentPath(d.id))}>
                {d.doc_type === 'STATEMENT' ? 'Statement' : 'Receipt'}: {d.file_name} ({d.review_status.toLowerCase()})
              </Button>
            ))}
          </Stack>
        )}
        {r.status === 'SUBMITTED' && (
          <Button size="small" color="inherit" sx={{ mt: 1 }} onClick={() => cancel.mutate()} disabled={cancel.isPending}>Cancel request</Button>
        )}
      </CardContent>
    </Card>
  );
}

function NewRequest({ feeBlocked, capCents, usedCents }: { feeBlocked: boolean; capCents: number; usedCents: number }) {
  const qc = useQueryClient();
  const online = useOnline();
  const [kind, setKind] = useState<SupportKind>('MEDICAL');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const mut = useMutation({
    mutationFn: () => supportApi.create(kind, Number(amount), reason.trim()),
    onSuccess: () => {
      setAmount(''); setReason('');
      qc.invalidateQueries({ queryKey: ['support-mine'] });
    },
  });
  const left = Math.max(0, capCents - usedCents);
  const wouldExceed = kind === 'MEDICAL' && Number(amount) * 100 > left;
  return (
    <Card variant="outlined" sx={{ borderColor: 'primary.main' }}>
      <CardContent>
        <Typography variant="h6" mb={1}>New request</Typography>
        <Stack spacing={2} component="form" onSubmit={(e) => { e.preventDefault(); mut.mutate(); }}>
          <TextField select label="Type" value={kind} onChange={(e) => setKind(e.target.value as SupportKind)}>
            <MenuItem value="MEDICAL">Medical / emergency</MenuItem>
            <MenuItem value="FEES">School fees</MenuItem>
          </TextField>
          {kind === 'MEDICAL' ? (
            <Typography variant="body2" color="text.secondary">
              Medical limit this month: {formatKes(capCents)}. Used or requested: {formatKes(usedCents)}. Left: {formatKes(left)}.
              More than the limit needs a separate approval. Upload the receipt within 7 days of payment.
            </Typography>
          ) : (
            <Typography variant="body2" color="text.secondary">
              Fees are paid to your verified payout number after the admin approves. Upload the fee statement after sending,
              and the receipt once you have paid the school.
            </Typography>
          )}
          {kind === 'FEES' && feeBlocked && (
            <Alert severity="warning">Upload the receipt for your last fee payment (or finish the open fee request) before asking again.</Alert>
          )}
          <TextField label="Amount (KSh)" value={amount} onChange={(e) => setAmount(e.target.value.replace(/\D/g, ''))} inputProps={{ inputMode: 'numeric' }} required />
          {wouldExceed && <Alert severity="info">This is more than what is left of the monthly limit, so it needs a separate approval.</Alert>}
          <TextField label="Reason" multiline minRows={3} value={reason} onChange={(e) => setReason(e.target.value)} required helperText="Explain what the money is for." />
          {!online && <Alert severity="warning">You are offline. Requests are never saved to send later; connect and try again.</Alert>}
          {mut.isError && <Alert severity="error">{errorText(mut.error)}</Alert>}
          {mut.isSuccess && <Alert severity="success">Request sent.{kind === 'FEES' ? ' Now upload your fee statement below.' : ''}</Alert>}
          <Button type="submit" variant="contained" size="large"
            disabled={!online || !amount || reason.trim().length < 10 || mut.isPending || (kind === 'FEES' && feeBlocked)}>
            {mut.isPending ? 'Sending…' : 'Send request'}
          </Button>
        </Stack>
      </CardContent>
    </Card>
  );
}

export default function StudentSupportPage() {
  const { data, isLoading, error } = useQuery({ queryKey: ['support-mine'], queryFn: supportApi.mine, ...NO_CACHE });
  return (
    <ProtectedRoute allowedRoles={[UserRole.STUDENT]}>
      <Box maxWidth={640} mx="auto">
        <Typography variant="h5" fontWeight={700} mb={2}>Medical and fees</Typography>
        {isLoading && <Typography>Loading…</Typography>}
        {error && <Alert severity="error">Could not load your requests. Check your connection; nothing is shown offline.</Alert>}
        {data && (
          <Stack spacing={2}>
            <NewRequest feeBlocked={!!data.feeBlockedBy} capCents={data.medical.capCents} usedCents={data.medical.usedThisMonthCents} />
            {data.requests.length === 0 ? (
              <Typography color="text.secondary">No medical or fee requests yet.</Typography>
            ) : (
              data.requests.map((r) => <RequestCard key={r.id} r={r} />)
            )}
          </Stack>
        )}
      </Box>
    </ProtectedRoute>
  );
}
