'use client';

import { Box, Chip, Typography } from '@mui/material';
import ScienceIcon from '@mui/icons-material/Science';
import { useQuery } from '@tanstack/react-query';
import { allowancesApi, type DemoStatus, type PayoutStatus } from '../../lib/api/allowances';

/** Ask the API whether this is the local demo. Anywhere else it answers demo: false. */
export function useDemoStatus() {
  return useQuery({
    queryKey: ['demo-status'],
    queryFn: (): Promise<DemoStatus> => allowancesApi.demoStatus().catch(() => ({ demo: false })),
    staleTime: 30_000,
    retry: false,
  });
}

/** Full-width banner on every screen while the local demo is running. */
export function SimulatedBanner() {
  const { data } = useDemoStatus();
  if (!data?.demo) return null;
  const when = data.now
    ? new Date(data.now).toLocaleString('en-KE', { timeZone: 'Africa/Nairobi', dateStyle: 'medium', timeStyle: 'short' })
    : '';
  return (
    <Box
      role="alert"
      data-testid="simulated-banner"
      sx={{
        position: 'sticky',
        top: 0,
        zIndex: (t) => t.zIndex.appBar + 2,
        bgcolor: '#b71c1c',
        color: '#fff',
        px: 2,
        py: 0.75,
        textAlign: 'center',
        backgroundImage: 'repeating-linear-gradient(45deg, rgba(255,255,255,0.08) 0 12px, transparent 12px 24px)',
      }}
    >
      <Typography variant="body2" fontWeight={700}>
        LOCAL DEMO · PAYMENTS ARE SIMULATED · NO REAL MONEY IS SENT
      </Typography>
      {when && (
        <Typography variant="caption" sx={{ opacity: 0.9 }}>
          Demo date (Nairobi): {when}
        </Typography>
      )}
    </Box>
  );
}

export function SimulatedChip() {
  return (
    <Chip
      size="small"
      icon={<ScienceIcon sx={{ color: '#fff !important' }} />}
      label="SIMULATED"
      sx={{ bgcolor: '#b71c1c', color: '#fff', fontWeight: 700, letterSpacing: 0.5 }}
    />
  );
}

const LABELS: Record<PayoutStatus, { label: string; color: 'default' | 'info' | 'warning' | 'success' | 'error' }> = {
  QUEUED: { label: 'Queued', color: 'info' },
  AWAITING_FUNDS: { label: 'Waiting for funds', color: 'warning' },
  PROCESSING: { label: 'Processing', color: 'info' },
  PAID: { label: 'Paid', color: 'success' },
  FAILED: { label: 'Failed', color: 'error' },
};

/** Payout status, plus SIMULATED for any mock payout so it can't be mistaken for real money. */
export function PayoutStatusChip({ status, simulated }: { status: PayoutStatus | null; simulated?: number | boolean | null }) {
  const s = status ? LABELS[status] : { label: 'Not sent', color: 'default' as const };
  return (
    <Box sx={{ display: 'inline-flex', gap: 0.5, flexWrap: 'wrap' }}>
      <Chip size="small" label={s.label} color={s.color} />
      {simulated ? <SimulatedChip /> : null}
    </Box>
  );
}
