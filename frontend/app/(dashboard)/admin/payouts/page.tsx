'use client';

import { useState } from 'react';
import {
  Alert, Box, Button, Card, CardContent, MenuItem, Paper, Stack, Table, TableBody, TableCell,
  TableContainer, TableHead, TableRow, TextField, Typography,
} from '@mui/material';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import ProtectedRoute from '../../../../components/auth/ProtectedRoute';
import { PayoutStatusChip } from '../../../../components/demo/Simulated';
import { allowancesApi, NO_CACHE, type PayoutStatus } from '../../../../lib/api/allowances';
import { ApiError, openPrivateFile } from '../../../../lib/api/client';
import { supportApi } from '../../../../lib/api/support';
import { UserRole } from '../../../../lib/types/user';
import { formatDateTime, formatKes } from '../../../../lib/utils/money';

const STATUSES: Array<PayoutStatus | ''> = ['', 'QUEUED', 'AWAITING_FUNDS', 'PROCESSING', 'PAID', 'FAILED'];

export default function AdminPayoutsPage() {
  const qc = useQueryClient();
  const [status, setStatus] = useState<PayoutStatus | ''>('');
  const [month, setMonth] = useState(() => new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 7));
  const [exportError, setExportError] = useState('');
  const { data, isLoading } = useQuery({
    queryKey: ['payouts', status],
    queryFn: () => allowancesApi.payouts(status || undefined),
    ...NO_CACHE,
  });
  const refresh = () => {
    for (const k of ['payouts', 'funding', 'admin-students']) qc.invalidateQueries({ queryKey: [k] });
  };
  const runQueue = useMutation({ mutationFn: allowancesApi.processQueue, onSuccess: refresh });
  const reconcile = useMutation({ mutationFn: (id: string) => allowancesApi.reconcile(id), onSuccess: refresh });
  const result = runQueue.data as { disabled?: boolean; paid?: number; awaitingFunds?: number; processing?: number; failed?: number } | undefined;

  return (
    <ProtectedRoute allowedRoles={[UserRole.ADMIN_LEVEL_1, UserRole.SUPERADMIN]}>
      <Box>
        <Typography variant="h5" fontWeight={700} mb={2}>Payouts</Typography>
        <Card variant="outlined" sx={{ mb: 2 }}>
          <CardContent>
            <Typography variant="body2" color="text.secondary" mb={2}>
              Payouts are sent oldest first. A payout that timed out stays “Processing” and is never sent again;
              “Check status” asks the provider what happened.
            </Typography>
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} alignItems={{ sm: 'center' }}>
              <Button variant="contained" onClick={() => runQueue.mutate()} disabled={runQueue.isPending}>Run payout queue</Button>
              <TextField
                size="small" type="month" label="Export month" value={month} onChange={(e) => setMonth(e.target.value)}
                InputLabelProps={{ shrink: true }}
              />
              <Button
                variant="outlined"
                disabled={!month}
                onClick={() => openPrivateFile(supportApi.exportPath(month), `bethel-payments-${month}.csv`).catch((e) => setExportError(e instanceof ApiError ? e.message : 'Export failed'))}
              >
                Download monthly export (CSV)
              </Button>
              <TextField select size="small" label="Status" value={status} onChange={(e) => setStatus(e.target.value as PayoutStatus | '')} sx={{ minWidth: 200 }}>
                {STATUSES.map((s) => <MenuItem key={s || 'all'} value={s}>{s ? s.replace('_', ' ').toLowerCase() : 'All'}</MenuItem>)}
              </TextField>
            </Stack>
            {exportError && <Alert severity="error" sx={{ mt: 2 }} onClose={() => setExportError('')}>{exportError}</Alert>}
            {result && (
              <Alert severity={result.disabled ? 'info' : 'success'} sx={{ mt: 2 }}>
                {result.disabled
                  ? 'Payments are not switched on. Nothing was sent.'
                  : `Paid ${result.paid}, waiting for funds ${result.awaitingFunds}, processing ${result.processing}, failed ${result.failed}.`}
              </Alert>
            )}
            {(runQueue.isError || reconcile.isError) && (
              <Alert severity="error" sx={{ mt: 2 }}>
                {(runQueue.error ?? reconcile.error) instanceof ApiError ? (runQueue.error ?? reconcile.error)!.message : 'Something went wrong.'}
              </Alert>
            )}
          </CardContent>
        </Card>
        {isLoading ? <Typography>Loading…</Typography> : !data?.length ? (
          <Typography color="text.secondary">No payouts.</Typography>
        ) : (
          <TableContainer component={Paper} variant="outlined">
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Student</TableCell><TableCell>Kind</TableCell><TableCell>Amount</TableCell><TableCell>Fee</TableCell>
                  <TableCell>Status</TableCell><TableCell>Created</TableCell><TableCell>Reference</TableCell><TableCell />
                </TableRow>
              </TableHead>
              <TableBody>
                {data.map((p) => (
                  <TableRow key={p.id}>
                    <TableCell>{p.first_name} {p.last_name}</TableCell>
                    <TableCell>{p.kind.toLowerCase()}</TableCell>
                    <TableCell>{formatKes(p.amount_cents)}</TableCell>
                    <TableCell>{formatKes(p.fee_cents)}</TableCell>
                    <TableCell>
                      <PayoutStatusChip status={p.status} simulated={p.simulated} />
                      {p.last_error && <Typography variant="caption" display="block" color="text.secondary">{p.last_error}</Typography>}
                    </TableCell>
                    <TableCell>{formatDateTime(p.created_at)}</TableCell>
                    <TableCell><Typography variant="caption" sx={{ fontFamily: 'monospace' }}>{p.reference.slice(-12)}</Typography></TableCell>
                    <TableCell>
                      {p.status === 'PROCESSING' && (
                        <Button size="small" onClick={() => reconcile.mutate(p.id)} disabled={reconcile.isPending}>Check status</Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </Box>
    </ProtectedRoute>
  );
}
