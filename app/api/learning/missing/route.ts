import { NextResponse } from 'next/server';
import { currentAccount, AccessError, apiError, checkOrigin } from '@/lib/server/access';
import { adminDb } from '@/lib/server/firebase-admin';
import { isApproved, LearningAccount } from '@/lib/learning-access';
import { validAuditDate, vietnamDate } from '@/lib/attendance-audit';

export const dynamic = 'force-dynamic';

const managers = ['admin', 'admin_support'];
const staff = [...managers, 'teacher', 'assistant'];

async function rosterScope(actor: LearningAccount, tx?: FirebaseFirestore.Transaction) {
  const assigned = new Set<string>(actor.role === 'assistant' && Array.isArray(actor.assignedClassIds) ? actor.assignedClassIds : []);
  const teacher = actor.role === 'teacher' ? actor.id : assigned.size ? undefined : actor.supportingTeacherId;
  const members = new Set<string>();
  const classes = adminDb().collection('classes');
  if (!managers.includes(actor.role)) {
    if (teacher) {
      const query = classes.where('teacherId', '==', teacher).select('students');
      const result = tx ? await tx.get(query) : await query.get();
      for (const doc of result.docs) {
        assigned.add(doc.id);
        for (const student of doc.data().students || []) if (student?.id) members.add(student.id);
      }
    } else if (assigned.size) {
      const reader = tx || adminDb();
      const docs = await reader.getAll(...Array.from(assigned, id => classes.doc(id)), { fieldMask: ['students'] });
      for (const doc of docs) {
        if (!doc.exists) assigned.delete(doc.id);
        for (const student of doc.data()?.students || []) if (student?.id) members.add(student.id);
      }
    } else throw new AccessError('Chưa có lớp hoặc giảng viên được phân công.');
  }
  return (id: string, data: FirebaseFirestore.DocumentData) =>
    isApproved({ ...data, role: 'student', id } as LearningAccount) &&
    (managers.includes(actor.role) || (data.classId ? assigned.has(data.classId) : data.teacherId ? data.teacherId === teacher : members.has(id)));
}

export async function PATCH(request: Request) {
  try {
    checkOrigin(request);
    const actor = await currentAccount();
    if (!staff.includes(actor.role)) throw new AccessError('Không có quyền thay đổi danh sách theo dõi.');
    const { ids, excluded } = await request.json();
    if (typeof excluded !== 'boolean' || !Array.isArray(ids) || !ids.length || ids.length > 100 ||
        ids.some(id => typeof id !== 'string' || !id || id.includes('/') || id === '.' || id === '..' || Buffer.byteLength(id) > 1500)) {
      throw new AccessError('Chọn từ 1 đến 100 học viên.', 400);
    }
    const db = adminDb();
    const users = db.collection('users');
    await db.runTransaction(async tx => {
      const live = await tx.get(users.doc(actor.id));
      if (live.data()?.role !== actor.role) throw new AccessError('Quyền quản lý đã thay đổi.');
      const inScope = await rosterScope({ ...live.data(), id: actor.id } as LearningAccount, tx);
      const students = await tx.getAll(...Array.from(new Set<string>(ids), id => users.doc(id)));
      if (students.some(doc => doc.data()?.role !== 'student')) throw new AccessError('Danh sách học viên đã thay đổi. Hãy tải lại.', 409);
      if (students.some(doc => !inScope(doc.id, doc.data()!))) throw new AccessError('Có học viên ngoài phạm vi phụ trách. Hãy tải lại danh sách.');
      for (const doc of students) tx.update(doc.ref, { excludedFromMissingHomework: excluded });
    });
    return NextResponse.json({ success: true });
  } catch (error) { return apiError(error); }
}

export async function GET(request: Request) {
  try {
    const actor = await currentAccount();
    if (!staff.includes(actor.role)) throw new AccessError('Không có quyền xem báo cáo.');
    const date = new URL(request.url).searchParams.get('date');
    if (!validAuditDate(date) || date > vietnamDate()) throw new AccessError('Chọn ngày hợp lệ, không vượt hôm nay.', 400);
    const db = adminDb();
    const inScope = await rosterScope(actor);

    const [students, homework] = await Promise.all([
      db.collection('users').where('role', '==', 'student').select('name', 'email', 'classId', 'teacherId', 'approvalStatus', 'createdAt', 'approvedAt', 'excludedFromMissingHomework').get(),
      db.collection('homework').where('date', '==', date).select('userId', 'submissions').get(),
    ]);
    const submitted = new Set<string>();
    for (const doc of homework.docs) {
      const { userId, submissions } = doc.data();
      if (Array.isArray(submissions) && submissions.some(s => typeof s?.link === 'string' && s.link.trim())) submitted.add(userId);
    }
    const excluded: { id: string; name: string; email: string }[] = [];
    const roster = students.docs.flatMap(doc => {
      const data = doc.data();
      if (!inScope(doc.id, data)) return [];
      const start = data.approvedAt || data.createdAt;
      const since = typeof start === 'string' ? new Date(start) : start?.toDate?.();
      if (since && Number.isFinite(since.getTime()) && vietnamDate(since) > date) return [];
      const student = { id: doc.id, name: String(data.name || data.email || doc.id), email: String(data.email || '') };
      if (data.excludedFromMissingHomework === true) {
        excluded.push(student);
        return [];
      }
      return [student];
    });
    const missing = roster.filter(s => !submitted.has(s.id)).sort((a, b) => a.name.localeCompare(b.name, 'vi'));
    excluded.sort((a, b) => a.name.localeCompare(b.name, 'vi'));
    return NextResponse.json({ total: roster.length, missing, excluded }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) { return apiError(error); }
}