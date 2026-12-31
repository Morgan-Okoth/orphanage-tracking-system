'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import LoadingSpinner from '../../../components/common/LoadingSpinner';

/** The student home is My upkeep. The old general request list is no longer shown. */
export default function StudentDashboard() {
  const router = useRouter();
  useEffect(() => {
    router.replace('/student/upkeep');
  }, [router]);
  return <LoadingSpinner />;
}
