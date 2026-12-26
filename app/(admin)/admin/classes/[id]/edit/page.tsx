import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import { requireStaff, MANAGER_ROLES } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { load } from '@/lib/load';
import { isUuid } from '@/lib/uuid';
import { ClassForm, DeleteClass, type ClassFormValues } from '@/components/admin/class-form';
import { gymTrainers } from '@/lib/trainer-time';
import { membersCan } from '@/lib/entitlements';

export const metadata = { title: 'Edit class' };
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export default async function EditClass({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { gym } = await requireStaff(MANAGER_ROLES);
  if (!isUuid(id)) notFound();
  const supabase = await createClient();

  const { data: sched } = await load(supabase
    .from('class_schedules')
    .select('id, day_of_week, start_time, end_time, room, class_id, instructor_id')
    .eq('id', id).eq('gym_id', gym.id).maybeSingle());
  if (!sched) notFound();

  const { data: cls } = sched.class_id
    ? await load(supabase.from('classes').select('id, name, category, description, level, instructor, max_capacity, duration_minutes').eq('id', sched.class_id).eq('gym_id', gym.id).maybeSingle())
    : { data: null };
  if (!cls) notFound();
  const instructors = await gymTrainers(gym.id);

  const klass: ClassFormValues = {
    classId: cls.id,
    scheduleId: sched.id,
    name: cls.name ?? '',
    category: cls.category ?? null,
    description: cls.description ?? null,
    level: cls.level ?? null,
    instructor: cls.instructor ?? null,
    instructor_id: sched.instructor_id ?? null,
    max_capacity: cls.max_capacity ?? null,
    duration_minutes: cls.duration_minutes ?? null,
    day_of_week: sched.day_of_week ?? 1,
    start_time: sched.start_time ?? null,
    end_time: sched.end_time ?? null,
    room: sched.room ?? null,
  };

  return (
    <>
      <Link href={`/admin/classes/${id}`} className="back-link"><ArrowLeft strokeWidth={2} size={16} /> Back to roster</Link>
      <div className="page-h"><div><h1>Edit class</h1><p>Update {klass.name || 'this class'} and its weekly time slot.</p></div></div>
      <div className="panel" style={{ maxWidth: 720 }}>
        {membersCan(gym).book ? <ClassForm klass={klass} instructors={instructors} /> : (
          <>
            <p className="addmember-note">Changing a class is part of the Growth plan. You can still delete it here.</p>
            <DeleteClass classId={klass.classId} />
          </>
        )}
      </div>
    </>
  );
}
