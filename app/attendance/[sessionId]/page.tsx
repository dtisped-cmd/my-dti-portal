import { redirect } from 'next/navigation';

export default function AttendanceSessionLinkPage({ params }: { params: { sessionId: string } }) {
  redirect(`/attendance?sessionId=${encodeURIComponent(params.sessionId)}`);
}
