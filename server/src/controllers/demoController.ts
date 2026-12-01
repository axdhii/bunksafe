import { Request, Response } from 'express';
import { randomUUID } from 'crypto';
import bcrypt from 'bcryptjs';
import { prisma } from '../prisma/client.js';
import { logAuditAction } from '../services/auditService.js';
import { getCollegeDate } from './attendanceController.js';

/**
 * Demo data lives entirely inside one branch with code DEMO, and every demo student's USN starts
 * with DEMO. That branch is the marker: remove deletes only rows hanging off it, never real data.
 */
export const DEMO_BRANCH_CODE = 'DEMO';
export const DEMO_USN_PREFIX = 'DEMO';
export const DEMO_PASSWORD = 'Demo@12345';
const STUDENT_COUNT = 20;
const WEEKS = 4;

const FIRST = ['Aarav', 'Ananya', 'Rohan', 'Diya', 'Vihaan', 'Isha', 'Arjun', 'Meera', 'Kabir', 'Sneha',
  'Aditya', 'Priya', 'Rahul', 'Kavya', 'Nikhil', 'Pooja', 'Siddharth', 'Neha', 'Varun', 'Tanvi'];
const LAST = ['Sharma', 'Rao', 'Verma', 'Nair', 'Iyer', 'Reddy', 'Menon', 'Gupta', 'Kulkarni', 'Pillai'];

const SUBJECTS = [
  { key: 'DBMS', code: 'DM51', name: 'Database Management Systems', credits: 4 },
  { key: 'OS', code: 'DM52', name: 'Operating Systems', credits: 4 },
  { key: 'DAA', code: 'DM53', name: 'Design & Analysis of Algorithms', credits: 4 },
  { key: 'CN', code: 'DM54', name: 'Computer Networks', credits: 3 },
  { key: 'SE', code: 'DM55', name: 'Software Engineering', credits: 3 },
  { key: 'LAB', code: 'DML56', name: 'DBMS Lab', credits: 2 },
] as const;

// [dayOfWeek, start, end, subject, faculty, room, type]
const SLOTS: [number, string, string, string, string, string, string][] = [
  [1, '09:00', '10:00', 'DBMS', 'Dr. V. Raman', 'LH-301', 'LECTURE'],
  [1, '10:00', '11:00', 'OS', 'Prof. K. Sharma', 'LH-301', 'LECTURE'],
  [1, '11:15', '12:15', 'DAA', 'Dr. M. Iyer', 'LH-301', 'LECTURE'],
  [1, '13:00', '14:00', 'CN', 'Prof. S. Nair', 'LH-301', 'LECTURE'],
  [1, '14:00', '16:00', 'LAB', 'Dr. V. Raman', 'Lab-2', 'LAB'],
  [2, '09:00', '10:00', 'OS', 'Prof. K. Sharma', 'LH-301', 'LECTURE'],
  [2, '10:00', '11:00', 'DAA', 'Dr. M. Iyer', 'LH-301', 'LECTURE'],
  [2, '11:15', '12:15', 'SE', 'Prof. P. Desai', 'LH-301', 'LECTURE'],
  [2, '13:00', '14:00', 'DBMS', 'Dr. V. Raman', 'LH-301', 'LECTURE'],
  [3, '09:00', '10:00', 'DAA', 'Dr. M. Iyer', 'LH-301', 'LECTURE'],
  [3, '10:00', '11:00', 'DBMS', 'Dr. V. Raman', 'LH-301', 'LECTURE'],
  [3, '11:15', '12:15', 'CN', 'Prof. S. Nair', 'LH-301', 'LECTURE'],
  [3, '13:00', '14:00', 'OS', 'Prof. K. Sharma', 'LH-301', 'LECTURE'],
  [4, '09:00', '10:00', 'CN', 'Prof. S. Nair', 'LH-301', 'LECTURE'],
  [4, '10:00', '11:00', 'SE', 'Prof. P. Desai', 'LH-301', 'LECTURE'],
  [4, '11:15', '12:15', 'OS', 'Prof. K. Sharma', 'LH-301', 'LECTURE'],
  [4, '13:00', '14:00', 'DAA', 'Dr. M. Iyer', 'LH-301', 'LECTURE'],
  [5, '09:00', '10:00', 'SE', 'Prof. P. Desai', 'LH-301', 'LECTURE'],
  [5, '10:00', '11:00', 'DBMS', 'Dr. V. Raman', 'LH-301', 'LECTURE'],
  [5, '11:15', '12:15', 'CN', 'Prof. S. Nair', 'LH-301', 'LECTURE'],
];

/** Deterministic PRNG so every load produces the same believable pattern. */
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
}

/** Past college days (oldest first) within the last WEEKS weeks, excluding today. */
function pastDays(): { date: string; dayOfWeek: number }[] {
  const out: { date: string; dayOfWeek: number }[] = [];
  for (let back = WEEKS * 7; back >= 1; back--) {
    const { dateStr, dayOfWeek } = getCollegeDate(new Date(Date.now() - back * 86400000));
    out.push({ date: dateStr, dayOfWeek });
  }
  return out;
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

async function countDemo(tx: Tx | typeof prisma = prisma) {
  const branch = await tx.branch.findUnique({ where: { code: DEMO_BRANCH_CODE } });
  if (!branch) return { exists: false, students: 0, attendance: 0, subjects: 0, timetableEntries: 0, sections: 0, realStudentsInDemoBranch: 0 };
  const where = { branchId: branch.id };
  const [students, attendance, subjects, timetableEntries, sections, realStudentsInDemoBranch] = await Promise.all([
    tx.student.count({ where }),
    tx.attendance.count({ where: { subject: where } }),
    tx.subject.count({ where }),
    tx.timetableEntry.count({ where: { timetable: where } }),
    tx.section.count({ where }),
    tx.student.count({ where: { ...where, NOT: { usn: { startsWith: DEMO_USN_PREFIX } } } }),
  ]);
  return { exists: true, students, attendance, subjects, timetableEntries, sections, realStudentsInDemoBranch };
}

/** Deletes only rows under the DEMO branch, children first. Throws if a non-demo student sits there. */
async function removeDemoRows(tx: Tx) {
  const branch = await tx.branch.findUnique({ where: { code: DEMO_BRANCH_CODE } });
  if (!branch) return null;
  const counts = await countDemo(tx);
  if (counts.realStudentsInDemoBranch > 0) {
    throw Object.assign(new Error(
      `${counts.realStudentsInDemoBranch} student(s) without a DEMO USN are in the Demo branch. Move them out before removing demo data.`,
    ), { status: 409 });
  }
  const where = { branchId: branch.id };
  // Attendance on demo subjects (covers demo students too). Then users: cascades students, prefs, notifications, push subs.
  await tx.attendance.deleteMany({ where: { subject: where } });
  const users = await tx.student.findMany({ where, select: { userId: true } });
  await tx.user.deleteMany({ where: { id: { in: users.map((u) => u.userId) }, role: 'STUDENT' } });
  await tx.timetable.deleteMany({ where }); // entries cascade
  await tx.subject.deleteMany({ where });
  await tx.section.deleteMany({ where });
  await tx.branch.delete({ where: { id: branch.id } });
  return counts;
}

export async function getDemoStatus(_req: Request, res: Response): Promise<void> {
  res.json(await countDemo());
}

export async function loadDemoData(req: Request, res: Response): Promise<void> {
  const semester = (await prisma.semester.findUnique({ where: { number: 5 } }))
    ?? (await prisma.semester.findFirst({ orderBy: { number: 'asc' } }));
  const year = (await prisma.academicYear.findFirst({ where: { isCurrent: true } }))
    ?? (await prisma.academicYear.findFirst());
  if (!semester || !year) {
    res.status(400).json({ error: 'Create at least one semester and academic year before loading demo data.' });
    return;
  }

  const passwordHash = await bcrypt.hash(DEMO_PASSWORD, 10);
  const days = pastDays();
  const rand = rng(42);

  let result;
  try {
    result = await prisma.$transaction(async (tx) => {
      await removeDemoRows(tx); // reload = fresh copy

      const branch = await tx.branch.create({ data: { code: DEMO_BRANCH_CODE, name: 'Computer Science (Demo)' } });
      const section = await tx.section.create({ data: { name: 'A', semesterId: semester.id, branchId: branch.id } });

      const subjectIds: Record<string, string> = {};
      for (const s of SUBJECTS) {
        const sub = await tx.subject.create({
          data: { code: s.code, name: s.name, credits: s.credits, semesterId: semester.id, branchId: branch.id },
        });
        subjectIds[s.key] = sub.id;
      }

      const timetable = await tx.timetable.create({
        data: { academicYearId: year.id, semesterId: semester.id, branchId: branch.id, sectionId: section.id, isActive: true },
      });
      const entries = SLOTS.map(([dayOfWeek, startTime, endTime, key, faculty, room, type]) => ({
        id: randomUUID(), timetableId: timetable.id, dayOfWeek, startTime, endTime, subjectId: subjectIds[key], faculty, room, type,
      }));
      await tx.timetableEntry.createMany({ data: entries });

      const students = Array.from({ length: STUDENT_COUNT }, (_, i) => {
        const n = String(i + 1).padStart(3, '0');
        const first = FIRST[i % FIRST.length];
        const last = LAST[(i * 3) % LAST.length];
        return {
          id: randomUUID(), userId: randomUUID(), usn: `${DEMO_USN_PREFIX}${n}`, name: `${first} ${last}`,
          email: `${first}.${last}.${n}@demo.bunksafe`.toLowerCase(), passwordHash, batch: i % 2 ? 'B2' : 'B1',
          semesterId: semester.id, branchId: branch.id, sectionId: section.id,
          // Spread from ~62% to ~98% so the demo shows safe, warning and critical students.
          rate: 0.62 + (0.36 * i) / (STUDENT_COUNT - 1),
        };
      });
      await tx.user.createMany({ data: students.map((s) => ({ id: s.userId, role: 'STUDENT' })) });
      await tx.student.createMany({ data: students.map(({ rate, ...s }) => s) });
      await tx.notificationPreference.createMany({ data: students.map((s) => ({ studentId: s.id })) });

      const attendance: any[] = [];
      for (const day of days) {
        for (const e of entries.filter((x) => x.dayOfWeek === day.dayOfWeek)) {
          const cancelled = rand() < 0.03;
          for (const s of students) {
            attendance.push({
              studentId: s.id, subjectId: e.subjectId, timetableEntryId: e.id, date: day.date,
              status: cancelled ? 'CANCELLED' : rand() < s.rate ? 'PRESENT' : 'ABSENT',
            });
          }
        }
      }
      await tx.attendance.createMany({ data: attendance });

      return { students: students.length, attendance: attendance.length, subjects: SUBJECTS.length, timetableEntries: entries.length };
    }, { timeout: 30000 });
  } catch (err: any) {
    if (err.status === 409) {
      res.status(409).json({ error: err.message });
      return;
    }
    throw err;
  }

  await logAuditAction({
    actorEmail: req.user!.email || 'admin', actorRole: 'ADMIN', action: 'DEMO_DATA_LOADED',
    targetEntity: 'Branch', details: result, ipAddress: req.ip,
  });
  res.status(201).json({ ...result, password: DEMO_PASSWORD, usnRange: `${DEMO_USN_PREFIX}001-${DEMO_USN_PREFIX}${String(STUDENT_COUNT).padStart(3, '0')}` });
}

export async function removeDemoData(req: Request, res: Response): Promise<void> {
  try {
    const removed = await prisma.$transaction((tx) => removeDemoRows(tx), { timeout: 30000 });
    if (!removed) {
      res.json({ removed: null, message: 'No demo data found.' });
      return;
    }
    await logAuditAction({
      actorEmail: req.user!.email || 'admin', actorRole: 'ADMIN', action: 'DEMO_DATA_REMOVED',
      targetEntity: 'Branch', details: removed, ipAddress: req.ip,
    });
    res.json({ removed });
  } catch (err: any) {
    if (err.status === 409) {
      res.status(409).json({ error: err.message });
      return;
    }
    throw err;
  }
}
