'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import LoadingSpinner from '../../../../../components/common/LoadingSpinner';

/**
 * The old general "new request" form is retired. Students now use
 * Medical and fees (admin-approved) or My upkeep (no approval).
 */
export default function RetiredNewRequestPage() {
  const router = useRouter();
  useEffect(() => {
    router.replace('/student/support');
  }, [router]);
  return <LoadingSpinner />;
}
