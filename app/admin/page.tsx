import type { Metadata } from 'next'
import { AdminWorkspace } from '@/components/admin-workspace'

export const metadata: Metadata = {
  title: 'FIZA Admin Command Center',
  robots: { index: false, follow: false },
}

export default function AdminPage() {
  return <AdminWorkspace />
}
