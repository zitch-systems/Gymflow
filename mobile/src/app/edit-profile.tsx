import { useRef, useState } from 'react';
import { View } from 'react-native';
import { useRouter } from 'expo-router';
import { Screen } from '@/components/screen';
import { Body, Button, ChoiceField, ErrorState, Field, Loading, Notice, StaleDataNotice } from '@/components/ui';
import { useResource } from '@/hooks/use-resource';
import { api } from '@/api/client';
import { space } from '@/theme';
import type { ProfilePayload } from '@/api/types';

// The values the server stores; anything else is refused.
const GENDERS = [
  { value: 'male', label: 'Male' },
  { value: 'female', label: 'Female' },
  { value: 'other', label: 'Other' },
  { value: 'prefer_not_to_say', label: 'Prefer not to say' },
] as const;
type Gender = (typeof GENDERS)[number]['value'];

type Form = {
  full_name: string; phone: string; date_of_birth: string; gender: Gender | '';
  address: string; emergency_contact_name: string; emergency_contact_phone: string;
};

// Editing the details the gym holds. Validation is the server's (PATCH
// /api/app/profile), which is also what the web edit form posts against — the
// app shows whatever sentence comes back rather than keeping its own copy of
// the rules.
export default function EditProfileScreen() {
  const { data, error, loading, refreshing, lastRefreshedAt, stale, offline, refresh } = useResource<ProfilePayload>('/api/app/profile');

  if (loading && !data) return <Screen><Loading /></Screen>;
  if (error && !data) return <Screen refreshing={refreshing} onRefresh={refresh}><ErrorState message={error} onRetry={refresh} /></Screen>;
  if (!data) return <Screen><ErrorState message="Could not load your details." onRetry={refresh} /></Screen>;

  // The form is a separate component seeded from props, so its state is
  // initialised once, on mount, from data that already exists. Filling it from
  // an effect instead would overwrite whatever the member is halfway through
  // typing every time the screen refetched.
  return (
    <ProfileForm
      initial={toForm(data)}
      stale={stale}
      lastRefreshedAt={lastRefreshedAt}
      offline={offline}
      refreshing={refreshing}
      refresh={refresh}
    />
  );
}

function toForm(data: ProfilePayload): Form {
  const p = data.profile;
  return {
    full_name: p.full_name ?? '',
    phone: p.phone ?? '',
    date_of_birth: p.date_of_birth ?? '',
    gender: GENDERS.some((g) => g.value === p.gender) ? (p.gender as Gender) : '',
    address: p.address ?? '',
    emergency_contact_name: p.emergency_contact_name ?? '',
    emergency_contact_phone: p.emergency_contact_phone ?? '',
  };
}

function ProfileForm({
  initial, stale, lastRefreshedAt, offline, refreshing, refresh,
}: {
  initial: Form;
  stale: boolean;
  lastRefreshedAt: number | null;
  offline: boolean;
  refreshing: boolean;
  refresh: () => void;
}) {
  const router = useRouter();
  const [form, setForm] = useState<Form>(initial);
  const [busy, setBusy] = useState(false);
  const actionLock = useRef(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const field = (key: Exclude<keyof Form, 'gender'>) => ({
    value: form[key],
    onChangeText: (t: string) => setForm((f) => ({ ...f, [key]: t })),
    editable: !busy,
  });

  const save = async () => {
    if (actionLock.current) return;
    actionLock.current = true;
    setBusy(true);
    setErrorMessage(null);
    try {
      await api.patch('/api/app/profile', form);
      // Back to the profile, which refetches on focus and shows the new details.
      router.back();
    } catch (e) {
      setErrorMessage(e instanceof Error ? e.message : 'Could not save your details.');
      actionLock.current = false;
      setBusy(false);
    }
  };

  return (
    <Screen refreshing={refreshing} onRefresh={refresh}>
      {stale ? <StaleDataNotice lastRefreshedAt={lastRefreshedAt} offline={offline} onRetry={refresh} refreshing={refreshing} /> : null}
      {errorMessage ? <Notice message={errorMessage} /> : null}

      <Field label="Full name" placeholder="Ada Obi" autoCapitalize="words" maxLength={120} {...field('full_name')} />
      <Field label="Phone" placeholder="0803 123 4567" keyboardType="phone-pad" {...field('phone')} />
      <Field label="Date of birth" placeholder="YYYY-MM-DD" hint="Year, month and day, for example 1990-08-24" autoCapitalize="none" autoCorrect={false} maxLength={10} {...field('date_of_birth')} />
      <ChoiceField
        label="Gender (optional)"
        value={form.gender}
        options={GENDERS}
        onChange={(gender) => setForm((f) => ({ ...f, gender }))}
        disabled={busy}
      />
      <Field label="Address" placeholder="Optional" multiline {...field('address')} />

      <View style={{ marginTop: space.sm }}>
        <Body tone="secondary" size={13} weight="700" style={{ marginBottom: space.md }}>Emergency contact</Body>
        <Field label="Name" placeholder="Who should we call?" autoCapitalize="words" {...field('emergency_contact_name')} />
        <Field label="Phone" placeholder="0803 123 4567" keyboardType="phone-pad" {...field('emergency_contact_phone')} />
      </View>

      <Button label="Save changes" onPress={save} loading={busy} />
      <Button label="Cancel" variant="ghost" onPress={() => router.back()} disabled={busy} style={{ marginTop: space.sm }} />

      <Body tone="muted" size={11.5} style={{ marginTop: space.xl, textAlign: 'center', lineHeight: 17 }}>
        Your email address is your sign-in — to change it, contact your gym.
      </Body>
    </Screen>
  );
}
