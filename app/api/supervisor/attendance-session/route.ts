import { NextResponse } from 'next/server';
import { createSupabaseAdminClient } from '../../../../lib/supabaseAdmin';
import { verifyDegreeFourSupervisor, verifyFirstDegreeSupervisor, verifySupervisorCredentials } from '../../../../lib/supervisorAuth';

export const dynamic = 'force-dynamic';

const clean = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const normalize = (value: unknown) => clean(value).replace(/\s+/g, '').toLocaleLowerCase();

export async function POST(request: Request) {
  let body: Record<string, unknown>;
  try {
    body = await request.json() as Record<string, unknown>;
  } catch {
    return NextResponse.json({ success: false, error: 'بيانات الطلب غير صالحة.' }, { status: 400 });
  }

  const action = clean(body.action);
  const sessionId = clean(body.sessionId);
  const username = clean(body.username);
  const password = clean(body.password);
  const exportScope = clean(body.scope);
  const exportCourse = clean(body.course);
  if (!['resume', 'save_draft', 'export'].includes(action)
    || (action !== 'export' && (!sessionId || sessionId.length > 160))
    || !username || username.length > 120 || !password || password.length > 256) {
    return NextResponse.json({ success: false, error: 'بيانات المشرف والجلسة مطلوبة.' }, { status: 400 });
  }
  if (action === 'export'
    && (!['all', 'course', 'session'].includes(exportScope)
      || (exportScope === 'course' && (!exportCourse || exportCourse.length > 160))
      || (exportScope === 'session' && (!sessionId || sessionId.length > 160)))) {
    return NextResponse.json({ success: false, error: 'حدد نطاق تصدير صحيحاً.' }, { status: 400 });
  }

  const supabase = createSupabaseAdminClient();
  if (!supabase) {
    return NextResponse.json({ success: false, error: 'خدمة قاعدة البيانات غير متاحة.' }, { status: 503 });
  }

  if (action === 'export') {
    const verification = await verifyFirstDegreeSupervisor(supabase, username, password);
    if (verification.failed) {
      return NextResponse.json({ success: false, error: 'تعذر التحقق من صلاحية المشرف.' }, { status: 503 });
    }
    if (!verification.valid) {
      return NextResponse.json({ success: false, error: 'تصدير جلسات الحضور متاح لمشرفي الدرجة الأولى فقط.' }, { status: 403 });
    }

    const sessionsTable = supabase.from(encodeURIComponent('جلسات الحضور'));
    const savedSessions: Record<string, unknown>[] = [];
    for (let offset = 0; ; offset += 500) {
      let query = sessionsTable.select('*').eq('الحالة', 'محفوظة');
      if (exportScope === 'course') query = query.eq('المادة', exportCourse);
      if (exportScope === 'session') query = query.eq('session_id', sessionId);
      const { data, error } = await query
        .order('started_at', { ascending: false })
        .range(offset, offset + 499);
      if (error) {
        console.error('ATTENDANCE_EXPORT_SESSIONS_FAILED:', error.message);
        return NextResponse.json({ success: false, error: 'تعذر تحميل جلسات الحضور للتصدير.' }, { status: 500 });
      }
      const page = (data ?? []) as Record<string, unknown>[];
      savedSessions.push(...page);
      if (page.length < 500) break;
    }

    const sessionIds = savedSessions
      .map((session) => clean(session.session_id ?? session['معرف الجلسة']))
      .filter(Boolean);
    const attendanceRows: Record<string, unknown>[] = [];
    for (let index = 0; index < sessionIds.length; index += 50) {
      const sessionIdBatch = sessionIds.slice(index, index + 50);
      for (let offset = 0; ; offset += 500) {
        const { data, error } = await supabase
          .from(encodeURIComponent('الحضور'))
          .select('*')
          .in('session_id', sessionIdBatch)
          .range(offset, offset + 499);
        if (error) {
          console.error('ATTENDANCE_EXPORT_RECORDS_FAILED:', error.message);
          return NextResponse.json({ success: false, error: 'تعذر تحميل سجلات الحضور للتصدير.' }, { status: 500 });
        }
        const page = (data ?? []) as Record<string, unknown>[];
        attendanceRows.push(...page);
        if (page.length < 500) break;
      }
    }

    return NextResponse.json({ success: true, sessions: savedSessions, records: attendanceRows });
  }

  const verification = await verifySupervisorCredentials(supabase, username, password);
  const supportVerification = verification.valid
    ? null
    : await verifyDegreeFourSupervisor(supabase, username, password);
  if (verification.failed || supportVerification?.failed) {
    return NextResponse.json({ success: false, error: 'تعذر التحقق من صلاحية المشرف.' }, { status: 503 });
  }
  if (!verification.valid && !supportVerification?.valid) {
    return NextResponse.json({ success: false, error: 'بيانات المشرف غير صحيحة.' }, { status: 403 });
  }

  const sessions = supabase.from(encodeURIComponent('جلسات الحضور'));
  const { data: session, error: sessionError } = await sessions.select('*')
    .eq('session_id', sessionId)
    .maybeSingle();
  if (sessionError) {
    console.error('ATTENDANCE_SESSION_RESUME_LOOKUP_FAILED:', sessionError.message);
    return NextResponse.json({ success: false, error: 'تعذر تحميل بيانات الجلسة.' }, { status: 500 });
  }
  if (!session) {
    return NextResponse.json({ success: false, error: 'الجلسة غير موجودة.' }, { status: 404 });
  }
  if (normalize(session['المشرف'] ?? session.supervisor) !== normalize(username)) {
    return NextResponse.json({ success: false, error: 'رابط الجلسة متاح للمشرف الذي بدأها فقط.' }, { status: 403 });
  }
  if (clean(session['الحالة']) === 'محفوظة') {
    return NextResponse.json({ success: false, error: 'تم حفظ هذه الجلسة ولا يمكن استئنافها.' }, { status: 409 });
  }

  if (action === 'resume') {
    const { data: resumed, error: resumeError } = await sessions.update({
      'الحالة': 'نشطة',
      ended_at: null,
    }).eq('session_id', sessionId).neq('الحالة', 'محفوظة').select('*').maybeSingle();
    if (resumeError || !resumed) {
      console.error('ATTENDANCE_SESSION_RESUME_FAILED:', resumeError?.message ?? 'session not updated');
      return NextResponse.json({ success: false, error: 'تعذر استئناف الجلسة.' }, { status: 500 });
    }
    return NextResponse.json({
      success: true,
      session: resumed,
      draft: resumed.attendance_draft ?? {},
    });
  }

  const draft = body.draft;
  if (!draft || typeof draft !== 'object' || Array.isArray(draft) || Object.keys(draft).length > 2000) {
    return NextResponse.json({ success: false, error: 'بيانات الحضور المؤقتة غير صالحة.' }, { status: 400 });
  }
  const sanitizedDraft: Record<string, Record<string, unknown>> = {};
  for (const [studentId, value] of Object.entries(draft as Record<string, unknown>)) {
    if (!studentId || studentId.length > 120 || !value || typeof value !== 'object' || Array.isArray(value)) {
      return NextResponse.json({ success: false, error: 'بيانات طالب غير صالحة في المسودة.' }, { status: 400 });
    }
    const entry = value as Record<string, unknown>;
    const status = clean(entry.status);
    if (!['pending', 'present', 'absent'].includes(status)) {
      return NextResponse.json({ success: false, error: 'حالة حضور غير صالحة في المسودة.' }, { status: 400 });
    }
    sanitizedDraft[studentId] = {
      id: studentId,
      name: clean(entry.name).slice(0, 180),
      status,
      timestamp: clean(entry.timestamp).slice(0, 40),
      year: clean(entry.year).slice(0, 80),
      absenceReason: status === 'absent' ? clean(entry.absenceReason).slice(0, 120) : '',
      saved: false,
    };
  }

  const { data: updatedDraft, error: draftError } = await sessions.update({ attendance_draft: sanitizedDraft })
    .eq('session_id', sessionId)
    .eq('الحالة', 'نشطة')
    .select('session_id')
    .maybeSingle();
  if (draftError || !updatedDraft) {
    console.error('ATTENDANCE_SESSION_DRAFT_SAVE_FAILED:', draftError?.message ?? 'session no longer active');
    return NextResponse.json(
      { success: false, error: 'الجلسة لم تعد نشطة، تعذر حفظ المسودة.' },
      { status: draftError ? 500 : 409 }
    );
  }
  return NextResponse.json({ success: true });
}

export async function DELETE(request: Request) {
  let body: Record<string, unknown>;
  try {
    body = await request.json() as Record<string, unknown>;
  } catch {
    return NextResponse.json({ success: false, error: 'بيانات الطلب غير صالحة.' }, { status: 400 });
  }

  const sessionId = clean(body.sessionId);
  const username = clean(body.username);
  const password = clean(body.password);
  if (!sessionId || sessionId.length > 160 || !username || username.length > 120 || !password || password.length > 256) {
    return NextResponse.json({ success: false, error: 'بيانات المشرف والجلسة مطلوبة.' }, { status: 400 });
  }

  const supabase = createSupabaseAdminClient();
  if (!supabase) {
    return NextResponse.json({ success: false, error: 'خدمة قاعدة البيانات غير متاحة.' }, { status: 503 });
  }

  const verification = await verifyFirstDegreeSupervisor(supabase, username, password);
  if (verification.failed) {
    return NextResponse.json({ success: false, error: 'تعذر التحقق من صلاحية المشرف.' }, { status: 503 });
  }
  if (!verification.valid) {
    return NextResponse.json({ success: false, error: 'حذف الجلسات متاح لمشرفي الدرجة الأولى فقط.' }, { status: 403 });
  }

  const { data, error } = await supabase.rpc('delete_attendance_session', { p_session_id: sessionId });
  if (error) {
    console.error('ATTENDANCE_SESSION_DELETE_FAILED:', error.message);
    if (error.message.includes('attendance_session_active')) {
      return NextResponse.json({ success: false, error: 'لا يمكن حذف جلسة نشطة؛ أنهِ الجلسة أولاً.' }, { status: 409 });
    }
    if (error.message.includes('attendance_session_not_found')) {
      return NextResponse.json({ success: false, error: 'الجلسة غير موجودة أو حُذفت مسبقاً.' }, { status: 404 });
    }
    return NextResponse.json({ success: false, error: 'تعذر حذف الجلسة. تحقق من تطبيق ترحيل قاعدة البيانات.' }, { status: 500 });
  }

  const result = Array.isArray(data) ? data[0] as Record<string, unknown> | undefined : undefined;
  return NextResponse.json({
    success: true,
    deletedAttendance: Number(result?.deleted_attendance ?? 0),
    deletedWarnings: Number(result?.deleted_warnings ?? 0),
  });
}
